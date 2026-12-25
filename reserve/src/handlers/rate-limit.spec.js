'use strict'

const { describe, it } = require('mocha')
const assert = require('assert').strict
const { mock, check, body } = require('../index')
const { prepare } = require('../rate-limit/settings')
const Memory = require('../rate-limit/memory')

async function run (rule, test, mappings = [{ status: 200 }]) {
  const events = []
  const server = mock({ 'rate-limit': rule, mappings })
  server.on('*', event => {
    if (event.eventName.startsWith('rate-limit-')) events.push(event)
  })
  await new Promise((resolve, reject) => {
    server.on('ready', resolve).on('error', e => reject(e.reason))
  })
  try {
    await test(server.request, events)
  } finally {
    await server.close()
  }
}

describe('H4 handler', () => {
  it('validates options and rejects ambiguous mappings', async () => {
    for (const bad of [false, [], { algorithm: 'other' }, { limit: 0 }, { limit: 0.1 },
      { windowMs: 0 }, { limit: 1, windowMs: 2147483648 }, { windowMs: 1.5 }, { windowMs: Number.MAX_SAFE_INTEGER },
      { algorithm: 'concurrent', windowMs: 1 }, { warningAt: 0 }, { warningAt: 2 },
      { key: [] }, { key: 'secret' }, { whitelist: 1 }, { blacklist: 2 }, { onExceeded: 'external' }, { store: 'unknown' }]) {
      await assert.rejects(check({ 'rate-limit': bad }), /rate-limit/)
    }
    for (const mapping of [{ 'rate-limit': 1 }, { 'rate-limit': [] }, { 'rate-limit': null }, { status: 200, 'rate-limit': {} }]) {
      await assert.rejects(check({ mappings: [mapping] }), /rate-limit/)
    }
    const config = await check({ 'rate-limit': { store: 'redis' }, mappings: [] })
    assert.equal(prepare(config, config.mappings).length, 1)
  })
  it('local limit replaces the global count and internal redirects never double charge', async () => {
    await run({ limit: 2, windowMs: 60000, store: new Memory(() => 10000) }, async (get, events) => {
      assert.equal((await get('GET', '/login')).statusCode, 200)
      const blocked = await get('GET', '/login')
      assert.equal(blocked.statusCode, 429)
      assert.equal(blocked.getHeader('Retry-After'), '50')
      assert.equal((await get('GET', '/a')).statusCode, 200)
      assert.equal((await get('GET', '/b')).statusCode, 200)
      assert.equal((await get('GET', '/c')).statusCode, 429)
      assert.equal(events.filter(e => e.eventName === 'rate-limit-warning').length, 2)
      assert.equal(events[events.length - 1].blocked, 2)
      assert.equal(events[events.length - 1].current, 2)
    }, [{ match: '/login', 'rate-limit': { limit: 1 } }, { match: '/a', custom: () => '/b' }, { status: 200 }])
  })
  it('distinguishes IPs and reports reset at the boundary', async () => {
    let now = 10
    const store = new Memory(() => now)
    await run({ store, limit: 1, windowMs: 1000, log: false }, async (get, events) => {
      const byIp = ip => get({ url: '/', method: 'GET', properties: { _socket: { remoteAddress: ip } } })
      assert.equal((await byIp('a')).statusCode, 200)
      assert.equal((await byIp('a')).statusCode, 429)
      assert.equal((await byIp('b')).statusCode, 200)
      now = 1000
      assert.equal((await byIp('a')).statusCode, 200)
      assert.ok(events.some(e => e.eventName === 'rate-limit-reset'))
    })
  })
  it('handles a blacklist before a whitelist and routes refusals once', async () => {
    await run({ key: 'header:X-API-Key', whitelist: [['pass'], ['stop']], blacklist: [['stop'], '192.0.2.1'], onExceeded: '/denied' }, async (get, events) => {
      const call = value => get('GET', '/', { 'x-api-key': value })
      assert.equal((await call('pass')).statusCode, 200)
      assert.equal(events.length, 0)
      assert.equal((await call('stop')).statusCode, 403)
      assert.equal(events[0].reason, 'blacklist')
      assert.equal(events[0].key.includes('stop'), false)
    }, [{ match: '/denied', status: 403 }, { status: 200 }])
  })
  it('combines header, URL and body fields while preserving the original data', async () => {
    await run({ key: ['header:X-Key', 'query:team', 'body:user'], limit: 1 }, async get => {
      const send = (payload, team = 'a', type = 'application/json') => get('POST', '/?team=' + team, { 'x-key': 's', 'content-type': type }, payload)
      const text = '{"user":42}'
      assert.equal((await send(text)).toString(), text)
      assert.equal((await send(text)).statusCode, 429)
      assert.equal((await send(text, 'b')).statusCode, 200)
      assert.equal((await send('user=42', 'a', 'application/x-www-form-urlencoded')).statusCode, 429)
      assert.equal((await send('bad')).statusCode, 400)
      assert.equal((await send('{}')).statusCode, 400)
      assert.equal((await send('x'.repeat(65537))).statusCode, 413)
    }, [{ custom: async req => [await body(req).text()] }])
  })
  it('uses only the selected session cookie and requires its value', async () => {
    await run({ key: 'cookie:sid', limit: 1, windowMs: 3600000 }, async get => {
      assert.equal((await get('GET', '/')).statusCode, 400)
      assert.equal((await get('GET', '/', { cookie: 'a=1; sid=A' })).statusCode, 200)
      assert.equal((await get('GET', '/', { cookie: 'sid=A; a=2' })).statusCode, 429)
      assert.equal((await get('GET', '/', { cookie: 'sid=B' })).statusCode, 200)
    })
  })
  it('uses an already buffered request', async () => {
    const { identify } = require('../rate-limit/identity')
    const { $bodyCache } = require('../symbols')
    const client = await identify({ socket: {}, url: '/', headers: {}, [$bodyCache]: Buffer.from('{"id":7}') }, ['body:id'])
    assert.deepEqual(client.values, ['7'])
  })
  it('loads a custom store factory and fails closed on store errors', async () => {
    await run({ store: './tests/h4/custom-store.cjs', limit: 1 }, async get => {
      assert.equal((await get('GET', '/')).statusCode, 200)
      assert.equal((await get('GET', '/')).statusCode, 429)
    })
    await run({ store: { update () { throw new Error('offline') } } }, async get => {
      assert.equal((await get('GET', '/')).statusCode, 503)
    })
  })
  it('renews long requests and releases a slot exactly once on finish or abort', async () => {
    let finish
    const wait = new Promise(resolve => { finish = resolve })
    await run({ algorithm: 'concurrent', windowMs: 1000, limit: 1 }, async (get, events) => {
      const pending = get('GET', '/slow')
      await new Promise(resolve => setTimeout(resolve, 400))
      assert.equal((await get('GET', '/')).statusCode, 429)
      finish()
      await pending
      assert.equal((await get('GET', '/')).statusCode, 200)
      await get({ method: 'GET', url: '/', properties: { aborted: true } })
      assert.equal(events.filter(e => e.eventName === 'rate-limit-update' && e.reason === 'release').length, 3)
    }, [{ match: '/slow', custom: async () => { await wait; return 200 } }, { status: 200 }])
  })
})
