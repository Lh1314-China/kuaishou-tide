// lib/publish.js
/**
 * 发布层（L3）：
 *   · 校验：视频作品（1 个视频 + 可选封面/文案）或图文作品（1–9 张图 + 文案）
 *   · 本地媒体文件安全：lstat 拒符号链接/非普通文件、realpath 必须在 dataDir 或
 *     settings.imageRoots 内（空根 fail-closed）、魔数校验、单个 ≤20MB
 *   · 写闸门：dry 默认 true；真实写需 dry:false + confirm:true + allowWrites:true +
 *     不在风控冷却 + 每日额度；调用方持单飞锁
 *   · 图文发布已于 2026-12-20 登录态真机校准（上传图片 → 编辑页 → 填描述 → 发布 → 内容管理计数核对；首次可能弹手机号验证码，不绕过）；
 *   · 视频发布仍未校准（PUBLISH_CALIBRATED=false），真实调用抛 UnverifiedError(501)；
 *     图文真实发布必须核对作品列表计数才判成功。
 * ============================================================================
 */
import { lstat, realpath, open } from 'node:fs/promises'
import { resolve, relative, isAbsolute, sep, extname } from 'node:path'
import { UnverifiedError, UnconnectedError } from './read.js'
import { redact } from './model.js'

export const PUBLISH = Object.freeze({
  video: {
    url: 'https://cp.kuaishou.com/article/publish/video?tabType=1',
    mediaMax: 1,
    mediaKind: 'video',
    textMax: 1000,
  },
  photo: {
    url: 'https://cp.kuaishou.com/article/publish/video?tabType=2',
    mediaMax: 9,
    mediaKind: 'image',
    textMax: 1000,
  },
  article: null,
})

/** 视频真实发布是否已校准（PUBLISH_CALIBRATED；未校准前真实调用抛 501；图文用下方 PUBLISH_PHOTO_CALIBRATED=true） */
export const PUBLISH_CALIBRATED = false
export const PUBLISH_PHOTO_CALIBRATED = true
export const PUBLISH_STATUS = 'partial'
export const ARTICLE_STATUS = 'unconnected'

export const MEDIA_MAX_BYTES = 20 * 1024 * 1024
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']
const VIDEO_EXT = ['.mp4', '.mov', '.m4v', '.webm']

export class PublishError extends Error {
  constructor(message, code = 'PUBLISH_FAILED', evidence = {}) {
    super(redact(message))
    this.name = 'PublishError'
    this.code = code
    this.evidence = evidence || {}
  }
}

function imageMagicKind(buf) {
  if (!buf || buf.length < 2) return ''
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg'
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'png'
  const head6 = buf.length >= 6 ? buf.toString('ascii', 0, 6) : ''
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'gif'
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp'
  return ''
}

function videoMagicKind(buf) {
  if (!buf || buf.length < 12) return ''
  if (buf.toString('ascii', 4, 8) === 'ftyp') return 'mp4'
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm'
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'AVI ') return 'avi'
  return ''
}

