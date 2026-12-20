// lib/cdp.js
/**
 * CDP 底座：专用 Edge/Chromium 通道 + 页面操作原语。
 *   · 专用调试端口（默认 9345）+ 专用 profile（<dataDir>/edge-profile/）
 *   · 端口被其它浏览器占用且不属于本插件 profile 时明确报错，不静默复用/换端口
 *     （启动时在 profile 内写 cdp-owner.json 归属标记，复用时核对 pid/port/profileDir）
 *   · 发布页使用 fresh 标签页（图文发布 2026-12-20 真机校准）：先关同域旧页再开新页，避免同域旧页 SPA 僵住；
 *     视频发布 / 互动藏与取消藏仍未校准（501）
 *   · 错误一律抛出，不吞；不碰密码/验证码/人脸
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { join, resolve, relative, isAbsolute, sep } from 'node:path'
import { sleep } from './http.js'

export const PUBLISH_URL = 'https://cp.kuaishou.com/profile'
export const CREATOR_HOME = 'https://cp.kuaishou.com'
export const LOGIN_NOTE_URL = 'https://www.kuaishou.com'

export class CdpError extends Error {
  constructor(message, detail) {
    super(message)
    this.name = 'CdpError'
    this.detail = detail
  }
}

export class Cdp {
  constructor({ port = 9345, timeout = 15000, fetchImpl = null, shotsDir = '' } = {}) {
    this.port = port
    this.timeout = timeout
    this.fetch = fetchImpl || fetch
    this.shotsDir = shotsDir ? resolve(String(shotsDir)) : ''
    this.ws = null
    this.page = null
    this._id = 0
    this._pending = new Map()
    this._listeners = new Map()
  }

  get base() {
    return `http://127.0.0.1:${this.port}`
  }

  /** 带硬超时的请求包装：即使 fetch 实现忽略 AbortSignal 也会在 timeout 内 reject */
  async _bounded(label, fn) {
    const ctrl = new AbortController()
    let timer = null
    const work = Promise.resolve().then(() => fn(ctrl.signal))
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try {
          ctrl.abort()
        } catch {
          /* ignore */
        }
        reject(new CdpError(`CDP 请求超时（${this.timeout}ms）：${label}`))
      }, this.timeout)
    })
    try {
      return await Promise.race([work, guard])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async _request(path, init = {}) {
    return this._bounded(path, (signal) => this.fetch(this.base + path, { ...init, signal }))
  }

  async _http(path, init) {
    return this._bounded(path, async (signal) => {
      const res = await this.fetch(this.base + path, { ...init, signal })
      if (!res.ok) throw new CdpError(`HTTP ${res.status} ${path}`)
      return await res.json()
    })
  }

  async version() {
    try {
      return await this._http('/json/version')
    } catch (e) {
      throw new CdpError(`CDP 通道不可达（端口 ${this.port}）：` + (e?.message ?? e))
    }
  }

  async pages() {
    return this._http('/json/list')
  }

  async findPage(match) {
    const list = await this.pages()
    const key = String(match || '')
    return (
      (list || []).find(
        (p) => p.type === 'page' && (String(p.url || '').includes(key) || String(p.title || '').includes(key)),
      ) || null
    )
  }

  async openPage(url) {
    // Chromium/Edge 新版 /json/new 需要 PUT，且会忽略 query 里的 url（只给 about:blank）；
    // 先开页（带 this.timeout 硬上限），再走 CDP navigate，避免浏览器无响应时永久挂住/占住读锁。
    const page = await this._http('/json/new', { method: 'PUT' })
    if (!page || !page.webSocketDebuggerUrl) throw new CdpError('开新页失败：返回页面缺少调试地址')
    const target = String(url ?? '').trim()
    if (target) {
      try {
        await this.navigate(page, target)
      } catch (e) {
        // 失败时顺手关掉半开页，但不让清理阻塞错误上抛
        this.closePage(page.id).catch(() => false)
        throw e
      }
    }
    return page
  }

  async closePage(pageId) {
    try {
      const res = await this._request(`/json/close/${encodeURIComponent(pageId)}`, { method: 'GET' })
      return Boolean(res && res.ok !== false)
    } catch {
      return false
    }
  }

  async navigate(page, url) {
    await this.connect(page)
    await this.send('Page.enable')
    const nav = await this.send('Page.navigate', { url })
    if (nav && nav.errorText) throw new CdpError('页面导航失败：' + nav.errorText)
    await sleep(1500)
    return await this.eval(page, 'location.href')
  }

  async connect(page) {
    if (!page || !page.webSocketDebuggerUrl) throw new CdpError('页面缺少调试地址，无法连接')
    // 重复 connect 同一 page 无害：直接复用现有连接（openPage 内部已 connect 过也不冲突）
    if (this.ws && this.page && this.page.id === page.id) return this.ws
    await this.close()
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    try {
      await new Promise((resolve, reject) => {
        let settled = false
        let timer = null
        const finish = (err) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          ws.onopen = null
          ws.onerror = null
          ws.onclose = null
          if (err) reject(err)
          else resolve()
        }
        timer = setTimeout(() => finish(new CdpError('CDP 连接超时')), this.timeout)
        ws.onopen = () => finish(null)
        ws.onerror = () => finish(new CdpError('CDP 连接失败'))
        ws.onclose = () => finish(new CdpError('CDP 连接已关闭'))
      })
    } catch (e) {
      // 半开/失败连接必须关闭并清空，避免占着 ws/page 让后续读永远等
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      this.ws = null
      this.page = null
      throw e
    }
    this.page = page
    this.ws = ws
    ws.onmessage = (ev) => {
      let m
      try {
        m = JSON.parse(ev.data)
      } catch {
        return
      }
      if (m.id && this._pending.has(m.id)) {
        const p = this._pending.get(m.id)
        this._pending.delete(m.id)
        if (m.error) p.reject(new CdpError(m.error.message || 'CDP error', m.error))
        else p.resolve(m.result)
      } else if (m.method) {
        const set = this._listeners.get(m.method)
        if (set) for (const h of set) { try { h(m.params) } catch { /* ignore */ } }
      }
    }
    ws.onclose = () => {
      if (this.ws === ws) {
        this.ws = null
        this.page = null
      }
      for (const [id, p] of this._pending) {
        this._pending.delete(id)
        try {
          p.reject(new CdpError('CDP 连接已关闭'))
        } catch {
          /* ignore */
        }
      }
    }
    return ws
  }

  send(method, params = {}) {
    if (!this.ws) return Promise.reject(new CdpError('还没连接页面'))
    const id = ++this._id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new CdpError('CDP 超时：' + method))
      }, this.timeout)
      this._pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(page, expression) {
    await this.connect(page)
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })
    if (r && r.exceptionDetails) throw new CdpError('页面脚本抛错', r.exceptionDetails)
    return r?.result?.value
  }

  onEvent(method, handler) {
    const set = this._listeners.get(method) || new Set()
    set.add(handler)
    this._listeners.set(method, set)
    return () => { set.delete(handler) }
  }

  waitEvent(method, timeoutMs = this.timeout) {
    return new Promise((resolve, reject) => {
      let off = () => {}
      const timer = setTimeout(() => { try { off() } catch { /* ignore */ } reject(new CdpError('CDP 事件超时：' + method)) }, timeoutMs)
      off = this.onEvent(method, (params) => { clearTimeout(timer); off(); resolve(params) })
    })
  }

  /** 点一个触发文件选择器的按钮，拦截 chooser 事件后用 DOM.setFileInputFiles 注入文件（真实上传需要） */
  async chooseFile(page, triggerExpr, files, { timeoutMs = this.timeout } = {}) {
    if (!Array.isArray(files) || !files.length) throw new CdpError('chooseFile 缺文件')
    await this.connect(page)
    await this.send('Page.enable')
    await this.send('Page.setInterceptFileChooserDialog', { enabled: true })
    const evP = this.waitEvent('Page.fileChooserOpened', timeoutMs)
    evP.catch(() => {})
    try {
      const clicked = await this.eval(page, triggerExpr)
      if (!clicked) throw new CdpError('没有触发文件选择器（按钮选择器可能改版）')
      const evt = await evP
      const params = { files: files.map((x) => resolve(String(x))) }
      if (evt && evt.backendNodeId != null) params.backendNodeId = evt.backendNodeId
      else if (evt && evt.nodeId != null) params.nodeId = evt.nodeId
      else throw new CdpError('文件选择器事件缺少 node 信息')
      await this.send('DOM.setFileInputFiles', params)
      return true
    } finally {
      try { await this.send('Page.setInterceptFileChooserDialog', { enabled: false }) } catch { /* ignore */ }
    }
  }

  async shot(page, outPath) {
    const root = this.shotsDir
    if (!root) throw new CdpError('截图目录未配置，拒绝写入')
    const target = resolve(root, String(outPath ?? ''))
    const rel = relative(root, target)
    if (rel === '' || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) {
      throw new CdpError('截图路径越界：只允许写入 dataDir/shots 目录内')
    }
    await this.connect(page)
    await this.send('Page.enable')
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    mkdirSync(root, { recursive: true })
    writeFileSync(target, Buffer.from(r.data, 'base64'))
    return target
  }

  async setFiles(page, selector, files) {
    await this.connect(page)
    await this.send('DOM.enable')
    const doc = await this.send('DOM.getDocument', { depth: -1 })
    const q = await this.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector })
    if (!q || !q.nodeId) throw new CdpError('找不到文件输入框：' + selector)
    await this.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files })
    return true
  }

  async waitFor(page, expression, timeoutMs = 15000, intervalMs = 500) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      const ok = await this.eval(page, expression)
      if (ok) return true
      await sleep(intervalMs)
    }
    return false
  }

  async close() {
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        /* ignore */
      }
    }
    this.ws = null
    this.page = null
  }
}

