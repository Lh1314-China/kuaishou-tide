// lib/diary.js
/**
 * 日记与月报归档：
 *   out/<YYYY-MM-DD>.md      当天日记（每轮巡检整篇重写，幂等）
 *   digest/<YYYY-MM>.md      月报归档（按「## YYYY-MM-DD」分节，同日替换）
 * ============================================================================
 */
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'

export function dayKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

export async function writeDiary(dataDir, { date = '', body = '', say = '' } = {}) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir，无法写日记')
  const key = DATE_RE.test(String(date)) ? date : dayKey()
  const outDir = join(dir, 'out')
  await mkdir(outDir, { recursive: true })
  const parts = [`# ${key}`, '', String(body ?? '').trim(), '']
  if (String(say ?? '').trim()) parts.push('---', '', String(say).trim(), '')
  const text = parts.join('\n')
  await writeFile(join(outDir, `${key}.md`), text, 'utf8')
  return { date: key, path: join('out', `${key}.md`) }
}

export async function readDiary(dataDir, date = '') {
  const key = DATE_RE.test(String(date)) ? date : dayKey()
  try {
    const text = await readFile(join(String(dataDir ?? ''), 'out', `${key}.md`), 'utf8')
    return { date: key, content: text, exists: true }
  } catch (e) {
    if (e && e.code === 'ENOENT') return { date: key, content: '', exists: false }
    throw e
  }
}

export async function listDiaryDates(dataDir) {
  try {
    const names = await readdir(join(String(dataDir ?? ''), 'out'))
    return names
      .filter((n) => DATE_RE.test(n.replace(/\.md$/, '')))
      .map((n) => n.replace(/\.md$/, ''))
      .sort()
      .reverse()
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
}

export async function writeDigest(dataDir, { date = '', body = '' } = {}) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir，无法写月报归档')
  const key = DATE_RE.test(String(date)) ? date : dayKey()
  const month = key.slice(0, 7)
  if (!MONTH_RE.test(month)) throw new Error('日期不合法：' + key)
  const digestDir = join(dir, 'digest')
  await mkdir(digestDir, { recursive: true })
  const file = join(digestDir, `${month}.md`)
  const section = `## ${key}\n\n${String(body ?? '').trim()}\n`
  let content = ''
  try {
    content = await readFile(file, 'utf8')
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e
  }
  const sections = []
  const lines = content.split('\n')
  let cur = null
  for (const ln of lines) {
    const m = /^## (\d{4}-\d{2}-\d{2})\s*$/.exec(ln)
    if (m) {
      if (cur) sections.push(cur)
      cur = { date: m[1], lines: [ln] }
    } else if (cur) {
      cur.lines.push(ln)
    }
  }
  if (cur) sections.push(cur)
  const idx = sections.findIndex((s) => s.date === key)
  const entry = { date: key, lines: section.trimEnd().split('\n') }
  if (idx >= 0) sections[idx] = entry
  else sections.push(entry)
  sections.sort((a, b) => b.date.localeCompare(a.date))
  const header = `# ${month} 月报\n`
  const text = header + '\n' + sections.map((s) => s.lines.join('\n').trimEnd()).join('\n\n').trimEnd() + '\n'
  await writeFile(file, text, 'utf8')
  return { month, date: key }
}

export async function listArchiveMonths(dataDir) {
  try {
    const names = await readdir(join(String(dataDir ?? ''), 'digest'))
    return names
      .filter((n) => MONTH_RE.test(n.replace(/\.md$/, '')))
      .map((n) => n.replace(/\.md$/, ''))
      .sort()
      .reverse()
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
}

export async function readArchive(dataDir, month = '') {
  const m = MONTH_RE.test(String(month)) ? month : ''
  if (!m) return { month: '', content: '', exists: false }
  try {
    const text = await readFile(join(String(dataDir ?? ''), 'digest', `${m}.md`), 'utf8')
    return { month: m, content: text, exists: true }
  } catch (e) {
    if (e && e.code === 'ENOENT') return { month: m, content: '', exists: false }
    throw e
  }
}