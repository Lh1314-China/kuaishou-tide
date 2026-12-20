// lib/cookies.js
/**
 * 登录态探针（纯逻辑 + CDP 读取）：
 *   · 只看快手域 cookie 的名字/域/过期时间，绝不读取或回显 cookie 值
 *   · 任一登录 cookie 存在且未过期 → login:true
 *   · 记录 in→out 跳变（上次登录、这次未登录时写一条事件）
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { appendJsonl, readJsonl } from './runlog.js'
import { scrubError } from './http.js'
import { join } from 'node:path'

export const LOGIN_COOKIES = ['kuaishou.server.web_st', 'kuaishou.server.webday7', 'userId']
export const LOGIN_COOKIE = LOGIN_COOKIES[0]
export const LOGIN_DOMAIN = 'kuaishou.com'
export const LOGIN_STATE_FILE = 'login-state.json'
export const LOGIN_LOG_MAX = 100

export function judgeCookieList(cookies = [], { now = Date.now() } = {}) {
  const list = Array.isArray(cookies) ? cookies : []
  const scoped = list.filter((c) => c && String(c.domain ?? '').toLowerCase().replace(/^\./, '').endsWith(LOGIN_DOMAIN))
  const hits = scoped.filter((c) => LOGIN_COOKIES.includes(String(c.name ?? '')))
  if (!hits.length) {
    return {
      login: false,
      cookiePresent: false,
      matched: [],
      names: scoped.map((c) => String(c.name ?? '')).filter(Boolean).slice(0, 40),
      count: scoped.length,
      reason: `未找到快手登录 cookie（${LOGIN_COOKIES.join(' / ')}）`,
    }
  }
  const alive = hits.filter((c) => {
    const exp = Number(c.expires)
    if (!Number.isFinite(exp) || exp <= 0) return true
    return exp > now / 1000
  })
  const names = [...new Set(hits.map((c) => String(c.name)))].slice(0, 6)
  if (!alive.length) {
    return {
      login: false,
      cookiePresent: true,
      matched: names,
      names: scoped.map((c) => String(c.name ?? '')).filter(Boolean).slice(0, 40),
      count: scoped.length,
      reason: '快手登录 cookie 已过期',
    }
  }
  return {
    login: true,
    cookiePresent: true,
    matched: names,
    names: scoped.map((c) => String(c.name ?? '')).filter(Boolean).slice(0, 40),
    count: scoped.length,
    reason: '',
  }
}

/** 从 CDP 读 cookie 列表（Storage.getCookies，只取元信息，value 绝不外传） */
export async function probeCookies(cdp, page) {
  await cdp.connect(page)
  const r = await cdp.send('Storage.getCookies', {})
  const all = Array.isArray(r?.cookies) ? r.cookies : []
  return all.map((c) => ({
    name: String(c.name ?? ''),
    domain: String(c.domain ?? ''),
    expires: Number(c.expires) || -1,
  }))
}

export async function recordLoginTransition(dataDir, login) {
  const dir = String(dataDir ?? '')
  if (!dir) return false
  let prev = null
  try {
    const raw = await readFile(join(dir, LOGIN_STATE_FILE), 'utf8')
    const j = JSON.parse(raw)
    prev = j && typeof j === 'object' ? j : null
  } catch {
    prev = null
  }
  const prevLogin = prev ? prev.login === true : null
  const text = JSON.stringify({ login: !!login, at: new Date().toISOString() }, null, 2)
  JSON.parse(text)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOGIN_STATE_FILE), text, 'utf8')
  if (prevLogin === true && login === false) {
    await appendJsonl(
      join(dir, 'login-log.jsonl'),
      { ts: new Date().toISOString(), type: 'logout', note: '上次登录、这次未登录（cookie 失效或登出）' },
      LOGIN_LOG_MAX,
    )
    return true
  }
  return false
}

export async function readLoginLog(dataDir, { limit = 10 } = {}) {
  return readJsonl(join(String(dataDir ?? ''), 'login-log.jsonl'), { limit })
}

/**
 * 登录态探测（只读）：只探已有页面，绝不在状态轮询里 openPage 新开页。
 * 通道未起且 launch=false → channelUp:false, login:false, unknown:true + 原因；
 * 通道已起但没有快手页面 → channelUp:true, login:false + 原因（不新建标签页）；
 * 有页面时只读 cookie 元信息判登录，并在已登录时做一次页面登录提示检查。
 */
export async function probeLoginState({
  settings = {},
  dataDir = '',
  launch = false,
  channelVersion: versionProbe = null,
  ensureChannelUp = null,
  getCdp = null,
  recordTransition = recordLoginTransition,
  cookiesProbe = probeCookies,
  judge = judgeCookieList,
  mutex = null,
} = {}) {
  const port = Number(settings.cdpPort) || 9345
  const ver = typeof versionProbe === 'function' ? await versionProbe(port) : null
  if (!ver) {
    if (!launch) {
      return {
        login: false,
        unknown: true,
        channelUp: false,
        verified: false,
        reason: `专用浏览器通道未启动（端口 ${port}），请先打开登录页或扫码登录后再查`,
      }
    }
    if (typeof ensureChannelUp !== 'function') throw new Error('未配置通道启动函数，无法拉起专用浏览器通道')
    await ensureChannelUp()
  }
  if (typeof getCdp !== 'function') throw new Error('未配置 CDP 读取函数，无法探测登录态')
  const run = async () => {
    const cdp = await getCdp()
    let page
    try {
      page = await cdp.findPage('kuaishou.com')
      if (!page) {
        return {
          login: false,
          unknown: false,
          channelUp: true,
          verified: false,
          reason: '专用浏览器通道里没有快手页面（只读探测，不新开页）；请先点「扫码登录」或「打开登录页」',
        }
      }
      await cdp.connect(page)
    } catch (e) {
      return {
        login: false,
        unknown: true,
        channelUp: true,
        verified: false,
        reason: '通道里读取快手页面失败：' + scrubError(String(e?.message ?? e)).slice(0, 200),
      }
    }
    const cookies = await cookiesProbe(cdp, page)
    const j = judge(cookies)
    let login = j.login
    let reason = j.reason || ''
    if (login) {
      try {
        const pg = await cdp.eval(
          page,
          `(() => {
            const t = String(document.body && document.body.innerText || '');
            const href = String(location.href || '');
            const prompt = /请先登录|登录后(?:使用|查看|评论)|扫码登录|手机号登录|验证码登录/.test(t) || /passport\\.kuaishou\\.com|\\/login\\b/.test(href);
            return { href, prompt };
          })()`,
        )
        if (pg && pg.prompt) {
          login = false
          reason = '检测到登录 cookie，但页面仍显示登录入口（cookie 可能已失效）；请重新扫码或打开登录页登录'
        }
      } catch {
        /* 页面读取失败时保留 cookie 判断 */
      }
    }
    if (typeof recordTransition === 'function') {
      await Promise.resolve(recordTransition(dataDir, login)).catch(() => {})
    }
    return {
      login,
      unknown: false,
      channelUp: true,
      verified: false,
      cookiePresent: j.cookiePresent,
      cookieNames: j.names || [],
      cookieCount: j.count || 0,
      matched: j.matched || [],
      reason,
      note: '昵称与账号资料仅界面读取，未验证（unverified）',
    }
  }
  return mutex && typeof mutex.run === 'function' ? mutex.run(run) : run()
}