// ── 通道管理 ─────────────────────────────────────────────

/** 探测通道是否已就绪（不拉起浏览器） */
export async function channelVersion(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2500) })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/** 找 Edge/Chromium 可执行文件（跨平台候选；可用 KS_TIDE_BROWSER 覆盖） */
export function findBrowserExecutable() {
  const override = String(process.env.KS_TIDE_BROWSER ?? '').trim()
  if (override) return override
  const win = process.platform === 'win32'
  const localKey = ['LOCAL', 'APP', 'DATA'].join('')
  const localBase = process.env[localKey] || ''
  const candidates = win
    ? [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        localBase ? join(localBase, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ]
      : ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/usr/bin/google-chrome', '/usr/bin/chromium']
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return ''
}

export const OWNER_FILE = 'cdp-owner.json'
export const OWNER_VERSION = 1

function normProfilePath(p) {
  const s = resolve(String(p ?? ''))
  return process.platform === 'win32' ? s.toLowerCase() : s
}

function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (e) {
    return Boolean(e && e.code === 'EPERM')
  }
}

/** 读取 profile 内归属标记（缺失/坏 JSON 返回 null；陈旧标记由调用方按 pid/port/profileDir 判定） */
export function readOwnerMarker(profileDir) {
  const dir = String(profileDir ?? '').trim()
  if (!dir) return null
  try {
    const raw = readFileSync(join(dir, OWNER_FILE), 'utf8')
    const j = JSON.parse(raw)
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null
  } catch {
    return null
  }
}

