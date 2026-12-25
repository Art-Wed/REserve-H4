'use strict'

const { join } = require('../node-api')
const smartImport = require('../helpers/smartImport')
const algorithms = require('./algorithms')
const MemoryStore = require('./memory')
const RedisStore = require('./redis')

const globalRule = Symbol('global rate limit')

const defaults = {
  algorithm: 'fixed-window',
  limit: 100,
  windowMs: 60000,
  store: 'memory',
  redisUrl: 'redis://127.0.0.1:6379',
  prefix: 'reserve',
  key: 'ip',
  whitelist: [],
  blacklist: [],
  warningAt: 0.8,
  log: true
}

function options (global, local) {
  const rule = { ...defaults, ...global, ...local }
  const { algorithm, limit, windowMs, warningAt, onExceeded } = rule
  rule.key = [].concat(rule.key)
  if (!algorithms.has(algorithm) ||
      !Number.isSafeInteger(limit) || limit < 1 ||
      !Number.isSafeInteger(windowMs) || windowMs < 1 ||
      !Number.isSafeInteger(limit * windowMs) || windowMs > 2147483647 ||
      (algorithm === 'concurrent' && windowMs < 1000) ||
      !(warningAt > 0 && warningAt <= 1) ||
      !rule.key.length || !rule.key.every(name => /^(ip|(header|query|body|cookie):[^:\s]+)$/.test(name)) ||
      !Array.isArray(rule.whitelist) || !Array.isArray(rule.blacklist) ||
      (onExceeded !== undefined && !/^\//.test(onExceeded))) {
    throw new Error('Invalid rate-limit settings')
  }
  return rule
}

// Put specific rules ahead of the optional catch-all. Normal mappings keep
// their relative order. No rate-limit configuration means no extra handler.
function prepare (configuration, mappings) {
  const global = configuration['rate-limit']
  const rules = []
  const targets = []
  for (const mapping of mappings) {
    if (mapping[globalRule]) continue
    if (mapping['rate-limit'] === undefined) {
      targets.push(mapping)
    } else {
      if (Object.keys(configuration.handlers).some(type => type !== 'rate-limit' && mapping[type] !== undefined)) {
        throw new Error('Use a separate rate-limit mapping')
      }
      rules.push(mapping)
    }
  }
  if (global !== undefined) {
    if (!global || typeof global !== 'object' || Array.isArray(global)) throw new Error('Invalid global rate-limit')
    rules.push({ 'rate-limit': {}, [globalRule]: true })
  }
  return rules.length ? rules.concat(targets) : mappings
}

async function storeFor (rule, stores, cwd) {
  const { store, redisUrl } = rule
  const name = store === 'redis' ? 'redis:' + redisUrl : store
  if (!stores.has(name)) {
    let instance
    if (store === 'memory') instance = new MemoryStore()
    else if (store === 'redis') instance = new RedisStore(redisUrl, await smartImport('ioredis'))
    else if (typeof store === 'string' && store.startsWith('./')) {
      const create = await smartImport(join(cwd, store))
      instance = create()
    } else instance = store
    if (!instance || typeof instance.update !== 'function') throw new Error('Invalid rate-limit store')
    stores.set(name, instance)
  }
  return stores.get(name)
}

module.exports = {
  globalRule,
  options,
  prepare,
  storeFor
}
