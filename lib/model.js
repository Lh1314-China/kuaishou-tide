// lib/model.js
/**
 * 模型线路层（默认关）：用本机现成的兼容 OpenAI 接口（Qwen / 智谱 / 自定义）。
 * 纪律：
 *   · 只读 ~/.dsh/.env（或 KS_TIDE_ENV_FILE 指定文件），不写、不改、不打印 key
 *   · 线路发现：读 DSH profile 的 cordis.patch.yml（支持 - insert: 包装与 - id: 列表、
 *     agent-default-model、llm-pi-ai providers 的映射/列表两种形态）；坏 YAML 不崩，错误进 errors
 *   · 密钥绑定：model-secret.json 带 provider；auto 线路不认未绑定密钥（防 A 家 key 发到 B 家端点）
 *   · 失败说真话：HTTP 非 2xx / 空内容 / 非 JSON / 超时一律抛错；错误文案绝不出现 key
 * ============================================================================
 */
import { readFileSync, writeFileSync, mkdirSync, unlinkSync, readdirSync, existsSync, statSync, chmodSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { validateOutboundUrl, assertOutboundUrlAllowed, readTextLimited } from './http.js'

export const PRESETS = {
  qwen: {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    keyEnv: 'QWEN_DASHSCOPE_API_KEY',
  },
  zhipu: {
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
    keyEnv: 'ZHIPU_API_KEY',
  },
}

const PRESET_ROUTES = {
  qwen: {
    displayName: 'Qwen',
    baseURL: PRESETS.qwen.baseUrl,
    apiKeyEnv: PRESETS.qwen.keyEnv,
    model: PRESETS.qwen.model,
  },
  zhipu: {
    displayName: '智谱',
    baseURL: PRESETS.zhipu.baseUrl,
    apiKeyEnv: PRESETS.zhipu.keyEnv,
    model: PRESETS.zhipu.model,
  },
}

export const PROVIDERS = ['auto', 'qwen', 'zhipu', 'custom']

export const DEFAULT_TASTE = '偏好信息价值、技术直觉、可验证细节；关注 AI/开源/芯片等技术动向与生活方式记录。不追纯情绪和标题党。'

/** env 文件路径：默认 ~/.dsh/.env，可用 KS_TIDE_ENV_FILE 覆盖（测试用） */
export function envFilePath() {
  const override = String(process.env.KS_TIDE_ENV_FILE ?? '').trim()
  return override || join(homedir(), '.dsh', '.env')
}

/** 解析 KEY=VALUE 文件内容，只读不改。文件不存在返回空对象。 */
export function loadEnvFile(file = envFilePath()) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return {}
    throw new Error(`读取环境文件失败：${String(e?.message ?? e)}`)
  }
  const out = {}
  for (const rawLine of String(raw).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    let key = line.slice(0, eq).trim()
    if (key.startsWith('export ')) key = key.slice(7).trim()
    if (!key) continue
    let value = line.slice(eq + 1).trim()
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

/** 从一段文本里抹掉 key，错误文案绝不带 key */
export function redact(text, key) {
  let s = String(text ?? '')
  const k = String(key ?? '')
  if (k && k.length >= 3) s = s.split(k).join('***')
  return s
}

// ── 本地密钥文件（model-secret.json，只写不回显） ──────────

function secretFilePath(dataDir) {
  return join(String(dataDir ?? ''), 'model-secret.json')
}

function readSecret(dataDir) {
  if (!dataDir) return null
  try {
    const raw = readFileSync(secretFilePath(dataDir), 'utf8')
    const j = JSON.parse(raw)
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null
    return {
      apiKey: typeof j.apiKey === 'string' ? j.apiKey.trim() : '',
      provider: typeof j.provider === 'string' ? j.provider : '',
      updatedAt: typeof j.updatedAt === 'string' ? j.updatedAt : '',
    }
  } catch (e) {
    if (e && e.code === 'ENOENT') return null
    throw new Error('读取本地模型密钥失败：' + String(e?.message ?? e))
  }
}

export function setModelKey(dataDir, apiKey, provider) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir，无法保存模型密钥')
  const key = String(apiKey ?? '').trim()
  if (!key) throw new Error('API Key 不能为空')
  const obj = { apiKey: key, updatedAt: new Date().toISOString() }
  if (typeof provider === 'string' && provider.trim()) obj.provider = provider.trim()
  const text = JSON.stringify(obj, null, 2)
  JSON.parse(text) // 写前复验
  mkdirSync(dir, { recursive: true })
  const target = secretFilePath(dir)
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(tmp, 0o600)
    } catch {
      /* Windows 等平台可能不支持，忽略 */
    }
    try {
      renameSync(tmp, target)
    } catch {
      writeFileSync(target, text, { encoding: 'utf8', mode: 0o600 })
      try {
        unlinkSync(tmp)
      } catch {
        /* ignore */
      }
    }
    try {
      chmodSync(target, 0o600)
    } catch {
      /* ignore */
    }
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw new Error('写入本地模型密钥失败：' + String(e?.message ?? e))
  }
  return { updatedAt: obj.updatedAt, ...(obj.provider ? { provider: obj.provider } : {}) }
}

