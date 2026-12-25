'use strict'

const { $bodyCache } = require('../symbols')
const { createHash } = require('../node-api')

function digest (value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

async function bodyFields (request) {
  if (request[$bodyCache] === undefined) {
    const chunks = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > 65536) throw new RangeError('Body too large')
      chunks.push(chunk)
    }
    request[$bodyCache] = Buffer.concat(chunks)
  }
  const text = request[$bodyCache].toString()
  if (/^application\/x-www-form-urlencoded/i.test(request.headers['content-type'])) {
    return Object.fromEntries(new URLSearchParams(text))
  }
  return JSON.parse(text)
}

async function identify (request, fields) {
  const ip = request.socket.remoteAddress || 'local'
  const url = new URL(request.url, 'http://localhost')
  const body = fields.some(field => field.startsWith('body:')) ? await bodyFields(request) : {}
  const values = fields.map(field => {
    const [source, name] = field.split(':')
    if (source === 'ip') return ip
    if (source === 'header') return request.headers[name.toLowerCase()]
    if (source === 'cookie') {
      const cookies = String(request.headers.cookie || '').split(';').map(part => part.trim())
      const pair = cookies.find(part => part.startsWith(name + '='))
      return pair && pair.slice(name.length + 1)
    }
    if (source === 'query') return url.searchParams.get(name)
    return Object.prototype.hasOwnProperty.call(body, name) ? body[name] : null
  })
  if (!values.every(value => ['string', 'number'].includes(typeof value) && value !== '')) {
    throw new Error('Missing client identifier')
  }
  return { ip, values: values.map(String) }
}

module.exports = {
  digest,
  identify
}
