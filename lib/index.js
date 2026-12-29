/**
 * dsh-deepseek-usage — host half.
 *
 * Owns two facts the browser cannot obtain on its own:
 *
 * 1. The DeepSeek account balance, read from `GET /user/balance` with the
 *    credential resolved through `ctx.credentials` (the key never reaches the
 *    browser).
 * 2. The exact per-Turn token accounting of every Session, folded from the
 *    durable session log with the same replay the shipped token meter uses and
 *    priced by a configurable CNY rate table, so a Turn's cost and the remaining
 *    balance are the same unit with no conversion in between.
 *
 * Both are served from one same-origin JSON route so the browser half stays a
 * pure presentation plugin with no credential of its own.
 *
 * It also observes the `llm/stream` waterfall for automatic authorization
 * reviews (`purpose === 'auto-review'`). Those calls are auxiliary LLM requests
 * that DSH does not write into the session log, so their token usage is kept
 * in a small state file under `$DSH_HOME/state` and merged into the Turn they
 * reviewed. Everything still stays in CNY and on the same price table.
 *
 * @module dsh-deepseek-usage
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Plugin display name; also the cordis loader row id this package expects. */
export const name = 'deepseek-usage'

/**
 * Services this plugin needs. `credentials` is optional by design (the API key
 * may simply live in the environment); `webServer` is required because the
 * browser half has no other transport. Route admission is declared on the
 * route itself (`auth: 'required'`) so the DSH WebServer performs its Host,
 * Origin and browser-authentication checks before this plugin's handler runs.
 */
export const inject = ['webServer']

/** Route prefix owned by this package. */
const ROUTE_PREFIX = '/deepseek-usage'

/**
 * CNY per 1,000,000 tokens, straight from the official Chinese pricing page
 * (<https://api-docs.deepseek.com/zh-cn/quick_start/pricing/>).
 *
 * The Chinese table is the authoritative one for a CNY account, and it is NOT
 * a fixed conversion of the English USD table: 0.02/0.003 = 6.6667 for Flash
 * while 0.15/0.022 = 6.8182 for Pro. Deriving CNY from USD would therefore
 * invent a rate the vendor never published, so no conversion happens anywhere
 * in this plugin — every amount is CNY end to end.
 *
 * Re-checked against that page on 2026-12-16: the three token buckets and both
 * peak/off-peak columns below are unchanged since the table was first encoded.
 * (The served Flash model was updated to DeepSeek-V4.1-Flash-1214 on 2026-12-14
 * and Pro to DeepSeek-V4-Pro-0813, but the model names and prices are the same.)
 */
const DEFAULT_MODELS = {
  'deepseek-flash': {
    hit: { peak: 0.04, offPeak: 0.02 },
    miss: { peak: 2, offPeak: 1 },
    output: { peak: 8, offPeak: 4 },
  },
  'deepseek-v4-pro': {
    hit: { peak: 0.3, offPeak: 0.15 },
    miss: { peak: 9, offPeak: 4.5 },
    output: { peak: 27, offPeak: 13.5 },
  },
}

const DEFAULTS = {
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  baseURL: 'https://api.deepseek.com',
  currency: 'CNY',
  balanceTtlMs: 30000,
  models: DEFAULT_MODELS,
  defaultModel: 'deepseek-flash',
  money: { digitsLarge: 2, digitsSmall: 4 },
  /**
   * Search and Fetch are billed per successful request, not per token:
   * 5 CNY per 1,000 requests each for the standalone APIs. The server-side
   * tool call this plugin observes (`web/deepseek-search-llm-request`) was
   * billed per request only from 2026-11-01 00:00 to 2026-11-18 12:00 Beijing
   * time: before that harness calls were free, and from 2026-11-18 12:00 the
   * tool call itself is free while the returned pages join the context and are
   * billed as ordinary tokens — which the token table above already prices.
   * Both APIs share the same price: 5 CNY per 1,000 requests, folded to
   * 0.005 CNY per successful request so the cost is directly
   * `billableRequests * perRequest` with no division in the hot path.
   */
  search: { perRequest: 0.005 },
  /** Upper bound on the amount of Turns returned in one summary. */
  maxTurns: 300,
}

/**
 * Beijing-time window during which a server-side Search/Fetch tool call was
 * charged per request on top of its tokens. Requests before `start` were free
 * for harness users; requests at/after `end` (2026-11-18 12:00 Beijing) are
 * free as tool calls and billed only through the context tokens they add.
 */
