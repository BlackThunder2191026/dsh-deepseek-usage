/**
 * Offline smoke test for the browser half.
 *
 * The client bundle is a plain `window.__ModuleLoader__.load({ id, factory })`
 * script, so it can be executed outside a browser: stub the loader and the
 * module table, then materialize the factory with a recording `require`. This
 * checks the wrapper, the CommonJS exports, and that `apply` registers exactly
 * the two Slots against a fake cordis context — the failure modes that would
 * otherwise only surface as a blank seat in the GUI.
 *
 * Usage: node tools/verify-client.mjs
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const bundle = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

/**
 * Flatten a rendered element tree into its text content.
 *
 * The stub renderer returns elements rather than DOM, so a function element is
 * invoked here the way React would invoke it; otherwise a nested component's
 * output would never appear in the text.
 */
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node !== 'object') return ''
  if (typeof node.type === 'function') return textOf(node.type(node.props))
  return textOf(node.children)
}

const loads = []
globalThis.window = {
  __ModuleLoader__: {
    load(record) {
      loads.push(record)
    },
  },
  setInterval: () => 0,
  clearInterval: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
}
globalThis.document = {
  visibilityState: 'visible',
  head: { appendChild: () => {} },
  querySelector: () => null,
  addEventListener: () => {},
  removeEventListener: () => {},
  createElement: () => ({ dataset: {}, remove: () => {} }),
}

/** React stub: enough for the module body to evaluate without a DOM. */
const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}
const moduleTable = {
  react: React,
  'react/jsx-runtime': { jsx: () => null, jsxs: () => null },
}

function requireStub(id) {
  if (!(id in moduleTable)) throw new Error(`unexpected module request: ${id}`)
  return moduleTable[id]
}

// The bundle is written for a classic script tag; run it as a function body.
new Function('window', 'document', bundle)(globalThis.window, globalThis.document)

if (loads.length !== 1) throw new Error(`expected exactly one load record, got ${loads.length}`)
const record = loads[0]
// The registered id must equal the package name; read the expectation from the
// manifest so a rename cannot leave this check asserting a stale name.
const manifestName = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).name
if (record.id !== manifestName) throw new Error(`registered id "${record.id}" does not match the package name "${manifestName}"`)
console.log(`module id: ${record.id}`)

const exported = record.factory(requireStub)
console.log(`exports: ${Object.keys(exported).join(', ')}`)
if (typeof exported.apply !== 'function') throw new Error('missing apply export')
if (!Array.isArray(exported.inject)) throw new Error('missing inject export')
console.log(`inject: ${JSON.stringify(exported.inject)}`)

const registrations = []
const effects = []
const injections = []
const ctx = {
  effect: (callback, label) => {
    const disposer = callback()
    effects.push({ label, disposer })
  },
  on: () => () => {},
  provide: () => () => {},
  get: () => undefined,
  slots: {
    inject: (key, callback) => {
      injections.push(key)
      callback()
      return () => {}
    },
    register: (descriptor, component) => {
      registrations.push({ descriptor, component })
      return () => {}
    },
  },
}

exported.apply(ctx)

console.log(`effects: ${effects.map((entry) => entry.label).join(' | ')}`)
console.log(`slot injections: ${JSON.stringify(injections)}`)
for (const { descriptor, component } of registrations) {
  console.log(
    `registered ${descriptor.name} id=${descriptor.id} order=${descriptor.order ?? '-'} component=${component?.name || '(anonymous)'}`,
  )
}

const expected = ['sidebar.footer.action', 'conversation.chat.turnTail']
const names = registrations.map((entry) => entry.descriptor.name)
for (const name of expected) {
  if (!names.includes(name)) throw new Error(`slot not registered: ${name}`)
}
const namespaces = registrations.map((entry) => entry.descriptor.name.split('.').slice(0, 2).join('.'))
void namespaces

// Render every registered component once through the React stub to catch
// crashes in the initial (no data) render path.
for (const { descriptor, component } of registrations) {
  const ownerProps =
    descriptor.name === 'sidebar.footer.action'
      ? { wide: true }
      : { turn: 1, seq: 10, openFile: () => {}, ...(descriptor.inject ? { sessionId: descriptor.inject('session-test') } : {}) }
  const tree = component(ownerProps)
  if (tree === undefined || tree === null) throw new Error(`component returned nothing: ${descriptor.id}`)
  console.log(`rendered ${descriptor.id} -> ${JSON.stringify(tree).slice(0, 140)}…`)
}

