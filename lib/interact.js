// lib/interact.js
/**
 * 互动层（L2，默认全关）：赞 / 取消赞 / 藏 / 取消藏 / 评论。
 *   · 2026-12-20 登录态真机校准：赞 / 取消赞 / 评论（verified）；
 *     藏 / 取消藏网页版未发现按钮，保持 unverified，真实调用抛 UnverifiedError(501)；
 *   · 所有真实写默认拒绝：需过写闸门（dry:false + confirm + allowWrites + 开关/风控/额度/去重/单飞锁），
 *     不假装成功；
 *   · 干跑只返回计划，不开页面、不联网；
 *   · 附带评论守护 / 自动赞藏的纯逻辑判定（供巡检骨架干跑使用）。
 * ============================================================================
 */
import { join } from 'node:path'
import { UnverifiedError } from './read.js'
import { checkWriteGate } from './publish.js'
import { appendJsonl, readJsonl } from './runlog.js'
import { sleep } from './http.js'

export const INTERACT_STATUS = 'verified'
export const INTERACT_UNVERIFIED_STATUS = 'unverified'
export const INTERACT_KINDS = ['like', 'unlike', 'fav', 'unfav', 'comment']
export const COMMENT_MAX = 500
export const INTERACT_LOG_FILE = 'interact-log.jsonl'
export const INTERACT_LOG_MAX = 500
export const INTERACT_SWITCH = { like: 'likeOn', unlike: 'likeOn', fav: 'favOn', unfav: 'favOn', comment: 'commentOn' }
export const INTERACT_CAP_KEY = { like: 'likePerDay', unlike: 'likePerDay', fav: 'favPerDay', unfav: 'favPerDay', comment: 'commentPerDay' }
export const INTERACT_GROUP = { like: 'like', unlike: 'like', fav: 'fav', unfav: 'fav', comment: 'comment' }

