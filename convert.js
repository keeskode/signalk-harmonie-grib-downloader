// Converts the HARMONIE GRIB1 fields (kwbc, table 253) to standard GRIB2.
// Both editions use the same simple packing, so the data bits are copied unchanged.
const FIELDS = { // "param:levelType:level" -> [category, number, surfaceType, surfaceValue]
  '2:102:0': [3, 1, 101, 0], // pressure at sea level
  '52:105:2': [1, 1, 103, 2], // relative humidity
  '11:105:2': [0, 0, 103, 2], // temperature
  '33:105:10': [2, 2, 103, 10], // wind u
  '34:105:10': [2, 3, 103, 10], // wind v
  '61:1:0': [1, 8, 1, 0], // rain
  '180:1:0': [2, 22, 1, 0] // gust
}

const bytes = (n, value) => { const b = Buffer.alloc(n); b.writeUIntBE(value, 0, n); return b }
// GRIB signed integers are sign and magnitude
const readSigned = (b, at, n) => (b[at] & 0x80 ? -1 : 1) * (b.readUIntBE(at, n) % 2 ** (8 * n - 1))
const signed = (n, v) => bytes(n, v < 0 ? 2 ** (8 * n - 1) - v : v)
const section = (num, ...parts) => {
  const body = Buffer.concat(parts)
  return Buffer.concat([bytes(4, body.length + 5), bytes(1, num), body])
}
const stamp = d => Buffer.concat([bytes(2, d.getUTCFullYear()), Buffer.from([d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), 0])])

function ibmFloat (b, at) {
  const value = b.readUIntBE(at + 1, 3) * 2 ** (4 * ((b[at] & 0x7f) - 64) - 24)
  return b[at] & 0x80 ? -value : value
}

function convertMessage (msg) {
  let at = 8
  const next = () => { const s = msg.subarray(at, at + msg.readUIntBE(at, 3)); at += s.length; return s }
  const pds = next()
  const field = pds[3] === 253 && FIELDS[`${pds[8]}:${pds[9]}:${pds.readUInt16BE(10)}`]
  if (!field) return null
  if (!(pds[7] & 0x80)) throw new Error('GRIB has no grid definition')
  const gds = next()
  const bms = pds[7] & 0x40 ? next() : null
  const bds = next()
  if (gds[5] !== 0 || (gds[3] === 0 && gds[4] !== 255)) throw new Error('Grid is not a plain lat/lon grid')
  if (bds[3] & 0xd0) throw new Error('Unsupported GRIB packing')
  if (pds[17] !== 1 && (pds[18] || pds[19])) throw new Error('Forecast time unit is not hours')

  const [category, number, surface, level] = field
  const tri = pds[20]
  const step = tri === 10 ? pds.readUInt16BE(18) : tri === 0 ? pds[18] : pds[19]
  const rain = number === 8 && category === 1
  // rain is a rate in mm/h: store it as the amount over the preceding hour
  if (rain && step === 0) return null

  const ref = new Date(Date.UTC((pds[24] - 1) * 100 + pds[12], pds[13] - 1, pds[14], pds[15], pds[16]))
  const ni = gds.readUInt16BE(6)
  const nj = gds.readUInt16BE(8)
  const angle = o => signed(4, readSigned(gds, o, 3) * 1000)
  const lon = o => bytes(4, ((readSigned(gds, o, 3) + 360000) % 360000) * 1000)
  let points = ni * nj
  if (bms) {
    points = 0
    for (let i = 0; i < ni * nj; i++) points += (bms[6 + (i >> 3)] >> (7 - (i & 7))) & 1
  }
  // a constant field has no data bytes
  const bits = bds.length <= 12 ? 0 : bds[10]
  if (bds.length - 11 < Math.ceil(points * bits / 8)) throw new Error('Data section is too short')
  const reference = Buffer.alloc(4)
  reference.writeFloatBE(ibmFloat(bds, 6))

  const identification = section(1, bytes(2, 7), bytes(2, 0), Buffer.from([2, 0, 1]), stamp(ref), Buffer.from([0, 1]))
  const grid = section(3, bytes(1, 0), bytes(4, ni * nj), bytes(4, 0),
    bytes(1, 6), Buffer.alloc(15), bytes(4, ni), bytes(4, nj), bytes(4, 0), bytes(4, 0xffffffff),
    angle(10), lon(13), bytes(1, 0x30), angle(17), lon(20),
    bytes(4, gds.readUInt16BE(23) * 1000), bytes(4, gds.readUInt16BE(25) * 1000), bytes(1, gds[27]))
  const product = section(4, bytes(2, 0), bytes(2, rain ? 8 : 0), Buffer.from([category, number, 2, 0, 0, 0, 0, 0, 1]),
    bytes(4, rain ? step - 1 : step), Buffer.from([surface, 0]), bytes(4, level), Buffer.from([255, 255]), bytes(4, 0xffffffff),
    ...(rain
      ? [stamp(new Date(ref.getTime() + step * 3600000)), bytes(1, 1), bytes(4, 0), Buffer.from([1, 2, 1]), bytes(4, 1), bytes(1, 1), bytes(4, 0)]
      : []))
  const representation = section(5, bytes(4, points), bytes(2, 0), reference,
    signed(2, readSigned(bds, 4, 2)), signed(2, readSigned(pds, 26, 2)), Buffer.from([bits, 0]))
  const bitmap = bms ? section(6, bytes(1, 0), bms.subarray(6, 6 + Math.ceil(ni * nj / 8))) : section(6, bytes(1, 255))
  const data = section(7, bds.subarray(11, 11 + Math.ceil(points * bits / 8)))

  const body = Buffer.concat([identification, grid, product, representation, bitmap, data, Buffer.from('7777')])
  const head = Buffer.alloc(16)
  head.write('GRIB')
  head[7] = 2
  head.writeBigUInt64BE(BigInt(16 + body.length), 8)
  return Buffer.concat([head, body])
}

// Input must already be checked as a sequence of complete GRIB messages.
module.exports = function convert (file) {
  const out = []
  for (let at = 0; at < file.length;) {
    if (file[at + 7] !== 1) throw new Error('Expected a GRIB1 file')
    const length = file.readUIntBE(at + 4, 3)
    const message = convertMessage(file.subarray(at, at + length))
    if (message) out.push(message)
    at += length
  }
  if (!out.length) throw new Error('No known HARMONIE fields in this file')
  return Buffer.concat(out)
}
