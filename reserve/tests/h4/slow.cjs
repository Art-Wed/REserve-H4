'use strict'

module.exports = async () => {
  await new Promise(resolve => setTimeout(resolve, 2000))
  return ['done']
}
