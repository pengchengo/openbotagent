const dgram = require('node:dgram')
const os = require('node:os')
const { isIPv4 } = require('node:net')

const group = '224.0.0.251'
const mdnsPort = 5353
const service = '_openbot._tcp.local'
const instance = 'OPEN_BOT_CONTROLLER.' + service
const host = 'openbot-pc-' + os.hostname().replace(/[^a-z0-9-]/gi, '-').slice(0, 40).toLowerCase() + '.local'

function name (value) {
  const labels = value.split('.').map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)]))
  return Buffer.concat([...labels, Buffer.from([0])])
}

function record (owner, type, data, ttl) {
  const header = Buffer.alloc(10)
  header.writeUInt16BE(type)
  header.writeUInt16BE(type === 12 ? 1 : 0x8001, 2)
  header.writeUInt32BE(ttl, 4)
  header.writeUInt16BE(data.length, 8)
  return Buffer.concat([name(owner), header, data])
}

function announcement (address, port, ttl) {
  const srv = Buffer.alloc(6)
  srv.writeUInt16BE(port, 4)
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0x8400, 2)
  header.writeUInt16BE(4, 6)
  return Buffer.concat([
    header,
    record(service, 12, name(instance), ttl),
    record(instance, 33, Buffer.concat([srv, name(host)]), ttl),
    record(instance, 16, Buffer.from([0]), ttl),
    record(host, 1, Buffer.from(address.split('.').map(Number)), ttl)
  ])
}

module.exports = function advertise (port, preferredAddress) {
  const addresses = Object.values(os.networkInterfaces()).flat()
    .filter(entry => entry.family === 'IPv4' && !entry.internal)
    .map(entry => entry.address)
  const address = preferredAddress || addresses[0]
  if (!isIPv4(address) || !addresses.includes(address)) {
    console.warn('Discovery unavailable. Select a local IPv4 address. Available:', addresses.join(', '))
    return
  }
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  let ready = false
  let timer
  const send = ttl => socket.send(announcement(address, port, ttl), mdnsPort, group, error => {
    if (error) console.warn('mDNS send:', error.message)
  })
  const names = [service, instance, host].map(value => name(value.toLowerCase()).toString('latin1'))
  socket.on('message', packet => {
    if (packet.length >= 12 && !(packet[2] & 0x80) && names.some(value => packet.toString('latin1').toLowerCase().includes(value))) send(120)
  })
  socket.on('error', error => console.warn('mDNS:', error.message))
  socket.bind(mdnsPort, () => {
    try {
      socket.addMembership(group, address)
      socket.setMulticastInterface(address)
      socket.setMulticastTTL(255)
      ready = true
      send(120)
      timer = setInterval(() => send(120), 15000)
      console.log('Advertising OPEN_BOT_CONTROLLER at ' + address + ':' + port)
    } catch (error) {
      console.warn('mDNS setup:', error.message)
    }
  })
  return {
    close () {
      clearInterval(timer)
      if (ready) socket.send(announcement(address, port, 0), mdnsPort, group, () => socket.close())
      else socket.close()
    }
  }
}