/** 把未绑定 provider 的本地密钥绑定到明确线路（切换到 auto 时的迁移）；不需要/已绑定返回 false */
export function bindUnboundModelKey(dataDir, provider) {
  const p = String(provider ?? '').trim()
  if (!p || p === 'auto') return false
  try {
    const sec = readSecret(dataDir)
    if (!sec || !sec.apiKey || sec.provider) return false
    setModelKey(dataDir, sec.apiKey, p)
    return true
  } catch {
    return false
  }
}

export function clearModelKey(dataDir) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) return { cleared: false }
  try {
    unlinkSync(secretFilePath(dir))
    return { cleared: true }
  } catch (e) {
    if (e && e.code === 'ENOENT') return { cleared: false }
    throw new Error('删除本地模型密钥失败：' + String(e?.message ?? e))
  }
}

// ── 迷你 YAML 子集解析（只覆盖 cordis.patch.yml 常见缩进形态） ──

function stripComment(line) {
  let out = ''
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote) {
      out += c
      if (c === quote && line[i - 1] !== '\\') quote = ''
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      out += c
      continue
    }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) break
    out += c
  }
  return out.replace(/\s+$/, '')
}

function unquote(s) {
  const t = String(s ?? '').trim()
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      return JSON.parse(t)
    } catch {
      return t.slice(1, -1)
    }
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'")
  }
  return t
}

function parseScalar(raw) {
  const t = String(raw ?? '').trim()
  if (t === '') return ''
  if (t === '[]') return []
  if (t === '{}') return {}
  if (t.startsWith('[') && t.endsWith(']')) {
    const inner = t.slice(1, -1).trim()
    if (!inner) return []
    const parts = []
    let cur = ''
    let quote = ''
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i]
      if (quote) {
        cur += c
        if (c === quote && inner[i - 1] !== '\\') quote = ''
        continue
      }
      if (c === '"' || c === "'") {
        quote = c
        cur += c
        continue
      }
      if (c === ',') {
        parts.push(cur.trim())
        cur = ''
        continue
      }
      cur += c
    }
    if (cur.trim() || inner.endsWith(',')) parts.push(cur.trim())
    return parts.map((p) => parseScalar(p))
  }
  if (t === 'true') return true
  if (t === 'false') return false
  if (t === 'null' || t === '~') return null
  return unquote(t)
}

function splitKeyValue(text) {
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === quote && text[i - 1] !== '\\') quote = ''
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      continue
    }
    if (c === ':') {
      const next = text[i + 1]
      if (next === undefined || /\s/.test(next)) {
        return { key: text.slice(0, i).trim(), value: text.slice(i + 1).trim() }
      }
    }
  }
  return null
}

function isListItem(text) {
  return text === '-' || text.startsWith('- ')
}

function tokenizeYaml(text) {
  const lines = []
  const rawLines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  for (const rawLine of rawLines) {
    const clean = stripComment(rawLine)
    if (!clean.trim()) continue
    if (/^\s*(---|\.\.\.)\s*$/.test(clean)) continue
    const m = /^([ \t]*)(.*)$/.exec(clean)
    const indent = (m?.[1] ?? '').replace(/\t/g, '  ').length
    const body = (m?.[2] ?? '').trim()
    if (!body) continue
    lines.push({ indent, text: body })
  }
  return lines
}

function parseMap(lines, start, indent) {
  const obj = {}
  let i = start
  while (i < lines.length) {
    const ln = lines[i]
    if (ln.indent < indent) break
    if (ln.indent > indent) {
      i++
      continue
    }
    if (isListItem(ln.text)) break
    const kv = splitKeyValue(ln.text)
    if (!kv) throw new Error(`无法解析行：${ln.text.slice(0, 60)}`)
    const key = unquote(kv.key)
    i++
    if (kv.value !== '') {
      obj[key] = parseScalar(kv.value)
      continue
    }
    if (i < lines.length && (lines[i].indent > indent || (lines[i].indent === indent && isListItem(lines[i].text)))) {
      const childIndent = lines[i].indent
      const [child, next] = parseNode(lines, i, childIndent)
      obj[key] = child
      i = next
    } else {
      obj[key] = null
    }
  }
  return [obj, i]
}

