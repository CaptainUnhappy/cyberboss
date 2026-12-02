import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [videoUrl, outputArgument] = process.argv.slice(2)
const aid = videoUrl && new URL(videoUrl).pathname.match(/\/av(\d+)/)?.[1]
if (!aid || !outputArgument) {
  throw new Error('Usage: node fetch-comments.mjs https://www.bilibili.com/video/av<AID>/ <output-directory>')
}

const outputDirectory = resolve(outputArgument)
const repoDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../beefreely')
const startedAt = new Date().toISOString()
const headers = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
  Referer: videoUrl,
}
const table = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41,
  13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34,
  44, 52,
]
const requests = []
const issues = []
const comments = new Map()
const roots = new Map()
const threadChecks = []
const pause = (milliseconds) => new Promise((accept) => setTimeout(accept, milliseconds))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const saveJson = (name, value) => writeFile(join(outputDirectory, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
const publicId = (item, name) => String(item?.[`${name}_str`] ?? item?.[name] ?? '')
let lastRequestAt = 0
let mixinKey = ''
let mainEnded = false
let mainReportedCount = null
let mainPages = 0
let video = null

await mkdir(join(outputDirectory, 'raw'), { recursive: true })
const provenance = { ...JSON.parse(await readFile(join(repoDirectory, 'PORTABLE-SOURCE.json'), 'utf8')), version: '3.0.2', sourceFiles: [], implementation: 'Portable cookie-free WBI comment reader; fixed upstream source snapshot; no Git needed' }
for (const source of ['src/bilibili/shared/hooks.ts', 'src/utils/wbi-sign.ts']) {
  provenance.sourceFiles.push({ path: source, sha256: sha256(await readFile(join(repoDirectory, source))) })
}

async function requestJson(label, endpoint, params = {}, signed = false) {
  if (requests.length >= 160) throw new Error('Bounded run stopped at 160 requests')
  await pause(Math.max(0, 650 - (Date.now() - lastRequestAt)))
  lastRequestAt = Date.now()
  const values = signed ? { ...params, wts: Math.round(Date.now() / 1000) } : params
  const query = Object.keys(values).sort().map((key) => {
    const value = signed ? String(values[key]).replace(/[!'()*]/g, '') : String(values[key])
    return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`
  }).join('&')
  const signature = signed ? `&w_rid=${createHash('md5').update(query + mixinKey).digest('hex')}` : ''
  const url = `https://api.bilibili.com${endpoint}?${query}${signature}`
  const evidence = { label, url, requestedAt: new Date().toISOString(), credentials: 'omit', cookieSent: false }
  requests.push(evidence)
  try {
    const response = await fetch(url, { headers, credentials: 'omit', signal: AbortSignal.timeout(20000) })
    const raw = await response.text()
    evidence.httpStatus = response.status
    evidence.sha256 = sha256(raw)
    const file = `raw/${String(requests.length).padStart(3, '0')}-${label}.json`
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      evidence.rawFile = file.replace(/\.json$/, '.txt')
      await writeFile(join(outputDirectory, evidence.rawFile), raw, { flag: 'wx' })
      throw new Error(`HTTP ${response.status}: response is not JSON`)
    }
    evidence.rawFile = file
    evidence.apiCode = body.code
    evidence.message = body.message
    await writeFile(join(outputDirectory, file), raw, { flag: 'wx' })
    console.log(JSON.stringify({ request: label, http: response.status, code: body.code }))
    return body
  } catch (error) {
    evidence.error = { message: error.message, code: error.cause?.code ?? null }
    throw error
  }
}

function collect(reply, root = null, origin = 'main') {
  const id = publicId(reply, 'rpid')
  if (!id) return
  const rootId = root ? publicId(root, 'rpid') : id
  const existing = comments.get(id)
  const item = {
    id,
    rootId,
    parentId: publicId(reply, 'parent'),
    level: root ? 'reply' : 'root',
    userId: publicId(reply.member, 'mid'),
    userName: reply.member?.uname ?? '',
    message: reply.content?.message ?? '',
    likes: reply.like ?? 0,
    createdAtUnix: reply.ctime ?? null,
    createdAtShanghai: reply.ctime ? new Date(reply.ctime * 1000).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) : null,
    replyCount: Number(reply.rcount ?? reply.count ?? 0),
    url: `${videoUrl}#reply${id}`,
    observedIn: [...new Set([...(existing?.observedIn ?? []), origin])],
  }
  comments.set(id, item)
  if (!root) roots.set(id, reply)
  for (const child of reply.replies ?? []) collect(child, root ?? reply, `${origin}:preview`)
}

try {
  const view = await requestJson('video', '/x/web-interface/view', { aid })
  if (view.code !== 0) throw new Error(`Video metadata: ${view.code} ${view.message}`)
  video = {
    aid,
    bvid: view.data.bvid,
    title: view.data.title,
    owner: { id: String(view.data.owner?.mid ?? ''), name: view.data.owner?.name ?? '' },
    publishedAtUnix: view.data.pubdate,
    reportedComments: view.data.stat?.reply ?? null,
    sourceUrl: videoUrl,
  }
  const nav = await requestJson('nav', '/x/web-interface/nav')
  const keys = nav.data?.wbi_img
  if (!keys?.img_url || !keys?.sub_url) throw new Error('Anonymous nav response did not include WBI image keys')
  const stem = (url) => new URL(url).pathname.split('/').pop().split('.')[0]
  const sourceKey = stem(keys.img_url) + stem(keys.sub_url)
  mixinKey = table.map((index) => sourceKey[index]).join('').slice(0, 32)

  let offset = ''
  const seenOffsets = new Set()
  for (let page = 1; page <= 30; page++) {
    const body = await requestJson(`main-${String(page).padStart(2, '0')}`, '/x/v2/reply/wbi/main', {
      oid: aid, type: 1, mode: 3, plat: 1, pagination_str: JSON.stringify({ offset }),
    }, true)
    if (body.code !== 0) throw new Error(`Main comments: ${body.code} ${body.message}`)
    mainPages = page
    const data = body.data ?? {}
    mainReportedCount = data.cursor?.all_count ?? mainReportedCount
    for (const reply of data.top_replies ?? []) collect(reply, null, `main-${page}:pinned`)
    for (const reply of [data.upper?.top, data.top?.upper, data.top?.admin, data.top?.vote].filter(Boolean)) {
      collect(reply, null, `main-${page}:pinned`)
    }
    for (const reply of data.replies ?? []) collect(reply, null, `main-${page}`)
    if (data.cursor?.is_end) {
      mainEnded = true
      break
    }
    const nextOffset = data.cursor?.pagination_reply?.next_offset
    if (!nextOffset || nextOffset === offset || seenOffsets.has(nextOffset)) {
      issues.push({ stage: 'main', reason: 'Pagination did not supply a new offset', page })
      break
    }
    seenOffsets.add(nextOffset)
    offset = nextOffset
  }
  if (!mainEnded && !issues.some((issue) => issue.stage === 'main')) issues.push({ stage: 'main', reason: 'Page limit reached' })

  for (const [rootId, root] of roots) {
    const advertisedCount = Number(root.rcount ?? root.count ?? 0)
    if (advertisedCount <= 0) continue
    const check = { rootId, advertisedCount, apiReportedCount: null, pages: 0, ended: false, fetchedUnique: 0 }
    threadChecks.push(check)
    try {
      for (let page = 1; page <= 30; page++) {
        const body = await requestJson(`thread-${rootId}-${String(page).padStart(2, '0')}`, '/x/v2/reply/reply', {
          oid: aid, type: 1, root: rootId, pn: page, ps: 20,
        })
        if (body.code !== 0) throw new Error(`Replies: ${body.code} ${body.message}`)
        check.pages = page
        const data = body.data ?? {}
        if (data.root) collect(data.root, null, `thread-${rootId}-${page}:root`)
        for (const reply of data.replies ?? []) collect(reply, root, `thread-${rootId}-${page}`)
        const total = Number(data.page?.count ?? advertisedCount)
        const size = Number(data.page?.size ?? 20)
        check.apiReportedCount = total
        if (page * size >= total || !(data.replies?.length)) {
          check.ended = true
          break
        }
      }
      if (!check.ended) issues.push({ stage: 'thread', rootId, reason: 'Page limit reached' })
    } catch (error) {
      issues.push({ stage: 'thread', rootId, reason: error.message })
      if (/(-352|-412|429|访问权限|风控)/.test(error.message)) throw error
    }
    check.fetchedUnique = [...comments.values()].filter((item) => item.level === 'reply' && item.rootId === rootId).length
  }
} catch (error) {
  issues.push({ stage: 'run', reason: error.message })
}

const items = [...comments.values()]
const rootItems = items.filter((item) => item.level === 'root')
const replyItems = items.filter((item) => item.level === 'reply')
const reportedCount = mainReportedCount ?? video?.reportedComments ?? null
const coverage = {
  rootComments: rootItems.length,
  childReplies: replyItems.length,
  uniqueComments: items.length,
  reportedCommentCount: reportedCount,
  reportedMinusFetched: reportedCount === null ? null : reportedCount - items.length,
  mainPages,
  mainPaginationEnded: mainEnded,
  threadsWithReplies: threadChecks.length,
  allRequestedThreadsEnded: threadChecks.every((item) => item.ended),
  requestCount: requests.length,
  issues,
  scope: 'Comments returned by anonymous public API at capture time. Deleted, hidden or later comments are outside this snapshot.',
}
const status = issues.length || (reportedCount !== null && reportedCount !== items.length) ? (items.length ? 'partial' : 'failed') : 'success'
await saveJson('comments.json', { schema: 'bilibili-public-comments/1', capturedAt: new Date().toISOString(), status, video, coverage, comments: items })
await saveJson('receipt.json', { startedAt, finishedAt: new Date().toISOString(), status, video, coverage, provenance, requests, threadChecks })

const textLines = [
  video?.title ?? `av${aid}`,
  videoUrl,
  `抓取时间：${new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })} Asia/Shanghai`,
  `结果：${rootItems.length} 条主评论 + ${replyItems.length} 条楼中楼 = ${items.length} 条去重评论；接口显示 ${reportedCount ?? '未知'} 条。`,
  `主评论分页到底：${mainEnded}；楼中楼分页全部结束：${coverage.allRequestedThreadsEnded}。`,
  '范围：本次匿名公开接口实际返回的快照，不能证明包含已删除、隐藏或随后新增的评论。',
  '',
]
for (const [index, root] of rootItems.entries()) {
  textLines.push(`【${index + 1}】${root.userName} | ${root.createdAtShanghai ?? ''} | 赞 ${root.likes} | 回复 ${root.replyCount}`, root.message, root.url)
  const children = replyItems.filter((item) => item.rootId === root.id).sort((a, b) => (a.createdAtUnix ?? 0) - (b.createdAtUnix ?? 0))
  for (const child of children) {
    textLines.push(`  ↳ ${child.userName} | ${child.createdAtShanghai ?? ''} | 赞 ${child.likes}`, ...child.message.split('\n').map((line) => `    ${line}`), `    ${child.url}`)
  }
  textLines.push('')
}
if (issues.length) textLines.push('未完成项：', ...issues.map((item) => JSON.stringify(item)))
await writeFile(join(outputDirectory, 'comments.txt'), '\ufeff' + textLines.join('\n'), { flag: 'wx' })

const sourceLines = [
  `# av${aid} 评论获取记录`,
  '',
  `- 视频：[${video?.title ?? aid}](${videoUrl})`,
  `- 上游：[vruses/beefreely](${provenance.repository.replace(/\.git$/, '')})，版本 ${provenance.version}，提交 ${provenance.commit}。`,
  '- 本地辅助脚本复现 useReply 的 omit credentials 方式和 encWbi 签名，未安装或注入浏览器脚本。',
  '- API 请求均为只读 GET，不读取或发送登录 Cookie。nav 未登录 code=-101 仍提供公开 WBI 签名参数。',
  '- comments.txt 是阅读版；comments.json 是去重结构化数据；raw 保留逐请求原始响应；receipt.json 包含覆盖范围与来源哈希。',
  `- 本地辅助脚本：${fileURLToPath(import.meta.url)}`,
  '',
  '复现命令（在工具包根目录执行，输出必须使用新目录）：',
  '',
  '```powershell',
  `comments.cmd '${videoUrl}' '新的输出目录'`,
  '```',
]
await writeFile(join(outputDirectory, 'README.md'), sourceLines.join('\n') + '\n', { flag: 'wx' })
const artifacts = []
for (const name of ['comments.json', 'comments.txt', 'receipt.json', 'README.md']) {
  const bytes = await readFile(join(outputDirectory, name))
  artifacts.push({ path: name, bytes: bytes.length, sha256: sha256(bytes) })
}
await saveJson('verification.json', { verifiedAt: new Date().toISOString(), artifacts, uniqueIds: new Set(items.map((item) => item.id)).size === items.length, allChildrenHaveRoot: replyItems.every((item) => roots.has(item.rootId)), rawResponses: requests.filter((item) => item.rawFile).length, provenanceUnchanged: (await Promise.all(provenance.sourceFiles.map(async (item) => sha256(await readFile(join(repoDirectory, item.path))) === item.sha256))).every(Boolean) })
console.log(JSON.stringify({ status, video, coverage, outputDirectory }, null, 2))
if (status === 'failed') process.exitCode = 1