// The narrow sidebar posture must render too.
const balance = registrations.find((entry) => entry.descriptor.id === 'deepseek-usage-balance')
const narrow = balance.component({ wide: false })
if (!narrow) throw new Error('narrow sidebar render produced nothing')
console.log('rendered narrow sidebar posture')

// The owner currency of the Turn tail is a `TurnLocation` object in the shipped
// assembly, so the resolver must read both shapes. This is a pure function and
// the shape mismatch it guards is exactly what broke the live row once.
const turnNumberOf = exported.turnNumberOf
if (typeof turnNumberOf !== 'function') throw new Error('turnNumberOf is not exported for testing')
const currencyCases = [
  [7, 7, 'plain number'],
  [{ turn: 7 }, 7, 'TurnLocation'],
  [{ turn: 7, status: 'closed', steps: [] }, 7, 'closed TurnLocation'],
  [{ status: 'unknown' }, undefined, 'numberless location'],
  [{ start: { data: { turn: 9 } } }, 9, 'start-event fallback'],
  [undefined, undefined, 'absent'],
  [Number.NaN, undefined, 'NaN'],
]
for (const [input, expected, label] of currencyCases) {
  const actual = turnNumberOf(input)
  if (actual !== expected) throw new Error(`turnNumberOf(${label}) => ${String(actual)}, expected ${String(expected)}`)
  console.log(`turnNumberOf(${label}) => ${String(actual)}`)
}

