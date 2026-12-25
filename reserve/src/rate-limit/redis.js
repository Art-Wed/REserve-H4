'use strict'

// Read the server clock with the snapshot. Only commit if the key still
// contains that snapshot, otherwise repeat the same pure algorithm.
const read = `
local t = redis.call("TIME")
return {redis.call("GET", KEYS[1]) or "", t[1], t[2]}`
const commit = `
if (redis.call("GET", KEYS[1]) or "") ~= ARGV[1] then return 0 end
redis.call("PSETEX", KEYS[1], ARGV[2], ARGV[3])
return 1`

module.exports = class RedisStore {
  constructor (url, Redis) {
    this.client = new Redis(url, {
      lazyConnect: true,
      connectTimeout: 2000,
      commandTimeout: 3000,
      maxRetriesPerRequest: 1,
      autoResendUnfulfilledCommands: false
    })
    // Command failures propagate through update() to the HTTP handler.
    this.client.on('error', error => { this.lastError = error })
    this.pending = new Map()
  }

  async transact (key, ttl, change) {
    const client = this.client
    for (let attempt = 0; attempt < 100; ++attempt) {
      const [raw, seconds, micros] = await client.eval(read, 1, key)
      const now = Number(seconds) * 1000 + Math.floor(micros / 1000)
      const result = change(raw ? JSON.parse(raw) : undefined, now)
      if (await client.eval(commit, 1, key, raw, ttl, JSON.stringify(result.state))) return result
    }
    throw new Error('Redis contention limit exceeded')
  }

  async update (key, ttl, change) {
    // Serialize only callers for the same key on this instance.
    const previous = this.pending.get(key) || Promise.resolve()
    const task = previous.then(() => this.transact(key, ttl, change))
    const tail = task.catch(() => null)
    this.pending.set(key, tail)
    try {
      return await task
    } finally {
      if (this.pending.get(key) === tail) this.pending.delete(key)
    }
  }

  async close () {
    await Promise.all(this.pending.values())
    this.client.disconnect()
  }
}