const SEARCH_PER_REQUEST_WINDOW = {
  start: Date.parse('2026-11-01T00:00:00+08:00'),
  end: Date.parse('2026-11-18T12:00:00+08:00'),
}

/** How long a computed Session cost table stays valid, in milliseconds. */
const TURN_CACHE_TTL_MS = 5000

/** The auxiliary LLM purpose used by DSH's automatic authorization review. */
const AUTO_REVIEW_PURPOSE = 'auto-review'

/** Version of the on-disk auto-review ledger and its retention bounds. */
const AUTO_REVIEW_STATE_VERSION = 1
const AUTO_REVIEW_MAX_SESSIONS = 1000
const AUTO_REVIEW_MAX_TURNS = 500

const MONEY = { CNY: '¥', USD: '$' }

/** Deep merge one level of the price table, keeping unmentioned models. */
function mergeModels(base, override) {
  const out = {}
  for (const key of new Set([...Object.keys(base), ...Object.keys(override ?? {})])) {
    out[key] = { ...(base[key] ?? {}), ...(override?.[key] ?? {}) }
  }
  return out
}

/**
 * Normalize Search/Fetch pricing to a per-call number.
 *
 * `perRequest` is authoritative when present (0 is a valid free price).
 * `perThousand` remains accepted for existing configs and is folded to the
 * same per-call value: 5 CNY / 1,000 requests = 0.005 CNY per request.
 */
function normalizeSearch(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const valid = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0
  const perRequest = valid(input.perRequest)
    ? input.perRequest
    : valid(input.perThousand)
      ? input.perThousand / 1000
      : DEFAULTS.search.perRequest
  return { perRequest, perThousand: round(perRequest * 1000, 6) }
}

/** Merge raw loader config over the shipped defaults. */
function resolveConfig(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  return {
    ...DEFAULTS,
    ...config,
    models: mergeModels(DEFAULT_MODELS, config.models),
    money: { ...DEFAULTS.money, ...(config.money ?? {}) },
    search: normalizeSearch(config.search),
  }
}

/**
 * Whether an instant falls in DeepSeek's published peak window.
 *
 * The official windows are Beijing time Monday–Friday 09:00–12:00 and
 * 14:00–18:00, excluding Chinese public holidays; everything else, weekends and
 * holidays included, is off-peak at half price. Beijing is UTC+8 with no
 * daylight saving, so the windows are 01:00–04:00 and 06:00–10:00 UTC —
 * comparing UTC hours keeps the decision independent of the host's timezone.
 *
 * @param time - epoch milliseconds of the Turn.
 * @returns whether peak pricing applies.
 */
export function isPeakHour(time) {
  const date = new Date(time)
  const day = date.getUTCDay()
  if (day === 0 || day === 6) return false
  const hour = date.getUTCHours()
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10)
}