// The expanded per-Turn accounting reads no hooks, so a real payload can be
// pushed through it here: this is the one render path a browser would show but
// this suite otherwise cannot reach.
const TurnBreakdown = exported.TurnBreakdown
if (typeof TurnBreakdown !== 'function') throw new Error('TurnBreakdown is not exported for testing')
const breakdown = TurnBreakdown({
  tokens: { uncachedInput: 196882, cacheHit: 1251840, cacheWrite: 0, output: 20902, reasoning: 4096 },
  // Official CNY rates for a Flash Turn at peak: 2 / 0.04 / 8 per million.
  rates: { hit: 0.04, miss: 2, output: 8 },
  model: 'deepseek-flash',
  rate: 'peak',
  steps: 7,
  // Search was billed per request only from 2026-11-01 00:00 to 2026-11-18
  // 12:00 Beijing (5 CNY per 1,000 = 0.005 CNY per call): all three are billable.
  search: { requests: 3, billable: 3, amount: 0.015, perRequest: 0.005, perThousand: 5 },
  symbol: '¥',
})
const breakdownText = textOf(breakdown)
for (const label of ['未命中输入', '缓存命中输入', '缓存写入', '输出', '其中思考', '模型', '步数', '高峰价', 'deepseek-flash', '搜索请求']) {
  if (!breakdownText.includes(label)) throw new Error(`breakdown missing ${label}`)
}
// Exact figures are thousands-separated in the rendered text.
for (const formatted of ['196,882', '1,251,840', '4,096', '20,902']) {
  if (!breakdownText.includes(formatted)) throw new Error(`breakdown lost separators: ${formatted}`)
}
// The unit prices are printed exactly as the host served them, in CNY, each with
// its own unit: per-million token prices and a folded per-call search price.
for (const price of ['¥2', '¥0.04', '¥8']) {
  if (!breakdownText.includes(price)) throw new Error(`unit price not rendered: ${price} in ${breakdownText}`)
}
if (!breakdownText.includes('¥2 / 百万')) throw new Error(`token unit lost its unit: ${breakdownText}`)
if (!breakdownText.includes('3 次')) throw new Error(`search request count not rendered: ${breakdownText}`)
if (!breakdownText.includes('¥0.005 / 次')) throw new Error(`per-call search unit price not rendered: ${breakdownText}`)
if (breakdownText.includes('千次')) throw new Error(`search unit price is still quoted per thousand: ${breakdownText}`)
// A host that publishes no search field (an older host half) must not render a
// stray "搜索请求 0 次" line.
{
  const legacy = textOf(
    TurnBreakdown({
      tokens: { uncachedInput: 1, cacheHit: 0, cacheWrite: 0, output: 1, reasoning: 0 },
      rates: { hit: 0.04, miss: 2, output: 8 },
      model: 'deepseek-flash',
      rate: 'peak',
      steps: 1,
      symbol: '¥',
    }),
  )
  if (legacy.includes('搜索请求')) throw new Error('breakdown renders a search row without a search payload')
  console.log('legacy payload renders no search row')
}
// Requests at/after the 2026-11-18 12:00 Beijing cutoff add no per-request fee:
// their returned context is billed as tokens, so the row names that instead of
// quoting a per-call price it does not charge.
{
  const postCutoff = textOf(
    TurnBreakdown({
      tokens: { uncachedInput: 1000, cacheHit: 0, cacheWrite: 0, output: 100, reasoning: 0 },
      rates: { hit: 0.04, miss: 2, output: 8 },
      model: 'deepseek-flash',
      rate: 'offPeak',
      steps: 1,
      search: { requests: 2, billable: 0, amount: 0, perRequest: 0.005, perThousand: 5 },
      symbol: '¥',
    }),
  )
  if (!postCutoff.includes('2 次')) throw new Error(`post-cutoff search count not rendered: ${postCutoff}`)
  if (!postCutoff.includes('按 token 计费')) throw new Error(`post-cutoff search row lost its billing mode: ${postCutoff}`)
  if (postCutoff.includes('¥0.005 / 次')) throw new Error(`post-cutoff search row still quotes a per-call price: ${postCutoff}`)
  console.log('post-cutoff payload names token billing')
}
// An older host that publishes no `billable` field keeps the legacy unit-price
// cell; its per-thousand price is folded to the same per-call figure. Also
// check a current payload whose per-call price is served directly.
{
  const olderHost = textOf(
    TurnBreakdown({
      tokens: { uncachedInput: 1000, cacheHit: 0, cacheWrite: 0, output: 100, reasoning: 0 },
      rates: { hit: 0.04, miss: 2, output: 8 },
      model: 'deepseek-flash',
      rate: 'offPeak',
      steps: 1,
      search: { requests: 1, amount: 0.005, perThousand: 5 },
      symbol: '¥',
    }),
  )
  if (!olderHost.includes('¥0.005 / 次')) throw new Error(`older host lost its folded per-call unit price: ${olderHost}`)
  console.log('older host folds its legacy per-thousand price to ¥0.005 / 次')
}
if (breakdownText.includes('$')) throw new Error(`breakdown still shows a USD figure: ${breakdownText}`)
if (breakdownText.includes('美元')) throw new Error(`breakdown still mentions USD in its copy: ${breakdownText}`)
// The trailing caption row is gone: it is what pushed the price column out of view.
// The header keeps its own "单价 / 百万" label, so the caption is matched by the
// full-width parenthetical that only the caption used.
if (breakdownText.includes('单价（')) throw new Error(`breakdown still renders a caption row: ${breakdownText}`)
if (breakdownText.includes('折算率')) throw new Error(`breakdown still renders a conversion caption: ${breakdownText}`)
// Each column is named by its own header cell. This suite's React stub returns
// elements rather than DOM, so a nested function component is invoked here the
// way React would invoke it before the cells can be counted.
const renderDeep = (node) => {
  if (Array.isArray(node)) return node.flatMap(renderDeep)
  if (node && typeof node === 'object' && typeof node.type === 'function') return renderDeep(node.type(node.props))
  return [node]
}
const headerCells = renderDeep(breakdown.children).filter((cell) =>
  String(cell?.props?.className ?? '').includes('dsu-head'),
)
if (headerCells.length !== 3) throw new Error(`expected three header cells, found ${headerCells.length}`)
console.log(`header cells: ${headerCells.map((cell) => cell.children).join(' | ')}`)
console.log(`rendered expanded breakdown: ${breakdownText.replace(/\s+/g, ' ').trim().slice(0, 160)}`)

