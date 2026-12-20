// lib/risk.js
/**
 * 风控熔断：识别服务端风控信号（HTTP 状态码 + 常见短语），进入冷却期；
 * 冷却期内所有写操作直接拒绝（不联网），读操作不受影响。
 *
 * 数据文件（dataDir 下）：
 *   risk-state.json  { at, until, reason, source, minutes } 或 { clearedAt, clearedBy }
 *   risk-log.jsonl   追加事件，最多保留最近 200 行
 * ============================================================================
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export const RISK_STATE_FILE = 'risk-state.json'
export const RISK_LOG_FILE = 'risk-log.jsonl'
export const RISK_LOG_MAX = 200

export const RISK_PATTERNS = [
  '-352',
  '-412',
  '验证码',
  '安全验证',
  '人机验证',
  '滑块',
  '访问过于频繁',
  '操作过于频繁',
  '请求过于频繁',
  '频率限制',
  '操作太快',
  '请稍后再试',
  '账号异常',
  '风控',
  '限制操作',
  '暂时无法操作',
  'captcha',
  'riskcontrol',
]

export const RISK_HTTP_CODES = [418, 429, 561]

export function detectRisk({ status, message, body } = {}) {
  const code = Number(status)
  if (RISK_HTTP_CODES.includes(code)) return `HTTP ${code}`
  const bodyText =
    typeof body === 'string'
      ? body
      : body && typeof body === 'object'
        ? (() => {
            try {
              return JSON.stringify(body)
            } catch {
              return String(body)
            }
          })()
        : String(body ?? '')
  const hay = `${String(message ?? '')}\n${bodyText}`.toLowerCase()
  if (!hay.trim()) return null
  for (const p of RISK_PATTERNS) {
    if (hay.includes(String(p).toLowerCase())) return p
  }
  return null
}

function statePath(dataDir) {
  return join(String(dataDir ?? ''), RISK_STATE_FILE)
}
function logPath(dataDir) {
  return join(String(dataDir ?? ''), RISK_LOG_FILE)
}

export function readRiskState(dataDir) {
  if (!dataDir) return null
  try {
    const raw = readFileSync(statePath(dataDir), 'utf8')
    const j = JSON.parse(raw)
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null
    return j
  } catch {
    return null
  }
}

export function isCooling(state, now = Date.now()) {
  if (!state || typeof state !== 'object') return { cooling: false }
  const untilMs = Date.parse(String(state.until ?? ''))
  if (!Number.isFinite(untilMs) || untilMs <= now) return { cooling: false }
  return { cooling: true, until: String(state.until), reason: String(state.reason ?? ''), remainingMs: untilMs - now }
}

export function currentRisk(dataDir, { now = Date.now() } = {}) {
  return isCooling(readRiskState(dataDir), now)
}

function appendRiskLogLines(dataDir, line) {
  mkdirSync(dataDir, { recursive: true })
  const file = logPath(dataDir)
  let lines = []
  try {
    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8')
      lines = raw.split(/\r?\n/).filter((l) => l.trim())
    }
  } catch {
    lines = []
  }
  lines.push(line)
  if (lines.length > RISK_LOG_MAX) lines = lines.slice(-RISK_LOG_MAX)
  writeFileSync(file, lines.join('\n') + '\n', 'utf8')
}

export function appendRiskLog(dataDir, entry) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir，无法写风控日志')
  const line = JSON.stringify(entry)
  JSON.parse(line)
  appendRiskLogLines(dir, line)
  return entry
}

export function tripRisk(dataDir, { reason = '', source = '', minutes = 30, now = Date.now() } = {}) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir，无法写风控状态')
  const minsRaw = Number(minutes)
  const mins = Number.isFinite(minsRaw) && minsRaw > 0 ? Math.min(1440, Math.max(1, Math.round(minsRaw))) : 30
  const newUntilMs = now + mins * 60_000
  const existing = readRiskState(dir)
  const existingMs = Date.parse(String(existing?.until ?? ''))
  const keepExisting = Number.isFinite(existingMs) && existingMs > newUntilMs
  const chosenUntilMs = keepExisting ? existingMs : newUntilMs
  const chosenUntil = new Date(chosenUntilMs).toISOString()
  const state = {
    at: new Date(now).toISOString(),
    until: chosenUntil,
    reason: keepExisting ? String(existing?.reason ?? reason ?? '') : String(reason ?? ''),
    source: keepExisting ? String(existing?.source ?? source ?? '') : String(source ?? ''),
    minutes: keepExisting ? Number(existing?.minutes) || mins : mins,
  }
  const text = JSON.stringify(state, null, 2)
  JSON.parse(text)
  mkdirSync(dir, { recursive: true })
  writeFileSync(statePath(dir), text, 'utf8')
  appendRiskLog(dir, {
    ts: new Date(now).toISOString(),
    type: 'trip',
    reason: String(reason ?? ''),
    source: String(source ?? ''),
    minutes: mins,
    until: chosenUntil,
  })
  return state
}

export function clearRisk(dataDir, { by = 'manual', now = Date.now() } = {}) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir，无法清空风控状态')
  const state = { clearedAt: new Date(now).toISOString(), clearedBy: String(by ?? 'manual') }
  const text = JSON.stringify(state, null, 2)
  JSON.parse(text)
  mkdirSync(dir, { recursive: true })
  writeFileSync(statePath(dir), text, 'utf8')
  appendRiskLog(dir, { ts: new Date(now).toISOString(), type: 'clear', by: String(by ?? 'manual') })
  return state
}