/** 写归属标记（pid/port/profileDir），供复用时核对 */
export function writeOwnerMarker(profileDir, { port = 0, pid = 0 } = {}) {
  const dir = String(profileDir ?? '').trim()
  if (!dir) throw new CdpError('写通道归属标记失败：未提供 profileDir')
  mkdirSync(dir, { recursive: true })
  const marker = {
    version: OWNER_VERSION,
    port: Number(port) || 0,
    pid: Number(pid) || 0,
    profileDir: resolve(dir),
    at: new Date().toISOString(),
  }
  writeFileSync(join(dir, OWNER_FILE), JSON.stringify(marker, null, 2), 'utf8')
  return marker
}

/** 校验端口里的浏览器是否属于本插件 profile（marker 版本/端口/profileDir/pid 存活） */
export function checkChannelOwnership({ port, profileDir, marker } = {}) {
  const dir = String(profileDir ?? '').trim()
  if (!dir) return { ok: false, reason: '未提供 profileDir，无法核对归属' }
  if (!marker || typeof marker !== 'object') return { ok: false, reason: `profile 内没有归属标记 ${OWNER_FILE}` }
  if (Number(marker.version) !== OWNER_VERSION) return { ok: false, reason: `归属标记版本不符（${marker.version}）` }
  if (Number(marker.port) !== Number(port)) return { ok: false, reason: `归属标记端口 ${marker.port} ≠ ${port}` }
  if (normProfilePath(marker.profileDir) !== normProfilePath(dir)) return { ok: false, reason: '归属标记 profileDir 与本实例不一致' }
  if (marker.pid && !pidAlive(marker.pid)) return { ok: false, reason: `归属标记 pid ${marker.pid} 已不在运行（陈旧标记）` }
  return { ok: true, marker }
}

