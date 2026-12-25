'use strict'

// All time values are milliseconds. An operation is replayable on Redis conflicts.
function fixed (state, now, { limit, windowMs }) {
  const end = now - now % windowMs + windowMs
  const reset = !!state && state.end !== end
  const count = !state || reset ? 0 : state.count
  const allowed = count < limit
  const current = count + Number(allowed)
  return { state: { end, count: current }, allowed, current, reset, wait: end - now }
}

function sliding (state = [], now, { limit, windowMs }) {
  const recent = state.filter(time => time > now - windowMs)
  const reset = recent.length < state.length
  const allowed = recent.length < limit
  if (allowed) recent.push(now)
  return { state: recent, allowed, current: recent.length, reset, wait: recent[0] + windowMs - now }
}

// One token costs windowMs units. Each millisecond restores 'limit' units.
function bucket (state, now, { limit, windowMs }) {
  const capacity = windowMs * limit
  const available = state ? Math.min(capacity, state.credit + (now - state.time) * limit) : capacity
  const allowed = available >= windowMs
  const credit = allowed ? available - windowMs : available
  return {
    state: { credit, time: now },
    allowed,
    current: limit - Math.floor(credit / windowMs),
    reset: !!state && available === capacity,
    wait: Math.ceil((windowMs - credit) / limit)
  }
}

// A unique lease keeps an aborted request from releasing somebody else's slot.
function concurrent (state = {}, now, { limit, windowMs }, action, id) {
  const leases = {}
  for (const [name, until] of Object.entries(state)) {
    if (until > now) leases[name] = until
  }
  const active = Object.keys(leases).length
  const allowed = action !== 'take' || active < limit
  if (action === 'release') {
    delete leases[id]
  } else if (allowed && (action === 'take' || leases[id])) {
    leases[id] = now + windowMs
  }
  const current = Object.keys(leases).length
  return {
    state: leases,
    allowed,
    current,
    wait: 1000,
    reset: current < Object.keys(state).length || active < Object.keys(state).length
  }
}

module.exports = new Map([
  ['fixed-window', fixed],
  ['sliding-window', sliding],
  ['token-bucket', bucket],
  ['concurrent', concurrent]
])
