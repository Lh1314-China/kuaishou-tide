// lib/read.js
/**
 * 只读层（L1）：
 *   · ks_hot    快手热榜：匿名 GraphQL visionHotRank —— 2026-12-20 实测 HTTP 200 / result=1（verified）
 *   · ks_search / ks_work / ks_comments / ks_user：匿名直连返回 result:2（需要登录态与签名），
 *     改走专用 Edge 页面 DOM 抽取；2026-12-20 登录态真机校准（verified），
 *     拿不到就如实报错，绝不返回空数据冒充成功。
 * 页面访问有域名 + 路径白名单与最终落点校验；等待内容有上限。
 * ============================================================================
 */
import { postJson, scrubError, sleep } from './http.js'

export const GRAPHQL_URL = 'https://www.kuaishou.com/graphql'
export const HOT_PAGE = 'https://www.kuaishou.com/?isHome=1'

export const DOMAIN_WHITELIST = ['www.kuaishou.com', 'cp.kuaishou.com', 'kuaishou.com']
const PATH_WHITELIST = [
  /^\/$/,
  /^\/short-video\/[A-Za-z0-9_-]{6,80}$/,
  /^\/search\/video$/,
  /^\/search\/user$/,
  /^\/profile\/[A-Za-z0-9_.-]{2,80}$/,
  /^\/login$/,
  /^\/discover$/,
]

/** 页面 URL 白名单校验（只允许快手域 + 白名单路径；拒绝凭据/非 https） */
export function validateKuaishouPageUrl(raw) {
  const s = String(raw ?? '').trim()
  if (!s) throw new Error('页面 URL 为空')
  let u
  try {
    u = new URL(s)
  } catch {
    throw new Error('页面 URL 不合法')
  }
  if (u.protocol !== 'https:') throw new Error('只允许 https 页面')
  if (u.username || u.password) throw new Error('页面 URL 不能带凭据')
  const host = u.hostname.toLowerCase()
  if (!DOMAIN_WHITELIST.includes(host)) throw new Error(`非快手域名，已拒绝：${host}`)
  if (!PATH_WHITELIST.some((re) => re.test(u.pathname))) throw new Error(`页面路径不在白名单：${u.pathname}`)
  return u.href
}

/** 最终落点校验：必须是白名单页面且没有跳到登录/通行证页 */
export function checkLandingUrl(raw, { expectHost = 'kuaishou.com' } = {}) {
  const s = String(raw ?? '')
  let u
  try {
    u = new URL(s)
  } catch {
    return { ok: false, reason: '最终落点不是合法 URL' }
  }
  const host = u.hostname.toLowerCase()
  if (!host.endsWith(expectHost)) return { ok: false, reason: `最终落点域名异常（${host}）` }
  if (/passport|login|signin/i.test(host) || /^\/(login|signin|passport)\b/i.test(u.pathname)) {
    return { ok: false, reason: '页面跳到了登录/通行证页（可能未登录或登录态失效）' }
  }
  try {
    validateKuaishouPageUrl(s)
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) }
  }
  return { ok: true, url: u.href }
}

export class UnverifiedError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UnverifiedError'
    this.status = 501
    this.unverified = true
  }
}

export class UnconnectedError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UnconnectedError'
    this.status = 501
    this.unconnected = true
  }
}