function dayKeyOf(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function validateCommentText(text) {
  const s = String(text ?? '').trim()
  if (!s) throw new Error('评论内容不能为空')
  if (s.length > COMMENT_MAX) throw new Error(`评论超长：${s.length} 字，上限 ${COMMENT_MAX} 字`)
  return s
}

export function interactStatus(kind = '') {
  return ['like', 'unlike', 'comment'].includes(String(kind)) ? INTERACT_STATUS : INTERACT_UNVERIFIED_STATUS
}

export function buildInteractPlan({ kind, id, text = '' } = {}) {
  const k = String(kind ?? '')
  if (!INTERACT_KINDS.includes(k)) throw new Error(`未知互动类型：${k}`)
  const wid = String(id ?? '').trim()
  if (!/^[A-Za-z0-9_-]{6,80}$/.test(wid)) throw new Error('作品 id 不合法')
  const plan = {
    ok: true,
    dry: true,
    kind: k,
    id: wid,
    status: interactStatus(k),
    note: interactStatus(k) === 'verified' ? '干跑：未执行任何页面操作；真实互动（赞/取消赞/评论）已于 2026-12-20 登录态真机校准' : '干跑：未执行任何页面操作；藏/取消藏未校准（unverified），真实调用会抛 501 明确拒绝',
  }
  if (k === 'comment') plan.text = validateCommentText(text)
  return plan
}

export async function interact({ kind, id, text = '' } = {}) {
  const plan = buildInteractPlan({ kind, id, text })
  return plan
}

/**
 * 真实互动（CDP 页面操作）：like/unlike 用 .interactive-item.like-item 的 liked 状态核对；
 * comment 写入 .comment-input textarea 后点 .submit-button 并核对 .comment-item 出现该文本。
 * fav/unfav：快手网页版未发现收藏按钮，保持 unverified（抛 501）。
 */
export async function performInteract(cdp, page, { action, id, text = '' } = {}) {
  const plan = buildInteractPlan({ kind: action, id, text })
  if (!cdp || typeof cdp.eval !== 'function') throw new Error('CDP 会话不可用，无法执行互动')
  const ev = (expr) => cdp.eval(page, expr)
  const waitUntil = async (expr, timeoutMs = 8000, intervalMs = 400) => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      try { if (await ev(expr)) return true } catch { /* 页面切换中 */ }
      if (Date.now() >= deadline) return false
      await sleep(intervalMs)
    }
  }
  if (action === 'fav' || action === 'unfav') throw realInteractError(action)
  if (action === 'like' || action === 'unlike') {
    const want = action === 'like'
    const found = await waitUntil("!!document.querySelector('.interactive-item.like-item')", 9000, 400)
    if (!found) throw new Error('未找到点赞按钮（.interactive-item.like-item）；页面可能未加载完成或改版')
    const r = await ev(`(() => { const item=document.querySelector('.interactive-item.like-item'); if(!item) return {found:false}; const liked=item.classList.contains('liked')||!!item.querySelector('.vertical-liked'); const want=${want}; if(liked!==want){ const icon=item.querySelector('.vertical-like, .vertical-liked')||item; icon.click(); } return {found:true, was:liked, clicked:liked!==want}; })()`)
    if (!r || !r.found) throw new Error('未找到点赞按钮')
    const ok = await waitUntil(`(() => { const item=document.querySelector('.interactive-item.like-item'); if(!item) return false; const liked=item.classList.contains('liked')||!!item.querySelector('.vertical-liked'); return liked===${want}; })()`, 6000, 300)
    if (!ok) throw new Error(want ? '点赞后页面未出现已赞状态（可能未登录/被风控/结构变化）' : '取消赞后页面仍显示已赞状态')
    return { ok: true, verified: true, dry: false, action, id: plan.id, liked: want, changed: r.clicked === true, evidence: want ? '页面 .like-item 已出现 liked / vertical-liked' : '页面 .like-item 已移除 liked', note: r.clicked ? '已点击并核对页面状态' : '页面已是目标状态，未重复点击' }
  }
  if (action === 'comment') {
    const txt = plan.text
    const has = await waitUntil("!!document.querySelector('.comment-input textarea.pl-textarea, .comment-input textarea')", 9000, 400)
    if (!has) throw new Error('未找到评论输入框（.comment-input textarea）；页面可能未加载完成或改版')
    const set = await ev(`(() => { const ta=document.querySelector('.comment-input textarea.pl-textarea, .comment-input textarea'); if(!ta) return {ok:false}; const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')?.set; if(setter) setter.call(ta, ${JSON.stringify(txt)}); else ta.value=${JSON.stringify(txt)}; ta.dispatchEvent(new Event('input',{bubbles:true})); ta.dispatchEvent(new Event('change',{bubbles:true})); try{ta.focus()}catch{} return {ok:true, valLen:(ta.value||'').length}; })()`)
    if (!set || !set.ok) throw new Error('评论输入框写入失败')
    const enabled = await waitUntil("(() => { const b=document.querySelector('.comment-input .submit-button, .submit-button'); return !!(b && !b.disabled && /valid/.test(String(b.className||''))); })()", 5000, 300)
    if (!enabled) throw new Error('评论发送按钮未启用（可能内容为空/超长或被风控）')
    const click = await ev("(() => { const b=document.querySelector('.comment-input .submit-button, .submit-button'); if(!b || b.disabled) return {ok:false}; b.click(); return {ok:true}; })()")
    if (!click || !click.ok) throw new Error('点击评论发送按钮失败')
    const hit = await waitUntil(`(() => [...document.querySelectorAll('.comment-item')].some((e) => (e.innerText||'').includes(${JSON.stringify(txt)})))`, 8000, 400)
    if (!hit) throw new Error('评论发送后未在评论区看到该条内容（可能审核中/被风控/结构变化）')
    return { ok: true, verified: true, dry: false, action, id: plan.id, textLen: txt.length, evidence: '评论区 .comment-item 已出现该条评论', note: '已发送并核对评论区出现（平台仍可能审核）' }
  }
  throw new Error('未知互动类型：' + action)
}

export function realInteractError(kind = '') {
  return new UnverifiedError(`快手互动（${kind || 'interact'}）未校准（unverified）：页面按钮选择器与接口未校准（赞/取消赞/评论已真机校准；藏/取消藏未发现按钮），已拒绝真实写，不假装成功`)
}

/**
 * 在刚打开的新页上执行一次互动，并在 finally 里关闭这个新页（失败也关）。
 * 只关自己 openPage 出来的页，不碰调用前已存在的页面；onSuccess 用于写成功记录。
 */