// A payload without rates must still fill every price cell: a blank unit price
// is what the live UI was reported to show, so it is asserted against here.
const noRates = textOf(
  TurnBreakdown({
    tokens: { uncachedInput: 10, cacheHit: 20, cacheWrite: 0, output: 30, reasoning: 0 },
    rates: undefined,
    model: 'deepseek-flash',
    rate: 'offPeak',
    steps: 1,
    symbol: '¥',
  }),
)
const dashes = (noRates.match(/—/g) ?? []).length
if (dashes < 4) throw new Error(`priceless rows did not render their placeholder dashes (${dashes}): ${noRates}`)
console.log(`priceless payload renders ${dashes} explicit dashes`)

// The expanded panel carries a title row with an explicit close button.
const findAll = (node, match) => {
  const out = []
  const visit = (n) => {
    if (n === null || n === undefined || typeof n !== 'object') return
    if (Array.isArray(n)) {
      n.forEach(visit)
      return
    }
    if (typeof n.type === 'function') {
      visit(n.type(n.props))
      return
    }
    if (match(n)) out.push(n)
    visit(n.children)
  }
  visit(node)
  return out
}
{
  let closed = 0
  const withClose = TurnBreakdown({
    tokens: { uncachedInput: 1, cacheHit: 0, cacheWrite: 0, output: 1, reasoning: 0 },
    rates: { hit: 0.04, miss: 2, output: 8 },
    model: 'deepseek-flash',
    rate: 'peak',
    steps: 1,
    symbol: '¥',
    onClose: () => {
      closed += 1
    },
  })
  const closeButton = findAll(withClose, (node) => node?.type === 'button').find((node) =>
    String(node.props?.className ?? '').includes('dsu-close'),
  )
  if (!closeButton) throw new Error('expanded breakdown renders no close button')
  if (textOf(withClose).indexOf('关闭') === -1) throw new Error('expanded breakdown has no close label')
  closeButton.props.onClick()
  if (closed !== 1) throw new Error(`close button did not invoke onClose (${closed})`)
  console.log('expanded breakdown close button wired: true')
}

