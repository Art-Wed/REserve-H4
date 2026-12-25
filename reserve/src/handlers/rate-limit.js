'use strict'

const { randomBytes } = require('../node-api')
const { log } = require('../console')
const { $configuration, $handlerPrefix, $requestContext, $mappingHandler } = require('../symbols')
const {
  EVENT_RATE_UPDATE,
  EVENT_RATE_RESET,
  EVENT_RATE_WARNING,
  EVENT_RATE_EXCEEDED
} = require('../event')
const { digest, identify } = require('../rate-limit/identity')
const { options, storeFor, globalRule } = require('../rate-limit/settings')
const algorithms = require('../rate-limit/algorithms')

const instances = new WeakMap()

async function validate (mapping, api) {
  const configuration = api[$configuration]
  const local = mapping['rate-limit']
  if (!local || typeof local !== 'object' || Array.isArray(local)) throw new Error('Invalid rate-limit mapping')
  const rule = options(configuration['rate-limit'], local)
  let instance = instances.get(configuration)
  if (!instance) {
    instance = { stores: new Map(), policies: new WeakMap(), blocked: 0 }
    instances.set(configuration, instance)
  }
  const store = await storeFor(rule, instance.stores, mapping.cwd)
  const scope = mapping[globalRule] ? 'global' : [String(mapping.match), mapping.method, local.id]
  const prefix = rule.prefix + ':' + digest([scope, rule.key, rule.algorithm, rule.limit, rule.windowMs])
  instance.policies.set(mapping, { rule, store, prefix })
  // Do not interpolate credentials or expose store objects to redirect listeners.
  mapping[$mappingHandler].redirect = true
}

async function close (configuration) {
  const instance = instances.get(configuration)
  if (instance) {
    for (const store of instance.stores.values()) {
      if (store.close) await store.close()
    }
    instances.delete(configuration)
  }
}

function track (request, response, interval, update, report) {
  const timer = setInterval(() => update('renew').catch(report), interval)
  function release () {
    clearInterval(timer)
    response.removeListener('finish', release)
    response.removeListener('close', release)
    request.removeListener('aborted', release)
    update('release').catch(report)
  }
  response.once('finish', release)
  response.once('close', release)
  request.once('aborted', release)
  if (request.aborted || response.destroyed) release()
}

async function redirect ({ mapping, request, response }) {
  const context = request[$requestContext]
  if (context.rateChecked) return
  context.rateChecked = true
  const instance = instances.get(context.configuration)
  const { rule, store, prefix } = instance.policies.get(mapping)
  const { limit, windowMs, algorithm } = rule
  let client
  try {
    client = await identify(request, rule.key)
  } catch (e) {
    return e instanceof RangeError ? 413 : 400
  }
  const { ip, values } = client
  const key = prefix + ':' + digest(values)
  const metrics = { id: context.id, key, algorithm, limit, current: 0 }
  const emit = (event, reason) => context.emit(event, metrics, { reason, blocked: instance.blocked })
  const reject = (reason, wait) => {
    ++instance.blocked
    emit(EVENT_RATE_EXCEEDED, reason)
    if (rule.log) log('RATE_LIMIT ' + key + ' ' + reason)
    response.setHeader('Retry-After', String(Math.max(1, Math.ceil(wait / 1000))))
    if (rule.onExceeded) return rule.onExceeded
    response.writeHead(429)
    response.end('Too Many Requests')
  }
  const listed = list => list.some(entry => Array.isArray(entry)
    ? JSON.stringify(entry) === JSON.stringify(values)
    : entry === ip)
  if (listed(rule.blacklist)) return reject('blacklist', windowMs)
  if (listed(rule.whitelist)) return

  const apply = algorithms.get(algorithm)
  const lease = algorithm === 'concurrent' && randomBytes(16).toString('hex')
  const update = async action => {
    const result = await store.update(key, windowMs * 2, (state, now) => apply(state, now, rule, action, lease))
    metrics.current = result.current
    if (result.reset) emit(EVENT_RATE_RESET, action)
    if (action !== 'renew') emit(EVENT_RATE_UPDATE, action)
    return result
  }
  const report = () => log('RATE_LIMIT ' + key + ' store-unavailable')
  let result
  try {
    result = await update('take')
  } catch (e) {
    report()
    return 503
  }
  if (!result.allowed) return reject(algorithm, result.wait)
  if (result.current >= limit * rule.warningAt) emit(EVENT_RATE_WARNING, algorithm)
  if (algorithm === 'concurrent') track(request, response, Math.floor(windowMs / 3), update, report)
}

module.exports = {
  [$handlerPrefix]: 'rate-limit',
  validate,
  redirect,
  close
}