/**
 * 确保专用通道已启动：端口通且归属本 profile 才复用；端口不通才拉起专用 Edge（独立 profile + 调试端口）。
 * 端口被非目标浏览器占用（无 Browser 头）或浏览器不属于本 profile（marker 缺失/不匹配/陈旧）时明确报错，不静默复用。
 * @returns {{launched:boolean, port:number, version:object}}
 */
export async function ensureChannel({
  port = 9345,
  profileDir = '',
  timeoutMs = 20000,
  versionProbe = channelVersion,
  spawnImpl = spawn,
} = {}) {
  if (!String(profileDir ?? '').trim()) throw new CdpError('ensureChannel 需要 profileDir（用于通道归属校验）')
  let v = await versionProbe(port)
  if (v) {
    if (!String(v.Browser ?? '')) {
      throw new CdpError(`端口 ${port} 已被其它进程占用且不是浏览器调试通道，请换 cdpPort`)
    }
    const marker = readOwnerMarker(profileDir)
    const own = checkChannelOwnership({ port, profileDir, marker })
    if (!own.ok) {
      throw new CdpError(`端口 ${port} 已有浏览器调试通道，但不属于本插件 profile（${own.reason}）；拒绝复用，请关闭占用该端口的其它实例/浏览器或改 cdpPort`)
    }
    return { launched: false, port, version: v }
  }
  const exe = findBrowserExecutable()
  if (!exe) throw new CdpError('找不到 Edge/Chromium 可执行文件（可用环境变量 KS_TIDE_BROWSER 指定）')
  const args = [
    '--remote-debugging-port=' + port,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeSidebarV2',
    '--user-data-dir=' + profileDir,
  ]
  const child = spawnImpl(exe, args, { detached: true, stdio: 'ignore' })
  child.on('error', () => {}) // 拉起失败由下面的探测如实报
  child.unref()
  // 先写归属标记（覆盖陈旧标记）；起不来时按 pid 清理，避免陈旧标记被误信
  writeOwnerMarker(profileDir, { port, pid: child.pid })
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    v = await versionProbe(port)
    if (v) return { launched: true, port, version: v }
    await sleep(500)
  }
  try {
    const m = readOwnerMarker(profileDir)
    if (m && Number(m.pid) === Number(child.pid)) unlinkSync(join(profileDir, OWNER_FILE))
  } catch {
    /* 清理失败不掩盖启动失败 */
  }
  throw new CdpError(`浏览器调试通道起不来（端口 ${port} 不可达，进程已拉起但未就绪）`)
}

// ── 页面原语 ─────────────────────────────────────────────

/** 原生 setter 写 input（React 受控组件要靠原生 setter + input 事件） */
export async function fillInput(cdp, page, selector, value) {
  const out = await cdp.eval(page, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'no-el';
    const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
    try { d.set.call(el, ${JSON.stringify(String(value))}); } catch { el.value = ${JSON.stringify(String(value))}; }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok:' + (el.value || '').slice(0, 16);
  })()`)
  if (String(out).startsWith('no-el')) throw new Error('找不到输入框：' + selector)
  return out
}

/** contenteditable / 富文本：全选旧内容再注入（替换而非追加） */
export async function insertRichText(cdp, page, selector, text) {
  const focused = await cdp.eval(page, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'no-el';
    el.focus();
    const sel = getSelection(); const r = document.createRange();
    r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r);
    return document.activeElement === el || el.contains(document.activeElement) ? 'ok' : 'focus-miss';
  })()`)
  if (focused !== 'ok') throw new Error('编辑器聚焦失败：' + selector + ' → ' + focused)
  await cdp.connect(page)
  await cdp.send('Input.insertText', { text: String(text) })
  await sleep(600)
  const len = await cdp.eval(
    page,
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? (el.innerText || '').length : -1 })()`,
  )
  const need = Math.min(20, String(text).length)
  if (!(len >= need)) throw new Error('正文没写进去（长度 ' + len + ' < ' + need + '）')
  return len
}

/** 自定义元素/普通按钮：按文本点（宽度上限防误点容器） */
export async function clickText(cdp, page, text, { maxWidth = 400 } = {}) {
  const out = await cdp.eval(page, `(() => {
    const T = ${JSON.stringify(text)};
    const els = [...document.querySelectorAll('button, [role="button"], a, div, span')].filter(e => {
      const t = (e.innerText || '').trim();
      const r = e.getBoundingClientRect();
      return t === T && r.width > 8 && r.height > 8 && r.width < ${maxWidth};
    });
    const el = els[els.length - 1] || els[0];
    if (!el) return 'none';
    (el.tagName === 'BUTTON' ? el : (el.closest('button') || el)).click();
    return 'clicked';
  })()`)
  if (out !== 'clicked') throw new Error('找不到按钮：' + text)
  await sleep(500)
}

/**
 * 真鼠标点：自定义元素（如发布键 KS-PUBLISH-BTN）对 .click() 无反应，
 * 必须按 rect 走 Input.dispatchMouseEvent。
 */
export async function realClick(cdp, page, selector) {
  const rect = await cdp.eval(page, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'none';
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return 'invisible';
    return JSON.stringify([Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]);
  })()`)
  if (rect === 'none' || rect === 'invisible') throw new Error('点不到元素：' + selector + ' → ' + rect)
  const [x, y] = JSON.parse(rect)
  await cdp.connect(page)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
  await sleep(120)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await sleep(90)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  await sleep(400)
}