// The task-total panel aggregates every priced Turn in the session.
const TotalBreakdown = exported.TotalBreakdown
if (typeof TotalBreakdown !== 'function') throw new Error('TotalBreakdown is not exported for testing')
const firstTurn = {
  tokens: {
    input: 1448722,
    uncachedInput: 196882,
    cacheHit: 1251840,
    cacheWrite: 0,
    output: 20902,
    reasoning: 4096,
    total: 1469624,
  },
  rates: { hit: 0.04, miss: 2, output: 8 },
  model: 'deepseek-flash',
  rate: 'peak',
  steps: 7,
  amount: 0.6111,
  search: { requests: 3, billable: 3, amount: 0.015, perRequest: 0.005, perThousand: 5 },
}
const secondTurn = {
  tokens: { input: 1100, uncachedInput: 1000, cacheHit: 0, cacheWrite: 0, output: 100, reasoning: 0, total: 1100 },
  rates: { hit: 0.3, miss: 9, output: 27 },
  model: 'deepseek-v4-pro',
  rate: 'offPeak',
  steps: 1,
  amount: 0.1234,
  search: { requests: 2, billable: 0, amount: 0, perRequest: 0.005, perThousand: 5 },
}
const totalPanel = TotalBreakdown({
  turns: { 7: firstTurn, 8: secondTurn },
  symbol: '¥',
  onClose: () => {},
})
const totalText = textOf(totalPanel)
const totalTable = renderDeep(totalPanel.children)
const totalHeaderCells = totalTable.filter((cell) => String(cell?.props?.className ?? '').includes('dsu-head'))
if (totalHeaderCells.length !== 3) throw new Error(`total panel expected three header cells, found ${totalHeaderCells.length}`)
for (const expectedText of [
  '任务总花费明细',
  '¥0.7345',
  '任务调度模型花费',
  '自动审查花费',
  '197,882',
  '1,251,840',
  '21,002',
  '4,096',
  '模型',
  'deepseek-flash、deepseek-v4-pro',
  '多档',
  '高峰+低谷',
  '步数',
  '8',
  '已计价轮次',
  '2 轮',
  '搜索请求',
  '5 次',
  '¥0.005 / 次',
]) {
  if (!totalText.includes(expectedText)) throw new Error(`total panel missing ${expectedText}: ${totalText}`)
}
if (/NaN|undefined|\[object/.test(totalText)) throw new Error(`total panel leaked a malformed value: ${totalText}`)
console.log(`rendered task total: ${totalText.replace(/\s+/g, ' ').trim().slice(0, 180)}`)

// A single-priced session keeps the concrete unit price and peak label.
{
  const singleText = textOf(TotalBreakdown({ turns: { 7: firstTurn }, symbol: '¥' }))
  if (!singleText.includes('¥2 / 百万')) throw new Error(`single-rate total lost its unit price: ${singleText}`)
  if (!singleText.includes('¥0.04 / 百万')) throw new Error(`single-rate total lost its hit price: ${singleText}`)
  if (!singleText.includes('¥8 / 百万')) throw new Error(`single-rate total lost its output price: ${singleText}`)
  if (!singleText.includes('高峰价')) throw new Error(`single-rate total lost its peak label: ${singleText}`)
  if (singleText.includes('多档')) throw new Error(`single-rate total claimed mixed rates: ${singleText}`)
  if (!singleText.includes('1 轮')) throw new Error(`single-turn total lost its turn count: ${singleText}`)
}

// Task-total search line follows the same window rule as a single Turn.
{
  const postCutoffText = textOf(TotalBreakdown({ turns: { 8: secondTurn }, symbol: '¥' }))
  if (!postCutoffText.includes('2 次')) throw new Error(`post-cutoff total search lost count: ${postCutoffText}`)
  if (!postCutoffText.includes('按 token 计费')) throw new Error(`post-cutoff total search lost billing mode: ${postCutoffText}`)
  if (postCutoffText.includes('¥0.005 / 次')) throw new Error(`post-cutoff total search still quotes per-call fee: ${postCutoffText}`)
  const olderHostText = textOf(
    TotalBreakdown({
      turns: { 7: { ...firstTurn, search: { requests: 1, amount: 0.005, perThousand: 5 } } },
      symbol: '¥',
    }),
  )
  if (!olderHostText.includes('¥0.005 / 次')) throw new Error(`older host total lost folded per-call search price: ${olderHostText}`)
}

// Malformed Turns must not poison the aggregate.
{
  const brokenText = textOf(
    TotalBreakdown({
      turns: {
        1: firstTurn,
        2: { amount: Number.NaN, tokens: { output: Number.NaN } },
        3: null,
      },
      symbol: '¥',
    }),
  )
  if (/NaN|undefined/.test(brokenText)) throw new Error(`malformed Turns leaked into total panel: ${brokenText}`)
  if (!brokenText.includes('2 轮')) throw new Error(`non-object Turn should still count as a priced entry? ${brokenText}`)
  console.log('malformed Turns are ignored safely')
}

// Auto-review is rendered as its own group below the main Turn rows, priced on
// the same CNY table but with its own tokens; it never merges into the main
// conversation token buckets.
{
  const autoReview = {
    requests: 20,
    priced: 20,
    unpriced: 0,
    amount: 0.207993,
    rate: 'offPeak',
    rates: { hit: 0.02, miss: 1, output: 4 },
    tokens: { uncachedInput: 82929, cacheHit: 5358080, cacheWrite: 0, output: 4475, reasoning: 0 },
  }
  const withAuto = textOf(
    TurnBreakdown({
      tokens: { uncachedInput: 1, cacheHit: 0, cacheWrite: 0, output: 1, reasoning: 0 },
      rates: { hit: 0.04, miss: 2, output: 8 },
      model: 'deepseek-flash',
      rate: 'peak',
      steps: 1,
      schedulerAmount: 0.6111,
      autoReview,
      symbol: '¥',
    }),
  )
  for (const expectedText of [
    '任务调度模型花费',
    '¥0.6111',
    '自动审查花费 · 20 次',
    '¥0.2080',
    '82,929',
    '5,358,080',
    '4,475',
    '¥1 / 百万',
    '¥0.02 / 百万',
    '¥4 / 百万',
  ]) {
    if (!withAuto.includes(expectedText)) throw new Error(`turn auto-review missing ${expectedText}: ${withAuto}`)
  }
  const withoutAuto = textOf(
    TurnBreakdown({
      tokens: { uncachedInput: 1, cacheHit: 0, cacheWrite: 0, output: 1, reasoning: 0 },
      rates: { hit: 0.04, miss: 2, output: 8 },
      model: 'deepseek-flash',
      rate: 'peak',
      steps: 1,
      symbol: '¥',
    }),
  )
  if (!withoutAuto.includes('自动审查花费 · 0 次')) throw new Error(`auto-review heading missing without payload: ${withoutAuto}`)
  if (!withoutAuto.includes('—')) throw new Error(`unknown auto-review cost must render a dash: ${withoutAuto}`)
  const zeroAuto = textOf(
    TurnBreakdown({
      tokens: { uncachedInput: 1, cacheHit: 0, cacheWrite: 0, output: 1, reasoning: 0 },
      rates: { hit: 0.04, miss: 2, output: 8 },
      model: 'deepseek-flash',
      rate: 'peak',
      steps: 1,
      schedulerAmount: 0.6111,
      autoReview: {
        requests: 0,
        priced: 0,
        unpriced: 0,
        amount: 0,
        tokens: { uncachedInput: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0 },
      },
      symbol: '¥',
    }),
  )
  for (const expectedText of ['任务调度模型花费', '¥0.6111', '自动审查花费 · 0 次', '¥0.0000']) {
    if (!zeroAuto.includes(expectedText)) throw new Error(`zero-review Turn missing ${expectedText}: ${zeroAuto}`)
  }
  console.log('rendered turn costs: scheduler and auto-review separate; zero/unknown auto handled')
}

// Task total aggregates auto-review across Turns, including partially unpriced
// sessions and mixed-rate DeepSeek calls.
{
  const pricedAuto = {
    requests: 20,
    priced: 20,
    unpriced: 0,
    amount: 0.207993,
    rates: { hit: 0.02, miss: 1, output: 4 },
    tokens: { uncachedInput: 82929, cacheHit: 5358080, cacheWrite: 0, output: 4475, reasoning: 0 },
  }
  const unpricedAuto = {
    requests: 2,
    priced: 0,
    unpriced: 2,
    amount: 0,
    tokens: { uncachedInput: 100, cacheHit: 0, cacheWrite: 0, output: 50, reasoning: 0 },
  }
  const autoTotal = textOf(
    TotalBreakdown({
      turns: {
        7: { ...firstTurn, schedulerAmount: 0.6111, amount: 0.819093, autoReview: pricedAuto },
        8: { ...secondTurn, autoReview: unpricedAuto },
      },
      symbol: '¥',
    }),
  )
  for (const expectedText of [
    '任务总花费明细 · ¥0.9425',
    '任务调度模型花费',
    '¥0.7345',
    '自动审查花费 · 22 次',
    '¥0.2080 + 2 次未计价',
    '83,029',
    '5,358,080',
    '4,525',
    '¥1 / 百万',
    '¥0.02 / 百万',
    '¥4 / 百万',
  ]) {
    if (!autoTotal.includes(expectedText)) throw new Error(`total auto-review missing ${expectedText}: ${autoTotal}`)
  }
  if (/NaN|undefined/.test(autoTotal)) throw new Error(`total auto-review leaked malformed value: ${autoTotal}`)

  const allUnpriced = textOf(
    TotalBreakdown({
      turns: { 9: { ...secondTurn, autoReview: { ...unpricedAuto, rates: undefined, rate: undefined } } },
      symbol: '¥',
    }),
  )
  if (!allUnpriced.includes('自动审查花费 · 2 次')) throw new Error(`unpriced auto-review lost count: ${allUnpriced}`)
  if (!allUnpriced.includes('2 次未计价')) throw new Error(`unpriced auto-review lost its unpriced label: ${allUnpriced}`)
  if (allUnpriced.includes('¥0.0000')) throw new Error(`unpriced auto-review invented a zero price: ${allUnpriced}`)
  if (!allUnpriced.includes('任务调度模型花费')) throw new Error(`total scheduler group missing: ${allUnpriced}`)
  if (/NaN|undefined/.test(allUnpriced)) throw new Error(`unpriced auto-review leaked malformed value: ${allUnpriced}`)
  console.log('task total auto-review aggregation OK')
}

console.log('\nclient bundle OK')
