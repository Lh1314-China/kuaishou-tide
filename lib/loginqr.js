// lib/loginqr.js
/**
 * 面板内扫码登录（二维码截取）：
 * 连接专用 Edge 里的快手登录页（passport.kuaishou.com 登录页，实测入口；需切到「扫码登录」tab），用 CDP
 * Runtime.evaluate 探测二维码元素，优先取 data:image/png;base64，取不到再按元素位置
 * 用 Page.captureScreenshot 裁剪 PNG。
 *
 * 纪律：
 *   · 只读截图；不扫码、不代填、不替用户确认登录、不写任何平台数据；
 *   · 不读取/不回显 cookie 值，错误消息脱敏；
 *   · 找不到二维码 / 页面没加载 / 截图失败一律明确返回 { ok:false, error }；
 *   · 二维码 DOM 选择器已于 2026-12-20 真页校准（passport 登录页 → 扫码登录 tab；img[alt=qrcode]；.qrcode-refresh 刷新）。
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { Cdp } from './cdp.js'
import { sleep } from './http.js'

export const LOGIN_URL = 'https://passport.kuaishou.com/pc/account/login/?sid=kuaishou.web.cp.api&callback=https%3A%2F%2Fcp.kuaishou.com%2F'
export const DEFAULT_WAIT_MS = 15_000
export const DEFAULT_POLL_MS = 400
export const QR_PAD = 12
export const CAPTURE_VIEWPORT = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }

const TEXT_LIMIT = 900

/** 页面内探测二维码元素（只读 DOM；启发式选择器，未在真页校准） */
const QR_PROBE_EXPR = `(() => {
  const state = { ready: document.readyState, url: String(location.href) };
  const txt = document.body ? String(document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, ${TEXT_LIMIT}) : '';
  const expired = /二维码已?(?:过期|失效)|验证码已?(?:过期|失效)|点击刷新/.test(txt);
  const cands = [];
  for (const img of document.querySelectorAll('img')) {
    const src = String(img.currentSrc || img.src || '');
    const alt = String(img.alt || '') + ' ' + String(img.className || '') + ' ' + String(img.id || '');
    if (/^data:image\\//i.test(src) || /qrcode|qr-code|qr_code|二维码|login-qr|scan/i.test(alt)) cands.push(img);
  }
  for (const c of document.querySelectorAll('canvas')) {
    const cls = String(c.className || '') + ' ' + String(c.id || '') + ' ' + String((c.parentElement && c.parentElement.className) || '');
    if (/qrcode|qr-code|qr_code|login|二维码/i.test(cls)) cands.push(c);
  }
  for (const d of document.querySelectorAll('[class*="qrcode" i], [class*="qr-code" i], [id*="qrcode" i]')) {
    if (d.querySelector('img, canvas')) continue;
    cands.push(d);
  }
  let el = null;
  for (const c of cands) {
    const r = c.getBoundingClientRect();
    if (r.width >= 24 && r.height >= 24) { el = c; break; }
  }
  if (!el) return { ...state, found: false, expired, text: txt };
  if (el.tagName === 'IMG' && (!el.complete || el.naturalWidth < 24)) return { ...state, found: false, loading: true, expired, text: txt };
  let b = el.getBoundingClientRect();
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* ignore */ }
  b = el.getBoundingClientRect();
  if (b.width < 24 || b.height < 24) return { ...state, found: false, tiny: true, expired, text: txt };
  const rawSrc = el.tagName === 'IMG' ? String(el.currentSrc || el.src || '') : '';
  const imgSrc = /^data:image\\/png;base64,/i.test(rawSrc) ? rawSrc : '';
  return { ...state, found: true, x: b.left, y: b.top, width: b.width, height: b.height, imgSrc, expired, text: txt };
})()`

const CLICK_QR_REFRESH_EXPR = `(() => {
  const txt = String(document.body && document.body.innerText || '');
  if (!/二维码已?(?:过期|失效)|点击刷新/.test(txt)) return false;
  const preferred = document.querySelector('.qrcode-refresh, [class*="qrcode-refresh"]');
  const el = preferred || [...document.querySelectorAll('div,span,button,a,li,p')].filter((e) => e.children.length === 0 || e.tagName === 'P').find((e) => /点击刷新|刷新二维码/.test(String(e.innerText || '').trim()));
  if (!el) return false;
  try { el.click(); } catch (e) {
    try { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); } catch (e2) { /* ignore */ }
  }
  return true;
})()`

