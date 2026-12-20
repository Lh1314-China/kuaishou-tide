// lib/http.js
/**
 * HTTP 底座：限速（滑动窗口）、超时、出站 URL 安全校验、错误脱敏。
 * 契约：getJson / postJson 只在 HTTP 非 2xx、返回 {ok:false,error}、网络/超时、
 * 或命中风控信号时抛错；HTTP 200 且非 ok:false+error 一律返回 { status, ok, json, text }。
 * ============================================================================
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { detectRisk } from './risk.js'

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

function isPrivateIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const p = m.slice(1).map((x) => Number(x))
  if (p.some((n) => n < 0 || n > 255)) return true
  const [a, b] = p
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

function isPrivateIPv6(raw) {
  const host = String(raw ?? '').toLowerCase()
  if (host === '::' || host === '::1') return true
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host)
  if (mappedDotted) return isPrivateIPv4(mappedDotted[1])
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16)
    const lo = parseInt(mappedHex[2], 16)
    return isPrivateIPv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
  }
  const first = host.includes(':') ? host.slice(0, host.indexOf(':')) : host
  const n = parseInt(first || '0', 16)
  if (Number.isFinite(n)) {
    if ((n & 0xfe00) === 0xfc00) return true
    if ((n & 0xffc0) === 0xfe80) return true
    if ((n & 0xff00) === 0xff00) return true
  }
  return false
}

export function validateOutboundUrl(raw, { label = '接口地址' } = {}) {
  const s = String(raw ?? '').trim()
  if (!s) throw new Error(`${label}为空`)
  let u
  try {
    u = new URL(s)
  } catch {
    throw new Error(`${label}不是合法 URL`)
  }
  if (u.protocol !== 'https:') throw new Error(`${label}只允许 https://（当前 ${u.protocol}）`)
  if (u.username || u.password) throw new Error(`${label}不能包含用户名或密码`)
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) throw new Error(`${label}缺少主机名`)
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`${label}不允许指向本机或内网主机（${host}）`)
  }
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (bare.includes(':')) {
    if (isPrivateIPv6(bare)) throw new Error(`${label}不允许指向回环/私网/链路本地 IPv6 地址`)
  } else if (/^\d+(?:\.\d+){3}$/.test(bare)) {
    if (isPrivateIPv4(bare)) throw new Error(`${label}不允许指向回环/私网/链路本地 IPv4 地址`)
  }
  return u.href
}

export function isPrivateAddress(addr) {
  const bare = String(addr ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!bare) return true
  if (bare.includes(':')) return isPrivateIPv6(bare)
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare)) return isPrivateIPv4(bare)
  return false
}

function isIpLiteralHost(host) {
  const bare = String(host ?? '').replace(/^\[|\]$/g, '')
  return bare.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare)
}

/**
 * 备注（DNS rebinding TOCTOU）：这里先解析并校验全部 A/AAAA，随后 fetch 内部会再解析一次；
 * 零依赖 Node ESM 下无法给全局 fetch 注入自定义 dispatcher/固定 IP（Node 未暴露 undici 模块），
 * 因此两次解析之间仍存在极小的重绑定窗口。缓解依赖出站防火墙/代理；本层作为纵深防御，
 * 不宣称完全消除 TOCTOU。
 */
export async function assertOutboundUrlAllowed(raw, { label = '接口地址', dnsLookupImpl = null } = {}) {
  const href = validateOutboundUrl(raw, { label })
  const u = new URL(href)
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  if (isIpLiteralHost(host)) return href
  const lookupFn = typeof dnsLookupImpl === 'function' ? dnsLookupImpl : dnsLookup
  let addrs
  try {
    addrs = await lookupFn(host, { all: true, verbatim: true })
  } catch (e) {
    const code = e && (e.code || e.message) ? String(e.code || e.message).slice(0, 60) : 'lookup-failed'
    throw new Error(`${label}域名解析失败（${host}，${code}）`)
  }
  const list = Array.isArray(addrs) ? addrs : addrs ? [addrs] : []
  if (!list.length) throw new Error(`${label}域名没有解析结果（${host}）`)
  for (const a of list) {
    const ip = String(a && typeof a === 'object' ? a.address ?? '' : a ?? '').trim().replace(/^\[|\]$/g, '')
    if (!ip) continue
    if (isPrivateAddress(ip)) throw new Error(`${label}域名解析到本机/内网地址（${host} → ${ip}），已拒绝`)
  }
  return href
}