/** True for a safe non-negative integer. */
function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Normalize one `assistant/message` usage record. */
function normalizeUsage(usage) {
  if (!usage || !isCount(usage.inputTokens) || !isCount(usage.outputTokens)) return undefined
  const cacheRead = isCount(usage.cacheReadTokens) ? usage.cacheReadTokens : 0
  const cacheWrite = isCount(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0
  const reasoning = isCount(usage.reasoningTokens) ? usage.reasoningTokens : 0
  if (usage.cacheReadTokens !== undefined && !isCount(usage.cacheReadTokens)) return undefined
  if (usage.cacheWriteTokens !== undefined && !isCount(usage.cacheWriteTokens)) return undefined
  return {
    cacheMiss: usage.inputTokens,
    cacheHit: cacheRead,
    cacheWrite,
    output: usage.outputTokens,
    reasoning,
  }
}

/** Zero-filled token buckets for one auto-review aggregate. */
function emptyTokens() {
  return { input: 0, uncachedInput: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 }
}

/** Add one normalized usage sample to the aggregate token buckets. */
function addTokens(tokens, sample) {
  tokens.uncachedInput += sample.cacheMiss
  tokens.cacheHit += sample.cacheHit
  tokens.cacheWrite += sample.cacheWrite
  tokens.input += sample.cacheMiss + sample.cacheHit + sample.cacheWrite
  tokens.output += sample.output
  tokens.reasoning += sample.reasoning
  tokens.total += sample.cacheMiss + sample.cacheHit + sample.cacheWrite + sample.output
}

/** A safe non-negative finite number, or zero. */
function finiteCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/**
 * Fold one auto-review call into a Turn's auto-review aggregate.
 *
 * `requests` counts every observed call with usage, `priced` counts the ones
 * that matched a DeepSeek price row, and `unpriced` counts the rest (for
 * example a local auxiliary model). Token buckets always cover every observed
 * call; `amount` covers only the priced calls. When priced calls disagree on a
 * rate (peak/off-peak boundary or mixed models), that bucket becomes `null` so
 * the UI can say 多档 instead of inventing one price.
 *
 * @param existing - previous aggregate for this Turn, if any.
 * @param sample - normalized usage of the new call.
 * @param priced - `priceUsage` result, or undefined when the call is unpriced.
 * @param turn - Turn number the call belongs to.
 * @param at - epoch milliseconds.
 */
function addAutoReviewSample(existing, sample, priced, turn, at) {
  const record = existing ?? {
    turn,
    requests: 0,
    priced: 0,
    unpriced: 0,
    amount: 0,
    tokens: emptyTokens(),
  }
  record.turn = turn
  record.requests += 1
  addTokens(record.tokens, sample)
  if (priced) {
    record.priced += 1
    record.amount = round((record.amount ?? 0) + priced.amount, 6)
    if (record.priced === 1 || !record.rates) {
      record.rate = priced.rate
      record.rates = { hit: priced.rates.hit, miss: priced.rates.miss, output: priced.rates.output }
    } else {
      if (record.rate !== priced.rate) record.rate = 'mixed'
      for (const key of ['hit', 'miss', 'output']) {
        if (record.rates[key] !== priced.rates[key]) record.rates[key] = null
      }
    }
  } else {
    record.unpriced += 1
  }
  record.updatedAt = at
  return record
}

/** Sanitize a persisted auto-review record; returns undefined when unusable. */
function sanitizeAutoReview(raw, turn) {
  if (!raw || typeof raw !== 'object') return undefined
  const tokens = emptyTokens()
  const rawTokens = raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {}
  for (const key of Object.keys(tokens)) tokens[key] = finiteCount(rawTokens[key])
  const record = {
    turn,
    requests: finiteCount(raw.requests),
    priced: finiteCount(raw.priced),
    unpriced: finiteCount(raw.unpriced),
    amount: finiteCount(raw.amount),
    tokens,
  }
  if (record.requests === 0) return undefined
  if (raw.rates && typeof raw.rates === 'object') {
    const rates = {}
    for (const key of ['hit', 'miss', 'output']) {
      const value = raw.rates[key]
      if (value === null || (typeof value === 'number' && Number.isFinite(value))) rates[key] = value
    }
    if (Object.keys(rates).length > 0) record.rates = rates
  }
  if (raw.rate === 'peak' || raw.rate === 'offPeak' || raw.rate === 'mixed') record.rate = raw.rate
  return record
}

/** Resolve the DSH state file; mirrors dsh-home-paths without importing it. */
function autoReviewStateFile() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const home = configured.length > 0 ? configured : join(homedir(), '.dsh')
  return join(home, 'state', 'dsh-deepseek-usage', 'auto-review.json')
}

/** Read and sanitize the persisted auto-review ledger. */
function loadAutoReviewLedger(file) {
  const ledger = { version: AUTO_REVIEW_STATE_VERSION, sessions: {} }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return ledger
  }
  if (!parsed || parsed.version !== AUTO_REVIEW_STATE_VERSION || !parsed.sessions || typeof parsed.sessions !== 'object') {
    return ledger
  }
  for (const [sessionId, sessionValue] of Object.entries(parsed.sessions)) {
    if (!sessionValue || typeof sessionValue !== 'object' || !sessionValue.turns || typeof sessionValue.turns !== 'object') continue
    const turns = {}
    for (const [key, raw] of Object.entries(sessionValue.turns)) {
      const turn = Number(key)
      if (!Number.isSafeInteger(turn)) continue
      const record = sanitizeAutoReview(raw, turn)
      if (record) turns[String(turn)] = record
    }
    if (Object.keys(turns).length > 0) {
      ledger.sessions[sessionId] = {
        updatedAt: finiteCount(sessionValue.updatedAt),
        turns,
      }
    }
  }
  return ledger
}

