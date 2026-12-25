'use strict'

const { describe, it } = require('mocha')
const assert = require('assert').strict
const algorithms = require('./algorithms')
const Memory = require('./memory')
const RedisStore = require('./redis')

function counter (name) {
  const change = algorithms.get(name)
  let state
  return (time, action = 'take', id = 'a') => {
    const next = change(state, time, { limit: 2, windowMs: 1000 }, action, id)
    state = next.state
    return next
  }
}

describe('H4 algorithms', () => {
  it('fixed window rolls over exactly on the clock boundary', () => {
    const take = counter('fixed-window')
    assert.equal(take(980).current, 1)
    assert.equal(take(990).current, 2)
    assert.equal(take(999).allowed, false)
    assert.equal(take(999).wait, 1)
    assert.equal(take(1000).current, 1)
  })
  it('sliding window preserves the recent burst across a boundary', () => {
    const take = counter('sliding-window')
    take(980)
    take(990)
    assert.equal(take(1000).allowed, false)
    assert.equal(take(1000).wait, 980)
    assert.equal(take(1980).reset, true)
    assert.equal(take(1981).allowed, false)
    assert.equal(take(1990).allowed, true)
  })
  it('token bucket keeps partial credit and caps the refill', () => {
    const take = counter('token-bucket')
    assert.equal(take(0).allowed, true)
    assert.equal(take(0).current, 2)
    assert.equal(take(125).wait, 375)
    assert.equal(take(499).allowed, false)
    assert.equal(take(500).allowed, true)
    assert.equal(take(10000).reset, true)
    assert.equal(take(10000).current, 2)
    assert.equal(take(10000).allowed, false)
  })
  it('concurrent leases expire, renew and release only their own slot', () => {
    const step = counter('concurrent')
    step(0)
    step(0, 'take', 'b')
    assert.equal(step(1, 'take', 'c').allowed, false)
    step(700, 'renew', 'b')
    assert.equal(step(1001, 'renew').current, 1)
    assert.equal(step(1002, 'take', 'c').current, 2)
    assert.equal(step(1003, 'release').current, 2)
    assert.equal(step(1004, 'release', 'c').current, 1)
    assert.equal(step(2000, 'take', 'd').reset, true)
  })
})

describe('H4 stores', () => {
  it('memory isolates keys, sweeps stale state and closes', () => {
    let now = 0
    const store = new Memory(() => now)
    const inc = (state = 0) => ({ state: state + 1 })
    store.update('a', 100, inc)
    store.update('b', 50000, inc)
    now = 30000
    assert.equal(store.update('b', 50000, inc).state, 2)
    assert.equal(store.entries.has('a'), false)
    store.close()
    assert.equal(store.entries.size, 0)
  })

  class RedisDouble {
    on (name, fn) { fn(new Error('offline')) }
    disconnect () { this.closed = true }
    async eval (script, count, key, expected, ttl, next) {
      if (key === 'fail') throw new Error('offline')
      if (expected === undefined) return [this.value || '', '1', '2500']
      if (key === 'busy') return 0
      this.value = next
      return 1
    }
  }

  it('Redis serializes updates, uses server time and stops retrying on contention', async () => {
    const store = new RedisStore('redis://localhost', RedisDouble)
    const inc = (state = 0, time) => {
      assert.equal(time, 1002)
      return { state: state + 1 }
    }
    const pair = await Promise.all([store.update('x', 100, inc), store.update('x', 100, inc)])
    assert.equal(pair[1].state, 2)
    await assert.rejects(store.update('busy', 100, inc), /contention/)
    await assert.rejects(store.update('fail', 100, inc), /offline/)
    assert.equal(store.pending.size, 0)
    await store.close()
    assert.ok(store.client.closed)
  })
})