function parseList(lines, start, indent) {
  const arr = []
  let i = start
  while (i < lines.length) {
    const ln = lines[i]
    if (ln.indent !== indent || !isListItem(ln.text)) break
    const rest = ln.text === '-' ? '' : ln.text.slice(2).trim()
    i++
    if (!rest) {
      if (i < lines.length && lines[i].indent > indent) {
        const [child, next] = parseNode(lines, i, lines[i].indent)
        arr.push(child)
        i = next
      } else {
        arr.push(null)
      }
      continue
    }
    if (splitKeyValue(rest)) {
      // 行内映射项（`- id: xxx` + 后续缩进行）
      let j = i
      let minIndent = Infinity
      while (j < lines.length && lines[j].indent > indent) {
        if (lines[j].indent < minIndent) minIndent = lines[j].indent
        j++
      }
      const baseIndent = Number.isFinite(minIndent) ? minIndent : indent + 2
      const sub = [{ indent: baseIndent, text: rest }]
      for (let k = i; k < j; k++) sub.push(lines[k])
      const [item] = parseMap(sub, 0, baseIndent)
      arr.push(item)
      i = j
    } else {
      arr.push(parseScalar(rest))
    }
  }
  return [arr, i]
}

function parseNode(lines, start, indent) {
  if (start >= lines.length) return [null, start]
  if (isListItem(lines[start].text)) return parseList(lines, start, indent)
  return parseMap(lines, start, indent)
}