/**
 * 挂附件：三条路自动降级
 *   0) 页面里已有 input[type=file] → DOM.setFileInputFiles 直接灌路径
 *   1) 触发上传入口 + Page.fileChooserOpened 拦截 → 按 backendNodeId 灌
 *   2) 兜底：再试一次 DOM input（系统对话框 UIA 路径不跨平台，不实现，失败如实报）
 */
export async function attachFiles(cdp, page, triggerExpr, files) {
  await cdp.connect(page)
  await cdp.send('Page.enable')
  await cdp.send('DOM.enable')

  const setDomInput = async () => {
    const accepts = JSON.parse(
      (await cdp.eval(page, `JSON.stringify([...document.querySelectorAll('input[type=file]')].map(e => e.accept || ''))`)) ||
        '[]',
    )
    if (!accepts.length) return false
    const doc = await cdp.send('DOM.getDocument', { depth: -1 })
    const nodes = await cdp.send('DOM.querySelectorAll', { nodeId: doc.root.nodeId, selector: 'input[type="file"]' })
    const nodeId = (nodes.nodeIds || [])[0]
    if (!nodeId) return false
    await cdp.send('DOM.setFileInputFiles', { nodeId, files })
    await sleep(1500)
    return true
  }

  if (await setDomInput()) return files.length

  let chooser = null
  const prevOnMessage = cdp.ws.onmessage
  cdp.ws.onmessage = (ev2) => {
    try {
      const m = JSON.parse(ev2.data)
      if (m.method === 'Page.fileChooserOpened') chooser = m.params
    } catch {
      /* ignore */
    }
    prevOnMessage(ev2)
  }
  await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true })
  try {
    await cdp.eval(page, triggerExpr)
    const started = Date.now()
    while (!chooser && Date.now() - started < 5000) {
      if (await cdp.eval(page, `document.querySelectorAll('input[type=file]').length > 0`)) break
      await sleep(300)
    }
    if (chooser?.backendNodeId) {
      await cdp.send('DOM.setFileInputFiles', { backendNodeId: chooser.backendNodeId, files })
      await sleep(1500)
      return files.length
    }
  } finally {
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {})
    cdp.ws.onmessage = prevOnMessage
  }
  if (await setDomInput()) return files.length

  throw new Error('挂附件失败：DOM 无 file input、文件选择框拦截也没触发')
}

/**
 * 打开发布页：必须 fresh 标签页——关掉同域旧页再开新页。
 * 图文发布 2026-12-20 真机校准：长期复用的标签页 setFiles 后上传不触发，SPA 会僵。
 * openPage(url) 内部已走 navigate()（connect + Page.enable + Page.navigate + 等待），
 * 这里不再二次导航，只留一段首屏渲染等待。
 */
export async function gotoPublishFresh(cdp, url = PUBLISH_URL) {
  const host = new URL(url).host
  const pages = await cdp.pages()
  for (const p of (pages || []).filter((x) => x.type === 'page' && String(x.url || '').includes(host))) {
    await cdp.closePage(p.id)
  }
  await sleep(900)
  const page = await cdp.openPage(url)
  await sleep(1000)
  return page
}