export const API_LEDGER = [
  {
    id: 'hot',
    name: '热榜（visionHotRank）',
    method: 'POST',
    url: GRAPHQL_URL,
    status: 'verified',
    access: '匿名可读',
    evidence: '2026-12-20 01:26 CST 匿名 POST operationName=visionHotRank variables={"page":"home"} → HTTP 200，data.visionHotRank.result=1，items 含 id/name/hotValue/rank',
    note: 'GraphQL 非公开文档接口，字段/风控可能变化；失败如实报错',
  },
  {
    id: 'search',
    name: '搜索作品（页面 DOM .photo-card）',
    method: 'CDP/GET',
    url: 'https://www.kuaishou.com/search/video?searchKey=<kw>',
    status: 'verified',
    access: '需登录（CDP 页面/DOM）',
    evidence: '2026-12-20 20:xx 登录态真机：.photo-card（.caption / .user .name / img clientCacheKey → id）',
    note: '搜索结果页 DOM 已校准；匿名直连 GraphQL 仍 result:2（未接入）',
  },
  {
    id: 'work',
    name: '作品详情（页面 DOM /short-video/<id>）',
    method: 'GET',
    url: 'https://www.kuaishou.com/short-video/<id>',
    status: 'verified',
    access: '需登录/匿名可看（CDP 页面/DOM）',
    evidence: '2026-12-20 20:xx 登录态真机：.video-info-title / .profile-user-name-title / .like-item .item-count',
    note: '作品页 DOM 已校准；评论数/收藏数页面未必有，缺失回空',
  },
  {
    id: 'comments',
    name: '评论列表',
    method: 'GET',
    url: 'https://www.kuaishou.com/short-video/<id>',
    status: 'verified',
    access: '需登录（CDP 页面/DOM）',
    evidence: '2026-12-20 20:xx 登录态真机：.comment-item → .author-name / .comment-item-time / .comment-item-content / .likeop',
    note: '评论 DOM 已校准；匿名直连 GraphQL 仍失败（未接入）',
  },
  {
    id: 'user',
    name: '博主资料与作品列表',
    method: 'GET',
    url: 'https://www.kuaishou.com/profile/<id>',
    status: 'verified',
    access: '需登录（CDP 页面/DOM）',
    evidence: '2026-12-20 20:xx 登录态真机：.user-info 昵称 / profile-top 关注·粉丝·获赞 / .photo-card 作品',
    note: '资料与作品 DOM 已校准；作品为空时如实返回空列表',
  },
  {
    id: 'login',
    name: '登录态探针（cookie 名/数量）',
    method: 'CDP',
    url: 'http://127.0.0.1:<cdpPort>',
    status: 'local',
    access: '只读 cookie 元信息',
    evidence: '本地 Storage.getCookies 仅取 name/domain/expires，不回显值、不落盘',
    note: '真机复核：主站登录态 cookie 为 kuaishou.server.webday7_st（www.kuaishou.com）；cp 平台另有 kuaishou.web.cp.api_st；userId/passToken 仅说明部分登录，不能替代主站登录判断',
  },
  {
    id: 'publish-video',
    name: '发布视频作品',
    method: 'CDP',
    url: 'https://cp.kuaishou.com/profile',
    status: 'unverified',
    access: '需登录（创作者平台）',
    evidence: '2026-12-20 01:26 CST GET https://cp.kuaishou.com/ → HTTP 200，title=快手创作者服务平台；未登录、未校准选择器',
    note: '干跑校验可用；真实发布默认抛 UnverifiedError(501)',
  },
  {
    id: 'publish-photo',
    name: '发布图文作品',
    method: 'CDP',
    url: 'https://cp.kuaishou.com/article/publish/video?tabType=2',
    status: 'verified',
    access: '需登录（创作者平台；首次可能需手机号验证码）',
    evidence: '2026-12-20 真机：上传图片（file chooser）→ #work-description-edit → 发布 → 内容管理共1个作品/审核中（已发《夜里的一点小念头》）',
    note: '图文已校准；平台手机号验证码需本人在专用 Edge 完成，不绕过；发布后核对内容管理计数',
  },
  {
    id: 'publish-article',
    name: '发布文章 / 切片',
    method: '-',
    url: '-',
    status: 'unconnected',
    access: '未接入',
    evidence: '外部参考插件只含 B 站/公众号等发布切片，未找到快手文章切片；本插件不静默降级到视频入口',
    note: '明确返回 unconnected',
  },
  {
    id: 'interact',
    name: '互动（赞/取消赞/评论已校准；藏/取消藏未校准）',
    method: 'CDP',
    url: 'https://www.kuaishou.com/short-video/<id>',
    status: 'verified',
    access: '需登录（CDP 页面）',
    evidence: '2026-12-20 登录态真机：.interactive-item.like-item 的 liked 状态；.comment-input textarea + .submit-button → .comment-item 出现',
    note: '赞/取消赞/评论已校准；藏/取消藏未发现按钮仍 501；默认干跑；真实写仍需写闸门',
  },
  {
    id: 'wake',
    name: '负责会话唤醒',
    method: 'local',
    url: 'sessionController.prompt',
    status: 'local',
    access: '宿主通道',
    evidence: '队列热榜新词（hot）/ 发布结果（publish）；comment / notify 源未接入',
    note: '无 sessionController 返回 409',
  },
]

