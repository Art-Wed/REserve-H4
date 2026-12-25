'use strict'

// No await between read and write. A single sweep per store bounds idle state.
module.exports = class MemoryStore {
  constructor (clock = Date.now) {
    this.clock = clock
    this.entries = new Map()
    this.nextSweep = 0
  }

  update (key, ttl, change) {
    const now = this.clock()
    if (now >= this.nextSweep) {
      this.nextSweep = now + 30000
      for (const [name, entry] of this.entries) {
        if (entry.expires <= now) this.entries.delete(name)
      }
    }
    const old = this.entries.get(key)
    const result = change(old && old.state, now)
    this.entries.set(key, { state: result.state, expires: now + ttl })
    return result
  }

  close () {
    this.entries.clear()
  }
}