export async function readTextLimited(res, maxBytes = MAX_RESPONSE_BYTES) {
  const limit = Math.max(1, Number(maxBytes) || MAX_RESPONSE_BYTES)
  const lenHeader = res?.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('content-length')) : NaN
  if (Number.isFinite(lenHeader) && lenHeader > limit) throw new Error(`响应体超过上限（${limit} 字节）`)
  const body = res?.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const buf = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value))
        total += buf.byteLength
        if (total > limit) {
          try {
            await reader.cancel()
          } catch {
            /* ignore */
          }
          throw new Error(`响应体超过上限（${limit} 字节）`)
        }
        chunks.push(buf)
      }
    } finally {
      try {
        reader.releaseLock?.()
      } catch {
        /* ignore */
      }
    }
    const out = new Uint8Array(total)
    let off = 0
    for (const c of chunks) {
      out.set(c, off)
      off += c.byteLength
    }
    return new TextDecoder().decode(out)
  }
  const text = String((await res.text()) ?? '')
  if (new TextEncoder().encode(text).byteLength > limit) throw new Error(`响应体超过上限（${limit} 字节）`)
  return text
}

export function scrubError(text) {
  let s = String(text ?? '')
  s = s.replace(/(sk-[A-Za-z0-9_-]{4,})/g, 'sk-***')
  s = s.replace(/(api[_-]?key=)[^&\s"']+/gi, '$1***')
  s = s.replace(/(x-xsrftoken[=:]\s*)[^&\s"']+/gi, '$1***')
  s = s.replace(/(kuaishou\.server\.[A-Za-z0-9_]+=)[^&\s"']+/gi, '$1***')
  s = s.replace(/(web_st=)[^&\s"']+/gi, '$1***')
  s = s.replace(/(userId=)[^&\s"']+/gi, '$1***')
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1***')
  s = s.replace(/(cookie\s*[:=]\s*)[^\n]+/gi, '$1***')
  // 本机路径脱敏（Windows 盘符路径 / UNC / 常见 POSIX 路径），路由错误响应不泄露 dataDir 等路径
  s = s.replace(/[A-Za-z]:\\[^\s"'`<>|,;)\]}]+/g, '<path>')
  s = s.replace(/\\\\[^\s"'`<>|,;)\]}]+/g, '<path>')
  s = s.replace(/(^|[\s(=:])(\/(?:Users|home|tmp|var|etc|opt|root|mnt|private|Volumes)\/[^\s"'`<>|,;)\]}]*)/g, '$1<path>')
  return s
}

/**
 * 滑动窗口限速器（并发安全）：
 * take() 通过串行链排队，同一时刻只有一个调用在检查/占位计数，
 * 并发调用不会同时看到旧窗口而突破每分钟上限。
 */
export function rateLimiter({ perMinute = 20, minGapMs = 0, jitterMs = 0 } = {}) {
  const max = Math.max(1, Math.min(600, Math.floor(Number(perMinute) || 20)))
  const gapBase = Math.max(0, Number(minGapMs) || 0)
  const gapJitter = Math.max(0, Number(jitterMs) || 0)
  const hits = []
  let lastAt = 0
  let chain = Promise.resolve()
  const takeInner = async () => {
    for (;;) {
      const now = Date.now()
      while (hits.length && now - hits[0] >= 60_000) hits.shift()
      if (hits.length < max) break
      const waitMs = 60_000 - (now - hits[0]) + 50
      await sleep(Math.max(50, waitMs))
    }
    const gap = gapBase + Math.random() * gapJitter
    if (lastAt && gap > 0) {
      const waitGap = lastAt + gap - Date.now()
      if (waitGap > 0) await sleep(waitGap)
    }
    // 等待期间窗口可能变化；占位前再清一次并确认未满，满了回到外层等待
    const now = Date.now()
    while (hits.length && now - hits[0] >= 60_000) hits.shift()
    if (hits.length >= max) return takeInner()
    lastAt = Date.now()
    hits.push(lastAt)
    return hits.length
  }
  const take = () => {
    const p = chain.then(takeInner, takeInner)
    chain = p.then(
      () => {},
      () => {},
    )
    return p
  }
  return { max, take }
}

/** 请求体上限：2MB（面板 API 防内存滥用） */
export const MAX_REQUEST_BYTES = 2 * 1024 * 1024

/** 主机名归一（去 IPv6 方括号、去尾点、小写） */
function normHost(h) {
  return String(h ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

/** 解析 Host 头为 {hostname, authority}；非法返回 null */
function parseHostHeader(rawHost) {
  const raw = String(rawHost ?? '').trim()
  if (!raw) return null
  try {
    const u = new URL('http://' + raw)
    if (u.username || u.password || (u.pathname && u.pathname !== '/')) return null
    return { hostname: normHost(u.hostname), authority: normHost(u.host) }
  } catch {
    return null
  }
}

/**
 * 同源校验（非 GET/HEAD 面板路由纵深防御）：
 *   · 显式 Origin / Referer 的主机+端口必须与 Host 同源（Origin:'null' 视为不同源并拒绝）
 *   · 两者都缺省时放行（宿主内部调用可能不带；若宿主已有鉴权，本层不冲突）
 *   · 若存在 Sec-Fetch-Site，只允许 same-origin / none
 * 返回 null（通过）或错误描述字符串。
 */
export function sameOriginGuard(req) {
  const headers = req?.headers ?? {}
  const host = parseHostHeader(headers.host)
  if (!host) return '同源校验失败：请求缺 Host 头或 Host 非法'
  for (const key of ['origin', 'referer']) {
    const raw = headers[key]
    if (raw === undefined || raw === null || String(raw) === '') continue
    let u
    try {
      u = new URL(String(raw))
    } catch {
      return `同源校验失败：${key} 不是合法 URL`
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return `同源校验失败：${key} 协议非法`
    if (normHost(u.hostname) !== host.hostname || normHost(u.host) !== host.authority) {
      return `同源校验失败：${key} 主机 ${u.host} ≠ ${host.authority}`
    }
  }
  const sfs = String(headers['sec-fetch-site'] ?? '').trim().toLowerCase()
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') {
    return `同源校验失败：Sec-Fetch-Site=${sfs}`
  }
  return null
}

/** 写请求 body 的 content-type 判定：缺失/非 application/json（允许带 charset）返回错误 */
export function checkBodyContentType(req) {
  const headers = req?.headers ?? {}
  const ctRaw = headers['content-type']
  if (ctRaw === undefined || ctRaw === null || String(ctRaw).trim() === '') return 'content-type 必须是 application/json'
  const media = String(ctRaw).split(';')[0].trim().toLowerCase()
  if (media !== 'application/json') return 'content-type 必须是 application/json'
  return null
}

/**
 * 流式读取请求体（带字节上限），返回 utf8 文本。
 * 超限立即抛错（err.status=413, err.tooLarge=true），不先读全量再判断；
 * 调用方负责回 413 并 req.destroy()。
 */
export async function readBodyBuffer(req, maxBytes = MAX_REQUEST_BYTES) {
  const limit = Math.max(1, Number(maxBytes) || MAX_REQUEST_BYTES)
  const chunks = []
  let total = 0
  for await (const c of req) {
    const buf = typeof c === 'string' ? Buffer.from(c, 'utf8') : c
    total += buf.length
    if (total > limit) {
      const err = new Error(`请求体超过上限（${limit} 字节）`)
      err.status = 413
      err.tooLarge = true
      throw err
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function requestJson(method, url, body, { rate = null, timeoutMs = 15000, headers = {}, fetchImpl = null, dnsLookupImpl = null, label = '请求地址' } = {}) {
  const f = fetchImpl || fetch
  const safeUrl = await assertOutboundUrlAllowed(url, { label, dnsLookupImpl })
  if (rate && typeof rate.take === 'function') await rate.take()
  const init = {
    method,
    headers: { ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...headers },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  }
  if (method === 'POST') init.body = JSON.stringify(body ?? {})
  let res
  try {
    res = await f(safeUrl, init)
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）：${scrubError(safeUrl)}`)
    }
    throw new Error('网络请求失败：' + scrubError(e?.message ?? e))
  }
  let text = ''
  try {
    text = await readTextLimited(res, MAX_RESPONSE_BYTES)
  } catch (e) {
    throw new Error('响应读取失败：' + scrubError(e?.message ?? e))
  }
  const risk = detectRisk({ status: res.status, body: text })
  if (risk) {
    const err = new Error(`风控信号 ${risk}（HTTP ${res.status}）`)
    err.risk = risk
    err.status = res.status
    throw err
  }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}：${scrubError(text.slice(0, 200))}`)
    err.status = res.status
    throw err
  }
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  if (json && typeof json === 'object' && json.ok === false && json.error) {
    const err = new Error('接口返回失败：' + scrubError(String(json.error).slice(0, 200)))
    err.status = res.status
    err.payload = json
    throw err
  }
  return { status: res.status, ok: Boolean(res.ok), json, text: text.slice(0, 4000) }
}

export async function getJson(url, opts = {}) {
  return requestJson('GET', url, undefined, { ...opts, label: opts.label || '请求地址' })
}

export async function postJson(url, body, opts = {}) {
  return requestJson('POST', url, body, { ...opts, label: opts.label || '请求地址' })
}