export async function performInteractWithFreshPage(
  cdp,
  { url, action, id, text = '', preDelayMs = 0, onSuccess = null, sleepImpl = sleep } = {},
) {
  if (!cdp || typeof cdp.openPage !== 'function' || typeof cdp.closePage !== 'function') {
    throw new Error('CDP 会话不可用，无法执行互动')
  }
  const page = await cdp.openPage(url)
  try {
    if (preDelayMs > 0) await sleepImpl(preDelayMs)
    const res = await performInteract(cdp, page, { action, id, text })
    if (typeof onSuccess === 'function') await onSuccess(res)
    return res
  } finally {
    await Promise.resolve(cdp.closePage(page.id)).catch(() => false)
  }
}

/** 今日某类互动的成功执行数（只算 ok===true && dry!==true 的记录；失败/干跑不占额度） */
export function countTodayInteracts(records = [], action = '', { now = new Date() } = {}) {
  const group = INTERACT_GROUP[action] || action
  const today = dayKeyOf(now)
  return (Array.isArray(records) ? records : []).filter((r) => {
    if (!r || r.ok !== true || r.dry === true) return false
    const g = INTERACT_GROUP[r.action] || r.kind
    if (g !== group) return false
    const d = String(r.date ?? '') || String(r.at ?? '').slice(0, 10)
    return d.startsWith(today)
  }).length
}

export async function readInteractRecords(dataDir) {
  return readJsonl(join(String(dataDir ?? ''), INTERACT_LOG_FILE), { limit: INTERACT_LOG_MAX })
}

export async function appendInteractRecord(dataDir, entry = {}) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir，无法写互动记录')
  const at = String(entry.at ?? '') || new Date().toISOString()
  const rec = {
    at,
    date: dayKeyOf(new Date(at)),
    action: String(entry.action ?? ''),
    id: String(entry.id ?? ''),
    ok: entry.ok === true,
    dry: entry.dry === true,
    ...(entry.error ? { error: String(entry.error).slice(0, 300) } : {}),
  }
  await appendJsonl(join(dir, INTERACT_LOG_FILE), rec, INTERACT_LOG_MAX)
  return rec
}

/**
 * 互动真实写统一闸门（与发布共用 checkWriteGate 判定）：
 *   干跑直接返回计划；真实写依次过 开关 → confirm/allowWrites/风控冷却/对应 kind 日额度 → 去重 → 单飞锁
 *   然后才执行 perform（未注入 perform 时抛 realInteractError；赞/取消赞/评论已真机校准，藏/取消藏仍 501）；
 *   finally 释放锁。失败不泄漏锁；任何失败都抛错不假装成功。
 * 去重只看「当天」的成功记录（昨天同 action+id 可通过，今天重复才拒绝）。
 */
export async function runInteractGate({
  action,
  id,
  text = '',
  dry,
  confirm = false,
  allowWrites = false,
  settings = {},
  riskState = null,
  records = [],
  locks = null,
  now = new Date(),
  perform = null,
} = {}) {
  const plan = buildInteractPlan({ kind: action, id, text })
  const wantDry = dry === undefined || dry === null ? settings.dryRunDefault !== false : Boolean(dry)
  if (wantDry) return plan
  const switchKey = INTERACT_SWITCH[action]
  if (settings[switchKey] !== true) {
    const err = new Error(`${switchKey}=false（默认关）：请先在面板「设置 → 互动」打开对应开关`)
    err.gate = 'switch'
    err.status = 400
    throw err
  }
  const capKey = INTERACT_CAP_KEY[action]
  const todayCount = countTodayInteracts(records, action, { now })
  const g = checkWriteGate({
    dry: false,
    confirm: confirm === true,
    allowWrites: allowWrites === true,
    settings,
    riskState,
    postsToday: todayCount,
    kind: `interact-${INTERACT_GROUP[action]}`,
    dailyCap: settings[capKey],
    now: now instanceof Date ? now.getTime() : Number(now) || Date.now(),
  })
  if (!g.ok) {
    const err = new Error(g.message)
    err.gate = g.why
    err.status = 400
    throw err
  }
  const today = dayKeyOf(now instanceof Date ? now : new Date(now))
  const dup = (Array.isArray(records) ? records : []).find((r) => {
    if (!r || r.ok !== true || r.dry === true) return false
    if (String(r.action) !== String(action) || String(r.id) !== String(id)) return false
    const d = String(r.date ?? '') || String(r.at ?? '').slice(0, 10)
    return d.startsWith(today)
  })
  if (dup) {
    const err = new Error(`重复互动：${action} ${id} 今日已执行过，已去重拒绝`)
    err.gate = 'duplicate'
    err.status = 400
    throw err
  }
  if (!locks || typeof locks.tryAcquire !== 'function') {
    const err = new Error('缺少单飞锁实现，拒绝真实写')
    err.gate = 'lock'
    err.status = 500
    throw err
  }
  if ((typeof locks.isHeld === 'function' && locks.isHeld('write')) || !locks.tryAcquire('write')) {
    const err = new Error('有写操作正在进行（单飞锁占用中），稍后再试')
    err.gate = 'lock'
    err.status = 409
    throw err
  }
  try {
    if (typeof perform !== 'function') throw realInteractError(action)
    return await perform(plan)
  } finally {
    locks.release('write')
  }
}