function oneLine(s, n = 160) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
}

/** 解析热榜 GraphQL 响应 */
export function parseHotRank(json) {
  const items = json?.data?.visionHotRank?.items
  if (!Array.isArray(items)) return { ok: false, result: json?.data?.visionHotRank?.result, items: [] }
  const out = items
    .map((it) => ({
      id: String(it?.id ?? it?.name ?? ''),
      name: String(it?.name ?? it?.id ?? ''),
      hotValue: it?.hotValue == null ? '' : String(it.hotValue),
      rank: Number(it?.rank) || 0,
    }))
    .filter((it) => it.name)
  return { ok: items.length > 0, result: json?.data?.visionHotRank?.result ?? null, items: out }
}

/** GraphQL 请求（热榜匿名；其它 op 需登录，调用方用页面内 fetch） */
export async function fetchHotRank({ page = 'home', rate = null, fetchImpl = null, dnsLookupImpl = null, timeoutMs = 15000 } = {}) {
  const q = {
    operationName: 'visionHotRank',
    variables: { page },
    query: 'query visionHotRank($page: String) { visionHotRank(page: $page) { result items { id name hotValue rank } } }',
  }
  const r = await postJson(GRAPHQL_URL, q, {
    rate,
    timeoutMs,
    fetchImpl,
    dnsLookupImpl,
    headers: { referer: 'https://www.kuaishou.com/', origin: 'https://www.kuaishou.com' },
  })
  const parsed = parseHotRank(r.json)
  if (!parsed.ok) {
    const err = new Error(`热榜接口没有返回条目（result=${parsed.result ?? '?'}），可能被风控或结构变化`)
    err.result = parsed.result
    throw err
  }
  return { items: parsed.items, verified: true, rawResult: parsed.result }
}

const EVAL_PAGE_STATE = `(() => ({ href: String(location.href || ''), text: String(document.body ? document.body.innerText || '' : '').slice(0, 4000) }))()`

async function gotoAndCheck(cdp, page, url) {
  const safe = validateKuaishouPageUrl(url)
  await cdp.navigate(page, safe)
  await sleep(600)
  const st = await cdp.eval(page, EVAL_PAGE_STATE)
  const land = checkLandingUrl(st?.href || '')
  if (!land.ok) throw new Error('页面落点校验失败：' + land.reason)
  return { href: land.url, text: String(st?.text || '') }
}

async function pageWait(cdp, page, expr, timeoutMs = 12000) {
  if (typeof cdp.waitFor === 'function') {
    try {
      return await cdp.waitFor(page, expr, timeoutMs, 400)
    } catch {
      return false
    }
  }
  return false
}

/** 页面 DOM 抽取（字符串表达式，结果 JSON 字符串；选择器 2026-12-20 登录态真机校准 verified） */
export const EXTRACT_SEARCH_ITEMS = `(() => {
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const idFromSrc = (src) => { const m = String(src || '').match(/clientCacheKey=([^&]+)/); return m ? m[1].replace(/\\.(jpg|jpeg|png|webp)$/i, '').replace(/_ccc$/i, '') : ''; };
  const out = []; const seen = new Set();
  for (const card of document.querySelectorAll('.photo-card')) {
    const img = card.querySelector('img.cover-img, img');
    const caption = card.querySelector('.caption');
    const name = card.querySelector('.user .name, .name');
    const id = idFromSrc(img && img.src);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, title: clean(caption ? caption.innerText : (img && img.alt) || '').slice(0, 160), author: clean(name ? name.innerText : '').slice(0, 60), cover: img ? String(img.src || '') : '', href: 'https://www.kuaishou.com/short-video/' + id });
    if (out.length >= 30) break;
  }
  return JSON.stringify(out);
})()`

