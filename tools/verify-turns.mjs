/**
 * Offline verifier for the host half's per-Turn fold.
 *
 * Decompresses one real `.jsonl.zstd` Session log, rebuilds the same event
 * array the live Session exposes, and prints the cost table the plugin's HTTP
 * route would serve — so the fold can be checked against production data
 * without restarting the harness.
 *
 * Usage: node tools/verify-turns.mjs <session-log.jsonl.zstd> [turnLimit]
 */

import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { computeTurnCosts } from '../lib/index.js'

const file = process.argv[2]
const limit = Number(process.argv[3] ?? 10)
if (!file) {
  console.error('usage: node tools/verify-turns.mjs <session-log.jsonl.zstd> [turnLimit]')
  process.exit(2)
}

const config = {
  currency: 'CNY',
  defaultModel: 'deepseek-flash',
  // CNY per million tokens, from the official Chinese pricing page.
  models: {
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
  },
  money: { digitsLarge: 2, digitsSmall: 4 },
  // 5 CNY per 1,000 Search/Fetch requests = 0.005 CNY per call, billed only
  // inside the official window: 2026-11-01 00:00 to 2026-11-18 12:00 Beijing.
  search: { perRequest: 0.005 },
}

/**
 * Split a concatenated-frame zstd frame stream.
 *
 * The JSONL persistence plugin appends one zstd frame per flushed batch, so a
 * log file is a frame stream rather than one frame. Frames are located by the
 * zstd magic number; a frame boundary inside compressed payload bytes would be
 * a false positive, which decoding rejects, so detection is verified by decode.
 *
 * @param buffer - the whole file.
 * @returns decoded text of every frame, in file order.
 */
function decodeFrames(buffer) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const offsets = []
  let cursor = 0
  while ((cursor = buffer.indexOf(magic, cursor)) !== -1) {
    offsets.push(cursor)
    cursor += 4
  }
  const parts = []
  for (const [index, offset] of offsets.entries()) {
    const end = offsets[index + 1] ?? buffer.length
    try {
      parts.push(zstdDecompressSync(buffer.subarray(offset, end)).toString('utf8'))
    } catch {
      // Not a real frame boundary; its bytes belong to the previous frame.
    }
  }
  return parts.join('')
}

const raw = decodeFrames(readFileSync(file))
const events = []
const counts = new Map()
for (const line of raw.split('\n')) {
  const text = line.trim()
  if (text.length === 0) continue
  let value
  try {
    value = JSON.parse(text)
  } catch {
    continue
  }
  // Storage frames may wrap the event; unwrap the common shapes.
  const event = value?.event ?? value
  if (typeof event?.type !== 'string') continue
  events.push(event)
  counts.set(event.type, (counts.get(event.type) ?? 0) + 1)
}

console.log(`events: ${events.length}`)
const interesting = [...counts.entries()]
  .filter(([type]) => /turn|step|assistant|request\/header/.test(type))
  .sort()
for (const [type, count] of interesting) console.log(`  ${type}: ${count}`)

const headerEvents = events.filter((event) => event.type === 'request/header')
const models = new Set()
for (const event of headerEvents) {
  const model = event.data?.header?.config?.model
  if (typeof model === 'string') models.add(model)
}
console.log(`models seen in request headers: ${[...models].join(', ') || '(none)'}`)

const usageSamples = events.filter((event) => event.type === 'assistant/message' && event.data?.usage)
console.log(`assistant/message with usage: ${usageSamples.length}`)
if (usageSamples.length > 0) {
  console.log(`  sample usage: ${JSON.stringify(usageSamples[usageSamples.length - 1].data.usage)}`)
}

const turns = computeTurnCosts(events, config)
const keys = Object.keys(turns).map(Number).sort((a, b) => a - b)
console.log(`\npriced turns: ${keys.length}`)

// Every priced Turn must carry a finite CNY amount and a full rate triple. A
// field-name mismatch between the fold and the pricing function turns the
// arithmetic into NaN, which serializes to null — exactly the regression this
// assertion exists to catch.
for (const key of keys) {
  const entry = turns[String(key)]
  if (!Number.isFinite(entry.amount)) throw new Error(`turn ${key} has a non-finite amount: ${entry.amount}`)
  if (entry.amount < 0) throw new Error(`turn ${key} has a negative amount: ${entry.amount}`)
  for (const bucket of ['hit', 'miss', 'output']) {
    if (!Number.isFinite(entry.rates?.[bucket])) throw new Error(`turn ${key} is missing rate ${bucket}`)
  }
  if ('amountUsd' in entry) throw new Error(`turn ${key} still publishes amountUsd`)
  // The Turn total must be exactly its two published components; a fold that
  // counted search requests but forgot to add them, or the reverse, would still
  // produce a finite amount and slip past the checks above.
  if (!Number.isFinite(entry.tokenAmount)) throw new Error(`turn ${key} is missing tokenAmount`)
  if (!Number.isFinite(entry.search?.amount)) throw new Error(`turn ${key} is missing search.amount`)
  const sum = entry.tokenAmount + entry.search.amount
  if (!Number.isFinite(entry.schedulerAmount)) throw new Error(`turn ${key} is missing schedulerAmount`)
  if (Math.abs(sum - entry.schedulerAmount) > 1e-6) throw new Error(`turn ${key} schedulerAmount ${entry.schedulerAmount} != ${entry.tokenAmount} + ${entry.search.amount}`)
  if (Math.abs(sum - entry.amount) > 1e-6) throw new Error(`turn ${key} amount ${entry.amount} != ${entry.tokenAmount} + ${entry.search.amount}`)
}

