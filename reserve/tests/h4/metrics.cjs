'use strict'

module.exports = server => {
  for (const event of ['rate-limit-update', 'rate-limit-warning', 'rate-limit-reset', 'rate-limit-exceeded']) {
    server.on(event, ({ key, current, limit, blocked, reason }) => {
      console.log(event, key.slice(-12), current + '/' + limit, 'blocked=' + blocked, reason)
    })
  }
}