export const EXTRACT_WORK = `(() => {
    const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const root = document.querySelector('[class*="video-info"], [class*="video-detail"], [class*="videoDetail"], [class*="video-page"], main') || document.body;
    const pickWithin = (sels, maxLen = 0) => {
      for (const s of sels) {
        for (const e of root.querySelectorAll(s)) {
          const t = clean(e.innerText);
          if (t && (!maxLen || t.length <= maxLen)) return t;
        }
      }
      return '';
    };
    const title = pickWithin(['.video-info-title', '[class*="video-info-title"]', 'h1'], 200) || pickWithin(['[class*="title"]'], 200);
    const author = pickWithin(['.profile-user-name-title', '[class*="profile-user-name-title"]', '[class*="user-name"]', '[class*="author-name"]'], 80);
    const bodyEl = root.querySelector('.video-info-title, [class*="video-info-title"], [class*="caption"], [class*="description"]');
    const body = clean(bodyEl ? bodyEl.innerText : '') || clean(document.querySelector('meta[name="description"]')?.content || '');
    const video = root.querySelector('video') || document.querySelector('video');
    const img = root.querySelector('img[class*="poster"], video[poster]') || document.querySelector('img[class*="poster"], video[poster]');
    const qty = (sels) => {
      for (const s of sels) {
        for (const e of root.querySelectorAll(s)) {
          const t = clean(e.innerText);
          if (!t || t.length > 24) continue;
          const m = t.match(/([0-9][0-9.,]*\\s*[万亿wWkK]?)/);
          if (m) return m[1].replace(/\\s+/g, '');
        }
      }
      return '';
    };
    return JSON.stringify({
      href: String(location.href || ''),
      title, author, body: clean(body).slice(0, 1000),
      media: video ? String(video.currentSrc || video.src || '') : (img ? String(img.src || '') : ''),
      likes: qty(['.like-item .item-count', '[class*="like-item"] [class*="item-count"]', '[class*="like-count"]', '[class*="digg-count"]', '[class*="like"]']),
      comments: qty(['[class*="comment-count"]', '[class*="comment"] [class*="count"]', '[class*="comment"]']),
      collects: qty(['[class*="collect-count"]', '[class*="fav-count"]', '[class*="collect"]', '[class*="fav"]']),
      text: clean(document.body ? document.body.innerText : '').slice(0, 600),
    });
  })()`

export const EXTRACT_COMMENTS = `(() => {
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const nodes = [...document.querySelectorAll('.comment-item')];
  const out = nodes.map((e, i) => {
    const user = clean((e.querySelector('.comment-item-author .author-name, .author-name') || {}).innerText || '');
    const at = clean((e.querySelector('.comment-item-time') || {}).innerText || '');
    const text = clean((e.querySelector('.comment-item-content') || {}).innerText || '');
    const likesRaw = clean((e.querySelector('.comment-item-operation-op.likeop, .comment-item-operation-op') || {}).innerText || '');
    const likes = /[0-9]/.test(likesRaw) ? likesRaw : '';
    const id = e.getAttribute('data-comment-id') || e.getAttribute('data-id') || String(i);
    return { id, user: user.slice(0, 60), text: text.slice(0, 500), likes, at };
  }).filter((c) => c.text && c.text.length >= 1);
  return JSON.stringify(out);
})()`