/** 切到「扫码登录」tab：passport 登录页默认是密码登录，点顶部「扫码登录」才出现二维码（2026-12-20 真页实测） */
const CLICK_QR_TAB_EXPR = `(() => {
  const els = [...document.querySelectorAll('div,span,button,a,li')].filter((e) => String(e.innerText || '').trim() === '扫码登录');
  if (!els.length) return false;
  const el = els.find((e) => /platform-switch/.test(String(e.className || ''))) || els[els.length - 1];
  try { el.click(); return true; } catch (e) {
    try { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); return true; } catch (e2) { return false; }
  }
})()`

function scrub(e) {
  let m = e && e.message ? String(e.message) : String(e || '未知错误')
  m = m.replace(/(kuaishou\.server\.[A-Za-z0-9_]+|userId|web_st|passToken|cookie|token)\s*[=:]\s*[^;\s,]+/gi, '$1=***')
  m = m.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***')
  m = m.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
  return m.slice(0, 240)
}

export function isLoginTarget(target) {
  const u = String((target && target.url) || '')
  try {
    const x = new URL(u)
    const h = x.hostname.toLowerCase()
    const isKs = h === 'kuaishou.com' || h.endsWith('.kuaishou.com')
    if (!isKs) return false
    return /^\/(login|signin|passport)\b/i.test(x.pathname) || /passport\./i.test(h) || /[?&](login|showLogin)=/i.test(x.search)
  } catch {
    return false
  }
}

export function findLoginTarget(targets) {
  if (!Array.isArray(targets)) return null
  return targets.find((t) => t && isLoginTarget(t)) || null
}

export function isPngBuffer(buf) {
  if (!buf || buf.length < 8) return false
  return (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  )
}

export function detectPageHint(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  const m = s.match(/已扫码[^。；;]{0,24}|请在手机上?确认[^。；;]{0,16}|扫码成功[^。；;]{0,16}|登录成功[^。；;]{0,12}|二维码已?(?:失效|过期)[^。；;]{0,12}|二维码已?被扫[^。；;]{0,12}/)
  return m ? m[0].trim().slice(0, 48) : ''
}

export async function waitQrRect(cdp, page, opts = {}) {
  if (!cdp || typeof cdp.eval !== 'function') return { found: false, error: 'CDP 会话不可用' }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_WAIT_MS
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS
  const sleepImpl = opts.sleepImpl || sleep
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
  let last = null
  let lastErr = ''
  let lastRefreshAt = 0
  let lastReloadAt = 0
  let lastQrTabAt = 0
  let qrTabClicks = 0
  for (;;) {
    try {
      const r = await cdp.eval(page, QR_PROBE_EXPR)
      last = r && typeof r === 'object' ? r : null
      if (last && last.found && !last.expired) return last
      if (last && last.expired && Date.now() - lastRefreshAt > 2500) {
        lastRefreshAt = Date.now()
        let clicked = false
        try {
          clicked = await cdp.eval(page, CLICK_QR_REFRESH_EXPR)
        } catch {
          /* ignore */
        }
        if (!clicked && typeof cdp.send === 'function' && Date.now() - lastReloadAt > 5000) {
          lastReloadAt = Date.now()
          try {
            await cdp.send('Page.reload')
          } catch {
            /* ignore */
          }
        }
      }
    } catch (e) {
      lastErr = scrub(e)
    }
    // 默认进的是密码登录；还没看到可用二维码时有限次点「扫码登录」切 tab（刷新/重载后也会回到密码 tab）
    const freshQr = Boolean(last && last.found && !last.expired);
    if (!freshQr && qrTabClicks < 8 && Date.now() - lastQrTabAt > 1200) {
      lastQrTabAt = Date.now()
      qrTabClicks += 1
      try {
        await cdp.eval(page, CLICK_QR_TAB_EXPR)
      } catch {
        /* ignore */
      }
    }
    if (Date.now() >= deadline) break
    await sleepImpl(pollMs)
  }
  if (last) return { ...last, found: false, ...(lastErr ? { error: lastErr } : {}) }
  return { found: false, ...(lastErr ? { error: lastErr } : {}) }
}

