// Writes a run the way signalk-grib-downloader 0.3 did, which is what
// Weather Router Plus reads. The router only accepts known model names,
// so HARMONIE is filed as "arome-002".
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs/promises')

const NAME = 'arome-002'
const KEEP = 2

module.exports = async function writeForRouter (grib2, root) {
  const dir = path.join((root || '~/.signalk/gribs').replace(/^~(?=\/|$)/, os.homedir()), NAME)
  await fs.mkdir(dir, { recursive: true })

  // run time from section 1 of the first message, last forecast hour from all of them
  const two = n => String(n).padStart(2, '0')
  const stamp = `${grib2.readUInt16BE(28)}${two(grib2[30])}${two(grib2[31])}T${two(grib2[32])}`
  let last = 0
  for (let at = 0; at < grib2.length; at += Number(grib2.readBigUInt64BE(at + 8))) {
    let s = at + 16
    while (grib2[s + 4] !== 4) s += grib2.readUInt32BE(s)
    const rain = grib2.readUInt16BE(s + 7) === 8
    last = Math.max(last, grib2.readUInt32BE(s + 18) + (rain ? 1 : 0))
  }

  const marker = path.join(dir, `.run-${stamp}.complete`)
  const file = path.join(dir, `${NAME}__${stamp}__SP1_00H${two(last)}H.grb2`)
  await fs.rm(marker, { force: true })
  await fs.writeFile(`${file}.tmp`, grib2)
  await fs.rename(`${file}.tmp`, file)
  await fs.writeFile(marker, '')

  const runs = (await fs.readdir(dir)).map(f => /^\.run-(\d{8}T\d{2})\.complete$/.exec(f)?.[1]).filter(Boolean).sort()
  for (const old of runs.slice(0, -KEEP)) {
    for (const f of await fs.readdir(dir)) {
      if (f.includes(old)) await fs.rm(path.join(dir, f), { force: true })
    }
  }
}
