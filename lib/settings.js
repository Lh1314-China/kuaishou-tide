// lib/settings.js
/**
 * 设置层：dataDir/settings.json 是真配置，宿主 Config 只当缺省。
 * 面板上改完立刻生效，不用重启插件。所有写/自动动作默认关。
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export const DEFAULTS = {
  // ── 写闸门（发布/互动共用） ──────────────────────────────
  allowWrites: false,
  dryRunDefault: true,
  postPerDay: 3,
  likeOn: false,
  likePerDay: 3,
  favOn: false,
  favPerDay: 3,
  commentOn: false,
  commentPerDay: 3,
  riskCooldownMinutes: 30,

  // ── 通道 ─────────────────────────────────────────────────
  /** 专用 Edge/Chromium CDP 调试端口（默认 9345；已被其它实例/浏览器占用且不属于本 profile 时启动报错，不静默复用） */
  cdpPort: 9345,
  readPerMinute: 20,
  writePerMinute: 3,
  /** 允许上传本地媒体（封面/视频/图片）的额外根目录（dataDir 之外；普通文件 + 魔数 + ≤20MB） */
  imageRoots: [],

  // ── 巡检 ─────────────────────────────────────────────────
  autoRun: false,
  autoEveryMinutes: 120,
  runsPerDay: 3,
  pickPerRound: 2,
  keywords: [],
  rememberTo: 'file',

  // ── 评论守护（骨架；真写未验证，只干跑/拒绝） ────────────
  guardOn: false,
  guardMode: 'off', // off | whitelist | circle | normal
  guardWhitelist: [],
  guardPerRound: 3,
  guardPerDay: 20,
  guardEveryMinutes: 10,

  // ── 自动赞/藏（骨架；真写未验证） ────────────────────────
  autoLikeOn: false,
  autoFavOn: false,
  likeRule: 'any', // any | keyword | skip
  likeRuleExtra: '',
  likePerRound: 1,
  favPerRound: 1,

  // ── 模型智能 ─────────────────────────────────────────────
  modelOn: false,
  modelProvider: 'auto',
  modelProfile: '',
  modelName: '',
  modelBaseUrl: '',
  modelKeyEnv: '',
  modelTaste: '',
  modelTimeoutSec: 30,
  smartPick: false,
  smartDiary: false,
  valueNote: false,

  // ── 通道闸门 ─────────────────────────────────────────────
  autoPaused: false,
  quietHours: '',

  // ── 负责会话唤醒 ─────────────────────────────────────────
  wakeOn: false,
  wakeSessionId: '',
  wakeIntervalSec: 45,
  /** 可用源：hot（热榜新词）/ publish（发布结果）；comment / notify 未接入 */
  wakeTypes: ['hot', 'publish'],
  wakeMaxItems: 3,
  wakeMinGapSec: 60,
  wakeMaxPerHour: 20,
  wakePaused: false,
}

export const QUIET_HOURS_RE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/
export const SESSION_ID_RE = /^session-[A-Za-z0-9._-]+$/
export const WAKE_TYPE_SUPPORTED = ['hot', 'publish']
export const WAKE_TYPE_UNCONNECTED = ['comment', 'notify']

const FILE = 'settings.json'

function clampNum(v, min, max, dflt) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(Math.max(Math.floor(n), min), max)
}

function nonNegNum(v, cur, max = 9999) {
  if (typeof v === 'string' && !v.trim()) return cur
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) return cur
  return Math.min(Math.floor(n), max)
}

function boolOf(v, cur) {
  if (typeof v === 'boolean') return v
  if (v === 0 || v === 1) return Boolean(v)
  if (v === 'true') return true
  if (v === 'false') return false
  return cur
}

function strOf(v, cur, maxLen = 0) {
  if (typeof v !== 'string' && typeof v !== 'number') return cur
  const s = String(v).trim()
  return maxLen > 0 ? s.slice(0, maxLen) : s
}

function strList(v, cur, maxItems = 20) {
  if (v === null || v === undefined) return cur
  if (!Array.isArray(v) && typeof v !== 'string') return cur
  const list = Array.isArray(v) ? v : String(v).split(/[,，\n]/)
  return list.map((s) => String(s).trim()).filter(Boolean).slice(0, maxItems)
}

