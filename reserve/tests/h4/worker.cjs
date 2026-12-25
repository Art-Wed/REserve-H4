'use strict'

const reserve = require(process.env.H4_DIST ? '../../dist' : '../../src')
const config = JSON.parse(process.argv[2])
const server = reserve.serve({
  hostname: '127.0.0.1',
  port: 0,
  'rate-limit': config,
  mappings: [
    {
      match: '/slow',
      custom: async () => {
        process.send('busy')
        await new Promise(resolve => setTimeout(resolve, 2100))
        return 200
      }
    },
    { status: 200 }
  ]
})
server.on('error', ({ reason }) => { throw reason })
server.on('ready', ({ port }) => process.send(port))
server.on('rate-limit-reset', () => { if (process.connected) process.send('reset') })
process.once('disconnect', async () => { await server.close({ force: true }) })