function isWithin(root, target) {
  const win = process.platform === 'win32'
  const a = win ? root.toLowerCase() : root
  const b = win ? target.toLowerCase() : target
  const rel = relative(a, b)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

async function realRootsOf({ dataDir = '', imageRoots = [] } = {}) {
  const rawRoots = []
  if (dataDir) rawRoots.push(dataDir)
  if (Array.isArray(imageRoots)) rawRoots.push(...imageRoots)
  const roots = []
  for (const raw of rawRoots) {
    const s = String(raw ?? '').trim()
    if (!s) continue
    try {
      const rp = await realpath(resolve(s))
      if (!roots.includes(rp)) roots.push(rp)
    } catch {
      /* 不存在的根目录忽略 */
    }
  }
  return roots
}

/**
 * 校验一个本地媒体文件（图片或视频）。
 * @returns {Promise<{realPath:string,size:number,kind:string}>}
 */
export async function assertMediaAllowed(file, { kind = 'image', dataDir = '', imageRoots = [], maxBytes = MEDIA_MAX_BYTES } = {}) {
  const raw = String(file ?? '').trim()
  if (!raw || raw.includes('\0')) throw new PublishError('媒体文件路径无效', 'VALIDATION')
  const abs = resolve(raw)
  let st
  try {
    st = await lstat(abs)
  } catch {
    throw new PublishError('媒体文件不存在或无法访问：' + raw, 'VALIDATION')
  }
  if (st.isSymbolicLink()) throw new PublishError('拒绝符号链接媒体文件：' + raw, 'VALIDATION')
  if (!st.isFile()) throw new PublishError('媒体不是普通文件：' + raw, 'VALIDATION')
  if (st.size === 0) throw new PublishError('媒体文件为空：' + raw, 'VALIDATION')
  if (st.size > maxBytes) throw new PublishError(`媒体文件超过大小上限（${Math.round(maxBytes / 1024 / 1024)}MB）：` + raw, 'VALIDATION')
  const roots = await realRootsOf({ dataDir, imageRoots })
  if (!roots.length) throw new PublishError('未配置允许的媒体目录（dataDir / settings.imageRoots），拒绝上传本地文件', 'IMAGE_ROOT_REQUIRED')
  let rp
  try {
    rp = await realpath(abs)
  } catch {
    throw new PublishError('媒体文件真实路径不可解析：' + raw, 'VALIDATION')
  }
  if (!roots.some((root) => isWithin(root, rp))) {
    throw new PublishError('媒体路径不在允许范围内（仅允许 dataDir 或 settings.imageRoots 下的普通文件）：' + raw, 'VALIDATION')
  }
  const ext = extname(raw).toLowerCase()
  const allowedExt = kind === 'video' ? VIDEO_EXT : IMAGE_EXT
  if (!allowedExt.includes(ext)) throw new PublishError(`媒体扩展名不支持：${ext || '(无)'}`, 'VALIDATION')
  let head
  let fh = null
  try {
    fh = await open(rp, 'r')
    const buf = Buffer.alloc(32)
    const { bytesRead } = await fh.read(buf, 0, 32, 0)
    head = buf.subarray(0, bytesRead)
  } catch {
    throw new PublishError('媒体文件读取失败：' + raw, 'VALIDATION')
  } finally {
    if (fh) await fh.close().catch(() => {})
  }
  const magic = kind === 'video' ? videoMagicKind(head) : imageMagicKind(head)
  if (!magic) throw new PublishError(`媒体内容不是受支持的${kind === 'video' ? '视频' : '图片'}格式（魔数校验失败）：` + raw, 'VALIDATION')
  return { realPath: rp, size: st.size, kind: magic }
}

/** 纯文本校验（不碰文件系统）；超限报错不截断 */
export function validateWorkPost({ kind = 'video', title = '', body = '', caption = '', media = [], cover = '' } = {}) {
  if (kind === 'article') throw new UnconnectedError('快手文章发布未接入（unconnected）；本插件不会把文章静默降级到视频/图文入口')
  const k = kind === 'photo' ? 'photo' : kind === 'video' ? 'video' : ''
  if (!k) throw new PublishError('kind 只能是 video 或 photo', 'VALIDATION')
  const cfg = PUBLISH[k]
  const text = String(k === 'photo' ? body || caption || title : caption || title || body || '').trim()
  if (!text) throw new PublishError('作品文案不能为空', 'VALIDATION')
  if (text.length > cfg.textMax) throw new PublishError(`文案超长：${text.length} 字，上限 ${cfg.textMax} 字（超 ${text.length - cfg.textMax}）。已拒绝发布，不做静默截断`, 'VALIDATION')
  const list = (Array.isArray(media) ? media : [media]).map((f) => String(f ?? '').trim()).filter(Boolean)
  if (list.length < 1) throw new PublishError(k === 'video' ? '视频作品至少需要 1 个视频文件' : '图文作品至少需要 1 张图片', 'VALIDATION')
  if (list.length > cfg.mediaMax) throw new PublishError(`媒体文件过多：${list.length}，上限 ${cfg.mediaMax}`, 'VALIDATION')
  const dup = list.filter((f, i) => list.indexOf(f) !== i)
  if (dup.length) throw new PublishError('存在重复媒体文件：' + [...new Set(dup)].join(', '), 'VALIDATION')
  const allowedExt = k === 'video' ? VIDEO_EXT : IMAGE_EXT
  const bad = list.filter((f) => !allowedExt.includes(extname(f).toLowerCase()))
  if (bad.length) throw new PublishError('存在不符合类型的媒体文件：' + bad.join(', '), 'VALIDATION')
  const cov = String(cover ?? '').trim()
  if (cov && !IMAGE_EXT.includes(extname(cov).toLowerCase())) throw new PublishError('封面必须是图片文件', 'VALIDATION')
  return { kind: k, text, media: list, cover: cov }
}

/**
 * 今日真实发布成功数：只统计 ok===true && dry!==true 的记录。
 * 失败/501/干跑记录不占额度。
 */
export function countTodayPosts(posts = [], { now = new Date() } = {}) {
  const p = (n) => String(n).padStart(2, '0')
  const today = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
  return (Array.isArray(posts) ? posts : []).filter((r) => {
    if (!r || r.dry === true || r.ok !== true) return false
    const d = String(r.date ?? '') || String(r.at ?? '').slice(0, 10)
    return d.startsWith(today)
  }).length
}

export function checkWriteGate({
  dry,
  confirm,
  allowWrites,
  settings = {},
  riskState = null,
  postsToday = 0,
  kind = 'post',
  dailyCap = undefined,
  now = Date.now(),
} = {}) {
  const wantDry = dry === undefined || dry === null ? settings.dryRunDefault !== false : Boolean(dry)
  if (wantDry) return { ok: true, dry: true }
  if (confirm !== true) return { ok: false, why: 'confirm', message: '真实写需要 confirm:true（防误发；面板上对应「我确认」勾选）' }
  if (allowWrites !== true) {
    return { ok: false, why: 'allowWrites', message: '写总闸未打开（settings.allowWrites=false）。请先在面板「设置 → 写闸门」明确打开，再执行真实写' }
  }
  const untilMs = riskState ? Date.parse(String(riskState.until ?? '')) : NaN
  const cooling = Number.isFinite(untilMs) && untilMs > now
  if (cooling) return { ok: false, why: 'risk', message: `风控冷却中（至 ${riskState?.until ?? '?'}），拒绝写操作且不联网` }
  // 0 = 当天禁止真实写（安全默认；默认 postPerDay 仍为 3）；负数/非法按 0 处理
  const capRaw = Number(dailyCap ?? settings.postPerDay ?? 0)
  const cap = Number.isFinite(capRaw) && capRaw > 0 ? Math.floor(capRaw) : 0
  if (cap <= 0) {
    return { ok: false, why: 'quota', message: `今日额度为 0：${kind} 已禁止真实写（postPerDay/对应每日上限设为 0 = 禁止真实发布；请改成正数再执行）` }
  }
  if (Number(postsToday) >= cap) {
    return { ok: false, why: 'quota', message: `已达今日额度：${kind} 每天上限 ${cap} 条，今天已 ${Number(postsToday)} 条` }
  }
  return { ok: true, dry: false }
}

/** 把页面 eval 读到的计数结果规整为数字；读不到（null/undefined/空串/非数字/负数）返回 null，不回落 0 */
export function normalizeListCount(raw) {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** 从创作者平台作品列表文本里读作品计数；读不到返回 null（读不到不判成功） */
export function parseListCount(bodyText) {
  const s = String(bodyText ?? '')
  const m =
    s.match(/共\s*(\d+)\s*(?:件|条|个)?\s*(?:作品|视频)/) ||
    s.match(/(?:作品|视频)\s*[（(]?\s*(\d+)\s*[)）]?/) ||
    s.match(/作品总数\s*[:：]?\s*(\d+)/)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) ? n : null
}

/** 发布后核对：必须列表计数严格增加才算成功；读不到计数（null/undefined/非数字）不判成功 */
export function verifyPublishOutcome({ before = null, after = null } = {}) {
  if (before === null || before === undefined || after === null || after === undefined) {
    return { ok: false, verified: false, reason: '读不到作品列表计数（null），无法核对发布结果（不判成功，请人工核对）' }
  }
  const b = Number(before)
  const a = Number(after)
  if (!Number.isFinite(b) || !Number.isFinite(a)) {
    return { ok: false, verified: false, reason: '作品列表计数不是有效数字，无法核对发布结果（不判成功，请人工核对）' }
  }
  if (!(a > b)) {
    return { ok: false, verified: false, reason: `作品列表计数没有增加（发布前 ${before}，发布后 ${after}），不判成功` }
  }
  return { ok: true, verified: true, reason: `作品列表计数增加（${before} → ${after}）` }
}

export function detectAccountBlock(bodyText) {
  const s = String(bodyText ?? '')
  if (/请先登录|登录后(?:使用|发布|查看)|扫码登录|验证码|安全验证|实名认证/.test(s)) return true
  return false
}

/** 草稿残留检测（启发式，页面文案未在创作者平台校准 unverified） */
export function detectDraftResidue(bodyText) {
  const s = String(bodyText ?? '')
  if (!s.trim()) return false
  return /草稿箱|未发布的草稿|上次编辑未发布|继续编辑|有\s*\d+\s*(?:个|条)?草稿|恢复草稿/.test(s)
}

/** 草稿清场计划：只给判定，不自动删除平台草稿（真实清场未验证，需人工确认） */
export function planDraftCleanup(bodyText) {
  if (!detectDraftResidue(bodyText)) return { found: false, action: 'none', note: '未检测到草稿残留' }
  return {
    found: true,
    action: 'manual-confirm',
    status: 'unverified',
    note: '检测到草稿残留文案：平台草稿清场未校准（unverified），不自动删除；请人工在创作者平台草稿箱处理后再发布',
  }
}

/**
 * 真实发布流程（图文 2026-12-20 真机校准已启用；视频仍由 publishWork 在入口拦截抛 501）。
 * deps 可注入页面操作（便于测试）：
 *   openPublishPage(post) → Promise<pageCtx>
 *   uploadMedia(ctx, files) → Promise
 *   fillText(ctx, text) → Promise
 *   clickPublish(ctx) → Promise
 *   readListCount(ctx) → Promise<number|null>（读不到返回 null，不返回 0 冒充）
 *   closePublishPage(ctx) → Promise（可选；发布流程 finally 里关闭发布页）
 *   sleepImpl(ms)
 */
export async function runPublishFlow({ post, deps = {} } = {}) {
  const valid = validateWorkPost(post)
  const d = deps && typeof deps === 'object' ? deps : {}
  const required = ['openPublishPage', 'uploadMedia', 'fillText', 'clickPublish', 'readListCount']
  const missing = required.filter((k) => typeof d[k] !== 'function')
  if (missing.length) {
    throw new PublishError(`发布流程依赖缺失（${missing.join(', ')} 必须是函数）；校准开启前不会执行到此处，若直接调用请补齐 deps`, 'DEPS_INVALID')
  }
  const ctx = await d.openPublishPage(valid)
  try {
    if (typeof d.readPageText === 'function') {
      const pageText = await d.readPageText(ctx)
      const draft = planDraftCleanup(pageText)
      if (draft.found) {
        if (typeof d.clearDraftResidue === 'function') {
          await d.clearDraftResidue(ctx, draft)
        } else {
          throw new PublishError(draft.note, 'DRAFT_RESIDUE', { draft })
        }
      }
    }
    const before = await d.readListCount(ctx)
    await d.uploadMedia(ctx, valid.media, valid.kind)
    await d.fillText(ctx, valid.text)
    if (valid.cover) await d.uploadMedia(ctx, [valid.cover], 'cover')
    const clicked = await d.clickPublish(ctx)
    if (clicked === false) throw new PublishError('没有找到发布按钮或点击无效（选择器未校准）', 'CLICK_FAILED')
    const sleepImpl = d.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)))
    await sleepImpl(d.waitAfterMs ?? 0)
    const after = await d.readListCount(ctx)
    const outcome = verifyPublishOutcome({ before, after })
    if (!outcome.ok) throw new PublishError(outcome.reason, 'UNVERIFIED_PUBLISH', { before, after })
    return {
      ok: true,
      dry: false,
      verified: true,
      kind: valid.kind,
      textLength: valid.text.length,
      media: valid.media.length,
      before,
      after,
      note: outcome.reason,
    }
  } finally {
    if (typeof d.closePublishPage === 'function') {
      try {
        await d.closePublishPage(ctx)
      } catch {
        /* 关页失败不覆盖发布结果/原始错误 */
      }
    }
  }
}

/**
 * 发布入口：干跑只做校验；真实发布在 PUBLISH_CALIBRATED=false 时抛 UnverifiedError(501)。
 */
export async function publishWork({ post, dry = true, deps = {} } = {}) {
  const valid = validateWorkPost(post)
  if (dry) {
    return {
      ok: true,
      dry: true,
      verified: false,
      kind: valid.kind,
      text: valid.text,
      textLength: valid.text.length,
      media: valid.media,
      cover: valid.cover,
      note: '干跑完成：仅本地校验，未打开页面、未上传文件、未点发布、未真实发布',
    }
  }
  if (valid.kind === 'video' && !PUBLISH_CALIBRATED) {
    throw new UnverifiedError('快手视频真实发布未校准（PUBLISH_CALIBRATED=false）：视频上传/选择器/计数未在登录态实测，已拒绝真实发布，不假装成功')
  }
  if (valid.kind === 'photo' && !PUBLISH_PHOTO_CALIBRATED) {
    throw new UnverifiedError('快手图文真实发布未校准（PUBLISH_PHOTO_CALIBRATED=false）')
  }
  return runPublishFlow({ post: valid, deps })
}