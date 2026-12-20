// lib/runlog.js
/**
 * 通用 JSONL 账本 + 运行日志。
 * 只记录运行摘要（数量、耗时、结果、错误线路名），不记录密钥或 cookie。
 * 读坏行跳过不崩溃；写失败抛出，由调用方决定怎么如实报告。
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const RUN_LOG_FILE = 'run-log.jsonl'
export const RUN_LOG_MAX = 200

export async function appendJsonl(file, entry, maxLines = RUN_LOG_MAX) {
  const path = String(file ?? '')
  if (!path) throw new Error('缺文件路径，无法写 JSONL')
  const line = JSON.stringify(entry)
  if (line === undefined) throw new Error('JSONL 条目无法序列化')
  JSON.parse(line)
  let lines = []
  try {
    const raw = await readFile(path, 'utf8')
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
  if (lines.length > maxLines) lines = lines.slice(-maxLines)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, lines.join('\n') + '\n', 'utf8')
  return entry
}

export async function readJsonl(file, { limit = 20 } = {}) {
  let raw
  try {
    raw = await readFile(String(file ?? ''), 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
  const out = []
  for (const ln of raw.split(/\r?\n/)) {
    if (!ln.trim()) continue
    try {
      const obj = JSON.parse(ln)
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) out.push(obj)
    } catch {
      /* 坏行跳过 */
    }
  }
  const nRaw = Number(limit)
  const n = Number.isFinite(nRaw) && nRaw > 0 ? Math.floor(nRaw) : 20
  return out.slice(-n).reverse()
}

export async function appendRunLog(dataDir, entry) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir，无法写运行日志')
  return appendJsonl(join(dir, RUN_LOG_FILE), entry, RUN_LOG_MAX)
}

export async function readRunLog(dataDir, { limit = 20 } = {}) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) return []
  return readJsonl(join(dir, RUN_LOG_FILE), { limit })
}