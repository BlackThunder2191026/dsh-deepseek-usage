#!/usr/bin/env node
/**
 * Auto-review accounting checks.
 *
 * DSH's automatic authorization review sends its own auxiliary LLM requests
 * through `llm/stream` with `{ purpose: 'auto-review', sessionId }`. Those
 * calls are not durable session events, so this suite proves the plugin:
 *
 *   1. observes those calls without changing the streamed chunks;
 *   2. prices DeepSeek-reviewed usage in CNY, including mixed peak/off-peak;
 *   3. counts tokens but does not invent a price for a non-DeepSeek model;
 *   4. aggregates by Session/Turn, persists under `$DSH_HOME/state`, reloads
 *      after a simulated restart, and adds the amount to the Turn total.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const PEAK_AT = Date.parse('2026-12-28T02:00:00Z') // Monday 10:00 Beijing, peak
const OFF_PEAK_AT = Date.parse('2026-12-28T05:00:00Z') // Monday 13:00 Beijing, off-peak
const SESSION = 'session-auto-review-stub'
const MAIN_EVENTS = [
  { type: 'turn/start', time: PEAK_AT, data: { turn: 1 } },
  { type: 'request/header', time: PEAK_AT, data: { header: { config: { model: 'deepseek-flash' } } } },
  { type: 'step/start', time: PEAK_AT, data: { turn: 1, step: 1 } },
  {
    type: 'assistant/message',
    time: PEAK_AT,
    data: { turn: 1, usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 } },
  },
  { type: 'turn/end', time: PEAK_AT, data: { turn: 1 } },
  { type: 'turn/start', time: OFF_PEAK_AT, data: { turn: 2 } },
  { type: 'request/header', time: OFF_PEAK_AT, data: { header: { config: { model: 'deepseek-flash' } } } },
  { type: 'step/start', time: OFF_PEAK_AT, data: { turn: 2, step: 1 } },
  {
    type: 'assistant/message',
    time: OFF_PEAK_AT,
    data: { turn: 2, usage: { inputTokens: 0, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 } },
  },
  { type: 'turn/end', time: OFF_PEAK_AT, data: { turn: 2 } },
]

function makeContext(sessionId, events) {
  const handlers = {}
  const routes = []
  const session = { id: sessionId, snapshotEvents: () => events }
  const sessionStore = {
    get(id) {
      return id === sessionId ? session : undefined
    },
    list() {
      return [session]
    },
  }
  const ctx = {
    effect(fn) {
      fn()
    },
    on(event, handler) {
      handlers[event] = handler
      return () => {}
    },
    get(service) {
      return service === 'sessions' ? sessionStore : undefined
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }
  return { ctx, handlers, routes }
}

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

async function runStream(handler, options, chunks, now) {
  const realNow = Date.now
  Date.now = () => now
  try {
    const stream = handler(options, () =>
      (async function* source() {
        for (const chunk of chunks) yield chunk
      })(),
    )
    return await collect(stream)
  } finally {
    Date.now = realNow
  }
}

const tempHome = mkdtempSync(join(tmpdir(), 'dsu-auto-review-'))
const previousHome = process.env.DSH_HOME
const previousKey = process.env.DEEPSEEK_API_KEY
const realFetch = globalThis.fetch
process.env.DSH_HOME = tempHome
process.env.DEEPSEEK_API_KEY = 'auto-review-test-key'

try {
  const first = makeContext(SESSION, MAIN_EVENTS)
  apply(first.ctx, {})
  assert.equal(first.routes[0].auth, 'required')
  const onStream = first.handlers['llm/stream']
  const onSessionEvent = first.handlers['session/event']
  assert.equal(typeof onStream, 'function', 'llm/stream waterfall listener must be registered')
  assert.equal(typeof onSessionEvent, 'function', 'session/event listener must be registered')

  // Live event marks the open Turn for attribution.
  onSessionEvent({ id: SESSION }, { type: 'turn/start', data: { turn: 1 } })

  // 1) DeepSeek auto-review at peak: miss 0.5M*2 + hit 1M*0.04 + output 0.2M*8 = 2.64 CNY.
  const peakChunks = [
    { type: 'text', text: 'reviewing' },
    {
      type: 'usage',
      usage: { inputTokens: 500_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0, outputTokens: 200_000, reasoningTokens: 0 },
    },
    { type: 'finish', reason: 'stop' },
  ]
  const passed = await runStream(
    onStream,
    { purpose: 'auto-review', sessionId: SESSION, provider: 'deepseek-official', model: 'deepseek-flash' },
    peakChunks,
    PEAK_AT,
  )
  assert.deepEqual(passed, peakChunks, 'auto-review stream chunks must be passed through unchanged')

  // 2) A local auxiliary model consumes tokens but is not billed by DeepSeek.
  const localChunks = [
    {
      type: 'usage',
      usage: { inputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50_000, reasoningTokens: 0 },
    },
    { type: 'finish', reason: 'stop' },
  ]
  await runStream(
    onStream,
    { purpose: 'auto-review', sessionId: SESSION, provider: 'qwen-local', model: '/models/qwen3-local.gguf' },
    localChunks,
    PEAK_AT,
  )

  // 3) Another DeepSeek review at off-peak: hit 0.1M*0.02 = 0.002 CNY.
  //    Its unit rates disagree with the first review, so every bucket becomes 多档.
  const offPeakChunks = [
    {
      type: 'usage',
      usage: { inputTokens: 0, cacheReadTokens: 100_000, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    },
    { type: 'finish', reason: 'stop' },
  ]
  await runStream(
    onStream,
    { purpose: 'auto-review', sessionId: SESSION, provider: 'deepseek-official', model: 'deepseek-flash' },
    offPeakChunks,
    OFF_PEAK_AT,
  )

  // Waterfall semantics: non-auto purposes and calls without sessionId return next() untouched.
  const otherChunks = [{ type: 'text', text: 'title' }, { type: 'finish', reason: 'stop' }]
  const title = await collect(
    onStream({ purpose: 'session-title', sessionId: SESSION, provider: 'deepseek-official', model: 'deepseek-flash' }, () =>
      (async function* source() {
        for (const chunk of otherChunks) yield chunk
      })(),
    ),
  )
  assert.deepEqual(title, otherChunks)
  const orphan = await collect(
    onStream({ purpose: 'auto-review', provider: 'deepseek-official', model: 'deepseek-flash' }, () =>
      (async function* source() {
        for (const chunk of otherChunks) yield chunk
      })(),
    ),
  )
  assert.deepEqual(orphan, otherChunks)

  // Persisted ledger under $DSH_HOME/state.
  const stateFile = join(tempHome, 'state', 'dsh-deepseek-usage', 'auto-review.json')
  assert.equal(existsSync(stateFile), true, 'auto-review ledger must be written under $DSH_HOME/state')
  const persisted = JSON.parse(readFileSync(stateFile, 'utf8'))
  const record = persisted.sessions?.[SESSION]?.turns?.['1']
  assert.ok(record, 'ledger must contain the reviewed Session/Turn')
  assert.equal(record.requests, 3)
  assert.equal(record.priced, 2)
  assert.equal(record.unpriced, 1)
  assert.equal(record.amount, 2.642)
  assert.equal(record.rate, 'mixed')
  assert.deepEqual(record.rates, { hit: null, miss: null, output: null })
  assert.deepEqual(record.tokens, {
    input: 1_700_000,
    uncachedInput: 600_000,
    cacheHit: 1_100_000,
    cacheWrite: 0,
    output: 250_000,
    reasoning: 0,
    total: 1_950_000,
  })

  // Simulated restart: a fresh plugin instance reads the ledger and merges it
  // into the Turn summary, adding auto-review cost to the Turn amount.
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '9.00', topped_up_balance: '9.00', granted_balance: '0' }] }
    },
  })
  const second = makeContext(SESSION, MAIN_EVENTS)
  apply(second.ctx, {})
  const res = {
    statusCode: 200,
    headersSent: false,
    headers: {},
    body: '',
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = value
    },
    end(body) {
      this.headersSent = true
      this.body = String(body ?? '')
    },
  }
  await second.routes[0].handler(
    { url: `/deepseek-usage/summary?sessionId=${SESSION}`, headers: {} },
    res,
    { principal: { kind: 'owner' } },
  )
  assert.equal(res.statusCode, 200)
  const summary = JSON.parse(res.body)
  const turn = summary.turns['1']
  assert.ok(turn, 'main Turn must still be priced')
  assert.equal(turn.tokenAmount, 10, 'main Turn: miss 1M*2 + output 1M*8 = 10 CNY')
  assert.equal(turn.schedulerAmount, 10, 'task-scheduling model subtotal excludes auto-review')
  assert.equal(turn.autoReview.requests, 3)
  assert.equal(turn.autoReview.priced, 2)
  assert.equal(turn.autoReview.unpriced, 1)
  assert.equal(turn.autoReview.amount, 2.642)
  assert.equal(turn.autoReview.rate, 'mixed')
  assert.deepEqual(turn.autoReview.rates, { hit: null, miss: null, output: null })
  assert.equal(turn.autoReview.tokens.total, 1_950_000)
  assert.equal(turn.autoReview.tokens.reasoning, 0)
  assert.equal(turn.amount, 12.642, 'Turn amount must include main tokens plus auto-review cost')
  assert.equal(turn.amount, turn.schedulerAmount + turn.autoReview.amount, 'capsule amount must equal scheduler + auto-review')

  const plainTurn = summary.turns['2']
  assert.ok(plainTurn, 'second Turn without review requests must still be priced')
  assert.equal(plainTurn.schedulerAmount, 4, 'off-peak output 1M*4 = 4 CNY')
  assert.equal(plainTurn.autoReview.requests, 0, 'no review calls must publish an explicit zero auto-review record')
  assert.equal(plainTurn.autoReview.amount, 0)
  assert.equal(plainTurn.autoReview.tokens.total, 0)
  assert.equal(plainTurn.amount, 4, 'a Turn without reviews keeps amount equal to its scheduler subtotal')

  console.log('auto-review observer     : stream passed through untouched')
  console.log('DeepSeek pricing         : OK (2.64 peak + 0.002 off-peak = 2.642 CNY)')
  console.log('non-DeepSeek model       : OK (tokens counted, marked 未计价)')
  console.log('persistence + reload     : OK (state/dsh-deepseek-usage/auto-review.json)')
  console.log('Turn amount merge        : OK (10 + 2.642 = 12.642 CNY)')
  console.log('cost split               : OK (schedulerAmount + autoReview.amount = amount; zero-review Turn is explicit)')
  console.log('auto-review accounting OK')
} finally {
  globalThis.fetch = realFetch
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY
  else process.env.DEEPSEEK_API_KEY = previousKey
  rmSync(tempHome, { recursive: true, force: true })
}