export function normalize(patch = {}, current = DEFAULTS) {
  const out = { ...current }
  const p = patch && typeof patch === 'object' ? patch : {}

  if ('allowWrites' in p) out.allowWrites = boolOf(p.allowWrites, current.allowWrites)
  if ('dryRunDefault' in p) out.dryRunDefault = boolOf(p.dryRunDefault, current.dryRunDefault)
  if ('postPerDay' in p) out.postPerDay = nonNegNum(p.postPerDay, current.postPerDay)
  if ('likeOn' in p) out.likeOn = boolOf(p.likeOn, current.likeOn)
  if ('likePerDay' in p) out.likePerDay = nonNegNum(p.likePerDay, current.likePerDay)
  if ('favOn' in p) out.favOn = boolOf(p.favOn, current.favOn)
  if ('favPerDay' in p) out.favPerDay = nonNegNum(p.favPerDay, current.favPerDay)
  if ('commentOn' in p) out.commentOn = boolOf(p.commentOn, current.commentOn)
  if ('commentPerDay' in p) out.commentPerDay = nonNegNum(p.commentPerDay, current.commentPerDay)
  if ('riskCooldownMinutes' in p) out.riskCooldownMinutes = clampNum(p.riskCooldownMinutes, 1, 1440, current.riskCooldownMinutes)

  if ('cdpPort' in p) {
    const n = Number(p.cdpPort)
    out.cdpPort = Number.isFinite(n) && n >= 1024 && n <= 65535 ? Math.floor(n) : current.cdpPort
  }
  if ('readPerMinute' in p) out.readPerMinute = clampNum(p.readPerMinute, 1, 120, current.readPerMinute)
  if ('writePerMinute' in p) out.writePerMinute = clampNum(p.writePerMinute, 1, 30, current.writePerMinute)
  if ('imageRoots' in p) out.imageRoots = strList(p.imageRoots, current.imageRoots, 20)

  if ('autoRun' in p) out.autoRun = boolOf(p.autoRun, current.autoRun)
  if ('autoEveryMinutes' in p) out.autoEveryMinutes = clampNum(p.autoEveryMinutes, 5, 1440, current.autoEveryMinutes)
  if ('runsPerDay' in p) out.runsPerDay = clampNum(p.runsPerDay, 0, 48, current.runsPerDay)
  if ('pickPerRound' in p) out.pickPerRound = clampNum(p.pickPerRound, 1, 10, current.pickPerRound)
  if ('keywords' in p) out.keywords = strList(p.keywords, current.keywords, 30)
  if ('rememberTo' in p) out.rememberTo = p.rememberTo === 'none' ? 'none' : 'file'

  if ('guardOn' in p) out.guardOn = boolOf(p.guardOn, current.guardOn)
  if ('guardMode' in p) out.guardMode = ['off', 'whitelist', 'circle', 'normal'].includes(p.guardMode) ? p.guardMode : current.guardMode
  if ('guardWhitelist' in p) out.guardWhitelist = strList(p.guardWhitelist, current.guardWhitelist, 50)
  if ('guardPerRound' in p) out.guardPerRound = clampNum(p.guardPerRound, 0, 50, current.guardPerRound)
  if ('guardPerDay' in p) out.guardPerDay = clampNum(p.guardPerDay, 0, 500, current.guardPerDay)
  if ('guardEveryMinutes' in p) out.guardEveryMinutes = clampNum(p.guardEveryMinutes, 2, 240, current.guardEveryMinutes)

  if ('autoLikeOn' in p) out.autoLikeOn = boolOf(p.autoLikeOn, current.autoLikeOn)
  if ('autoFavOn' in p) out.autoFavOn = boolOf(p.autoFavOn, current.autoFavOn)
  if ('likeRule' in p) out.likeRule = ['any', 'keyword', 'skip'].includes(p.likeRule) ? p.likeRule : current.likeRule
  if ('likeRuleExtra' in p) out.likeRuleExtra = strOf(p.likeRuleExtra, current.likeRuleExtra, 300)
  if ('likePerRound' in p) out.likePerRound = clampNum(p.likePerRound, 0, 20, current.likePerRound)
  if ('favPerRound' in p) out.favPerRound = clampNum(p.favPerRound, 0, 20, current.favPerRound)

  if ('modelOn' in p) out.modelOn = boolOf(p.modelOn, current.modelOn)
  if ('modelProvider' in p) out.modelProvider = ['auto', 'qwen', 'zhipu', 'custom'].includes(p.modelProvider) ? p.modelProvider : current.modelProvider
  if ('modelProfile' in p) out.modelProfile = strOf(p.modelProfile, current.modelProfile, 60)
  if ('modelName' in p) out.modelName = strOf(p.modelName, current.modelName, 80)
  if ('modelBaseUrl' in p) out.modelBaseUrl = strOf(p.modelBaseUrl, current.modelBaseUrl, 300)
  if ('modelKeyEnv' in p) out.modelKeyEnv = strOf(p.modelKeyEnv, current.modelKeyEnv, 80)
  if ('modelTaste' in p) out.modelTaste = strOf(p.modelTaste, current.modelTaste, 500)
  if ('modelTimeoutSec' in p) out.modelTimeoutSec = clampNum(p.modelTimeoutSec, 5, 120, current.modelTimeoutSec)
  if ('smartPick' in p) out.smartPick = boolOf(p.smartPick, current.smartPick)
  if ('smartDiary' in p) out.smartDiary = boolOf(p.smartDiary, current.smartDiary)
  if ('valueNote' in p) out.valueNote = boolOf(p.valueNote, current.valueNote)

  if ('autoPaused' in p) out.autoPaused = boolOf(p.autoPaused, current.autoPaused)
  if ('quietHours' in p) {
    if (typeof p.quietHours === 'string') {
      const q = p.quietHours.trim()
      if (q === '') out.quietHours = ''
      else if (QUIET_HOURS_RE.test(q)) out.quietHours = q
      else out.quietHours = current.quietHours
    } else {
      out.quietHours = current.quietHours
    }
  }

  if ('wakeOn' in p) out.wakeOn = boolOf(p.wakeOn, current.wakeOn)
  if ('wakeSessionId' in p) {
    if (typeof p.wakeSessionId === 'string') {
      const sid = p.wakeSessionId.trim()
      if (sid === '') out.wakeSessionId = ''
      else if (SESSION_ID_RE.test(sid)) out.wakeSessionId = sid
      else out.wakeSessionId = current.wakeSessionId
    } else {
      out.wakeSessionId = current.wakeSessionId
    }
  }
  if ('wakeIntervalSec' in p) out.wakeIntervalSec = clampNum(p.wakeIntervalSec, 20, 300, current.wakeIntervalSec)
  if ('wakeTypes' in p) {
    if (Array.isArray(p.wakeTypes) || typeof p.wakeTypes === 'string') {
      const list = Array.isArray(p.wakeTypes) ? p.wakeTypes : p.wakeTypes.split(/[,，\s]+/)
      const seen = new Set()
      const kept = []
      for (const t of list) {
        const s = String(t).trim().toLowerCase()
        if (WAKE_TYPE_SUPPORTED.includes(s) && !seen.has(s)) {
          seen.add(s)
          kept.push(s)
        }
      }
      out.wakeTypes = kept
    } else {
      out.wakeTypes = current.wakeTypes
    }
  }
  if ('wakeMaxItems' in p) out.wakeMaxItems = clampNum(p.wakeMaxItems, 1, 10, current.wakeMaxItems)
  if ('wakeMinGapSec' in p) out.wakeMinGapSec = clampNum(p.wakeMinGapSec, 0, 3600, current.wakeMinGapSec)
  if ('wakeMaxPerHour' in p) out.wakeMaxPerHour = clampNum(p.wakeMaxPerHour, 0, 999, current.wakeMaxPerHour)
  if ('wakePaused' in p) out.wakePaused = boolOf(p.wakePaused, current.wakePaused)

  return out
}

export async function loadSettings(dataDir) {
  const path = join(String(dataDir ?? ''), FILE)
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ''))
    return normalize(parsed, DEFAULTS)
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ...DEFAULTS }
    return { ...DEFAULTS, _error: `settings.json 读取失败：${e.message}` }
  }
}

export async function saveSettings(dataDir, patch) {
  const loaded = await loadSettings(dataDir)
  const { _error, ...current } = loaded
  const next = normalize(patch, current)
  const text = JSON.stringify(next, null, 2)
  JSON.parse(text)
  await mkdir(String(dataDir ?? ''), { recursive: true })
  await writeFile(join(String(dataDir ?? ''), FILE), text, 'utf8')
  return next
}