let shown = 0
for (const key of keys.slice(-limit)) {
  const entry = turns[String(key)]
  shown += entry.amount
  console.log(
    `  turn ${String(entry.turn).padStart(3)}  ${entry.model.padEnd(18)} ${entry.rate.padEnd(8)} ` +
      `CNY ${entry.amount.toFixed(4).padStart(9)}  ` +
      `单价 miss=${entry.rates.miss} hit=${entry.rates.hit} out=${entry.rates.output}  ` +
      `in=${entry.tokens.uncachedInput} hit=${entry.tokens.cacheHit} out=${entry.tokens.output} ` +
      `search=${entry.search.requests}/${entry.search.billable} steps=${entry.steps}`,
  )
}
const allTotal = keys.reduce((sum, key) => sum + turns[String(key)].amount, 0)
console.log(`session total (all priced turns): CNY ${allTotal.toFixed(4)}`)
void shown

// Synthetic logs pin the per-request Search window: a request before
// 2026-11-01 00:00 Beijing was free for harness users, one inside the window
// cost 0.005 CNY per call, and from 2026-11-18 12:00 Beijing the tool call itself is
// free — its returned context is billed as tokens, which the token component
// (1M miss + 1M output at peak = 10 CNY) already covers.
{
  const at = (iso) => Date.parse(iso)
  const makeTurn = (turn, searchTimes) => [
    { type: 'request/header', data: { header: { config: { model: 'deepseek-flash' } } } },
    { type: 'turn/start', data: { turn }, time: at('2026-11-10T10:00:00+08:00') },
    ...searchTimes.map((time) => ({ type: 'web/deepseek-search-llm-request', data: {}, time: at(time) })),
    {
      type: 'assistant/message',
      data: {
        turn,
        usage: { inputTokens: 1000000, outputTokens: 1000000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      },
      time: at('2026-11-10T10:00:00+08:00'),
    },
    { type: 'turn/end', data: { turn }, time: at('2026-11-10T10:00:00+08:00') },
  ]
  const cases = [
    { label: 'before window', turn: 1, times: ['2026-10-31T23:59:59+08:00'], billable: 0, amount: 0 },
    { label: 'inside window', turn: 2, times: ['2026-11-18T11:59:59+08:00'], billable: 1, amount: 0.005 },
    { label: 'at cutoff', turn: 3, times: ['2026-11-18T12:00:00+08:00'], billable: 0, amount: 0 },
    {
      label: 'straddling cutoff',
      turn: 4,
      times: ['2026-11-18T11:00:00+08:00', '2026-11-18T13:00:00+08:00'],
      billable: 1,
      amount: 0.005,
    },
  ]
  for (const c of cases) {
    const priced = computeTurnCosts(makeTurn(c.turn, c.times), config)[String(c.turn)]
    if (!priced) throw new Error(`${c.label}: turn was not priced`)
    if (priced.search.requests !== c.times.length) throw new Error(`${c.label}: requests ${priced.search.requests} != ${c.times.length}`)
    if (priced.search.billable !== c.billable) throw new Error(`${c.label}: billable ${priced.search.billable} != ${c.billable}`)
    if (priced.search.perRequest !== 0.005) throw new Error(`${c.label}: perRequest ${priced.search.perRequest} != 0.005`)
    if (Math.abs(priced.search.perThousand - 5) > 1e-9) throw new Error(`${c.label}: perThousand ${priced.search.perThousand} != 5`)
    if (Math.abs(priced.search.amount - c.amount) > 1e-9) throw new Error(`${c.label}: search amount ${priced.search.amount} != ${c.amount}`)
    const expected = priced.tokenAmount + c.amount
    if (!Number.isFinite(priced.amount) || Math.abs(priced.amount - expected) > 1e-6) {
      throw new Error(`${c.label}: total ${priced.amount} != tokenAmount ${priced.tokenAmount} + ${c.amount}`)
    }
    if (!Number.isFinite(priced.schedulerAmount) || Math.abs(priced.schedulerAmount - expected) > 1e-6) {
      throw new Error(`${c.label}: schedulerAmount ${priced.schedulerAmount} != tokenAmount ${priced.tokenAmount} + ${c.amount}`)
    }
    console.log(`window ${c.label}: requests=${priced.search.requests} billable=${priced.search.billable} search=${priced.search.amount}`)
  }

  // Legacy configs that still spell the official number as 5 CNY / 1,000 are
  // folded to the same per-call 0.005 CNY and produce the same amount.
  const legacy = computeTurnCosts(makeTurn(5, ['2026-11-18T11:59:59+08:00']), { ...config, search: { perThousand: 5 } })['5']
  if (!legacy) throw new Error('legacy perThousand config: turn was not priced')
  if (legacy.search.perRequest !== 0.005 || legacy.search.perThousand !== 5 || Math.abs(legacy.search.amount - 0.005) > 1e-9) {
    throw new Error(`legacy perThousand config was not folded to per-call pricing: ${JSON.stringify(legacy.search)}`)
  }
  console.log('legacy perThousand=5 folded to perRequest=0.005: amount 0.005')
}