export function parsePatchYaml(text) {
  const lines = tokenizeYaml(text)
  if (lines.length === 0) return []
  if (lines.length === 1 && /^[[{]/.test(lines[0].text)) return parseScalar(lines[0].text)
  const [value, next] = parseNode(lines, 0, lines[0].indent)
  if (next < lines.length) throw new Error(`第 ${next + 1} 行结构无法归并`)
  return value
}

// ── 宿主线路发现 ──────────────────────────────────────────

const str = (v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '')

function normalizeModels(raw) {
  const out = []
  if (Array.isArray(raw)) {
    for (const m of raw) {
      if (typeof m === 'string' || typeof m === 'number') {
        const id = String(m).trim()
        if (id) out.push({ id, name: id })
      } else if (m && typeof m === 'object' && !Array.isArray(m)) {
        const id = str(m.id ?? m.model ?? m.name)
        if (id) out.push({ id, name: str(m.name ?? m.displayName ?? id) || id })
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, m] of Object.entries(raw)) {
      const id = str(m && typeof m === 'object' ? (m.id ?? key) : key)
      if (!id) continue
      const name = m && typeof m === 'object' ? str(m.name ?? m.displayName ?? id) : id
      out.push({ id, name: name || id })
    }
  }
  return out
}

function collectEntries(node, out, depth = 0) {
  if (!node || depth > 4) return out
  if (Array.isArray(node)) {
    for (const item of node) {
      if (item && typeof item === 'object' && !Array.isArray(item) && ('id' in item || 'name' in item)) {
        out.push(item)
      } else if (item && typeof item === 'object') {
        collectEntries(item, out, depth + 1)
      }
    }
    return out
  }
  if (typeof node === 'object') {
    if ('id' in node || 'name' in node) {
      out.push(node)
      return out
    }
    for (const v of Object.values(node)) {
      if (v && typeof v === 'object') collectEntries(v, out, depth + 1)
    }
  }
  return out
}

function buildRoutes(entries, hostDefault, errors) {
  const routes = []
  const llmEntry =
    entries.find((e) => e && e.disabled !== true && str(e.id) === 'llm-pi-ai') ||
    entries.find((e) => e && e.disabled !== true && str(e.name).includes('dsh-llm-pi-ai'))
  if (llmEntry) {
    const cfg = llmEntry.config && typeof llmEntry.config === 'object' ? llmEntry.config : {}
    const rawProviders = cfg.providers
    const pairs = []
    if (rawProviders && typeof rawProviders === 'object' && !Array.isArray(rawProviders)) {
      for (const [key, val] of Object.entries(rawProviders)) pairs.push([key, val])
    } else if (Array.isArray(rawProviders)) {
      for (const val of rawProviders) {
        if (val && typeof val === 'object') {
          const key = str(val.provider ?? val.id ?? val.name)
          if (key) pairs.push([key, val])
        }
      }
    } else if (rawProviders !== undefined && rawProviders !== null) {
      errors.push('llm-pi-ai 的 config.providers 不是映射结构，已忽略')
    }
    for (const [key, val] of pairs) {
      const p = val && typeof val === 'object' && !Array.isArray(val) ? val : {}
      const provider = str(key) || str(p.provider) || str(p.id)
      if (!provider) continue
      const api = str(p.api ?? p.type)
      const baseURL = str(p.baseURL ?? p.baseUrl ?? p.base_url ?? p.endpoint)
      const apiKeyEnv = str(p.apiKeyEnv ?? p.keyEnv ?? p.apiKeyName ?? p.env)
      const models = normalizeModels(p.models)
      const direct = (api === 'openai-completions' || (!api && baseURL && apiKeyEnv)) && Boolean(baseURL && apiKeyEnv)
      const route = {
        provider,
        displayName: str(p.displayName ?? p.name) || provider,
        api,
        baseURL,
        apiKeyEnv,
        models,
        isHostDefault: false,
        direct,
      }
      if (!direct) {
        route.reason =
          api && api !== 'openai-completions'
            ? /account|login|oauth|session|browser|cookie/i.test(api) || /account/i.test(provider)
              ? '账号登录线路，不支持直连'
              : '非 OpenAI 兼容接口'
            : !baseURL && !apiKeyEnv
              ? '缺少接口地址与密钥环境变量'
              : !baseURL
                ? '缺少接口地址（baseURL）'
                : '缺少密钥环境变量（apiKeyEnv）'
      }
      routes.push(route)
    }
  }
  if (hostDefault && hostDefault.provider) {
    const preset = PRESET_ROUTES[hostDefault.provider]
    if (preset && !routes.some((r) => r.provider === hostDefault.provider)) {
      routes.push({
        provider: hostDefault.provider,
        displayName: preset.displayName,
        api: 'openai-completions',
        baseURL: preset.baseURL,
        apiKeyEnv: preset.apiKeyEnv,
        models: [{ id: preset.model, name: preset.model }],
        isHostDefault: false,
        direct: true,
      })
    }
  }
  for (const r of routes) {
    r.isHostDefault = Boolean(hostDefault && hostDefault.provider && r.provider === hostDefault.provider)
  }
  return routes
}

function listProfiles(dshHome, errors) {
  const dir = join(dshHome, 'profiles')
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d && d.isDirectory())
      .map((d) => d.name)
      .sort()
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      errors.push(`未找到 DSH profiles 目录：${dir}`)
      return []
    }
    errors.push(`读取 DSH profiles 目录失败：${String(e?.message ?? e)}`)
    return []
  }
}

function profileHasPlugin(dir, pluginName) {
  try {
    const pkgPath = join(dir, 'package.json')
    if (existsSync(pkgPath) && readFileSync(pkgPath, 'utf8').includes(pluginName)) return true
  } catch {
    /* 忽略探测失败 */
  }
  try {
    if (existsSync(join(dir, 'node_modules', pluginName))) return true
  } catch {
    /* 忽略 */
  }
  return false
}