export async function captureQrFromCdp(cdp, page, opts = {}) {
  if (!cdp || typeof cdp.eval !== 'function' || typeof cdp.send !== 'function') return { ok: false, error: 'CDP 会话不可用' }
  const sleepImpl = opts.sleepImpl || sleep
  const state = { override: false, wasMinimized: false, windowId: null }
  const targetId = opts.targetId || (page && page.id) || null
  if (targetId != null) {
    try {
      const w = await cdp.send('Browser.getWindowForTarget', { targetId })
      if (w && w.windowId != null) {
        state.windowId = w.windowId
        if (w.bounds && w.bounds.windowState === 'minimized') {
          state.wasMinimized = true
          await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { windowState: 'normal' } })
          await sleepImpl(350)
        }
      }
    } catch {
      /* ignore */
    }
  }
  try {
    await cdp.send('Page.bringToFront')
    await sleepImpl(150)
  } catch {
    /* ignore */
  }
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...CAPTURE_VIEWPORT })
    state.override = true
    await sleepImpl(200)
  } catch {
    /* ignore */
  }
  try {
    let first = null
    try {
      first = await cdp.eval(page, QR_PROBE_EXPR)
    } catch {
      /* ignore */
    }
    if (first && first.expired) {
      let clicked = false
      try {
        clicked = await cdp.eval(page, CLICK_QR_REFRESH_EXPR)
      } catch {
        /* ignore */
      }
      if (clicked) await sleepImpl(1500)
      else {
        try {
          await cdp.send('Page.reload')
        } catch {
          /* ignore */
        }
        await sleepImpl(3000)
      }
    }
    const rect = await waitQrRect(cdp, page, opts)
    if (!rect || !rect.found) {
      if (rect && rect.error) return { ok: false, error: '读取登录页失败：' + scrub({ message: rect.error }) }
      if (rect && rect.expired) return { ok: false, error: '登录二维码已过期，页面「点击刷新」未生效（请重新点扫码登录）' }
      return { ok: false, error: '没等到登录二维码（页面未加载完成或已改版；选择器未校准）' }
    }
    if (typeof rect.imgSrc === 'string' && /^data:image\/png;base64,/i.test(rect.imgSrc)) {
      const b64 = rect.imgSrc.slice(rect.imgSrc.indexOf(',') + 1)
      let buf = null
      try {
        buf = Buffer.from(b64, 'base64')
      } catch {
        buf = null
      }
      if (buf && isPngBuffer(buf)) {
        return {
          ok: true,
          qr: rect.imgSrc,
          qrHash: createHash('sha1').update(buf).digest('hex').slice(0, 16),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          hint: detectPageHint(rect.text),
          selectorCalibrated: true,
        }
      }
    }
    const pad = Number.isFinite(Number(opts.padding)) ? Math.max(0, Number(opts.padding)) : QR_PAD
    const clip = {
      x: Math.max(0, Math.round(rect.x - pad)),
      y: Math.max(0, Math.round(rect.y - pad)),
      width: Math.round(rect.width + pad * 2),
      height: Math.round(rect.height + pad * 2),
      scale: 2,
    }
    let shot
    try {
      shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip, fromSurface: true })
    } catch (e) {
      return { ok: false, error: '截取登录二维码失败：' + scrub(e) }
    }
    const data = shot && typeof shot.data === 'string' ? shot.data : ''
    if (!data) return { ok: false, error: '截取登录二维码失败：截图返回为空' }
    const buf = Buffer.from(data, 'base64')
    if (!isPngBuffer(buf)) return { ok: false, error: '截取登录二维码失败：截图不是合法 PNG' }
    return {
      ok: true,
      qr: 'data:image/png;base64,' + data,
      qrHash: createHash('sha1').update(buf).digest('hex').slice(0, 16),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      hint: detectPageHint(rect.text),
      selectorCalibrated: true,
    }
  } finally {
    if (state.override) {
      try {
        await cdp.send('Emulation.clearDeviceMetricsOverride', {})
      } catch {
        /* ignore */
      }
    }
    if (state.wasMinimized && state.windowId != null) {
      try {
        await cdp.send('Browser.setWindowBounds', { windowId: state.windowId, bounds: { windowState: 'minimized' } })
      } catch {
        /* ignore */
      }
    }
  }
}

