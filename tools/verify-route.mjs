#!/usr/bin/env node
/**
 * Host-side route admission checks for the DSH 0.4 contract.
 *
 * DSH 0.4 WebServer owns route admission: a route with `auth: 'required'` is
 * checked for Host, Origin and browser authentication before its handler is
 * called, and the selected Peer is passed as the handler's third argument. The
 * plugin therefore declares `auth: 'required'` and fails closed when the handler
 * is reached without a Peer, instead of calling Connection.admit a second time
 * from inside a WebServer handler.
 *
 * No real network request is made: global fetch is replaced with a counter that
 * returns a fixed balance body.
 */

import assert from 'node:assert/strict'
import { apply, inject, name } from '../lib/index.js'

console.log(`host name: ${name}`)
assert.ok(Array.isArray(inject), 'inject must be an array')
assert.deepEqual(inject, ['webServer'], 'DSH 0.4 WebServer owns route admission; connection is not injected')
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

function mount() {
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
  apply(ctx, {})
  assert.equal(routes.length, 1, 'expected exactly one registered route')
  return routes[0]
}

async function call(route, url, peer) {
  const req = { url, headers: {} }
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
  if (peer !== undefined) await route.handler(req, res, peer)
  else await route.handler(req, res)
  assert.equal(res.ended, true, 'handler must finish the response')
  return { status: res.statusCode, headers: res.headers, body: JSON.parse(res.body) }
}

const route = mount()
assert.equal(route.kind, 'prefix')
assert.equal(route.path, '/deepseek-usage')
assert.equal(route.auth, 'required', 'the route must opt into DSH WebServer authentication')

// --- no Peer: fail closed without reading account data -----------------------
{
  const result = await call(route, '/deepseek-usage/summary?debug=1')
  assert.equal(result.status, 503)
  assert.deepEqual(result.body, { ok: false, error: 'route admission unavailable' })
  assert.equal(result.headers['cache-control'], 'no-store')
  assert.equal(fetchCalls, 0, 'a handler reached without a Peer must not read the balance')
}

// --- WebServer-admitted request gets the normal summary ----------------------
{
  const result = await call(route, '/deepseek-usage/summary', { principal: { kind: 'owner' } })
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.balance.ok, true)
  assert.equal(result.body.balance.totalBalance, 12.34)
  assert.equal(fetchCalls, 1)
  assert.equal(lastAuth, `Bearer ${TEST_KEY}`)
}
{
  const result = await call(route, '/deepseek-usage/other', { principal: { kind: 'owner' } })
  assert.equal(result.status, 404, 'admitted unknown paths keep their 404')
}

globalThis.fetch = realFetch
if (previousKey === undefined) delete process.env[KEY_ENV]
else process.env[KEY_ENV] = previousKey

console.log('auth policy          : required (WebServer admits before handler)')
console.log('missing peer         : OK (fail closed 503, no balance fetch)')
console.log('admitted summary     : OK (200 with balance)')
console.log('route admission OK: DSH 0.4 WebServer auth contract honored')
