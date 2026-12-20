// lib/posts.js
/**
 * 发布记录：dataDir/posts.json，{ items: [...] }，最多保留 300 条。
 * 干跑/失败/成功都落记录，但只有 ok===true && dry!==true 才算真实发布成功。
 * ============================================================================
 */
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { dayKey } from './diary.js'

export const POSTS_FILE = 'posts.json'
export const POSTS_MAX = 300

export async function readPosts(dataDir) {
  let raw
  try {
    raw = await readFile(join(String(dataDir ?? ''), POSTS_FILE), 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
  try {
    const j = JSON.parse(raw)
    return Array.isArray(j?.items) ? j.items.filter((x) => x && typeof x === 'object') : []
  } catch {
    return []
  }
}

export async function appendPostRecord(dataDir, entry = {}) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir，无法写发布记录')
  const at = String(entry.at ?? '') || new Date().toISOString()
  const record = {
    id: String(entry.id ?? '') || `post-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    at,
    date: dayKey(new Date(at)),
    kind: entry.kind === 'photo' ? 'photo' : 'video',
    dry: entry.dry === true,
    ok: entry.ok === true,
    verified: entry.verified === true,
    stage: String(entry.stage ?? ''),
    title: String(entry.title ?? '').slice(0, 200),
    bodyLength: Number(entry.bodyLength) || 0,
    mediaCount: Number(entry.mediaCount) || 0,
    url: String(entry.url ?? ''),
    note: String(entry.note ?? '').slice(0, 400),
    error: String(entry.error ?? '').slice(0, 600),
  }
  const items = await readPosts(dir)
  items.push(record)
  while (items.length > POSTS_MAX) items.shift()
  const text = JSON.stringify({ items }, null, 2)
  JSON.parse(text)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, POSTS_FILE), text, 'utf8')
  return record
}

/** 清除干跑记录（清场用）；返回删除条数 */
export async function clearDryPosts(dataDir) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) return 0
  const items = await readPosts(dir)
  const kept = items.filter((r) => r.dry !== true)
  const removed = items.length - kept.length
  if (!removed) return 0
  const text = JSON.stringify({ items: kept }, null, 2)
  JSON.parse(text)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, POSTS_FILE), text, 'utf8')
  return removed
}

export async function removePostsFile(dataDir) {
  await rm(join(String(dataDir ?? ''), POSTS_FILE), { force: true })
}