/** Bound the ledger so a long-lived installation never grows without limit. */
function pruneAutoReviewLedger(ledger) {
  const sessions = Object.entries(ledger.sessions)
  sessions.sort((a, b) => finiteCount(b[1].updatedAt) - finiteCount(a[1].updatedAt))
  for (const [sessionId, sessionValue] of sessions.slice(AUTO_REVIEW_MAX_SESSIONS)) {
    delete ledger.sessions[sessionId]
  }
  for (const sessionValue of Object.values(ledger.sessions)) {
    const keys = Object.keys(sessionValue.turns)
    if (keys.length <= AUTO_REVIEW_MAX_TURNS) continue
    const keep = keys.sort((a, b) => Number(b) - Number(a)).slice(0, AUTO_REVIEW_MAX_TURNS)
    const kept = {}
    for (const key of keep) kept[key] = sessionValue.turns[key]
    sessionValue.turns = kept
  }
}

/**
 * Price one Turn's token buckets, in CNY.
 *
 * `write` is charged at the cache-miss rate: DeepSeek bills a cache write as
 * ordinary input, which is the conservative reading of its published table. The
 * official Chinese table lists exactly three buckets — 缓存命中输入,
 * 缓存未命中输入, 输出 — and nothing else, so no conversion or exchange rate
 * participates in this computation.
 *
 * @param usage - `{ miss, hit, write, output }`, every member a token count.
 * @returns `{ amount, rate, rates }`, or undefined without a usable model row.
 */
function priceUsage(usage, model, time, config, modelId) {
  const row = config.models[model] ?? config.models[config.defaultModel]
  if (!row) return undefined
  const rate = isPeakHour(time) ? 'peak' : 'offPeak'
  const price = (bucket) => {
    const entry = row[bucket]
    if (!entry) return 0
    const value = entry[rate]
    return typeof value === 'number' ? value : 0
  }
  const bucketed = (bucket, count) => (count / 1e6) * price(bucket)
  const amount = bucketed('miss', usage.miss) + bucketed('hit', usage.hit + usage.write) + bucketed('output', usage.output)
  const digits = amount >= 1 ? config.money.digitsLarge : config.money.digitsSmall
  return {
    amount: round(amount, digits + 2),
    rate,
    model: modelId,
    rates: { hit: price('hit'), miss: price('miss'), output: price('output') },
  }
}

/** Round to a fixed number of decimals. */
function round(value, digits) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * Fold one Session's durable log into a per-Turn cost table.
 *
 * The fold mirrors `deriveTurnTokenUsage` from `@deepseek-ai/dsh-token-meter`:
 * a Turn is priced only when its complete lifecycle is present, so an open or
 * malformed Turn reports no cost rather than a guessed one. It is reimplemented
 * here because the published fold returns a whole-Turn aggregate without the
 * per-attempt route needed to price mixed-model Sessions.
 *
 * @param events - the Session's events in log order.
 * @param config - resolved plugin config.
 * @returns Turns keyed by Turn number, ascending.
 */
