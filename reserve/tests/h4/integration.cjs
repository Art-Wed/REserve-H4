'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const https = require('node:https')
const http2 = require('node:http2')
const { once } = require('node:events')
const fs = require('node:fs')
const { fork, execFileSync } = require('node:child_process')
const { join, dirname } = require('node:path')
const { randomUUID } = require('node:crypto')
const reserve = require(process.env.H4_DIST ? '../../dist' : '../../src')
const host = '127.0.0.1'
const redisUrl = process.env.H4_REDIS_URL || 'redis://127.0.0.1:16379'

async function serve (t, config) {
  const instance = reserve.serve({ hostname: host, port: 0, ...config })
  t.after(() => instance.close({ force: true }))
  return new Promise((resolve, reject) => {
    instance.on('error', e => reject(e.reason)).on('ready', e => resolve(e.port))
  })
}

function get (port, path = '/', ca) {
  const client = ca ? https : http
  return new Promise((resolve, reject) => {
    const req = client.get({ host, path, port, agent: false, ca }, res => {
      res.resume()
      res.on('end', () => resolve(res))
    })
    req.setTimeout(8000, () => req.destroy(new Error('request timeout')))
    req.on('error', reject)
  })
}

async function worker (t, rule) {
  const child = fork(join(__dirname, 'worker.cjs'), [JSON.stringify(rule)], { silent: false })
  t.after(async () => {
    if (child.exitCode !== null) return
    const done = once(child, 'exit')
    child.disconnect()
    const timer = setTimeout(() => child.kill(), 4000)
    await done
    clearTimeout(timer)
  })
  const port = await new Promise((resolve, reject) => {
    child.once('message', resolve)
    child.once('exit', code => reject(new Error('worker exited: ' + code)))
    child.once('error', reject)
  })
  return { child, port }
}

test('demo JSON loads and /login counts independently', async t => {
  const config = await reserve.read(join(__dirname, 'demo.json'))
  config.port = 0
  config['rate-limit'].windowMs = 86400000
  const port = await serve(t, config)
  for (let i = 0; i < 3; i++) assert.equal((await get(port, '/login')).statusCode, 200)
  const blocked = await get(port, '/login')
  assert.equal(blocked.statusCode, 429)
  assert.ok(+blocked.headers['retry-after'] > 0)
  assert.equal((await get(port)).statusCode, 200)
})

test('two JSON configurations share Redis and separate different API keys', async t => {
  const ports = []
  const prefix = 'h4:' + randomUUID()
  for (const file of ['shared.json', 'second.json']) {
    const config = await reserve.read(join(__dirname, file))
    config.port = 0
    Object.assign(config['rate-limit'], { prefix, redisUrl })
    ports.push(await serve(t, config))
  }
  const call = (index, key) => fetch('http://' + host + ':' + ports[index], { headers: { 'X-API-Key': key } })
  assert.equal((await call(0, 'alpha')).status, 200)
  assert.equal((await call(0, 'alpha')).status, 200)
  assert.equal((await call(1, 'alpha')).status, 200)
  assert.equal((await call(1, 'alpha')).status, 429)
  assert.equal((await call(1, 'beta')).status, 200)
})

test('HTTPS and HTTP/2 over TLS enforce the same rule', async t => {
  // The upstream fixture uses an obsolete key. Trust only a fresh local test cert.
  const dir = fs.mkdtempSync(join(__dirname, 'tls-'))
  const key = join(dir, 'key.pem')
  const cert = join(dir, 'cert.pem')
  t.after(() => {
    for (const file of [key, cert]) fs.rmSync(file, { force: true })
    fs.rmdirSync(dir)
  })
  let openssl = process.env.OPENSSL || 'openssl'
  if (process.platform === 'win32' && !process.env.OPENSSL) {
    const git = execFileSync('where.exe', ['git.exe'], { encoding: 'utf8' }).split(/\r?\n/)[0]
    const path = join(dirname(git), '../usr/bin/openssl.exe')
    if (fs.existsSync(path)) openssl = path
  }
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-keyout', key, '-out', cert], { stdio: 'pipe' })
  const ca = fs.readFileSync(cert)
  for (const h2 of [false, true]) {
    const ssl = { key, cert }
    const port = await serve(t, { ssl, http2: h2, 'rate-limit': { limit: 1, log: false }, mappings: [{ status: 200 }] })
    if (!h2) {
      assert.equal((await get(port, '/', ca)).statusCode, 200)
      assert.equal((await get(port, '/', ca)).statusCode, 429)
    } else {
      const session = http2.connect('https://' + host + ':' + port, { ca, servername: 'localhost' })
      try {
        for (const code of [200, 429]) {
          const stream = session.request({ ':path': '/' })
          stream.resume()
          const [headers] = await once(stream, 'response')
          assert.equal(headers[':status'], code)
          if (code === 429) assert.ok(+headers['retry-after'] >= 1)
        }
      } finally { session.destroy() }
    }
  }
})

test('body-based identification preserves a POST for the next handler', async t => {
  const port = await serve(t, {
    'rate-limit': { key: 'body:name', limit: 1, windowMs: 86400000, log: false },
    mappings: [{ custom: async req => [await reserve.body(req).text()] }]
  })
  const post = name => fetch('http://' + host + ':' + port, { method: 'POST', body: JSON.stringify({ name }) })
  assert.equal(await (await post('A')).text(), '{"name":"A"}')
  assert.equal((await post('A')).status, 429)
  assert.equal((await post('B')).status, 200)
  assert.equal((await post('x'.repeat(70000))).status, 413)
})

test('memory: 100 simultaneous calls, 10 allowed, 90 limited', async t => {
  const port = await serve(t, {
    'rate-limit': { algorithm: 'sliding-window', windowMs: 60000, limit: 10, log: false },
    mappings: [{ status: 200 }]
  })
  const replies = await Promise.all(Array.from({ length: 100 }, () => get(port)))
  assert.equal(replies.filter(r => r.statusCode === 200).length, 10)
  assert.equal(replies.filter(r => r.statusCode === 429).length, 90)
})

for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket']) {
  test('Redis: two processes share ' + algorithm + ' under load', { timeout: 20000 }, async t => {
    const rule = { algorithm, store: 'redis', redisUrl, prefix: 'h4:' + randomUUID(), limit: 12, windowMs: 86400000, log: false }
    const a = await worker(t, rule)
    const b = await worker(t, rule)
    const responses = await Promise.all(Array.from({ length: 80 }, (_, i) => get(i % 2 ? a.port : b.port)))
    assert.equal(responses.filter(r => r.statusCode === 200).length, 12)
    assert.equal(responses.filter(r => r.statusCode === 429 && +r.headers['retry-after'] > 0).length, 68)
  })
}

test('Redis: an aborted request releases its renewed slot across processes', { timeout: 15000 }, async t => {
  const rule = { algorithm: 'concurrent', store: 'redis', redisUrl, prefix: 'h4:' + randomUUID(), limit: 1, windowMs: 1000, log: false }
  const a = await worker(t, rule)
  const b = await worker(t, rule)
  const busy = once(a.child, 'message')
  const req = http.get({ host, port: a.port, path: '/slow' })
  req.on('error', () => {})
  assert.equal((await busy)[0], 'busy')
  await new Promise(resolve => setTimeout(resolve, 1200))
  assert.equal((await get(b.port)).statusCode, 429)
  const reset = once(a.child, 'message')
  req.destroy()
  assert.equal((await reset)[0], 'reset')
  assert.equal((await get(b.port)).statusCode, 200)
})
