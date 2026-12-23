const path = require('node:path')
const fs = require('node:fs/promises')
const { Readable } = require('node:stream')
const { createHash } = require('node:crypto')
const convert = require('./convert')
const writeForRouter = require('./router')
const FORMAT = 'v3' // change this to convert the same file again

const SOURCE = 'harmonie-knmi'
const DEFAULT_URL = 'https://harmonie-files.s3.eu-west-1.amazonaws.com/download/harmonie_xy_{date}_{hour}.grb'
const registry = Symbol.for('macjl.forecast-datasets.catalogues.v1')

// Newest first. Starts a few hours ahead in case names are not in UTC.
function candidates (template, now, lookback) {
  const top = Math.floor(now / 3600000) + 3
  return Array.from({ length: lookback + 4 }, (_, i) => {
    const iso = new Date((top - i) * 3600000).toISOString()
    return template.replace('{date}', iso.slice(0, 10)).replace('{hour}', iso.slice(11, 13))
  })
}

async function findNewest (urls, signal) {
  for (const url of urls) {
    const res = await fetch(url, { method: 'HEAD', signal })
    // S3 answers 403 or 404 for a file that does not exist
    if (res.status === 403 || res.status === 404) continue
    if (!res.ok) throw new Error(`Server answered ${res.status}`)
    const tag = res.headers.get('etag') || res.headers.get('last-modified') || res.headers.get('content-length')
    return { url, signature: `${FORMAT} ${url} ${tag}` }
  }
  throw new Error('No GRIB file found. Check the URL pattern.')
}

function checkGrib (buf) {
  let offset = 0
  while (offset < buf.length) {
    if (buf.length - offset < 16 || buf.toString('ascii', offset, offset + 4) !== 'GRIB') throw new Error('Not a GRIB file')
    const edition = buf[offset + 7]
    const length = edition === 1 ? buf.readUIntBE(offset + 4, 3)
      : edition === 2 ? Number(buf.readBigUInt64BE(offset + 8)) : 0
    if (!length || offset + length > buf.length || buf.toString('ascii', offset + length - 4, offset + length) !== '7777') {
      throw new Error('Truncated or unsupported GRIB file')
    }
    offset += length
  }
  if (!offset) throw new Error('Empty file')
}

module.exports = function (app) {
  let timer, abort, running

  async function check (options) {
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(600000)])
    const dataDir = app.getDataDirPath()
    const catalogue = globalThis[registry]?.get(path.dirname(dataDir))
    if (!catalogue) throw new Error('Waiting for Forecast Dataset Provider (is it enabled?)')

    const stateFile = path.join(dataDir, 'last.json')
    const last = await fs.readFile(stateFile, 'utf8').then(JSON.parse).catch(() => ({}))
    let stored = false
    try { stored = Boolean(last.datasetId && catalogue.dataset(last.datasetId)) } catch {}

    const newest = await findNewest(candidates(options.urlPattern || DEFAULT_URL, Date.now(), options.lookbackHours || 24), signal)
    const name = newest.url.split('/').pop()
    if (stored && newest.signature === last.signature) return app.setPluginStatus(`Up to date: ${name}`)

    app.setPluginStatus(`Downloading ${name}`)
    const res = await fetch(newest.url, { signal })
    if (!res.ok) throw new Error(`Download failed: ${res.status}`)
    const raw = Buffer.from(await res.arrayBuffer())
    checkGrib(raw)
    const data = convert(raw)
    await writeForRouter(data, options.routerFolder)

    const publication = await catalogue.begin({
      kind: 'forecast',
      format: 'grib2',
      producer: 'signalk-grib-downloader', // needed for a fixed Weather API provider name
      requested: { source: SOURCE },
      metadata: { name: `HARMONIE KNMI (${name})`, model: 'HARMONIE' },
      expiresInSeconds: 24 * 3600,
      assets: [{ id: 'harmonie', size: data.length, sha256: createHash('sha256').update(data).digest('hex') }]
    })
    let dataset
    try {
      await catalogue.upload(publication.id, 'harmonie', Readable.from([data], { objectMode: false }), signal)
      dataset = await catalogue.commit(publication.id)
    } catch (error) {
      await catalogue.abort(publication.id).catch(() => {})
      throw error
    }
    await fs.mkdir(dataDir, { recursive: true })
    await fs.writeFile(stateFile, JSON.stringify({ signature: newest.signature, datasetId: dataset.id }))
    // keep only the newest run on disk
    if (stored) await catalogue.remove(last.datasetId).catch(e => app.debug(e.message))
    app.setPluginStatus(`Published ${name}`)
  }

  return {
    id: 'signalk-harmonie-grib-downloader',
    name: 'HARMONIE GRIB Downloader',
    schema: {
      type: 'object',
      properties: {
        routerFolder: { type: 'string', title: 'GRIB folder for Weather Router Plus', default: '~/.signalk/gribs' },
        urlPattern: { type: 'string', title: 'URL pattern ({date} and {hour})', default: DEFAULT_URL },
        checkMinutes: { type: 'number', title: 'Check every (minutes)', default: 10, minimum: 1 },
        lookbackHours: { type: 'integer', title: 'Search back (hours)', default: 24, minimum: 1, maximum: 72 }
      }
    },
    start (options) {
      abort = new AbortController()
      const tick = () => {
        if (running) return
        running = check(options)
          .catch(e => { if (!abort.signal.aborted) app.setPluginError(e.message) })
          .finally(() => { running = undefined })
      }
      const first = setTimeout(tick, 15000)
      const every = setInterval(tick, (options.checkMinutes || 10) * 60000)
      timer = { tick, stop: () => { clearTimeout(first); clearInterval(every) } }
    },
    async stop () {
      timer?.stop()
      abort?.abort()
      await running
    }
  }
}