export const EXTRACT_USER = `(() => {
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const text = clean(document.body.innerText || '');
  const head = document.querySelector('.user-info, [class*="user-info"], [class*="profile-top"]') || document.body;
  const nameEl = head.querySelector('[class*="user-name"], [class*="nickname"], h1');
  let nickname = clean(nameEl ? nameEl.innerText : '');
  if (!nickname) { const m = text.match(/([\\u4e00-\\u9fa5A-Za-z0-9_.-]{2,20})\\s*快手号/); nickname = m ? m[1] : ''; }
  const m = text.match(/关注\\s*([0-9][0-9.,]*\\s*[万亿wWkK]?)\\s*粉丝\\s*([0-9][0-9.,]*\\s*[万亿wWkK]?)\\s*获赞\\s*([0-9][0-9.,]*\\s*[万亿wWkK]?)/);
  const descEl = head.querySelector('[class*="user-desc"], [class*="signature"], [class*="intro"]');
  const works = [...document.querySelectorAll('.photo-card')].map((c) => {
    const img = c.querySelector('img');
    const m2 = String((img && img.src) || '').match(/clientCacheKey=([^&]+)/);
    const id = m2 ? m2[1].replace(/\\.(jpg|jpeg|png|webp)$/i, '').replace(/_ccc$/i, '') : '';
    const cap = c.querySelector('.caption');
    return id ? { id, title: clean(cap ? cap.innerText : '').slice(0, 120) } : null;
  }).filter(Boolean);
  const uniq = []; const seen = new Set();
  for (const w of works) { if (!seen.has(w.id)) { seen.add(w.id); uniq.push(w); } }
  return JSON.stringify({ href: String(location.href || ''), nickname, desc: clean(descEl ? descEl.innerText : '').slice(0, 300), fans: m ? m[1].replace(/\\s+/g, '') : '', follows: m ? m[2].replace(/\\s+/g, '') : '', likes: m ? m[3].replace(/\\s+/g, '') : '', works: uniq.slice(0, 20) });
})()`