function makeCdp(port, deps = {}) {
  const factory = deps.cdpFactory || ((o) => new Cdp(o))
  return factory({ port, timeout: deps.cdpTimeoutMs || 12_000 })
}

export async function ensureLoginPage({ port = 9345, deps = {} } = {}) {
  const sleepImpl = deps.sleepImpl || sleep
  const timeoutMs = deps.timeoutMs ?? DEFAULT_WAIT_MS
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS
  let cdp
  try {
    cdp = makeCdp(port, deps)
    let targets
    try {
      targets = await cdp.pages()
    } catch (e) {
      return { ok: false, error: '读取专用 Edge 页面失败：' + scrub(e), port }
    }
    let target = findLoginTarget(targets)
    const reused = Boolean(target)
    if (!target) {
      try {
        target = await cdp.openPage(LOGIN_URL)
      } catch (e) {
        return { ok: false, error: '打开快手登录页失败：' + scrub(e), port }
      }
      if (!target || !target.webSocketDebuggerUrl) return { ok: false, error: '打开快手登录页失败：没拿到页面目标', port }
      try {
        await cdp.connect(target)
        await cdp.send('Page.enable')
        await cdp.send('Page.navigate', { url: LOGIN_URL })
      } catch (e) {
        return { ok: false, error: '打开快手登录页失败：' + scrub(e), port, target, reused }
      }
    } else {
      try {
        await cdp.connect(target)
      } catch (e) {
        return { ok: false, error: '连接快手登录页失败：' + scrub(e), port, target, reused }
      }
    }
    const r = await waitQrRect(cdp, target, { timeoutMs, pollMs, sleepImpl })
    if (!r || !r.found) {
      const why = r && r.error ? '：' + scrub({ message: r.error }) : ''
      const why2 = r && r.loading ? '（二维码图片还在加载）' : ''
      return { ok: false, error: '登录页已打开但没等到二维码（页面可能未加载完成或已改版）' + why2 + why, port, target, reused }
    }
    return { ok: true, port, target, reused }
  } catch (e) {
    return { ok: false, error: '打开或读取快手登录页失败：' + scrub(e), port }
  } finally {
    if (cdp && typeof cdp.close === 'function') {
      try {
        await cdp.close()
      } catch {
        /* ignore */
      }
    }
  }
}

export async function captureLoginQr({ port = 9345, deps = {}, target = null } = {}) {
  let t = target
  let reused = Boolean(target)
  if (!t) {
    const ensured = await ensureLoginPage({ port, deps })
    if (!ensured.ok) return ensured
    t = ensured.target
    reused = ensured.reused
  }
  let cdp
  try {
    cdp = makeCdp(port, deps)
    await cdp.connect(t)
    const cap = await captureQrFromCdp(cdp, t, {
      timeoutMs: deps.timeoutMs,
      pollMs: deps.pollMs,
      sleepImpl: deps.sleepImpl,
      targetId: t && t.id,
    })
    if (!cap.ok) return { ...cap, port }
    return { ...cap, port, reused }
  } catch (e) {
    return { ok: false, error: '连接快手登录页失败：' + scrub(e), port }
  } finally {
    if (cdp && typeof cdp.close === 'function') {
      try {
        await cdp.close()
      } catch {
        /* ignore */
      }
    }
  }
}

export async function openLoginPage({ port = 9345, deps = {} } = {}) {
  let cdp
  try {
    cdp = makeCdp(port, deps)
    const targets = await cdp.pages()
    let target = findLoginTarget(targets)
    const reused = Boolean(target)
    if (!target) {
      target = await cdp.openPage(LOGIN_URL)
      if (!target || !target.webSocketDebuggerUrl) return { ok: false, error: '打开快手登录页失败：没拿到页面目标', port }
      await cdp.connect(target)
      await cdp.send('Page.enable')
      await cdp.send('Page.navigate', { url: LOGIN_URL })
    }
    return { ok: true, opened: true, reused, port, url: LOGIN_URL, targetId: target && target.id ? target.id : '' }
  } catch (e) {
    return { ok: false, error: '打开快手登录页失败：' + scrub(e), port }
  } finally {
    if (cdp && typeof cdp.close === 'function') {
      try {
        await cdp.close()
      } catch {
        /* ignore */
      }
    }
  }
}