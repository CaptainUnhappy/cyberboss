import { createHash } from 'node:crypto'
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const [videoUrl, outputArgument, qualityArgument = '16'] = process.argv.slice(2)
if (!videoUrl || !outputArgument) throw new Error('Usage: node run-public-download.mjs <video-url> <output-directory> [qn]')
const directory = resolve(outputArgument)
const toolDirectory = dirname(fileURLToPath(import.meta.url))
const source = await readFile(join(toolDirectory, 'berry-589878.user.js'), 'utf8')
const sourceRecord = JSON.parse(await readFile(join(toolDirectory, 'source.json'), 'utf8'))
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
if (digest(source) !== sourceRecord.sha256) throw new Error('Downloaded userscript differs from source record')
const names = ['apiJson', 'fetchDirectPlayData', 'directEntryUrls', 'directFileExtension', 'requestDirectFile', 'downloadDirectEntry', 'tryDirectMuxedDownload']
const functions = names.map((name) => {
  const match = source.match(new RegExp(`^  (?:async )?function ${name}\\b[\\s\\S]*?^  }`, 'm'))
  if (!match) throw new Error(`Function boundary not found: ${name}`)
  return { name, code: match[0], sha256: digest(match[0]) }
})
const qualitySource = source.match(/^  const QUALITY_FALLBACK = \[[\s\S]*?^  \];/m)?.[0]
if (!qualitySource) throw new Error('Quality table not found')
await mkdir(join(directory, 'records'), { recursive: true })
const aid = new URL(videoUrl).pathname.match(/\/av(\d+)/)?.[1]
if (!aid) throw new Error('Expected an av video URL')
const baseHeaders = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36', Referer: videoUrl }
const metaResponse = await fetch(`https://api.bilibili.com/x/web-interface/view?aid=${aid}`, { headers: baseHeaders, signal: AbortSignal.timeout(20000) })
const metadata = await metaResponse.json()
if (metadata.code !== 0) throw new Error(`Video metadata: ${metadata.code} ${metadata.message}`)
const item = { bvid: metadata.data.bvid, cid: metadata.data.pages[0].cid }
const requests = []
let apiNumber = 0
let downloadNumber = 0
let lastProgressAt = 0
const startedAt = new Date().toISOString()
const apiFetch = async (url, options = {}) => {
  if (new URL(url).hostname !== 'api.bilibili.com') throw new Error('Unexpected API host')
  const response = await fetch(url, { ...options, credentials: 'omit', headers: { ...baseHeaders, ...options.headers }, signal: AbortSignal.timeout(25000) })
  const text = await response.text()
  const file = `records/berry-playurl-${String(++apiNumber).padStart(2, '0')}.json`
  await writeFile(join(directory, file), text, { flag: 'wx' })
  const body = JSON.parse(text)
  requests.push({ kind: 'api', url, status: response.status, apiCode: body.code, rawFile: file, sha256: digest(text), cookieSent: false, quality: body.data?.quality })
  return new Response(text, { status: response.status, headers: response.headers })
}
const GM_download = (options) => {
  const attempt = ++downloadNumber
  const temporary = join(directory, `video.download-${attempt}.part`)
  ;(async () => {
    const url = new URL(options.url)
    if (!/(^|\.)bilivideo\.(com|cn)$/.test(url.hostname)) throw new Error(`Unexpected media host: ${url.hostname}`)
    const response = await fetch(url, { headers: { ...baseHeaders, ...options.headers }, credentials: 'omit', signal: AbortSignal.timeout(120000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const total = Number(response.headers.get('content-length') ?? 0)
    const record = { kind: 'media', host: url.host, status: response.status, contentLength: total, cookieSent: false }
    requests.push(record)
    const file = await open(temporary, 'wx')
    const hash = createHash('sha256')
    let loaded = 0
    try {
      for await (const chunk of response.body) {
        loaded += chunk.byteLength
        if (loaded > 512 * 1024 * 1024) throw new Error('Bounded download exceeds 512 MiB')
        await file.write(chunk)
        hash.update(chunk)
        options.onprogress?.({ loaded, total })
        if (Date.now() - lastProgressAt >= 5000) {
          lastProgressAt = Date.now()
          console.log(JSON.stringify({ stage: 'download', loaded, total }))
        }
      }
      await file.sync()
    } finally {
      await file.close()
    }
    if (total && loaded !== total) throw new Error(`Download length mismatch: ${loaded}/${total}`)
    const target = join(directory, basename(options.name))
    await rename(temporary, target)
    Object.assign(record, { bytes: loaded, sha256: hash.digest('hex'), path: target })
    options.onload?.()
  })().catch((error) => {
    requests.push({ kind: 'media-failure', attempt, reason: error.message, temporary })
    options.onerror?.({ message: error.message })
  })
}

const context = vm.createContext({
  URL,
  console,
  fetch: apiFetch,
  GM_download,
  location: { href: videoUrl },
  setStatus: (message) => console.log(JSON.stringify({ stage: 'userscript', message })),
  setProgress: () => {},
  buildBaseName: () => 'video',
  formatBytes: (bytes) => String(bytes),
})
vm.runInContext(`${qualitySource}\n${functions.map((item) => item.code).join('\n')}\nglobalThis.executeDirect = tryDirectMuxedDownload`, context)
let success = false
let error = null
try {
  success = await context.executeDirect(item, 1, 1, Number(qualityArgument), 'auto', `${qualityArgument}`)
  if (!success) throw new Error('Original userscript rejected direct route; DASH route would be required')
} catch (failure) {
  error = failure.message
}
const receipt = {
  startedAt,
  finishedAt: new Date().toISOString(),
  success,
  error,
  video: { aid, ...item, title: metadata.data.title, duration: metadata.data.duration, owner: metadata.data.owner?.name },
  requestedQuality: Number(qualityArgument),
  source: { ...sourceRecord, version: source.match(/^\/\/ @version\s+(.+)$/m)?.[1], originalFunctions: functions.map(({ name, sha256 }) => ({ name, sha256 })) },
  execution: 'Exact original direct-download functions evaluated unchanged in Node vm. UI filename/progress and GM_download are local adapters; browser extension was not installed.',
  requests,
}
await writeFile(join(directory, 'records/download-receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ success, error, directory, media: requests.filter((item) => item.kind === 'media') }, null, 2))
if (!success) process.exitCode = 1
