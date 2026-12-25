'use strict'

// Educational store for a bounded set of clients. No asynchronous gap
// between reading and replacing the value for a key.
module.exports = () => {
  const rows = new Map()
  return {
    update (key, ttl, change) {
      const now = Date.now()
      const row = rows.get(key)
      const result = change(row && row.until > now ? row.state : undefined, now)
      rows.set(key, { state: result.state, until: now + ttl })
      return result
    },
    close () { rows.clear() }
  }
}
