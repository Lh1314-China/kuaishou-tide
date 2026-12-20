// lib/history.js
/**
 * 历史墙：dataDir/history.json，{ items: [...] }，最多保留 2000 条。
 * 记录巡检看到/挑中的作品、发布结果等，供面板封面墙与统计使用。
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { dayKey } from './diary.js'

export const HISTORY_FILE = 'history.json'
export const HISTORY_MAX = 2000

export function normalizeEntry(raw = {}, { at = new Date().toISOString() } = {}) {
  const r = raw && typeof raw === 'object' ? raw : {}
  return {
    id: String(r.id ?? ''),
    kind: r.kind === 'post' ? 'post' : r.kind === 'hot' ? 'hot' : 'work',
    date: String(r.date ?? '') || dayKey(new Date(at)),
    at: String(r.at ?? '') || at,
    title: String(r.title ?? '').slice(0, 200),
    author: String(r.author ?? '').slice(0, 120),
    text: String(r.text ?? '').slice(0, 600),
    views: Number(r.views) || 0,
    likes: Number(r.likes) || 0,
    collects: Number(r.collects) || 0,
    comments: Number(r.comments) || 0,
    cover: String(r.cover ?? ''),
    url: String(r.url ?? ''),
    keyword: String(r.keyword ?? ''),
    rank: Number(r.rank) || 0,
    picked: r.picked === true,
    skipReason: String(r.skipReason ?? ''),
    aiReason: String(r.aiReason ?? ''),
    valueNote: String(r.valueNote ?? ''),
    seen: r.seen === true,
    liked: r.liked === true,
    faved: r.faved === true,
    commented: r.commented === true,
  }
}

export async function readHistory(dataDir) {
  let raw
  try {
    raw = await readFile(join(String(dataDir ?? ''), HISTORY_FILE), 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
  const j = JSON.parse(raw)
  const items = Array.isArray(j?.items) ? j.items : []
  return items.map((e) => normalizeEntry(e))
}

export async function addHistory(dataDir, entries) {
  const dir = String(dataDir ?? '')
  if (!dir) throw new Error('缺 dataDir，无法写历史')
  const list = (Array.isArray(entries) ? entries : [entries]).map((e) => normalizeEntry(e))
  const old = await readHistory(dir)
  const index = new Map()
  for (let i = 0; i < old.length; i++) {
    const key = `${old[i].id}|${old[i].date}`
    index.set(key, i)
  }
  for (const e of list) {
    if (!e.id && !e.text) continue
    const key = `${e.id}|${e.date}`
    const at = index.get(key)
    if (at === undefined) {
      index.set(key, old.length)
      old.push(e)
    } else {
      const prev = old[at]
      old[at] = {
        ...prev,
        ...e,
        date: prev.date,
        at: prev.at,
        picked: prev.picked === true || e.picked === true,
        liked: prev.liked === true || e.liked === true,
        faved: prev.faved === true || e.faved === true,
        commented: prev.commented === true || e.commented === true,
        views: e.views || prev.views,
        likes: e.likes || prev.likes,
        collects: e.collects || prev.collects,
        comments: e.comments || prev.comments,
      }
    }
  }
  let items = old
  if (items.length > HISTORY_MAX) items = items.slice(-HISTORY_MAX)
  const text = JSON.stringify({ items }, null, 2)
  JSON.parse(text)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, HISTORY_FILE), text, 'utf8')
  return items.length
}

export async function markHistory(dataDir, id, patch = {}) {
  const dir = String(dataDir ?? '')
  const items = await readHistory(dir)
  let hit = 0
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].id === String(id ?? '')) {
      items[i] = { ...items[i], ...patch }
      hit++
      break
    }
  }
  if (!hit) return false
  const text = JSON.stringify({ items }, null, 2)
  JSON.parse(text)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, HISTORY_FILE), text, 'utf8')
  return true
}