export function computeTurnCosts(events, config) {
  const open = new Map()
  const done = new Map()
  let turn = null
  let model = config.defaultModel
  let step = null

  const closeAttempt = (sample) => {
    if (turn === null) return
    const entry = open.get(turn) ?? {
      turn,
      model,
      cacheMiss: 0,
      cacheHit: 0,
      cacheWrite: 0,
      output: 0,
      reasoning: 0,
      steps: 0,
      searchTimes: [],
      startTime: null,
    }
    if (sample) {
      entry.cacheMiss += sample.cacheMiss
      entry.cacheHit += sample.cacheHit
      entry.cacheWrite += sample.cacheWrite
      entry.output += sample.output
      entry.reasoning += sample.reasoning
    }
    entry.model = model
    open.set(turn, entry)
  }

  for (const event of events) {
    const data = event.data
    switch (event.type) {
      case 'request/header': {
        const config_ = data?.header?.config
        if (config_ && typeof config_.model === 'string' && config_.model.length > 0) model = config_.model
        break
      }
      case 'turn/start': {
        turn = data.turn
        step = null
        if (!open.has(turn)) {
          open.set(turn, {
            turn,
            model,
            cacheMiss: 0,
            cacheHit: 0,
            cacheWrite: 0,
            output: 0,
            reasoning: 0,
            steps: 0,
            searchTimes: [],
            startTime: event.time ?? null,
          })
        }
        break
      }
      case 'step/start': {
        if (data.turn !== turn) break
        const entry = open.get(turn) ?? { turn, model, cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0, steps: 0, searchTimes: [], startTime: event.time ?? null }
        entry.steps += 1
        open.set(turn, entry)
        step = data.step
        break
      }
      /**
       * One Web search dispatched to DeepSeek.
       *
       * The provider sends a Messages request carrying the native `web_search`
       * server tool and records it as this event, so an event is exactly one
       * Search API request. It arrives while its Turn is open, which is what
       * attributes it — the event itself carries no turn number. Its time is
       * kept because only the official per-request window (2026-11-01 00:00 to
       * 2026-11-18 12:00 Beijing) charged such a request; outside it the
       * request is free or covered by the token usage it produced.
       */
      case 'web/deepseek-search-llm-request': {
        if (turn === null) break
        const entry = open.get(turn)
        if (entry) entry.searchTimes.push(typeof event.time === 'number' ? event.time : null)
        break
      }
      case 'assistant/message': {
        if (turn === null || data.turn !== turn) break
        const entry = open.get(turn)
        if (entry) entry.endTime = event.time ?? null
        closeAttempt(normalizeUsage(data.usage))
        step = null
        break
      }
      case 'turn/end': {
        if (turn === null || data.turn !== turn) break
        const entry = open.get(turn)
        if (entry) {
          entry.endTime = event.time ?? entry.endTime ?? null
          done.set(turn, entry)
        }
        open.delete(turn)
        turn = null
        step = null
        break
      }
      default:
        break
    }
    void step
  }

  const turns = {}
  for (const [key, entry] of [...done.entries()].sort((a, b) => a[0] - b[0])) {
    const buckets = {
      miss: entry.cacheMiss,
      hit: entry.cacheHit,
      write: entry.cacheWrite,
      output: entry.output,
      reasoning: entry.reasoning,
    }
    const priced = priceUsage(buckets, entry.model, entry.endTime ?? entry.startTime ?? Date.now(), config, entry.model)
    if (!priced) continue
    /**
     * Search is billed per request on top of the token amount only inside the
     * official per-request window; after 2026-11-18 12:00 Beijing the returned
     * context is billed as tokens, already in `priced`. `amount` stays the
     * Turn's full cost so every existing reader keeps showing the truth; the
     * components are published beside it so the breakdown can name them.
     */
    const searchTimes = entry.searchTimes ?? []
    const fallbackTime = entry.endTime ?? entry.startTime ?? Date.now()
    const searchRequests = searchTimes.length
    const searchPricing = normalizeSearch(config.search)
    const perRequest = searchPricing.perRequest
    let billableRequests = 0
    for (const at of searchTimes) {
      const time = typeof at === 'number' && Number.isFinite(at) ? at : fallbackTime
      if (time >= SEARCH_PER_REQUEST_WINDOW.start && time < SEARCH_PER_REQUEST_WINDOW.end) billableRequests += 1
    }
    const searchAmount = round(billableRequests * perRequest, 6)
    /**
     * The task-scheduling model (the main conversation model) pays for its
     * token buckets and any per-request search fees. Auto-review is an
     * auxiliary cost added later when its ledger is merged in, so the main
     * subtotal is published explicitly instead of being derived by readers.
     */
    const schedulerAmount = round(priced.amount + searchAmount, 6)
    turns[String(key)] = {
      turn: key,
      model: entry.model,
      amount: schedulerAmount,
      schedulerAmount,
      tokenAmount: priced.amount,
      search: {
        requests: searchRequests,
        billable: billableRequests,
        amount: searchAmount,
        perRequest,
        perThousand: searchPricing.perThousand,
      },
      rate: priced.rate,
      steps: entry.steps,
      tokens: {
        input: buckets.miss + buckets.hit + buckets.write,
        uncachedInput: buckets.miss,
        cacheHit: buckets.hit,
        cacheWrite: buckets.write,
        output: buckets.output,
        reasoning: buckets.reasoning,
        total: buckets.miss + buckets.hit + buckets.write + buckets.output,
      },
      rates: priced.rates,
    }
  }
  return turns
}

