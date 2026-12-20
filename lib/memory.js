// lib/memory.js
/**
 * 记忆：dataDir/memory.jsonl，一行一条 JSON，最多保留 500 条。
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export const MEMORY_FILE = 'memory.jsonl'
export const MEMORY_MAX = 500

export function normalizeMemory(raw = {}, { at = new Date().toISOString() } = {}) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const out = {
    at: String(r.at ?? '') || at,
    type: ['work', 'post', 'thought', 'event'].includes(r.type) ? r.type : 'work',
    text: String(r.text ?? '').slice(0, 600),
  }
  if (r.id) out.id = String(r.id).slice(0, 120)
  if (r.title) out.title = String(r.title).slice(0, 200)
  return out
}

export async function readMemory(dataDir, { limit = 100 } = {}) {
  let raw
  try {
    raw = await readFile(join(String(dataDir ?? ''), MEMORY_FILE), 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
  const out = []
  for (const ln of raw.split(/\r?\n/)) {
    if (!ln.trim()) continue
    try {
      const obj = JSON.parse(ln)
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) out.push(normalizeMemory(obj))
    } catch {
      /* 坏行跳过 */
    }
  }
  const nRaw = Number(limit)
  const n = Number.isFinite(nRaw) && nRaw > 0 ? Math.floor(nRaw) : 100
  return out.slice(-n).reverse()
}

export async function appendMemory(dataDir, entry) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir，无法写记忆')
  const line = JSON.stringify(normalizeMemory(entry))
  JSON.parse(line)
  let lines = []
  try {
    const raw = await readFile(join(dir, MEMORY_FILE), 'utf8')
    for (const ln of raw.split(/\r?\n/)) {
      if (!ln.trim()) continue
      try {
        const obj = JSON.parse(ln)
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) lines.push(ln)
      } catch {
        /* 坏行跳过 */
      }
    }
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e
  }
  lines.push(line)
  if (lines.length > MEMORY_MAX) lines = lines.slice(-MEMORY_MAX)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, MEMORY_FILE), lines.join('\n') + '\n', 'utf8')
  return normalizeMemory(entry)
}