/** 发现宿主模型线路（只读；坏 YAML/缺目录不崩，错误进 errors） */
export function discoverHostRoutes({ env = process.env, dshHome, profile = '' } = {}) {
  const errors = []
  const envObj = env && typeof env === 'object' ? env : process.env
  const envHome = String(envObj?.DSH_HOME ?? '').trim()
  const home = String(dshHome ?? '').trim() || (envHome && isAbsolute(envHome) ? envHome : join(homedir(), '.dsh'))
  const requested = String(profile ?? '').trim()
  const names = listProfiles(home, errors)

  let selected = ''
  if (requested) {
    if (names.includes(requested)) selected = requested
    else errors.push(`指定 profile 不存在：${requested}（继续自动探测）`)
  }
  if (!selected) {
    const withPlugin = names.find((n) => profileHasPlugin(join(home, 'profiles', n), 'kuaishou-tide'))
    if (withPlugin) selected = withPlugin
  }
  if (!selected) {
    if (names.includes('desktop')) selected = 'desktop'
    else if (names.includes('web')) selected = 'web'
    else if (names.length) selected = names[0]
  }
  if (!selected) {
    return { ok: false, dshHome: home, profile: '', profileDir: '', hostDefault: null, routes: [], errors }
  }

  const profileDir = join(home, 'profiles', selected)
  const patchPath = join(profileDir, 'cordis.patch.yml')
  let text = ''
  try {
    text = readFileSync(patchPath, 'utf8')
  } catch (e) {
    errors.push(
      e && e.code === 'ENOENT'
        ? `profile ${selected} 没有 cordis.patch.yml`
        : `读取 ${selected}/cordis.patch.yml 失败：${String(e?.message ?? e)}`,
    )
    return { ok: existsSync(profileDir), dshHome: home, profile: selected, profileDir, hostDefault: null, routes: [], errors }
  }

  let parsed
  try {
    parsed = parsePatchYaml(text)
  } catch (e) {
    errors.push(`解析 ${selected}/cordis.patch.yml 失败：${String(e?.message ?? e)}`)
    return { ok: false, dshHome: home, profile: selected, profileDir, hostDefault: null, routes: [], errors }
  }

  const entries = collectEntries(parsed, [])
  const defaultEntry =
    entries.find((e) => e && e.disabled !== true && str(e.id) === 'agent-default-model') ||
    entries.find((e) => e && e.disabled !== true && str(e.name).includes('dsh-agent-default-model'))
  let hostDefault = null
  if (defaultEntry) {
    const cfg = defaultEntry.config && typeof defaultEntry.config === 'object' ? defaultEntry.config : {}
    const prov = str(cfg.provider ?? defaultEntry.provider)
    const model = str(cfg.model ?? defaultEntry.model)
    if (prov) hostDefault = { provider: prov, model }
    else errors.push('agent-default-model 缺少 provider')
  }
  const routes = buildRoutes(entries, hostDefault, errors)
  return { ok: true, dshHome: home, profile: selected, profileDir, hostDefault, routes, errors }
}

// ── 密钥解析 / 线路解析 ───────────────────────────────────

function requestedProviderOf(settings) {
  const raw = String(settings?.modelProvider ?? '').trim()
  return PROVIDERS.includes(raw) ? raw : 'auto'
}

function loadEnvMap(env) {
  if (env && typeof env === 'object') return { map: env, error: '' }
  try {
    return { map: loadEnvFile(), error: '' }
  } catch (e) {
    return { map: {}, error: String(e?.message ?? e) }
  }
}

/** 解析某条线路的 key。优先级：model-secret.json（provider 匹配）> process.env > env 文件 */
function resolveKeyFor({ dataDir, envMap, keyEnv, provider, allowUnbound = true }) {
  let key = ''
  let keySource = 'none'
  let error = ''
  if (dataDir) {
    try {
      const sec = readSecret(dataDir)
      // auto 下不认未绑定 provider 的旧密钥（防把 A 家 key 发到 B 家端点）
      if (sec && sec.apiKey && (sec.provider === provider || (allowUnbound && !sec.provider))) {
        key = sec.apiKey
        keySource = 'data'
      }
    } catch (e) {
      error = String(e?.message ?? e)
    }
  }
  if (!key && keyEnv) {
    const fromEnv = String(process.env[keyEnv] ?? '').trim()
    if (fromEnv) {
      key = fromEnv
      keySource = 'env'
    }
  }
  if (!key && keyEnv) {
    const fromDot = String(envMap?.[keyEnv] ?? '').trim()
    if (fromDot) {
      key = fromDot
      keySource = 'dotenv'
    }
  }
  return { key, keySource, error }
}

function autoFailMessage(disc) {
  const parts = []
  const hd = disc.hostDefault
  if (hd && hd.provider) {
    const label = `宿主默认线路 ${hd.provider}${hd.model ? ' / ' + hd.model : ''}`
    const route = (disc.routes || []).find((r) => r.provider === hd.provider)
    if (!route) parts.push(`${label} 未在 DSH profile 的线路定义里找到`)
    else if (!route.direct) parts.push(`${label}：${route.reason || '不支持直连'}`)
    else parts.push(`${label} 缺少密钥（环境变量 ${route.apiKeyEnv || '?'} 未设置）`)
  }
  const directRoutes = (disc.routes || []).filter((r) => r.direct)
  if (directRoutes.length) {
    const missing = directRoutes
      .filter((r) => !resolveKeyFor({ dataDir: '', envMap: {}, keyEnv: r.apiKeyEnv, provider: r.provider }).key)
      .slice(0, 5)
      .map((r) => `${r.provider}（${r.apiKeyEnv || '?'}）`)
    if (missing.length) parts.push(`已发现的可直连线路都缺密钥：${missing.join('、')}`)
  } else if (!parts.length) {
    parts.push('没有发现可直连的模型线路')
  }
  return (
    '未找到可用的模型线路：' +
    parts.join('；') +
    '。解决办法：在 ~/.dsh/.env 配置 QWEN_DASHSCOPE_API_KEY 或 ZHIPU_API_KEY，或在设置里选择 Qwen / 智谱 / 自定义并填密钥。'
  )
}

