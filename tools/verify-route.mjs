#!/usr/bin/env node
/**
 * Host-side route admission checks.
 *
 * The browser half reads `/deepseek-usage/summary` through the DSH Web server.
 * Before this check existed the route answered anyone who could reach the
 * loopback port, so the plugin market's directory disclosure rightly warned
 * that it did not participate in the host's route admission. This script
 * drives the registered handler with fake requests and proves that:
 *
 *   1. `connection` is declared as an injected service;
 *   2. an unauthorized request (401), a forbidden origin (403), a throwing
 *      admission call, and a host without a Connection service (503) all fail
 *      closed and trigger no balance fetch;
 *   3. an admitted request still returns the normal summary payload;
 *   4. the `admit(req)` shape used by newer hosts is honored as well.
 *
 * No real network request is made: global fetch is replaced with a counter
 * that returns a fixed balance body.
 */

import assert from 'node:assert/strict'
import { apply, inject, name } from '../lib/index.js'

console.log(`host name: ${name}`)
assert.ok(Array.isArray(inject), 'inject must be an array')
assert.ok(inject.includes('webServer'), 'inject must include webServer')
assert.ok(inject.includes('connection'), 'inject must include connection for route admission')
console.log(`inject: ${JSON.stringify(inject)}`)

const KEY_ENV = 'DEEPSEEK_API_KEY'
const previousKey = process.env[KEY_ENV]
/** Short synthetic value; deliberately not credential-shaped for `selfcheck`. */
const TEST_KEY = 'route-test-key'
process.env[KEY_ENV] = TEST_KEY

const realFetch = globalThis.fetch
let fetchCalls = 0
let lastAuth
globalThis.fetch = async (url, options) => {
  fetchCalls += 1
  lastAuth = options?.headers?.Authorization
  if (!String(url).endsWith('/user/balance')) throw new Error(`unexpected fetch: ${url}`)
  return {
    ok: true,
    status: 200,
    async json() {
      return {
        is_available: true,
        balance_infos: [{ currency: 'CNY', total_balance: '12.34', topped_up_balance: '12.34', granted_balance: '0' }],
      }
    },
  }
}

function mount(connection) {
  const routes = []
  const ctx = {
    effect(fn) {
      fn()
    },
    on() {
      return () => {}
    },
    get() {
      return undefined
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }
  if (connection !== undefined) ctx.connection = connection
  apply(ctx, {})
  assert.equal(routes.length, 1, 'expected exactly one registered route')
  return routes[0]
}

async function call(route, url, extra = {}) {
  const req = { url, headers: {}, ...extra.req }
  const res = {
    statusCode: 200,
    headersSent: false,
    ended: false,
    headers: {},
    body: '',
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = value
    },
    end(body) {
      this.ended = true
      this.headersSent = true
      this.body = typeof body === 'string' ? body : String(body ?? '')
    },
  }
  await route.handler(req, res)
  assert.equal(res.ended, true, 'handler must finish the response')
  return { status: res.statusCode, headers: res.headers, body: JSON.parse(res.body) }
}

// --- connection.requestRejection (0.2.x hosts) ------------------------------
let seenRequests = 0
let rejection = 401
const requestRoute = mount({
  requestRejection(req) {
    seenRequests += 1
    assert.equal(req.url.startsWith('/deepseek-usage/'), true)
    return rejection
  },
})
assert.equal(requestRoute.kind, 'prefix')
assert.equal(requestRoute.path, '/deepseek-usage')

{
  const result = await call(requestRoute, '/deepseek-usage/summary?debug=1')
  assert.equal(result.status, 401)
  assert.deepEqual(result.body, { ok: false, error: 'unauthorized' })
  assert.equal(result.headers['cache-control'], 'no-store')
  assert.equal(fetchCalls, 0, 'rejected requests must not read the account balance')
}
{
  rejection = 403
  const result = await call(requestRoute, '/deepseek-usage/summary')
  assert.equal(result.status, 403)
  assert.deepEqual(result.body, { ok: false, error: 'forbidden' })
  assert.equal(fetchCalls, 0)
}
{
  // Admission runs before route matching: even an unknown path is rejected.
  rejection = 401
  const result = await call(requestRoute, '/deepseek-usage/other')
  assert.equal(result.status, 401, 'admission must precede route matching')
}
{
  rejection = undefined
  const result = await call(requestRoute, '/deepseek-usage/summary')
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.balance.ok, true)
  assert.equal(result.body.balance.totalBalance, 12.34)
  assert.equal(fetchCalls, 1)
  assert.equal(lastAuth, `Bearer ${TEST_KEY}`)
}
{
  rejection = undefined
  const result = await call(requestRoute, '/deepseek-usage/other')
  assert.equal(result.status, 404, 'admitted unknown paths keep their 404')
}
assert.equal(seenRequests, 5)

// --- connection.admit (newer hosts) ----------------------------------------
let admission
const admitRoute = mount({
  admit() {
    return admission
  },
})
{
  admission = { rejection: 401 }
  const result = await call(admitRoute, '/deepseek-usage/summary')
  assert.equal(result.status, 401)
  assert.equal(fetchCalls, 1, 'admit rejection must not fetch balance')
}
{
  admission = { peer: { id: 'peer-stub' } }
  const result = await call(admitRoute, '/deepseek-usage/summary')
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(fetchCalls, 2)
}
{
  admission = { rejection: 403 }
  const result = await call(admitRoute, '/deepseek-usage/summary')
  assert.equal(result.status, 403)
}

// --- fail-closed edge cases -------------------------------------------------
{
  const throwingRoute = mount({
    requestRejection() {
      throw new Error('boom')
    },
  })
  const result = await call(throwingRoute, '/deepseek-usage/summary')
  assert.equal(result.status, 403, 'admission errors must fail closed')
  assert.equal(fetchCalls, 2)
}
{
  const emptyRoute = mount({})
  const result = await call(emptyRoute, '/deepseek-usage/summary')
  assert.equal(result.status, 503, 'a host without admission must refuse the route')
  assert.equal(result.body.error, 'route admission unavailable')
  assert.equal(fetchCalls, 2)
}
{
  const noServiceRoute = mount(undefined)
  const result = await call(noServiceRoute, '/deepseek-usage/summary')
  assert.equal(result.status, 503)
  assert.equal(fetchCalls, 2)
}

globalThis.fetch = realFetch
if (previousKey === undefined) delete process.env[KEY_ENV]
else process.env[KEY_ENV] = previousKey

console.log('401 unauthenticated  : OK (no balance fetch)')
console.log('403 forbidden        : OK (no balance fetch)')
console.log('admission error      : OK (fail closed 403)')
console.log('admit(req) fallback  : OK (rejection and peer shapes)')
console.log('missing connection   : OK (fail closed 503)')
console.log('admitted summary     : OK (200 with balance)')
console.log('route admission OK: summary route enforces DSH host admission')