export function createReader(deps = {}) {
  const { settings = {}, getCdp = null, fetchImpl = null, dnsLookupImpl = null, rate = null, mutex = null } = deps

  async function pageCtx() {
    if (typeof getCdp !== 'function') throw new UnverifiedError('专用 Edge 页面通道未配置，无法走页面内兜底')
    return await getCdp()
  }

  // 读通道互斥：同一时刻只允许一个页面操作（否则多个请求/巡检会共用同一 CDP 页互相串页）
  const locked = (fn) => (...args) => {
    if (mutex && typeof mutex.run === 'function') return mutex.run(() => fn(...args))
    return fn(...args)
  }

  async function hotRank({ page = 'home' } = {}) {
    return fetchHotRank({ page, rate, fetchImpl, dnsLookupImpl })
  }

  async function search(q, { limit = 10 } = {}) {
    const keyword = String(q ?? '').trim()
    if (!keyword) throw new Error('缺搜索词')
    const n = Math.max(1, Math.min(30, Number(limit) || 10))
    const { cdp, page } = await pageCtx()
    const url = 'https://www.kuaishou.com/search/video?searchKey=' + encodeURIComponent(keyword)
    await gotoAndCheck(cdp, page, url)
    await pageWait(cdp, page, `document.querySelectorAll('a[href*="/short-video/"]').length > 0`, 12000)
    let raw = '[]'
    try {
      raw = await cdp.eval(page, EXTRACT_SEARCH_ITEMS)
    } catch {
      raw = '[]'
    }
    let items = []
    try {
      items = JSON.parse(String(raw || '[]'))
    } catch {
      items = []
    }
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('搜索结果为空（需要登录、页面改版或搜索 DOM 未校准）；未返回空数据冒充成功')
    }
    return {
      verified: true,
      keyword,
      items: items.slice(0, n).map((it) => ({
        id: String(it.id || ''),
        title: oneLine(it.title, 160),
        author: oneLine(it.author, 60),
        cover: oneLine(it.cover, 300),
        url: `https://www.kuaishou.com/short-video/${String(it.id || '')}`,
      })),
    }
  }
  async function work(id) {
    const pid = String(id ?? '').trim()
    if (!/^[A-Za-z0-9_-]{6,80}$/.test(pid)) throw new Error('作品 id 不合法')
    const { cdp, page } = await pageCtx()
    const url = `https://www.kuaishou.com/short-video/${pid}`
    await gotoAndCheck(cdp, page, url)
    await pageWait(cdp, page, `!!document.querySelector('video, h1, [class*="video-info"]')`, 12000)
    let data = null
    try {
      data = JSON.parse(String((await cdp.eval(page, EXTRACT_WORK)) || '{}'))
    } catch {
      data = null
    }
    if (!data || (!data.title && !data.author && !data.media)) {
      throw new Error('作品详情抽取为空（可能需要登录、页面改版或 DOM 选择器未校准）；未返回空数据冒充成功')
    }
    const land = checkLandingUrl(data.href || '')
    if (!land.ok) throw new Error('页面落点校验失败：' + land.reason)
    return {
      verified: true,
      verified: true,
      id: pid,
      url: land.url,
      title: oneLine(data.title, 200),
      author: oneLine(data.author, 80),
      body: oneLine(data.body, 800),
      media: oneLine(data.media, 400),
      likes: oneLine(data.likes, 20),
      comments: oneLine(data.comments, 20),
      collects: oneLine(data.collects, 20),
      at: '',
    }
  }
  async function comments(id) {
    const pid = String(id ?? '').trim()
    if (!/^[A-Za-z0-9_-]{6,80}$/.test(pid)) throw new Error('作品 id 不合法')
    const { cdp, page } = await pageCtx()
    await gotoAndCheck(cdp, page, `https://www.kuaishou.com/short-video/${pid}`)
    await pageWait(cdp, page, `!!document.querySelector('[class*="comment"]')`, 12000)
    let arr = []
    try {
      arr = JSON.parse(String((await cdp.eval(page, EXTRACT_COMMENTS)) || '[]'))
    } catch {
      arr = []
    }
    if (!Array.isArray(arr) || arr.length === 0) {
      throw new Error('评论抽取为空（可能需要登录、页面改版或评论 DOM 未校准）；未返回空数据冒充成功')
    }
    return {
      verified: true,
      id: pid,
      items: arr.map((c, i) => ({
        id: String(c.id ?? i),
        user: oneLine(c.user, 60),
        text: oneLine(c.text, 300),
        likes: String(c.likes ?? ''),
        at: String(c.at ?? ''),
      })),
    }
  }
  async function user(uid, { limit = 10 } = {}) {
    const id = String(uid ?? '').trim()
    if (!/^[A-Za-z0-9_.-]{2,80}$/.test(id)) throw new Error('用户 id 不合法')
    const { cdp, page } = await pageCtx()
    await gotoAndCheck(cdp, page, `https://www.kuaishou.com/profile/${id}`)
    await pageWait(cdp, page, `!!document.querySelector('a[href*="/short-video/"], [class*="user-name"], [class*="nickname"]')`, 12000)
    let data = null
    try {
      data = JSON.parse(String((await cdp.eval(page, EXTRACT_USER)) || '{}'))
    } catch {
      data = null
    }
    if (!data || (!data.nickname && !(data.works || []).length)) {
      throw new Error('博主资料抽取为空（可能需要登录、页面改版或 DOM 选择器未校准）；未返回空数据冒充成功')
    }
    const land = checkLandingUrl(data.href || '')
    if (!land.ok) throw new Error('页面落点校验失败：' + land.reason)
    const n = Math.max(1, Math.min(20, Number(limit) || 10))
    return {
      verified: true,
      user: { id, nickname: oneLine(data.nickname, 80), desc: oneLine(data.desc, 300), fans: oneLine(data.fans, 30), follows: oneLine(data.follows, 30) },
      works: (data.works || []).slice(0, n).map((w) => ({ id: String(w.id), title: oneLine(w.title, 120), url: `https://www.kuaishou.com/short-video/${w.id}` })),
    }
  }

  return {
    hotRank,
    search: locked(search),
    work: locked(work),
    comments: locked(comments),
    user: locked(user),
  }
}

export { scrubError }