/**
 * 把设置解析成可调用的模型参数。
 * auto 顺序：宿主默认直连 → 发现线路 → qwen/zhipu 预设 → 明确错误。
 */
export function resolveModel(settings = {}, env, dataDir, deps = {}) {
  const s = settings && typeof settings === 'object' ? settings : {}
  const requested = requestedProviderOf(s)
  const envMap = env && typeof env === 'object' ? env : loadEnvFile()
  const secRaw = Number(s.modelTimeoutSec)
  const sec = Number.isFinite(secRaw) && secRaw > 0 ? Math.min(120, Math.max(5, Math.floor(secRaw))) : 30
  const taste = String(s.modelTaste ?? '').trim().slice(0, 500) || DEFAULT_TASTE
  const modelName = String(s.modelName ?? '').trim()

  const build = (o) => ({
    provider: o.provider,
    baseUrl: o.baseUrl,
    model: o.model,
    keyEnv: o.keyEnv,
    key: o.key,
    keySource: o.keySource,
    routeSource: o.routeSource,
    displayName: o.displayName,
    timeoutMs: sec * 1000,
    taste,
  })

  if (requested === 'custom') {
    const baseUrl = String(s.modelBaseUrl ?? '').trim()
    const keyEnv = String(s.modelKeyEnv ?? '').trim()
    if (!baseUrl) throw new Error('自定义模型缺少接口地址（modelBaseUrl）')
    if (!keyEnv) throw new Error('自定义模型缺少密钥环境变量名（modelKeyEnv）')
    if (!modelName) throw new Error('自定义模型缺少模型名（modelName）')
    validateOutboundUrl(baseUrl, { label: '自定义模型接口地址' })
    const kr = resolveKeyFor({ dataDir, envMap, keyEnv, provider: 'custom' })
    if (!kr.key) throw new Error(`模型密钥缺失：环境变量 ${keyEnv} 未设置（~/.dsh/.env）`)
    return build({ provider: 'custom', baseUrl, model: modelName, keyEnv, key: kr.key, keySource: kr.keySource, routeSource: 'custom', displayName: '自定义' })
  }

  if (requested === 'qwen' || requested === 'zhipu') {
    const preset = PRESETS[requested]
    const model = modelName || preset.model
    const kr = resolveKeyFor({ dataDir, envMap, keyEnv: preset.keyEnv, provider: requested })
    if (!kr.key) throw new Error(`模型密钥缺失：环境变量 ${preset.keyEnv} 未设置（~/.dsh/.env）`)
    return build({
      provider: requested,
      baseUrl: preset.baseUrl,
      model,
      keyEnv: preset.keyEnv,
      key: kr.key,
      keySource: kr.keySource,
      routeSource: 'preset',
      displayName: requested === 'qwen' ? 'Qwen' : '智谱',
    })
  }

  // ── auto：宿主默认 → 发现线路 → 内置预设 ────────────────
  const disc = discoverHostRoutes({
    env: process.env,
    dshHome: deps?.dshHome,
    profile: deps?.profile !== undefined ? deps.profile : s.modelProfile,
  })

  let chosen = null
  const pickRoute = (route, routeSource, modelFallback) => {
    const kr = resolveKeyFor({ dataDir, envMap, keyEnv: route.apiKeyEnv, provider: route.provider, allowUnbound: false })
    if (!kr.key) return null
    return {
      provider: route.provider,
      baseUrl: route.baseURL,
      model: modelName || modelFallback || route.models?.[0]?.id || '',
      keyEnv: route.apiKeyEnv,
      key: kr.key,
      keySource: kr.keySource,
      routeSource,
      displayName: route.displayName || route.provider,
    }
  }

  const hd = disc.hostDefault
  if (hd && hd.provider) {
    const route = (disc.routes || []).find((r) => r.provider === hd.provider)
    if (route && route.direct) chosen = pickRoute(route, 'host-default', hd.model || route.models?.[0]?.id || '')
  }
  if (!chosen) {
    for (const route of disc.routes || []) {
      if (!route.direct) continue
      chosen = pickRoute(route, 'discovered', route.models?.[0]?.id || '')
      if (chosen) break
    }
  }
  if (!chosen) {
    for (const name of ['qwen', 'zhipu']) {
      const preset = PRESETS[name]
      const kr = resolveKeyFor({ dataDir, envMap, keyEnv: preset.keyEnv, provider: name, allowUnbound: false })
      if (!kr.key) continue
      chosen = {
        provider: name,
        baseUrl: preset.baseUrl,
        model: modelName || preset.model,
        keyEnv: preset.keyEnv,
        key: kr.key,
        keySource: kr.keySource,
        routeSource: 'preset',
        displayName: name === 'qwen' ? 'Qwen' : '智谱',
      }
      break
    }
  }
  if (!chosen) {
    const err = new Error(autoFailMessage(disc))
    err.ok = false
    err.error = err.message
    throw err
  }
  if (!chosen.model) throw new Error(`模型线路 ${chosen.provider} 没有可用模型名，请在设置里填写 modelName`)
  return build(chosen)
}

