import { access, readFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const info = JSON.parse(await readFile(join(root, 'docs/package.json'), 'utf8'))
const args = process.argv.slice(2)
const isDownload = info.id === 'bilibili-download-win64'
const helper = join(root, isDownload ? 'tools/downloader/run-public-download.mjs' : 'tools/comments/fetch-comments.mjs')

function help() {
  console.log(info.title)
  console.log(isDownload ? 'run.cmd <B站 av/BV链接或编号> [新输出目录] [画质，默认16=360P；64=720P]' : 'comments.cmd <B站 av/BV链接或编号> [新输出目录]')
  console.log('双击运行可按提示输入。省略输出目录时自动存到本包 output/年/月-日/。')
  console.log('check.cmd 检查随包运行环境；所有输出目录均须为新目录。')
  if (!isDownload) console.log('浏览器免登录功能：双击 start.cmd，按页面说明在脚本管理扩展中导入 beefreely.user.js。')
}

async function check() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('此包面向 Windows x64')
  for (const path of info.requiredFiles) await access(join(root, path), constants.R_OK)
  const syntax = spawnSync(process.execPath, ['--check', helper], { encoding: 'utf8', windowsHide: true })
  if (syntax.status !== 0) throw new Error(syntax.stderr)
  console.log(JSON.stringify({ ok: true, package: info.id, root, node: process.version, runtime: process.execPath, externalNodeRequired: false, externalGitRequired: false }, null, 2))
}

async function canonicalVideo(input) {
  const text = input.trim()
  const directAid = text.match(/^(?:av)?(\d+)$/i)
  if (directAid) return `https://www.bilibili.com/video/av${directAid[1]}/`
  const directBvid = text.match(/^BV[0-9a-z]+$/i)
  let bvid = directBvid?.[0]
  if (!bvid) {
    const url = new URL(text)
    if (!['www.bilibili.com', 'bilibili.com', 'm.bilibili.com'].includes(url.hostname)) throw new Error('请输入 bilibili.com 的 av/BV 视频链接')
    const aid = url.pathname.match(/\/av(\d+)/i)?.[1]
    if (aid) return `https://www.bilibili.com/video/av${aid}/`
    bvid = url.pathname.match(/\/(BV[0-9a-z]+)/i)?.[1]
  }
  if (!bvid) throw new Error('没有找到 av/BV 编号；短链接请先在浏览器打开后复制完整链接')
  const response = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.bilibili.com/' }, signal: AbortSignal.timeout(20000) })
  const body = await response.json()
  if (body.code !== 0 || !body.data?.aid) throw new Error(`视频编号解析失败：${body.code} ${body.message}`)
  return `https://www.bilibili.com/video/av${body.data.aid}/`
}

function defaultOutput(url) {
  const date = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${date.getMilliseconds()}`
  const aid = new URL(url).pathname.match(/av\d+/)?.[0] ?? 'video'
  return join(root, 'output', String(date.getFullYear()), day, `${aid}-${time}`)
}

try {
  if (args.includes('--check')) {
    await check()
  } else if (args.includes('--help') || args.includes('-h')) {
    help()
  } else {
    let [input, output, quality = '16'] = args
    if (!input) {
      const prompt = createInterface({ input: stdin, output: stdout })
      help()
      input = await prompt.question('视频链接或编号：')
      output = await prompt.question('新输出目录（回车自动）：')
      prompt.close()
    }
    const url = await canonicalVideo(input)
    const destination = output ? (isAbsolute(output) ? output : resolve(output)) : defaultOutput(url)
    try { await access(destination); throw new Error(`输出目录已存在，请使用新目录：${destination}`) } catch (error) { if (error.code !== 'ENOENT') throw error }
    console.log(`保存到：${destination}`)
    const helperArgs = isDownload ? [url, destination, quality] : [url, destination]
    const result = spawnSync(process.execPath, [helper, ...helperArgs], { stdio: 'inherit', cwd: root, windowsHide: true })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  }
} catch (error) {
  console.error(`失败：${error.message}`)
  process.exitCode = 1
}