// ── 评论守护纯逻辑（骨架：只判定，不真写） ──────────────────
const WATER_RE = /^(666+|好+|赞+|哈哈+|牛+|顶+|路过|打卡|来了|沙发|支持|不错|加油|[👍🔥❤️😂]{1,8})$/u

export function isWaterComment(text) {
  const s = String(text ?? '').replace(/\s+/g, '').trim()
  if (!s) return true
  if (s.length <= 10 && WATER_RE.test(s)) return true
  return false
}

/**
 * 判定一条评论要不要回（纯函数）。
 * mode: off / whitelist（只回白名单昵称或点名）/ circle / normal
 */
export function shouldReply(comment = {}, settings = {}) {
  const mode = String(settings.guardMode || 'off')
  if (settings.guardOn !== true || mode === 'off') return { reply: false, why: 'guard-off' }
  const user = String(comment.user ?? '').trim()
  const text = String(comment.text ?? '').trim()
  if (!text) return { reply: false, why: 'empty' }
  if (comment.isSelf === true) return { reply: false, why: 'self' }
  const wl = Array.isArray(settings.guardWhitelist) ? settings.guardWhitelist.map((x) => String(x).trim().toLowerCase()) : []
  if (wl.includes(user.toLowerCase())) return { reply: true, why: 'whitelist' }
  if (mode === 'whitelist') return { reply: false, why: 'not-whitelisted' }
  if (mode === 'circle' && !wl.length) return { reply: false, why: 'circle-empty' }
  if (settings.guardSkipWater !== false && isWaterComment(text)) return { reply: false, why: 'water' }
  if (/加(?:我)?(?:微信|vx|V)|代购|刷单|兼职|引流|私信我|免费领/.test(text)) return { reply: false, why: 'ad' }
  return { reply: true, why: mode }
}

/** 自动赞/藏规则判定（纯函数）：只对巡检挑中的历史条目给建议 */
export function shouldAutoLike(item = {}, settings = {}) {
  if (settings.autoLikeOn !== true) return { like: false, why: 'off' }
  if (item.liked === true) return { like: false, why: 'already' }
  const rule = String(settings.likeRule || 'any')
  const extra = String(settings.likeRuleExtra || '').trim().toLowerCase()
  if (rule === 'skip') return { like: false, why: 'rule-skip' }
  if (rule === 'keyword') {
    if (!extra) return { like: false, why: 'keyword-empty' }
    const hay = `${item.title || ''} ${item.text || ''} ${item.keyword || ''}`.toLowerCase()
    return extra.split(/[,，\s]+/).filter(Boolean).some((k) => hay.includes(k)) ? { like: true, why: 'keyword-hit' } : { like: false, why: 'keyword-miss' }
  }
  return { like: true, why: 'any' }
}

export function shouldAutoFav(item = {}, settings = {}) {
  if (settings.autoFavOn !== true) return { fav: false, why: 'off' }
  if (item.faved === true) return { fav: false, why: 'already' }
  return { fav: true, why: 'on' }
}