/** 线路状态（只读，绝不返回任何 key 原文） */
export function routeStatus(settings = {}, { dataDir, env, dshHome, profile } = {}) {
  const s = settings && typeof settings === 'object' ? settings : {}
  const requested = requestedProviderOf(s)
  const { map: envMap, error: envError } = loadEnvMap(env)
  const prof = profile !== undefined ? profile : s.modelProfile
  const disc = discoverHostRoutes({ env: process.env, dshHome, profile: prof })
  const errors = [...(disc.errors || [])]
  if (envError) errors.push(envError)

  const routes = (disc.routes || []).map((r) => {
    const kr = resolveKeyFor({ dataDir, envMap, keyEnv: r.apiKeyEnv, provider: r.provider, allowUnbound: false })
    const keyFound = Boolean(kr.key)
    const usable = Boolean(r.direct && keyFound)
    let reason = ''
    if (!r.direct) reason = r.reason || '不支持直连'
    else if (!keyFound) reason = `缺少密钥：环境变量 ${r.apiKeyEnv || '?'} 未设置`
    return {
      provider: r.provider,
      displayName: r.displayName,
      api: r.api,
      baseURL: r.baseURL,
      apiKeyEnv: r.apiKeyEnv,
      models: r.models,
      isHostDefault: Boolean(r.isHostDefault),
      direct: Boolean(r.direct),
      usable,
      keyFound,
      keySource: kr.keySource,
      ...(reason ? { reason } : {}),
    }
  })

  let resolved = null
  let error = ''
  try {
    const m = resolveModel(s, envMap, dataDir, { dshHome, profile: prof })
    resolved = {
      provider: m.provider,
      model: m.model,
      routeSource: m.routeSource,
      keySource: m.keySource,
      keyEnv: m.keyEnv,
      displayName: m.displayName,
    }
  } catch (e) {
    error = String(e?.message ?? e)
  }

  return {
    ok: true,
    provider: requested,
    resolved,
    ...(error ? { error } : {}),
    hostDefault: disc.hostDefault,
    profile: disc.profile,
    dshHome: disc.dshHome,
    routes,
    errors,
  }
}

/** 密钥状态（绝不含 key 原文） */
export function keyStatus(settings = {}, { dataDir, env, dshHome, profile } = {}) {
  const s = settings && typeof settings === 'object' ? settings : {}
  const requested = requestedProviderOf(s)
  const { map: envMap, error: envError } = loadEnvMap(env)
  const prof = profile !== undefined ? profile : s.modelProfile

  if (requested === 'auto') {
    const rs = routeStatus(s, { dataDir, env: envMap, dshHome, profile: prof })
    const r = rs.resolved
    const out = r
      ? {
          found: true,
          source: r.keySource,
          provider: r.provider,
          model: r.model,
          keyEnv: r.keyEnv,
          resolvedProvider: r.provider,
          resolvedModel: r.model,
          routeSource: r.routeSource,
          hostDefault: rs.hostDefault,
        }
      : {
          found: false,
          source: 'none',
          provider: 'auto',
          model: '',
          keyEnv: '',
          resolvedProvider: '',
          resolvedModel: '',
          routeSource: '',
          hostDefault: rs.hostDefault,
        }
    if (rs.error) out.routeError = rs.error
    if (envError) out.error = envError
    return out
  }

  const provider = requested
  let model = ''
  let keyEnv = ''
  if (provider === 'custom') {
    keyEnv = String(s.modelKeyEnv ?? '').trim()
    model = String(s.modelName ?? '').trim()
  } else {
    const preset = PRESETS[provider]
    keyEnv = preset.keyEnv
    model = String(s.modelName ?? '').trim() || preset.model
  }
  const kr = resolveKeyFor({ dataDir, envMap, keyEnv, provider })
  const disc = discoverHostRoutes({ env: process.env, dshHome, profile: prof })
  const found = Boolean(kr.key)
  const out = {
    found,
    source: found ? kr.keySource : 'none',
    provider,
    model,
    keyEnv,
    resolvedProvider: found ? provider : '',
    resolvedModel: found ? model : '',
    routeSource: found ? (provider === 'custom' ? 'custom' : 'preset') : '',
    hostDefault: disc.hostDefault,
  }
  if (envError || kr.error) out.error = envError || kr.error
  return out
}