/**
 * Install the host half.
 * @param ctx - the owning cordis context.
 * @param rawConfig - the loader row's config.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  /** Cost tables by Session id, plus the mark that a Session may have moved. */
  const sessions = new Map()
  /** Last diagnostic per Session id, exposed only through the debug query. */
  const diagnostics = new Map()
  let balanceCache = { at: 0, value: null }
  /**
   * Auto-review usage is not part of the durable session log: those calls hop
   * straight from the auto-review plugin into `llm/stream`. Keep an aggregate
   * per Session/Turn in `$DSH_HOME/state` so a restart, a resumed Session, or
   * an audit of today's conversation still has the numbers.
   */
  const autoReviewFile = autoReviewStateFile()
  const autoReviewLedger = loadAutoReviewLedger(autoReviewFile)
  pruneAutoReviewLedger(autoReviewLedger)
  /** Open Turn number per Session, mirrored from live `session/event`. */
  const openTurns = new Map()

  /** Resolve the API key: plugin config env var first, then the harness store. */
  async function resolveApiKey() {
    const fromEnv = process.env[config.apiKeyEnv]
    if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
    const credentials = ctx.get('credentials')
    if (!credentials) return null
    try {
      const resolved = await credentials.resolve(config.apiKeyEnv)
      return resolved && typeof resolved.value === 'string' && resolved.value.length > 0 ? resolved.value : null
    } catch {
      return null
    }
  }

  /** Read the account balance, honoring the configured cache window. */
  async function readBalance(force) {
    const now = Date.now()
    if (!force && balanceCache.value && now - balanceCache.at < config.balanceTtlMs) return balanceCache.value
    const apiKey = await resolveApiKey()
    if (!apiKey) {
      balanceCache = { at: now, value: { ok: false, error: `no credential: set ${config.apiKeyEnv}` } }
      return balanceCache.value
    }
    try {
      const response = await fetch(`${config.baseURL.replace(/\/$/, '')}/user/balance`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      })
      if (!response.ok) {
        balanceCache = { at: now, value: { ok: false, error: `HTTP ${response.status}` } }
        return balanceCache.value
      }
      const body = await response.json()
      const infos = Array.isArray(body?.balance_infos) ? body.balance_infos : []
      const picked = infos.find((info) => info?.currency === config.currency) ?? infos[0]
      balanceCache = {
        at: now,
        value: {
          ok: true,
          isAvailable: body?.is_available !== false,
          currency: picked?.currency ?? config.currency,
          totalBalance: Number(picked?.total_balance ?? 0),
          toppedUpBalance: Number(picked?.topped_up_balance ?? 0),
          grantedBalance: Number(picked?.granted_balance ?? 0),
          at: now,
        },
      }
    } catch (error) {
      balanceCache = { at: now, value: { ok: false, error: error instanceof Error ? error.message : String(error) } }
    }
    return balanceCache.value
  }

  const agents = ctx.get('agents')
  const sessionStore = ctx.get('sessions')

  /** Find one live Session, preferring the agent registry that owns it. */
  function findSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    const agent = agents?.get(sessionId)
    if (agent?.session) return agent.session
    const direct = sessionStore?.get(sessionId)
    if (direct) return direct
    // The two registries can disagree on the exact id spelling (a `SessionTarget`
    // may arrive branded or aliased); a list scan is the safe fallback.
    const listed = sessionStore?.list?.() ?? []
    return listed.find((session) => session.id === sessionId || String(session.id) === sessionId)
  }

  /**
   * Resolve the Turn an auto-review call belongs to.
   *
   * Live `session/event` keeps `openTurns` current. If the plugin was loaded
   * after the Turn had already started, replay the Session log to find the last
   * unmatched `turn/start` instead of losing the first review of that Turn.
   */
  function resolveOpenTurn(sessionId) {
    const known = openTurns.get(sessionId)
    if (known !== undefined) return known
    const session = findSession(sessionId)
    let events
    try {
      events = session?.snapshotEvents?.()
    } catch {
      return undefined
    }
    if (!Array.isArray(events)) return undefined
    let turn
    for (const event of events) {
      if (event?.type === 'turn/start' && typeof event.data?.turn === 'number') turn = event.data.turn
      else if (event?.type === 'turn/end' && event.data?.turn === turn) turn = undefined
    }
    if (turn !== undefined) openTurns.set(sessionId, turn)
    return turn
  }

  /** Write the auto-review ledger atomically; failure never breaks an LLM call. */
  function persistAutoReviewLedger() {
    try {
      pruneAutoReviewLedger(autoReviewLedger)
      mkdirSync(dirname(autoReviewFile), { recursive: true })
      const temporary = `${autoReviewFile}.${process.pid}.tmp`
      writeFileSync(temporary, JSON.stringify(autoReviewLedger), 'utf8')
      renameSync(temporary, autoReviewFile)
    } catch (error) {
      diagnostics.set('__autoReview__', {
        reason: `ledger write failed: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  /**
   * Price and persist one auto-review call that produced usage.
   *
   * Only DeepSeek routes (or a model explicitly present in `config.models`) are
   * priced. A local auxiliary model still contributes its real token counts,
   * with `unpriced` incremented, so the panel never invents a CNY amount for
   * tokens that were not billed by DeepSeek.
   */
  function recordAutoReview(options, usage, at) {
    const sessionId = typeof options?.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : undefined
    if (!sessionId) {
      diagnostics.set('__autoReview__', { reason: 'auto-review call carried no sessionId' })
      return
    }
    const sample = normalizeUsage(usage)
    if (!sample) return
    const turn = resolveOpenTurn(sessionId)
    if (turn === undefined) {
      diagnostics.set('__autoReview__', { reason: 'no open Turn for auto-review usage', sessionId })
      return
    }
    const provider = typeof options.provider === 'string' ? options.provider : ''
    const model =
      typeof options.model === 'string' && options.model.length > 0 ? options.model : config.defaultModel
    const knownModel = Object.prototype.hasOwnProperty.call(config.models, model)
    let priced
    if (knownModel || provider.startsWith('deepseek')) {
      priced = priceUsage(
        { miss: sample.cacheMiss, hit: sample.cacheHit, write: sample.cacheWrite, output: sample.output },
        model,
        at,
        config,
        model,
      )
      if (priced && !(typeof priced.amount === 'number' && Number.isFinite(priced.amount))) priced = undefined
    }
    const sessionEntry = autoReviewLedger.sessions[sessionId] ?? { updatedAt: at, turns: {} }
    const key = String(turn)
    sessionEntry.turns[key] = addAutoReviewSample(sessionEntry.turns[key], sample, priced, turn, at)
    sessionEntry.updatedAt = at
    autoReviewLedger.sessions[sessionId] = sessionEntry
    persistAutoReviewLedger()
    const cached = sessions.get(sessionId)
    if (cached) cached.dirty = true
  }

  /**
   * Observe auxiliary LLM streams that belong to automatic authorization review.
   * Every other waterfall listener contract still holds: without a match this
   * wrapper returns `next()` untouched. The usage chunk is passed through
   * unchanged and only read on the side.
   */
  ctx.on('llm/stream', (options, next) => {
    if (!options || options.purpose !== AUTO_REVIEW_PURPOSE) return next()
    if (typeof options.sessionId !== 'string' || options.sessionId.length === 0) return next()
    const at = Date.now()
    return (async function* observeAutoReview() {
      let usage
      try {
        for await (const chunk of next()) {
          if (chunk?.usage && typeof chunk.usage === 'object') usage = chunk.usage
          yield chunk
        }
      } finally {
        if (usage) {
          try {
            recordAutoReview(options, usage, at)
          } catch (error) {
            diagnostics.set('__autoReview__', {
              reason: `capture failed: ${error instanceof Error ? error.message : String(error)}`,
            })
          }
        }
      }
    })()
  })

  /**
   * Cost table for one Session.
   * @param force - ignore the TTL cache and refold the durable log.
   */
  function readTurns(sessionId, force) {
    const entry = sessions.get(sessionId) ?? { cache: null, at: 0 }
    const fresh = entry.cache && !entry.dirty && Date.now() - entry.at < TURN_CACHE_TTL_MS
    if (!force && fresh) return entry.cache
    const session = findSession(sessionId)
    if (!session) {
      diagnostics.set(sessionId, { reason: 'session not found', agents: Boolean(agents), store: Boolean(sessionStore) })
      return entry.cache ?? {}
    }
    let events
    try {
      events = session.snapshotEvents()
    } catch (error) {
      diagnostics.set(sessionId, { reason: `snapshotEvents failed: ${error instanceof Error ? error.message : String(error)}` })
      return entry.cache ?? {}
    }
    const turns = computeTurnCosts(events, config)
    const recorded = autoReviewLedger.sessions[sessionId]?.turns
    for (const [key, turn] of Object.entries(turns)) {
      const schedulerAmount =
        typeof turn.schedulerAmount === 'number' && Number.isFinite(turn.schedulerAmount)
          ? turn.schedulerAmount
          : turn.amount
      turn.schedulerAmount = schedulerAmount
      const autoReview = recorded?.[key]
      if (autoReview && autoReview.requests > 0) {
        turn.autoReview = autoReview
        turn.amount = round(schedulerAmount + finiteCount(autoReview.amount), 6)
      } else {
        /**
         * Publish an explicit zero record for a Turn with no captured review
         * so the panel can always list the two costs separately. Older hosts
         * omit the field, which the client renders as an unknown dash rather
         * than pretending the historical review cost was zero.
         */
        turn.autoReview = {
          turn: turn.turn,
          requests: 0,
          priced: 0,
          unpriced: 0,
          amount: 0,
          tokens: emptyTokens(),
          updatedAt: 0,
        }
      }
    }
    diagnostics.set(sessionId, { reason: 'ok', events: events.length, turns: Object.keys(turns).length })
    const keys = Object.keys(turns).map(Number).sort((a, b) => b - a)
    const bounded = {}
    for (const key of keys.slice(0, config.maxTurns)) bounded[String(key)] = turns[String(key)]
    sessions.set(sessionId, { cache: bounded, at: Date.now(), dirty: false })
    return bounded
  }

  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (typeof id !== 'string') return
    if (event?.type === 'turn/start' && typeof event.data?.turn === 'number') {
      openTurns.set(id, event.data.turn)
    } else if (event?.type === 'turn/end') {
      if (event.data?.turn === undefined || event.data.turn === openTurns.get(id)) openTurns.delete(id)
    }
    if (event?.type !== 'turn/end' && event?.type !== 'assistant/message') return
    const entry = sessions.get(id) ?? { cache: null, at: 0 }
    entry.dirty = true
    sessions.set(id, entry)
  })

  ctx.effect(
    () => () => {
      sessions.clear()
      openTurns.clear()
    },
    'deepseek-usage: session cost cache',
  )

  /** Answer one same-origin JSON request from the browser half. */
  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const send = (status, payload) => {
      const body = JSON.stringify(payload)
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(body)
    }
    if (url.pathname === `${ROUTE_PREFIX}/summary`) {
      const sessionId = url.searchParams.get('sessionId')
      const force = url.searchParams.get('refresh') === '1'
      const balance = await readBalance(force)
      const turns = sessionId ? readTurns(sessionId, force) : {}
      send(200, {
        ok: true,
        currency: config.currency,
        symbol: MONEY[config.currency] ?? '',
        // Every amount this route serves is already in `currency`; no exchange
        // rate is involved, so none is published.
        showBalance: true,
        balance,
        sessionId: sessionId ?? null,
        turns,
        serverTime: Date.now(),
        // `?debug=1` reports why a Session produced no priced Turns; it names
        // only the requested Session and never leaks a credential.
        debug:
          url.searchParams.get('debug') === '1'
            ? {
                agentsService: Boolean(agents),
                sessionsService: Boolean(sessionStore),
                diagnostics: sessionId ? (diagnostics.get(sessionId) ?? null) : null,
                autoReview: diagnostics.get('__autoReview__') ?? null,
              }
            : undefined,
      })
      return
    }
    send(404, { ok: false, error: 'not found' })
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        // DSH 0.4 runs its own Host/Origin/browser-authentication admission
        // before calling the handler and passes the admitted Peer as the third
        // argument. A missing peer means the route was invoked without that
        // admission path, so fail closed instead of serving account data.
        auth: 'required',
        handler: (req, res, peer) => {
          if (!peer || typeof peer !== 'object') {
            res.statusCode = 503
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.setHeader('Cache-Control', 'no-store')
            res.end(JSON.stringify({ ok: false, error: 'route admission unavailable' }))
            return
          }
          return Promise.resolve(handle(req, res)).catch((error) => {
            if (!res.headersSent) res.statusCode = 500
            res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
          })
        },
      }),
    'deepseek-usage: summary route',
  )
}

export default { name, inject, apply }

/** Exported for the offline pricing check only. */
export { priceUsage, round }