/** 调一次 chat/completions。成功返回 { text, ms }；任何失败都抛错，错误里不带 key。 */
export async function chat(model, { system = '', user = '', maxTokens = 512, temperature = 0.3, timeoutMs, dnsLookupImpl = null } = {}) {
  const m = model && typeof model === 'object' ? model : {}
  const baseUrl = String(m.baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!baseUrl) throw new Error('模型接口地址为空')
  const key = String(m.key ?? '')
  if (!key) throw new Error('模型密钥缺失')
  const checkedBaseUrl = (await assertOutboundUrlAllowed(baseUrl, { label: '模型接口地址', dnsLookupImpl })).replace(/\/+$/, '')
  const url = `${checkedBaseUrl}/chat/completions`
  const waitMs = Number.isFinite(Number(timeoutMs))
    ? Math.max(1, Number(timeoutMs))
    : Number.isFinite(Number(m.timeoutMs))
      ? Math.max(1, Number(m.timeoutMs))
      : 30000

  const start = Date.now()
  let res
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: m.model,
        messages: [
          { role: 'system', content: String(system ?? '') },
          { role: 'user', content: String(user ?? '') },
        ],
        temperature,
        max_tokens: maxTokens,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(waitMs),
    })
  } catch (e) {
    const msg = redact(String(e?.message ?? e), key)
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw new Error(`模型请求超时（${Math.round(waitMs / 1000)}s）`)
    }
    throw new Error(`模型请求失败：${msg}`)
  }

  let raw = ''
  try {
    raw = await readTextLimited(res, 2 * 1024 * 1024)
  } catch (e) {
    throw new Error(`模型响应读取失败：${redact(String(e?.message ?? e), key)}`)
  }
  if (!res.ok) throw new Error(`模型请求失败 HTTP ${res.status}：${redact(raw.slice(0, 200), key)}`)
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error(`模型返回不是合法 JSON：${redact(raw.slice(0, 200), key)}`)
  }
  const content = data?.choices?.[0]?.message?.content
  if (typeof content !== 'string' || !content.trim()) throw new Error('模型返回空内容')
  return { text: content.trim(), ms: Date.now() - start }
}

/** 从模型输出里抠出 JSON：剥 ```json 围栏，截第一个 { 到最后一个 } */
export function extractJson(text) {
  const raw = String(text ?? '').replace(/```json\s*/gi, '').replace(/```/g, '')
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end < 0 || end < start) throw new Error('模型返回不是合法 JSON')
  return JSON.parse(raw.slice(start, end + 1))
}

/** 测试模型：chat 一句，返回脱敏摘要（不含 key） */
export async function testModel(settings = {}, { env, dataDir, dshHome, profile } = {}) {
  const started = Date.now()
  try {
    const m = resolveModel(settings, env, dataDir, { dshHome, profile })
    const r = await chat(m, {
      system: '你是连通性探针。只回复：OK',
      user: 'ping',
      maxTokens: 16,
      temperature: 0,
      timeoutMs: m.timeoutMs,
    })
    return {
      ok: true,
      reply: String(r.text ?? '').slice(0, 80),
      ms: Date.now() - started,
      provider: m.provider,
      model: m.model,
      routeSource: m.routeSource,
      keySource: m.keySource,
      keyEnv: m.keyEnv,
      displayName: m.displayName,
    }
  } catch (e) {
    return { ok: false, error: redact(String(e?.message ?? e), readSecret(dataDir)?.apiKey ?? ''), ms: Date.now() - started }
  }
}
