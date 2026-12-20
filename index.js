// index.js
/**
 * kuaishou-tide —— 快手潮（DSH 插件）
 * ============================================================================
 * 设计红线：
 *   ① 懒加载：激活时不发任何网络请求、不拉浏览器；首屏/状态检查只探端口，不 ensureChannel
 *   ② 写操作默认关：真实写需 dry:false + confirm:true + allowWrites:true，
 *      再过风控冷却 / 单飞锁 / 每日额度；未验证的真实调用抛 UnverifiedError(501)
 *   ③ 输出无损：工具输出全部经 losslessJson()，路由全部 JSON.stringify 往返
 *   ④ 失败可见：未实测接口/选择器一律标 unverified/unconnected（面板接口台账 / README 同源）
 * ============================================================================
 */
import { join, dirname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile, mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'

import { loadSettings, saveSettings, normalize, SESSION_ID_RE, WAKE_TYPE_UNCONNECTED } from './lib/settings.js'
import { toToolParameters, losslessJson } from './lib/tools.js'
import { createLocks, createMutex } from './lib/lock.js'
import { scrubError, sameOriginGuard, checkBodyContentType, readBodyBuffer, MAX_REQUEST_BYTES } from './lib/http.js'
import { currentRisk, clearRisk, readRiskState, tripRisk } from './lib/risk.js'
import { appendRunLog, readRunLog } from './lib/runlog.js'
import { readHistory } from './lib/history.js'
import { readMemory } from './lib/memory.js'
import { dayKey, readDiary, readArchive, listArchiveMonths, listDiaryDates } from './lib/diary.js'
import { readPosts, appendPostRecord, clearDryPosts } from './lib/posts.js'
import {
  readPending,
  markDelivered,
  enqueue,
  canWake,
  readWakeState,
  saveWakeState,
  recordWake,
  appendWakeLog,
  inQuietHours,
  buildWakeText,
} from './lib/inbox.js'
import { Cdp, ensureChannel, channelVersion, PUBLISH_URL, CREATOR_HOME, gotoPublishFresh } from './lib/cdp.js'
import { LOGIN_URL, captureLoginQr, openLoginPage, findLoginTarget } from './lib/loginqr.js'
import { judgeCookieList, probeCookies, recordLoginTransition, probeLoginState } from './lib/cookies.js'
import { createReader, API_LEDGER, UnverifiedError, UnconnectedError } from './lib/read.js'
import {
  validateWorkPost,
  assertMediaAllowed,
  publishWork,
  checkWriteGate,
  countTodayPosts,
  normalizeListCount,
  PUBLISH,
  PUBLISH_CALIBRATED,
  PUBLISH_STATUS,
  ARTICLE_STATUS,
} from './lib/publish.js'
import { runInteractGate, readInteractRecords, realInteractError, performInteractWithFreshPage, appendInteractRecord, INTERACT_STATUS } from './lib/interact.js'
import { runGuardSkeleton as runGuardSkeletonPatrol } from './lib/patrol.js'
import { runPatrol } from './lib/patrol.js'
import {
  keyStatus,
  routeStatus,
  testModel,
  setModelKey,
  clearModelKey,
  bindUnboundModelKey,
  resolveModel,
} from './lib/model.js'

export const inject = ['tools']

const PKG_DIR = dirname(fileURLToPath(import.meta.url))
const ROUTE_PREFIX = '/__ks'
const TOOL_PREFIX = 'ks_'

const textOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => [
    {
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    },
  ],
}

function defaultDataDir() {
  const envHome = String(process.env.DSH_HOME ?? '').trim()
  const dshHome = envHome && isAbsolute(envHome) ? envHome : join(homedir(), '.dsh')
  return join(dshHome, 'kuaishou-tide')
}
function dataDirOf(config) {
  const raw = String(config?.dataDir ?? '').trim()
  if (raw) return raw
  return defaultDataDir()
}

const oneLine = (s, n = 120) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n)
const sleepShort = (ms) => new Promise((r) => setTimeout(r, ms))

export function apply(ctx, config) {
  if (!ctx?.tools?.register) {
    console.warn('[kuaishou-tide] ctx.tools 不可用，工具未注册')
    return
  }

  const dataDir = dataDirOf(config)
  const locks = createLocks()
  const readMutex = createMutex()
  const stateCache = { at: 0, value: null }
  const invalidateState = () => {
    stateCache.at = 0
    stateCache.value = null
  }

  let cdpInstance = null
  let cdpPortUsed = 0
  async function getCdp(settings) {
    const port = Number(settings.cdpPort) || 9345
    if (!cdpInstance || cdpPortUsed !== port) {
      if (cdpInstance) await cdpInstance.close().catch(() => {})
      cdpInstance = new Cdp({ port, shotsDir: join(dataDir, 'shots') })
      cdpPortUsed = port
    }
    return cdpInstance
  }

  async function ensureCdp(settings) {
    const port = Number(settings.cdpPort) || 9345
    const profileDir = join(dataDir, 'edge-profile')
    await ensureChannel({ port, profileDir })
    return getCdp(settings)
  }

  /** 登录态探针：只读探测已有页，绝不 openPage 新开页；launch=true 才按需拉起通道 */
  async function loginState(settings, { launch = false } = {}) {
    return probeLoginState({
      settings,
      dataDir,
      launch,
      channelVersion,
      ensureChannelUp: () => ensureCdp(settings),
      getCdp: () => getCdp(settings),
      recordTransition: recordLoginTransition,
      cookiesProbe: probeCookies,
      judge: judgeCookieList,
      mutex: readMutex,
    })
  }

  function getReader(settings) {
    return createReader({
      settings,
      mutex: readMutex,
      getCdp: async () => {
        const cdp = await ensureCdp(settings)
        let page = await cdp.findPage('www.kuaishou.com')
        if (!page) page = await cdp.openPage('https://www.kuaishou.com/?isHome=1')
        await cdp.connect(page)
        await sleepShort(600)
        return { cdp, page }
      },
    })
  }

  async function writeGate(settings, { dry, confirm, kind = 'post', dailyCap = undefined } = {}) {
    const riskState = readRiskState(dataDir)
    const posts = kind === 'post' ? await readPosts(dataDir) : []
    const postsToday = kind === 'post' ? countTodayPosts(posts) : 0
    const g = checkWriteGate({
      dry,
      confirm,
      allowWrites: settings.allowWrites === true,
      settings,
      riskState,
      postsToday,
      kind,
      dailyCap: dailyCap ?? settings.postPerDay,
    })
    if (!g.ok) {
      const err = new Error(g.message)
      err.gate = g.why
      throw err
    }
    return { dry: g.dry }
  }

  /** 图文真实发布 deps（2026-12-20 真机校准）：上传图片按钮 → 编辑页 → 描述 → 发布 → 内容管理计数 */
  function buildPublishDeps(settings) {
    return {
      openPublishPage: async (valid) => {
        const cdp = await ensureCdp(settings)
        const url = valid.kind === 'photo' ? 'https://cp.kuaishou.com/article/publish/video?tabType=2' : 'https://cp.kuaishou.com/article/publish/video?tabType=1'
        // 用 fresh 标签页（先关同域旧页再开新页，gotoPublishFresh 内部只导航一次）；失败时关掉本次新开的页
        const page = await gotoPublishFresh(cdp, url)
        try {
          await sleepShort(1200)
          const text = await cdp.eval(page, "document.body.innerText || ''")
          if (/手机号码验证/.test(text)) {
            const e = new Error('平台要求手机号验证码验证：请在专用 Edge 窗口完成验证后重新发布')
            e.code = 'VERIFY_REQUIRED'
            e.verifyRequired = true
            throw e
          }
          return { cdp, page, kind: valid.kind }
        } catch (e) {
          await cdp.closePage(page.id).catch(() => {})
          throw e
        }
      },
      closePublishPage: async (ctx) => {
        await ctx.cdp.closePage(ctx.page.id).catch(() => {})
      },
      readListCount: async (ctx) => {
        const cdp = ctx.cdp
        const page = await cdp.openPage('https://cp.kuaishou.com/article/manage/video?status=2&from=publish')
        await sleepShort(2000)
        try {
          const n = await cdp.eval(page, "(() => { const t = document.body.innerText || ''; const i = t.indexOf('共'); const m = i >= 0 ? t.slice(i).match(/^共\\s*(\\d+)\\s*个作品/) : null; if (m) return Number(m[1]); const items = document.querySelectorAll('.video-item').length; return items > 0 ? items : null; })()")
          // 读不到计数返回 null（不回落 0），verifyPublishOutcome 对 null 不判成功
          return normalizeListCount(n)
        } finally {
          await cdp.closePage(page.id).catch(() => {})
        }
      },
      uploadMedia: async (ctx, media) => {
        if (ctx.kind !== 'photo') throw new Error('视频上传未校准')
        const clicked = await ctx.cdp.chooseFile(
          ctx.page,
          "(() => { const b = [...document.querySelectorAll('button')].find((x) => /上传图片/.test(x.innerText || '')); if (!b) return false; b.click(); return true; })()",
          media,
        )
        if (!clicked) throw new Error('没有触发图片上传按钮')
        const deadline = Date.now() + 30000
        for (;;) {
          const st = await ctx.cdp.eval(ctx.page, "(() => { const ta = document.querySelector('#work-description-edit'); const txt = document.body.innerText || ''; const verify = /手机号码验证|获取验证码/.test(txt) || !!document.querySelector('iframe[src*=\"verify-sms\"]'); return { ta: !!ta, verify }; })()")
          if (st && st.verify) {
            const e = new Error('平台要求手机号验证码验证：请在专用 Edge 窗口完成验证后重新发布')
            e.code = 'VERIFY_REQUIRED'
            e.verifyRequired = true
            throw e
          }
          if (st && st.ta) break
          if (Date.now() > deadline) throw new Error('上传后未进入图文编辑页（可能上传失败/页面改版/需要验证）')
          await sleepShort(800)
        }
        await sleepShort(1500)
        return true
      },
      fillText: async (ctx, text) => {
        const r = await ctx.cdp.eval(ctx.page, `(() => { const el = document.querySelector('#work-description-edit'); if (!el) return { ok: false }; el.focus(); try { document.execCommand('selectAll', false, null); } catch {} let ok = false; try { ok = document.execCommand('insertText', false, ${JSON.stringify(text)}); } catch {} if (!ok) { el.innerText = ${JSON.stringify(text)}; el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(text)} })); } return { ok: true, len: (el.innerText || '').length }; })()`)
        if (!r || !r.ok) throw new Error('未找到作品描述输入框（编辑页可能未加载）')
        await sleepShort(800)
        const len = await ctx.cdp.eval(ctx.page, "(() => { const el = document.querySelector('#work-description-edit'); return (el && el.innerText || '').length; })()")
        if (!len) throw new Error('作品描述写入为空')
        return true
      },
      clickPublish: async (ctx) => {
        const clicked = await ctx.cdp.eval(ctx.page, "(() => { const els = [...document.querySelectorAll('div,button')].filter((e) => /^发布$/.test(String(e.innerText || '').trim())); const el = els.find((e) => /_button-primary_/.test(String(e.className || ''))) || els[0]; if (!el) return false; el.click(); return true; })()")
        if (!clicked) return false
        const deadline = Date.now() + 30000
        for (;;) {
          const st = await ctx.cdp.eval(ctx.page, "(() => ({ href: location.href, text: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 500) }))()")
          if (/\/article\/manage\//.test(st.href) || /审核中|发布成功/.test(st.text)) return true
          if (/手机号码验证|获取验证码/.test(st.text)) {
            const e = new Error('发布时平台要求手机号验证：请在专用 Edge 窗口完成验证后重新发布')
            e.code = 'VERIFY_REQUIRED'
            e.verifyRequired = true
            throw e
          }
          if (Date.now() > deadline) throw new Error('点击发布后未进入内容管理页或未看到审核状态')
          await sleepShort(800)
        }
      },
      sleepImpl: (ms) => new Promise((r) => setTimeout(r, ms)),
      waitAfterMs: 1500,
    }
  }

  /** 发布公共路径（工具与路由共用） */
  async function doPublish(settings, body) {
    const kind = String(body?.kind ?? 'video') === 'photo' ? 'photo' : String(body?.kind ?? 'video') === 'video' ? 'video' : String(body?.kind ?? 'video')
    if (kind === 'article') {
      throw new UnconnectedError('快手文章发布未接入（unconnected）；本插件不会把文章静默降级到视频/图文入口')
    }
    const mediaRaw = Array.isArray(body?.media) ? body.media.map(String) : []
    const base = validateWorkPost({
      kind,
      title: String(body?.title ?? ''),
      body: String(body?.body ?? ''),
      caption: String(body?.caption ?? ''),
      media: mediaRaw,
      cover: String(body?.cover ?? ''),
    })
    const checkedMedia = []
    for (const f of base.media) {
      const r = await assertMediaAllowed(f, { kind: base.kind === 'video' ? 'video' : 'image', dataDir, imageRoots: settings.imageRoots })
      checkedMedia.push(r.realPath)
    }
    let checkedCover = ''
    if (base.cover) {
      const c = await assertMediaAllowed(base.cover, { kind: 'image', dataDir, imageRoots: settings.imageRoots })
      checkedCover = c.realPath
    }
    const valid = { ...base, media: checkedMedia, cover: checkedCover }
    const dry = body?.dry === undefined || body?.dry === null ? settings.dryRunDefault !== false : Boolean(body.dry)
    const { dry: effDry } = await writeGate(settings, { dry, confirm: body?.confirm === true, kind: 'post' })
    if (locks.isHeld('write') || !locks.tryAcquire('write')) {
      const err = new Error('有写操作正在进行（单飞锁占用中），稍后再试')
      err.status = 409
      throw err
    }
    try {
      if (effDry) {
        const r = await publishWork({ post: { ...valid, title: valid.text }, dry: true })
        const record = await appendPostRecord(dataDir, {
          dry: true,
          ok: true,
          verified: false,
          kind: valid.kind,
          title: oneLine(valid.text, 80),
          bodyLength: valid.text.length,
          mediaCount: valid.media.length,
          note: '干跑：本地校验通过，未联网、未打开页面、未发布',
        })
        await appendRunLog(dataDir, { ts: record.at, type: 'publish', dry: true, ok: true, kind: valid.kind }).catch(() => {})
        return { ...r, recordId: record.id }
      }
      // 真实发布：视频未校准 501；图文走真机校准流程（不假装成功，计数核对不过不判成功）
      let result
      try {
        result = await publishWork({ post: { ...valid, title: valid.text }, dry: false, deps: valid.kind === 'photo' ? buildPublishDeps(settings) : {} })
      } catch (e) {
        if (e && e.risk) tripRisk(dataDir, { reason: e.risk, source: 'publish', minutes: settings.riskCooldownMinutes }).catch?.(() => {})
        await appendPostRecord(dataDir, {
          dry: false,
          ok: false,
          verified: false,
          kind: valid.kind,
          title: oneLine(valid.text, 80),
          bodyLength: valid.text.length,
          mediaCount: valid.media.length,
          error: scrubError(String(e?.message ?? e)).slice(0, 600),
          note: '发布未执行/失败，现场摘要见 error',
        }).catch(() => {})
        await appendRunLog(dataDir, { ts: new Date().toISOString(), type: 'publish', dry: false, ok: false, kind: valid.kind, error: scrubError(String(e?.message ?? e)).slice(0, 200) }).catch(() => {})
        throw e
      }
      const record = await appendPostRecord(dataDir, {
        dry: false,
        ok: result.ok === true,
        verified: result.verified === true,
        kind: valid.kind,
        title: oneLine(valid.text, 80),
        bodyLength: valid.text.length,
        mediaCount: valid.media.length,
        note: result.note ?? '',
      })
      await enqueue(dataDir, [{ type: 'publish', id: record.id, title: record.title, text: record.ok ? '发布已提交' : '发布失败' }]).catch(() => {})
      return result
    } finally {
      invalidateState()
      locks.release('write')
    }
  }

  /** 互动公共路径（工具与路由共用）：干跑返回计划；真实写走统一闸门（赞/取消赞/评论已校准；藏/取消藏仍 501）；新开页 finally 关闭 */
  async function doInteract(settings, body, { defaultDry } = {}) {
    const action = String(body?.action ?? '')
    const id = String(body?.id ?? '')
    const text = String(body?.text ?? '')
    const dry =
      body?.dry === undefined || body?.dry === null
        ? defaultDry !== undefined
          ? defaultDry
          : settings.dryRunDefault !== false
        : Boolean(body.dry)
    const records = await readInteractRecords(dataDir).catch(() => [])
    return await runInteractGate({
      action,
      id,
      text,
      dry,
      confirm: body?.confirm === true,
      allowWrites: settings.allowWrites === true,
      settings,
      riskState: readRiskState(dataDir),
      records,
      locks,
      perform: async (plan) => {
        if (action === 'fav' || action === 'unfav') throw realInteractError(action)
        const cdp = await ensureCdp(settings)
        // performInteractWithFreshPage：只关自己新开的互动页（成功/失败都关），不碰调用前已有页
        return await performInteractWithFreshPage(cdp, {
          url: 'https://www.kuaishou.com/short-video/' + encodeURIComponent(plan.id),
          action: plan.kind,
          id: plan.id,
          text: plan.text,
          preDelayMs: 800,
          sleepImpl: sleepShort,
          onSuccess: async () => {
            await appendInteractRecord(dataDir, { action: plan.kind, id: plan.id, ok: true, dry: false, at: new Date().toISOString() })
            invalidateState()
          },
        })
      },
    })
  }

  // ── 工具注册 ────────────────────────────────────────────
  const registeredTools = []
  const register = (spec) => {
    try {
      ctx.tools.register(spec)
      registeredTools.push(spec.name)
      return true
    } catch (e) {
      console.warn(`[kuaishou-tide] 注册 ${spec.name} 失败：${e?.message ?? e}`)
      return false
    }
  }

  register({
    name: 'ks_hot',
    description:
      '读快手热榜（匿名 GraphQL visionHotRank，2026-12-20 实测可用 verified）。返回排名、标题、热度值。失败如实报错，不返回空数据冒充成功。',
    parameters: toToolParameters({
      limit: { type: 'number', description: '返回前几条，默认 20，最大 50。', default: 20 },
    }),
    output: textOutput,
    async execute(args) {
      const n = Math.min(Math.max(Number(args?.limit) || 20, 1), 50)
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.hotRank({ page: 'home' })
      return losslessJson({
        verified: true,
        source: 'graphql visionHotRank（匿名）',
        total: r.items.length,
        shown: Math.min(n, r.items.length),
        items: r.items.slice(0, n).map((it) => ({ rank: it.rank, name: oneLine(it.name, 120), hotValue: it.hotValue })),
      })
    },
  })

  register({
    name: 'ks_search',
    description:
      '在快手搜索作品。2026-12-20 登录态真机校准（.photo-card：caption / user.name / clientCacheKey → id）；失败如实报错。',
    parameters: toToolParameters({
      q: { type: 'string', description: '搜索关键词', required: true },
      limit: { type: 'number', description: '返回前几条，默认 10，最大 30。', default: 10 },
    }),
    output: textOutput,
    async execute(args) {
      const q = String(args?.q ?? '').trim()
      if (!q) throw new Error('缺搜索词')
      const n = Math.min(Math.max(Number(args?.limit) || 10, 1), 30)
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.search(q, { limit: n })
      return losslessJson({ ...r, shown: r.items.length })
    },
  })

  register({
    name: 'ks_work',
    description:
      '读一条快手作品详情：标题、作者、正文、互动数、媒体地址。id 从 ks_search 拿。2026-12-20 登录态真机校准（.video-info-title / .profile-user-name-title / .like-item .item-count）；拿不到如实报错。',
    parameters: toToolParameters({
      id: { type: 'string', description: '作品 id（short-video 后那段）', required: true },
    }),
    output: textOutput,
    async execute(args) {
      const id = String(args?.id ?? '').trim()
      if (!id) throw new Error('缺作品 id')
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.work(id)
      return losslessJson(r)
    },
  })

  register({
    name: 'ks_comments',
    description:
      '读一条快手作品的评论。2026-12-20 登录态真机校准（.comment-item：.author-name / .comment-item-time / .comment-item-content）；拿不到如实报错。',
    parameters: toToolParameters({
      id: { type: 'string', description: '作品 id', required: true },
      limit: { type: 'number', description: '返回前几条，默认 10，最大 50。', default: 10 },
    }),
    output: textOutput,
    async execute(args) {
      const id = String(args?.id ?? '').trim()
      if (!id) throw new Error('缺作品 id')
      const n = Math.min(Math.max(Number(args?.limit) || 10, 1), 50)
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.comments(id)
      return losslessJson({ ...r, total: r.items.length, shown: Math.min(n, r.items.length), items: r.items.slice(0, n) })
    },
  })

  register({
    name: 'ks_user',
    description:
      '读一个快手博主的资料与最近作品列表。2026-12-20 登录态真机校准（.user-info / profile-top 关注·粉丝·获赞 / .photo-card）；拿不到如实报错。',
    parameters: toToolParameters({
      userId: { type: 'string', description: '博主 id（profile/ 后那段）', required: true },
      limit: { type: 'number', description: '最近作品返回几条，默认 5，最大 20。', default: 5 },
    }),
    output: textOutput,
    async execute(args) {
      const uid = String(args?.userId ?? '').trim()
      if (!uid) throw new Error('缺博主 id')
      const n = Math.min(Math.max(Number(args?.limit) || 5, 1), 20)
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.user(uid, { limit: n })
      return losslessJson(r)
    },
  })

  register({
    name: 'ks_login_status',
    description:
      '看当前快手登录态（cookie 探针，只报 cookie 名字/数量与登录与否，绝不回显 cookie 值）。通道未启动时返回 unknown（不会拉起浏览器）。',
    parameters: toToolParameters({}),
    output: textOutput,
    async execute() {
      const settings = await loadSettings(dataDir)
      const st = await loginState(settings)
      return losslessJson({
        login: st.login,
        unknown: st.unknown === true,
        channelUp: st.channelUp === true,
        verified: false,
        ...(st.cookieNames ? { cookieNames: st.cookieNames } : {}),
        ...(st.cookieCount !== undefined ? { cookieCount: st.cookieCount } : {}),
        ...(st.reason ? { reason: st.reason } : {}),
        domain: 'kuaishou.com',
        note: '只报 cookie 名字/数量/过期元信息，不回显值、不落盘；登录由使用者手动完成',
      })
    },
  })

  register({
    name: 'ks_open_login',
    description: '用专用 Edge（独立 profile，端口默认 9345）打开快手登录页；不代填、不登录。面板优先扫码登录。',
    parameters: toToolParameters({}),
    output: textOutput,
    async execute() {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9345
      await ensureCdp(settings)
      const r = await openLoginPage({ port })
      if (!r || !r.ok) throw new Error(String((r && r.error) || '打开快手登录页失败'))
      await appendRunLog(dataDir, { ts: new Date().toISOString(), type: 'open-login', ok: true, reused: !!r.reused }).catch(() => {})
      return losslessJson({ ok: true, opened: true, reused: !!r.reused, port, url: LOGIN_URL, note: '只打开登录页，不替使用者扫码/登录' })
    },
  })

  register({
    name: 'ks_publish',
    description:
      '发布快手作品（kind=video 视频 / photo 图文）。默认干跑：只做本地文案与媒体文件安全校验（普通文件/非符号链接/魔数/≤20MB/限 dataDir 或 settings.imageRoots），不联网不开页面。真实发布需 dry:false + confirm:true + allowWrites:true + 非风控冷却 + 每日额度；图文（photo）已于 2026-12-20 登录态真机校准（平台首次可能要求手机号验证码，需在专用 Edge 窗口手动完成，不绕过）；视频仍未校准（501）；文章/切片 unconnected。',
    parameters: toToolParameters({
      kind: { type: 'string', description: 'video（视频）或 photo（图文）；article 明确 unconnected', enum: ['video', 'photo', 'article'], default: 'video' },
      title: { type: 'string', description: '标题/文案（与 caption/body 取其一）', default: '' },
      caption: { type: 'string', description: '文案（视频常用）', default: '' },
      body: { type: 'string', description: '正文（图文常用）', default: '' },
      media: { type: 'array', description: '本地媒体文件路径：video 需 1 个视频；photo 需 1–9 张图片；必须在 dataDir 或 settings.imageRoots 内', required: true },
      cover: { type: 'string', description: '可选封面图（本地路径，图片）', default: '' },
      dry: { type: 'boolean', description: '干跑（默认 true）', default: true },
      confirm: { type: 'boolean', description: '真实发布确认（dry=false 时必须为 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const settings = await loadSettings(dataDir)
      const r = await doPublish(settings, {
        kind: args?.kind,
        title: args?.title,
        caption: args?.caption,
        body: args?.body,
        media: args?.media,
        cover: args?.cover,
        dry: args?.dry,
        confirm: args?.confirm === true,
      })
      return losslessJson(r)
    },
  })

  register({
    name: 'ks_interact',
    description:
      '快手互动（like 赞 / unlike 取消赞 / fav 藏 / unfav 取消藏 / comment 评论）。默认全关且默认干跑；赞/取消赞/评论已于 2026-12-20 登录态真机校准（页面 .liked / 评论区核对），真实写仍需 dry:false+confirm:true+开关+写总闸+额度+单飞锁；藏/取消藏未校准（501）。',
    parameters: toToolParameters({
      action: { type: 'string', description: '互动类型', enum: ['like', 'unlike', 'fav', 'unfav', 'comment'], required: true },
      id: { type: 'string', description: '作品 id', required: true },
      text: { type: 'string', description: 'comment 时的评论内容（≤500 字）', default: '' },
      dry: { type: 'boolean', description: '干跑（默认 true）', default: true },
      confirm: { type: 'boolean', description: '真实执行确认（dry=false 时必须为 true）', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const settings = await loadSettings(dataDir)
      const r = await doInteract(settings, {
        action: args?.action,
        id: args?.id,
        text: args?.text,
        dry: args?.dry,
        confirm: args?.confirm === true,
      })
      return losslessJson(r)
    },
  })

  register({
    name: 'ks_patrol',
    description: '手动跑一轮巡检：读热榜 → 新条目 → 关键词筛选 → 规则/模型挑选 → 写历史/记忆/日记/月报归档/运行日志，新热词入唤醒队列。不执行任何真实互动。',
    parameters: toToolParameters({}),
    output: textOutput,
    async execute() {
      if (!locks.tryAcquire('patrol')) throw new Error('巡检正在进行中，稍后再试')
      try {
        const settings = await loadSettings(dataDir)
        if (settings.autoPaused) throw new Error('总闸（autoPaused）开启中，巡检暂停')
        if (inQuietHours(settings.quietHours)) throw new Error('静默时段中，巡检暂停')
        const reader = getReader(settings)
        let model = null
        if (settings.modelOn && (settings.smartPick || settings.smartDiary || settings.valueNote)) {
          try {
            model = resolveModel(settings, undefined, dataDir)
          } catch {
            model = null
          }
        }
        const r = await runPatrol({ reader, dataDir, settings, manual: true, model })
        return losslessJson(r)
      } finally {
        locks.release('patrol')
      }
    },
  })

  register({
    name: 'ks_inbox_pending',
    description: '查看唤醒通道收集的待处理事件（热榜新词 hot / 发布结果 publish）。mark=true 时把返回条目标记为已投递；处理完用 ks_inbox_ack 确认。',
    parameters: toToolParameters({
      limit: { type: 'number', description: '最多返回几条，默认 20，1..50。', default: 20 },
      mark: { type: 'boolean', description: '是否把返回条目标记为已投递，默认 false。', default: false },
    }),
    output: textOutput,
    async execute(args) {
      const n = Math.min(Math.max(Math.floor(Number(args?.limit)) || 20, 1), 50)
      const pending = await readPending(dataDir)
      const slice = pending.items.slice(0, n)
      const items = slice.map((it) => ({
        seq: Number(it.seq) || 0,
        id: String(it.id ?? ''),
        type: it.type,
        at: String(it.at ?? ''),
        ...(it.title ? { title: String(it.title) } : {}),
        text: String(it.text ?? ''),
      }))
      if ((args?.mark === true || args?.mark === 'true') && items.length) await markDelivered(dataDir, items.map((it) => it.id))
      return losslessJson({ total: pending.items.length, shown: items.length, items })
    },
  })

  register({
    name: 'ks_inbox_ack',
    description: '确认处理完某些待处理事件，把它们从队列移除。ids 来自 ks_inbox_pending。',
    parameters: toToolParameters({
      ids: { type: 'array', description: '要确认的 pending id 列表（必填，不能为空数组）', required: true },
    }),
    output: textOutput,
    async execute(args) {
      const raw = args?.ids
      if (!Array.isArray(raw) || raw.length === 0) throw new Error('ids 必填且不能为空数组')
      const ids = raw.map((x) => String(x ?? '').trim()).filter(Boolean)
      if (!ids.length) throw new Error('ids 必填且不能为空数组')
      const r = await markDelivered(dataDir, ids)
      return losslessJson({ ok: true, acked: r.removed, pending: r.pending })
    },
  })

  // ── 路由挂载（考虑 webServer 就绪/晚就绪） ────────────────
  ctx.effect(() => {
    let dispose = null
    const mount = (server) => {
      try {
        dispose = mountRoutes(server, { dataDir, ctx, locks, ensureCdp, loginState, getReader, doPublish, doInteract, stateCache, invalidateState })
      } catch (e) {
        console.warn('[kuaishou-tide] 挂路由失败：' + (e?.message ?? e))
      }
    }
    try {
      const early = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
      if (early && typeof early.register === 'function') mount(early)
      else if (typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], (webCtx) => {
          const late = webCtx.get('webServer')
          if (late && typeof late.register === 'function') mount(late)
        })
      } else {
        console.warn('[kuaishou-tide] 没有 webServer 也无法 inject，面板数据路由未挂')
      }
    } catch (e) {
      console.warn('[kuaishou-tide] webServer 挂载异常：' + (e?.message ?? e))
    }
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  })

  // ── 自动巡检定时器（每分钟自判该不该跑） ────────────────
  ctx.effect(() => {
    const tick = async () => {
      let settings
      try {
        settings = await loadSettings(dataDir)
      } catch (e) {
        console.warn('[kuaishou-tide] 读设置失败：' + (e?.message ?? e))
        return
      }
      if (settings.autoPaused || inQuietHours(settings.quietHours)) return
      if (settings.autoRun && !locks.isHeld('patrol')) {
        try {
          const due = await patrolDue(dataDir, settings)
          if (due && locks.tryAcquire('patrol')) {
            try {
              const reader = getReader(settings)
              let model = null
              if (settings.modelOn && (settings.smartPick || settings.valueNote || settings.smartDiary)) {
                try {
                  model = resolveModel(settings, undefined, dataDir)
                } catch {
                  model = null
                }
              }
              const r = await runPatrol({ reader, dataDir, settings, manual: false, model })
              console.log(`[kuaishou-tide] 巡检完成：${r.lastResult}`)
            } finally {
              locks.release('patrol')
            }
          }
        } catch (e) {
          console.warn('[kuaishou-tide] 巡检失败：' + (e?.message ?? e))
        }
      }
      // 评论守护 / 自动赞藏骨架：只判定干跑，不联网写
      if (settings.guardOn && settings.guardMode !== 'off' && settings.dryRunDefault === false && locks.tryAcquire('guard')) {
        try {
          const last = await guardLastRun(dataDir)
          const gapMs = Math.max(2, Number(settings.guardEveryMinutes) || 10) * 60_000
          if (!last || Date.now() - last >= gapMs) {
            await appendRunLog(dataDir, {
              ts: new Date().toISOString(),
              type: 'guard',
              ok: true,
              dry: true,
              mode: settings.guardMode,
              status: 'unverified',
              note: '评论守护骨架：真实回复/自动赞藏未验证，本轮只做判定逻辑（未联网）',
            }).catch(() => {})
          }
        } finally {
          locks.release('guard')
        }
      }
    }
    const timer = setInterval(tick, 60_000)
    const boot = setTimeout(tick, 20_000)
    if (timer && typeof timer.unref === 'function') timer.unref()
    if (boot && typeof boot.unref === 'function') boot.unref()
    return () => {
      clearInterval(timer)
      clearTimeout(boot)
    }
  })

  // ── 唤醒通道（独立递归 setTimeout） ───────────────────────
  ctx.effect(() => {
    let stopped = false
    let timer = null
    let inFlight = false
    let fails = 0
    let nextAllowedAt = 0
    const schedule = (ms) => {
      if (stopped) return
      timer = setTimeout(tick, Math.max(1000, ms))
      if (timer && typeof timer.unref === 'function') timer.unref()
    }
    const tick = async () => {
      if (stopped || inFlight) return
      inFlight = true
      let baseIntervalMs = 45_000
      try {
        const settings = await loadSettings(dataDir)
        const sec = Math.max(20, Math.min(300, Number(settings.wakeIntervalSec) || 45))
        baseIntervalMs = sec * 1000
        if (!settings.wakeOn) {
          fails = 0
          return
        }
        if (settings.autoPaused || settings.wakePaused || inQuietHours(settings.quietHours)) return
        if (!SESSION_ID_RE.test(String(settings.wakeSessionId || ''))) return
        if (Date.now() < nextAllowedAt) return

        let wst = await readWakeState(dataDir)
        if (wst.pendingMark && Array.isArray(wst.pendingMark.ids) && wst.pendingMark.ids.length) {
          try {
            await markDelivered(dataDir, wst.pendingMark.ids)
            wst.pendingMark = null
            await saveWakeState(dataDir, wst)
          } catch (e) {
            await appendWakeLog(dataDir, { type: 'error', sessionId: settings.wakeSessionId, why: '补记 pending 标记失败：' + String(e?.message ?? e) }).catch(() => {})
            return
          }
        }
        const pend = await readPending(dataDir)
        const types = Array.isArray(settings.wakeTypes) ? settings.wakeTypes : ['hot', 'publish']
        const items = pend.items.filter((it) => types.includes(it?.type))
        const gate = canWake({ settings, state: wst, now: new Date(), pendingCount: items.length })
        if (!gate.ok) {
          if (items.length > 0 && (gate.why === 'gap' || gate.why === 'hourly')) {
            await appendWakeLog(dataDir, { type: 'skip', sessionId: settings.wakeSessionId, count: items.length, why: gate.why }).catch(() => {})
          }
          return
        }
        const sc = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
        if (!sc || typeof sc.prompt !== 'function') {
          wst.lastResult = '无 sessionController（409）'
          await saveWakeState(dataDir, wst).catch(() => {})
          await appendWakeLog(dataDir, { type: 'skip', sessionId: settings.wakeSessionId, count: items.length, why: 'no-sessionController' }).catch(() => {})
          fails += 1
          nextAllowedAt = Date.now() + Math.min(15 * 60_000, baseIntervalMs * 2 ** Math.min(fails, 6))
          return
        }
        if (typeof sc.state === 'function') {
          try {
            const st = await sc.state({ sessionId: settings.wakeSessionId }, AbortSignal.timeout(8000))
            if (st && st.running === true) {
              await appendWakeLog(dataDir, { type: 'skip', sessionId: settings.wakeSessionId, count: items.length, why: 'running' }).catch(() => {})
              return
            }
          } catch {
            /* 读不到状态也继续 */
          }
        }
        const shown = items.slice(0, Math.max(1, Math.min(10, Number(settings.wakeMaxItems) || 3)))
        const text = buildWakeText({ count: items.length, items: shown, maxItems: settings.wakeMaxItems })
        const ids = items.map((it) => String(it.id))
        const requestId = 'kuaishou-tide-wake-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
        try {
          await sc.prompt({ requestId, sessionId: settings.wakeSessionId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(20000))
        } catch (e) {
          fails += 1
          const msg = String(e?.message ?? e)
          wst.lastError = '唤醒失败：' + msg
          wst.lastResult = '唤醒失败'
          await saveWakeState(dataDir, wst).catch(() => {})
          await appendWakeLog(dataDir, { type: 'error', sessionId: settings.wakeSessionId, count: items.length, why: msg }).catch(() => {})
          nextAllowedAt = Date.now() + Math.min(15 * 60_000, baseIntervalMs * 2 ** Math.min(fails, 6))
          return
        }
        wst = await recordWake(dataDir, wst, { at: new Date(), count: items.length })
        try {
          await markDelivered(dataDir, ids)
        } catch (e) {
          wst.pendingMark = { ids, at: new Date().toISOString() }
          await saveWakeState(dataDir, wst).catch(() => {})
        }
        await appendWakeLog(dataDir, { type: 'wake', sessionId: settings.wakeSessionId, count: items.length, text }).catch(() => {})
        fails = 0
        nextAllowedAt = 0
      } catch (e) {
        fails += 1
        nextAllowedAt = Date.now() + Math.min(15 * 60_000, 120_000 * 2 ** Math.min(fails, 6))
        console.warn('[kuaishou-tide] 唤醒轮次异常：' + (e?.message ?? e))
      } finally {
        inFlight = false
        const delay = Date.now() < nextAllowedAt ? nextAllowedAt - Date.now() : baseIntervalMs
        schedule(delay)
      }
    }
    schedule(20_000)
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  })
}

async function guardLastRun(dataDir) {
  const runs = await readRunLog(dataDir, { limit: 48 })
  const g = runs.find((r) => r && r.type === 'guard')
  return g && g.ts ? new Date(g.ts).getTime() : 0
}

async function patrolDue(dataDir, settings) {
  const runs = await readRunLog(dataDir, { limit: 48 })
  const patrolRuns = runs.filter((r) => r && r.type === 'patrol' && r.manual !== true)
  const gapMin = Math.max(5, Number(settings.autoEveryMinutes) || 120)
  const last = patrolRuns[0]?.ts ? new Date(patrolRuns[0].ts).getTime() : 0
  if (last && Date.now() - last < gapMin * 60_000) return false
  const runsMax = Number(settings.runsPerDay) || 0
  if (runsMax > 0) {
    const p = (n) => String(n).padStart(2, '0')
    const d = new Date()
    const today = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    const todayRuns = patrolRuns.filter((r) => String(r.ts ?? '').startsWith(today)).length
    if (todayRuns >= runsMax) return false
  }
  return true
}

// ── 面板数据 ──────────────────────────────────────────────

async function listDataFiles(dataDir) {
  const names = ['settings.json', 'model-secret.json', 'history.json', 'memory.jsonl', 'posts.json', 'run-log.jsonl', 'risk-state.json', 'inbox-pending.json', 'wake.json', 'wake-log.jsonl', 'login-state.json', 'interact-log.jsonl']
  const out = []
  for (const n of names) {
    try {
      const st = await stat(join(dataDir, n))
      out.push({ name: n, bytes: st.size, at: st.mtime.toISOString() })
    } catch {
      out.push({ name: n, bytes: 0, at: '' })
    }
  }
  return out
}

async function modelStatusOf(settings, dataDir) {
  const st = keyStatus(settings, { dataDir, profile: settings.modelProfile })
  return { ...st, configured: st.found === true, masked: st.found ? '已保存（' + String(st.source || '') + '）' : '', keySource: st.source || 'none' }
}

const DEFAULT_LOGIN_PROBE_TIMEOUT_MS = 4500

/** 首屏登录态探测总上限：超时返回 unknown 占位，不抛错、不阻塞面板 */
async function probeLoginWithTimeout(loginState, settings, timeoutMs) {
  const limit = Math.max(1, Number(timeoutMs) || DEFAULT_LOGIN_PROBE_TIMEOUT_MS)
  let timer = null
  try {
    const probe = Promise.resolve().then(() => loginState(settings))
    probe.catch(() => {})
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('登录态探测超时')
        err.loginProbeTimeout = true
        reject(err)
      }, limit)
    })
    const st = await Promise.race([probe, timeout])
    if (st && typeof st === 'object') return st
    return { login: false, unknown: true, channelUp: true, verified: false, reason: '登录态探测返回异常（面板不等待；稍后重试）' }
  } catch (e) {
    const reason = e?.loginProbeTimeout
      ? '登录态探测超时（面板不等待；稍后重试）'
      : scrubError(String(e?.message ?? e)).slice(0, 200)
    return { login: false, unknown: true, channelUp: true, verified: false, reason }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function buildState(deps) {
  const { dataDir, loginState, loginProbeTimeoutMs = DEFAULT_LOGIN_PROBE_TIMEOUT_MS } = deps
  const settings = await loadSettings(dataDir)
  const port = Number(settings.cdpPort) || 9345
  const ver = await channelVersion(port)
  const channelUp = Boolean(ver)

  let account = { login: false, unknown: true, channelUp, verified: false }
  if (channelUp) {
    account = await probeLoginWithTimeout(loginState, settings, loginProbeTimeoutMs)
  } else {
    account.reason = `专用浏览器通道未启动（端口 ${port}）；面板首屏不拉起浏览器`
  }

  const rk = currentRisk(dataDir)
  const history = await readHistory(dataDir).catch(() => [])
  const posts = await readPosts(dataDir).catch(() => [])
  const memory = await readMemory(dataDir, { limit: 60 }).catch(() => [])
  const today = dayKey()
  const diary = await readDiary(dataDir, today).catch(() => ({ content: '', exists: false }))
  const months = await listArchiveMonths(dataDir).catch(() => [])
  const dates = await listDiaryDates(dataDir).catch(() => [])
  const runlog = await readRunLog(dataDir, { limit: 20 }).catch(() => [])
  const pend = await readPending(dataDir).catch(() => ({ items: [] }))
  const wst = await readWakeState(dataDir).catch(() => ({}))
  const files = await listDataFiles(dataDir).catch(() => [])

  const totalItems = history.length
  const pickedCount = history.filter((e) => e.picked === true).length
  const days = new Set(history.map((e) => e.date).filter(Boolean)).size
  const okPosts = posts.filter((r) => r.ok === true && r.dry !== true).length
  const dryPosts = posts.filter((r) => r.dry === true).length
  const STEP = 200
  const xp = totalItems * 10 + okPosts * 15 + days * 20
  const kw = new Map()
  for (const e of history) {
    const k = String(e.keyword ?? '').trim() || '未标'
    kw.set(k, (kw.get(k) || 0) + 1)
  }
  const keywords = [...kw.entries()].map(([k, n]) => ({ k, n })).sort((a, b) => b.n - a.n)
  const now = new Date()
  const week = []
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(now.getTime())
    dt.setHours(12, 0, 0, 0)
    dt.setDate(dt.getDate() - i)
    const key = dayKey(dt)
    week.push({ date: key, n: history.filter((e) => e.date === key).length })
  }
  const items = history
    .slice(-120)
    .reverse()
    .map((e) => ({
      id: e.id,
      date: e.date,
      at: e.at,
      kind: e.kind,
      title: e.title,
      author: e.author,
      likes: e.likes,
      comments: e.comments,
      cover: e.cover,
      url: e.url,
      keyword: e.keyword,
      picked: e.picked,
      liked: e.liked,
      faved: e.faved,
      commented: e.commented,
      valueNote: e.valueNote,
    }))

  return {
    ok: true,
    version: await pkgVersion(),
    account,
    channel: { up: channelUp, port, profileDir: 'edge-profile（dataDir 下）', hint: channelUp ? '' : '打开登录页或真实发布时会自动拉起专用浏览器；首屏不拉' },
    config: settings,
    stats: { xp, step: STEP, level: Math.floor(xp / STEP) + 1, xpIn: xp % STEP, days, items: totalItems, picked: pickedCount, posts: okPosts, dryPosts, keywords, week },
    risk: { cooling: Boolean(rk.cooling), until: rk.until || '', reason: rk.reason || '', remainingMs: Number(rk.remainingMs) || 0, cooldownMinutes: Number(settings.riskCooldownMinutes) || 30 },
    items,
    memory,
    diary: { date: today, text: diary.content, exists: diary.exists, dates, months },
    posts: posts.slice(-40).reverse(),
    runlog,
    wake: {
      on: !!settings.wakeOn,
      sessionId: settings.wakeSessionId || '',
      pending: pend.items.length,
      lastWakeAt: wst.lastWakeAt || '',
      lastResult: wst.lastResult || '',
      lastError: wst.lastError || '',
      paused: !!settings.wakePaused,
      autoPaused: !!settings.autoPaused,
      quietHours: settings.quietHours || '',
    },
    modelStatus: await modelStatusOf(settings, dataDir),
    ledger: API_LEDGER,
    files,
    notImplemented: {
      publish: { video: PUBLISH_STATUS, photo: PUBLISH_STATUS, article: ARTICLE_STATUS, calibrated: PUBLISH_CALIBRATED, url: PUBLISH_URL, home: CREATOR_HOME },
      interact: INTERACT_STATUS,
      guard: 'skeleton-dry-only',
      wakeTypesAvailable: ['hot', 'publish'],
      wakeTypesUnconnected: WAKE_TYPE_UNCONNECTED,
      loginProfile: 'unverified',
    },
    tools: ['ks_hot', 'ks_search', 'ks_work', 'ks_comments', 'ks_user', 'ks_login_status', 'ks_open_login', 'ks_publish', 'ks_interact', 'ks_patrol', 'ks_inbox_pending', 'ks_inbox_ack'],
    at: new Date().toISOString(),
  }
}

let pkgVersionPromise = null
function pkgVersion() {
  if (!pkgVersionPromise) {
    pkgVersionPromise = readFile(join(PKG_DIR, 'package.json'), 'utf8')
      .then((t) => String(JSON.parse(t).version ?? ''))
      .catch(() => '0.0.0')
  }
  return pkgVersionPromise
}

async function listSessionBriefs(ctx) {
  try {
    const sc = typeof ctx?.get === 'function' ? ctx.get('sessionController') : undefined
    if (!sc || typeof sc.list !== 'function') return null
    const value = await sc.list({}, AbortSignal.timeout(8000))
    const items = Array.isArray(value?.items) ? value.items : []
    return items
      .map((s) => ({
        sessionId: String(s?.sessionId || ''),
        title: String(s?.projections?.values?.title ?? ''),
        running: s?.running === true,
        updatedAt: Number(s?.updatedAt) || 0,
      }))
      .filter((s) => s.sessionId)
  } catch (e) {
    console.warn('[kuaishou-tide] 列会话失败：' + (e?.message ?? e))
    return null
  }
}

function wakeStateOf(settings, wst, pendingCount) {
  const s = settings && typeof settings === 'object' ? settings : {}
  const st = wst && typeof wst === 'object' ? wst : {}
  return {
    wakeOn: !!s.wakeOn,
    wakeSessionId: s.wakeSessionId || '',
    wakeIntervalSec: Number(s.wakeIntervalSec) || 45,
    wakeTypes: Array.isArray(s.wakeTypes) ? s.wakeTypes : ['hot', 'publish'],
    wakeTypesUnconnected: WAKE_TYPE_UNCONNECTED,
    wakeMaxItems: Number(s.wakeMaxItems) || 3,
    wakeMinGapSec: Number(s.wakeMinGapSec ?? 60) || 0,
    wakeMaxPerHour: Number(s.wakeMaxPerHour ?? 20) || 0,
    wakePaused: !!s.wakePaused,
    autoPaused: !!s.autoPaused,
    quietHours: s.quietHours || '',
    pending: Number(pendingCount) || 0,
    lastWakeAt: st.lastWakeAt || '',
    lastResult: st.lastResult || '',
    lastError: st.lastError || '',
    source: 'settings',
  }
}

const WAKE_PATCH_KEYS = ['wakeOn', 'wakeSessionId', 'wakeIntervalSec', 'wakeTypes', 'wakeMaxItems', 'wakeMinGapSec', 'wakeMaxPerHour', 'wakePaused']

function mountRoutes(server, deps) {
  const { dataDir, ctx, locks, ensureCdp, loginState, getReader, doPublish, doInteract, stateCache, invalidateState } = deps

  const send = (res, data, status = 200) => {
    const payload = JSON.stringify(data)
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
    if (res && typeof res.writeHead === 'function' && typeof res.end === 'function') {
      res.writeHead(status, headers)
      res.end(payload)
      return
    }
    if (res && typeof res.setHeader === 'function' && typeof res.end === 'function') {
      res.statusCode = status
      res.setHeader('content-type', headers['content-type'])
      res.setHeader('cache-control', headers['cache-control'])
      res.end(payload)
      return
    }
    throw new Error('webServer handler 收到的 res 不是 Node ServerResponse')
  }

  const route = (fn) => async (req, res) => {
    const method = (req?.method || 'GET').toUpperCase()
    const isRead = method === 'GET' || method === 'HEAD'
    try {
      // 纵深防御：非 GET/HEAD 请求必须同源 + content-type 为 application/json + body ≤2MB
      if (!isRead) {
        const originErr = sameOriginGuard(req)
        if (originErr) return send(res, { error: originErr }, 403)
        const ctErr = checkBodyContentType(req)
        if (ctErr) return send(res, { error: ctErr }, 415)
        const lenHeader = Number(req?.headers?.['content-length'])
        if (Number.isFinite(lenHeader) && lenHeader > MAX_REQUEST_BYTES) {
          send(res, { error: `请求体超过上限（${MAX_REQUEST_BYTES} 字节）` }, 413)
          try {
            req.destroy?.()
          } catch {
            /* ignore */
          }
          return
        }
      }
      // GET/HEAD 不读请求体流：宿主/代理若把流挂起会永久 pending，拖死读路由
      let body = {}
      if (!isRead) {
        let raw = ''
        try {
          raw = await readBodyBuffer(req, MAX_REQUEST_BYTES)
        } catch (e) {
          if (e && e.tooLarge) {
            send(res, { error: '请求体超过上限（2097152 字节）' }, 413)
            try {
              req.destroy?.()
            } catch {
              /* ignore */
            }
            return
          }
          return send(res, { error: scrubError(String(e?.message ?? e)).slice(0, 600) }, 400)
        }
        if (raw.trim()) {
          try {
            body = JSON.parse(raw)
          } catch {
            return send(res, { error: 'body 不是合法 JSON' }, 400)
          }
        }
      }
      const url = new URL(req?.url ?? '/', 'http://127.0.0.1')
      const out = await fn({ body, req, url, method })
      send(res, out?.body ?? out, out?.status ?? 200)
    } catch (e) {
      const errText = scrubError(String(e?.message ?? e)).slice(0, 600)
      send(
        res,
        {
          error: errText,
          ...(e?.status ? { status: e.status } : {}),
          ...(e?.unverified ? { unverified: true } : {}),
          ...(e?.unconnected ? { unconnected: true } : {}),
          ...(e?.gate ? { why: e.gate } : {}),
        },
        e?.status || 500,
      )
    }
  }

  const routes = {
    '/__ks/state': route(async () => {
      const now = Date.now()
      if (stateCache.value && now - stateCache.at < 30000) return { body: stateCache.value }
      const value = await buildState(deps)
      stateCache.at = now
      stateCache.value = value
      return { body: value }
    }),

    '/__ks/settings': route(async ({ body, method }) => {
      if (method === 'GET' || method === 'HEAD') return { body: await loadSettings(dataDir) }
      const b = body && typeof body === 'object' ? body : {}
      const { modelApiKey, clearModelKey: clearKey, ...rest } = b
      let keySaved = false
      const cur = await loadSettings(dataDir)
      if (clearKey === true) await clearModelKey(dataDir)
      if (typeof modelApiKey === 'string' && modelApiKey.trim()) {
        const requested = rest.modelProvider !== undefined ? rest.modelProvider : cur.modelProvider
        if (!['qwen', 'zhipu', 'custom'].includes(requested)) {
          return { status: 400, body: { error: '自动线路（auto）使用 DSH profile 与 ~/.dsh/.env 的密钥；要手填密钥请先把模型线路选为 Qwen / 智谱 / 自定义' } }
        }
        setModelKey(dataDir, modelApiKey.trim(), requested)
        keySaved = true
      }
      if (rest.modelProvider === 'auto' && ['qwen', 'zhipu', 'custom'].includes(cur.modelProvider)) {
        try {
          bindUnboundModelKey(dataDir, cur.modelProvider)
        } catch {
          /* 迁移失败不阻塞 */
        }
      }
      const next = await saveSettings(dataDir, rest)
      invalidateState()
      return { body: { ...next, keySaved } }
    }),

    '/__ks/login/status': route(async () => {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9345
      const ver = await channelVersion(port)
      if (!ver) {
        return { body: { ok: true, channelUp: false, port, login: false, unknown: true, verified: false, reason: `通道未启动（端口 ${port}）；面板首屏不拉起浏览器，点「扫码登录」或「打开登录页」后再查` } }
      }
      const st = await loginState(settings)
      return { body: { ok: true, channelUp: true, port, ...st } }
    }),

    '/__ks/login/start': route(async () => {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9345
      try {
        await ensureCdp(settings)
        const r = await captureLoginQr({ port })
        if (!r || !r.ok) return { body: { ok: false, error: scrubError(String((r && r.error) || '截取登录二维码失败')).slice(0, 300), port, selectorCalibrated: false } }
        invalidateState()
        return { body: { ok: true, qr: r.qr, qrHash: r.qrHash || '', width: r.width || 0, height: r.height || 0, hint: r.hint || '', port, reused: !!r.reused, url: LOGIN_URL, selectorCalibrated: false } }
      } catch (e) {
        return { body: { ok: false, error: scrubError(String(e?.message ?? e)).slice(0, 200), port } }
      }
    }),

    '/__ks/login/poll': route(async () => {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9345
      const channelUp = Boolean(await channelVersion(port).catch(() => null))
      if (!channelUp) {
        return { body: { ok: true, state: 'need_open', port, login: false, cookiePresent: false, verified: false, error: `专用 Edge 通道未启动（端口 ${port}）：请重新点「扫码登录」` } }
      }
      let st
      try {
        st = await loginState(settings)
      } catch (e) {
        return { body: { ok: true, state: 'need_open', port, login: false, cookiePresent: false, verified: false, error: scrubError(String(e?.message ?? e)).slice(0, 160) } }
      }
      const common = { login: !!st.login, cookiePresent: !!st.cookiePresent, verified: false, user: null, ...(st.reason ? { error: scrubError(String(st.reason)).slice(0, 160) } : {}) }
      if (st.login) {
        invalidateState()
        return { body: { ...common, ok: true, state: 'ok', port, message: '登录成功（cookie 探针；昵称等资料未验证）' } }
      }
      let targets
      try {
        const cdp = new Cdp({ port })
        targets = await cdp.pages()
      } catch (e) {
        return { body: { ...common, ok: true, state: 'need_open', port, error: scrubError(String(e?.message ?? e)).slice(0, 160) } }
      }
      const target = findLoginTarget(targets)
      if (!target) return { body: { ...common, ok: true, state: 'need_open', port, error: '登录页已不在（可能被关闭）；请重新点「扫码登录」或「打开登录页」' } }
      return { body: { ...common, ok: true, state: 'waiting', port, hint: '' } }
    }),

    '/__ks/login/open': route(async () => {
      const settings = await loadSettings(dataDir)
      const port = Number(settings.cdpPort) || 9345
      try {
        await ensureCdp(settings)
        const r = await openLoginPage({ port })
        if (!r || !r.ok) return { body: { ok: false, error: scrubError(String((r && r.error) || '打开快手登录页失败')).slice(0, 300), port } }
        return { body: { ok: true, opened: true, reused: !!r.reused, port, url: LOGIN_URL, note: r.reused ? '登录页已打开：请在专用 Edge 窗口里手动扫码/登录' : '已用专用 Edge profile 打开快手登录页；本插件不会读取密码，也不会替你点登录' } }
      } catch (e) {
        return { body: { ok: false, error: scrubError(String(e?.message ?? e)).slice(0, 200), port } }
      }
    }),

    '/__ks/login/check': route(async () => {
      const settings = await loadSettings(dataDir)
      const st = await loginState(settings, { launch: true })
      return { body: { ok: true, ...st } }
    }),

    '/__ks/publish': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      try {
        const r = await doPublish(settings, body || {})
        invalidateState()
        return { body: r }
      } catch (e) {
        invalidateState()
        if (e?.status === 409) return { status: 409, body: { ok: false, error: scrubError(String(e?.message ?? e)).slice(0, 600) } }
        if (e?.gate) return { status: 400, body: { ok: false, why: e.gate, error: scrubError(String(e?.message ?? e)).slice(0, 600) } }
        if (e?.unverified || e?.unconnected) return { status: 501, body: { ok: false, unverified: !!e.unverified, unconnected: !!e.unconnected, error: scrubError(String(e?.message ?? e)).slice(0, 600) } }
        return { status: 400, body: { ok: false, error: scrubError(String(e?.message ?? e)).slice(0, 600) } }
      }
    }),

    '/__ks/posts': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 40)
      const n = Math.max(1, Math.min(200, Number.isFinite(nRaw) ? Math.floor(nRaw) : 40))
      const posts = await readPosts(dataDir)
      return { body: { ok: true, total: posts.length, items: posts.slice(-n).reverse() } }
    }),

    '/__ks/posts/clear-dry': route(async () => {
      const removed = await clearDryPosts(dataDir)
      invalidateState()
      return { body: { ok: true, removed } }
    }),

    '/__ks/hot': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 20)
      const n = Math.max(1, Math.min(50, Number.isFinite(nRaw) ? Math.floor(nRaw) : 20))
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.hotRank({ page: 'home' })
      return { body: { ok: true, verified: true, items: r.items.slice(0, n), total: r.items.length } }
    }),

    '/__ks/search': route(async ({ url }) => {
      const q = String(url.searchParams.get('q') ?? '').trim()
      if (!q) return { status: 400, body: { error: 'q 必填' } }
      const nRaw = Number(url.searchParams.get('n') || 10)
      const n = Math.max(1, Math.min(30, Number.isFinite(nRaw) ? Math.floor(nRaw) : 10))
      const settings = await loadSettings(dataDir)
      const reader = getReader(settings)
      const r = await reader.search(q, { limit: n })
      return { body: { ok: true, ...r } }
    }),

    '/__ks/work': route(async ({ url }) => {
      const id = String(url.searchParams.get('id') ?? '').trim()
      if (!id) return { status: 400, body: { error: 'id 必填' } }
      const settings = await loadSettings(dataDir)
      const r = await getReader(settings).work(id)
      return { body: { ok: true, ...r } }
    }),

    '/__ks/comments': route(async ({ url }) => {
      const id = String(url.searchParams.get('id') ?? '').trim()
      if (!id) return { status: 400, body: { error: 'id 必填' } }
      const settings = await loadSettings(dataDir)
      const r = await getReader(settings).comments(id)
      return { body: { ok: true, ...r } }
    }),

    '/__ks/user': route(async ({ url }) => {
      const id = String(url.searchParams.get('id') ?? '').trim()
      if (!id) return { status: 400, body: { error: 'id 必填' } }
      const settings = await loadSettings(dataDir)
      const r = await getReader(settings).user(id, { limit: 10 })
      return { body: { ok: true, ...r } }
    }),

    '/__ks/history': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 120)
      const n = Math.max(1, Math.min(1000, Number.isFinite(nRaw) ? Math.floor(nRaw) : 120))
      const items = await readHistory(dataDir)
      return { body: { ok: true, total: items.length, items: items.slice(-n).reverse() } }
    }),

    '/__ks/memory': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 60)
      const n = Math.max(1, Math.min(500, Number.isFinite(nRaw) ? Math.floor(nRaw) : 60))
      const items = await readMemory(dataDir, { limit: n })
      return { body: { ok: true, items } }
    }),

    '/__ks/diary': route(async ({ url }) => {
      const date = String(url.searchParams.get('date') ?? '').trim()
      const r = await readDiary(dataDir, date)
      const dates = await listDiaryDates(dataDir)
      return { body: { ok: true, ...r, dates } }
    }),

    '/__ks/diary/archive': route(async ({ url }) => {
      const month = String(url.searchParams.get('month') ?? '').trim()
      const months = await listArchiveMonths(dataDir)
      if (month) {
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { status: 400, body: { error: 'month 格式应为 YYYY-MM' } }
        const r = await readArchive(dataDir, month)
        return { body: { ok: true, months, month, content: r.content, exists: r.exists } }
      }
      const latest = months[0] || ''
      const r = latest ? await readArchive(dataDir, latest) : { content: '', exists: false }
      return { body: { ok: true, months, month: latest, content: r.content, exists: Boolean(latest && r.exists) } }
    }),

    '/__ks/runlog': route(async ({ url }) => {
      const nRaw = Number(url.searchParams.get('n') || 20)
      const n = Math.max(1, Math.min(100, Number.isFinite(nRaw) ? Math.floor(nRaw) : 20))
      const entries = await readRunLog(dataDir, { limit: n })
      return { body: { ok: true, entries } }
    }),

    '/__ks/risk': route(async () => {
      const settings = await loadSettings(dataDir)
      const r = currentRisk(dataDir)
      return { body: { ok: true, cooling: Boolean(r.cooling), until: r.until || '', reason: r.reason || '', remainingMs: Number(r.remainingMs) || 0, cooldownMinutes: Number(settings.riskCooldownMinutes) || 30 } }
    }),

    '/__ks/risk/clear': route(async () => {
      clearRisk(dataDir, { by: 'manual' })
      invalidateState()
      return { body: { ok: true, risk: currentRisk(dataDir) } }
    }),

    '/__ks/patrol': route(async () => {
      if (!locks.tryAcquire('patrol')) return { status: 409, body: { error: '巡检正在进行中，稍后再试' } }
      try {
        const settings = await loadSettings(dataDir)
        if (settings.autoPaused) return { status: 400, body: { error: '总闸（autoPaused）开启中，巡检暂停' } }
        if (inQuietHours(settings.quietHours)) return { status: 400, body: { error: '静默时段中，巡检暂停' } }
        const reader = getReader(settings)
        let model = null
        if (settings.modelOn && (settings.smartPick || settings.valueNote || settings.smartDiary)) {
          try {
            model = resolveModel(settings, undefined, dataDir)
          } catch {
            model = null
          }
        }
        const r = await runPatrol({ reader, dataDir, settings, manual: true, model })
        invalidateState()
        return { body: { ok: true, message: r.lastResult, pool: r.pool, fresh: r.fresh, picked: r.picked, planned: r.planned, errors: r.errors } }
      } finally {
        locks.release('patrol')
      }
    }),

    '/__ks/wake': route(async ({ body, method }) => {
      if (method === 'GET' || method === 'HEAD') {
        const settings = await loadSettings(dataDir)
        const wst = await readWakeState(dataDir)
        const pend = await readPending(dataDir)
        const sessions = await listSessionBriefs(ctx)
        const out = { ok: true, state: wakeStateOf(settings, wst, pend.items.length), sessions }
        if (sessions === null) out.sessionsError = '读不到会话列表（sessionController 不可用或列出失败）'
        return { body: out }
      }
      const cur = await loadSettings(dataDir)
      const patch = {}
      for (const k of WAKE_PATCH_KEYS) if (body && typeof body === 'object' && k in body) patch[k] = body[k]
      const next = normalize(patch, cur)
      if (next.wakeOn === true) {
        if (!SESSION_ID_RE.test(next.wakeSessionId)) return { status: 400, body: { error: '开启唤醒前需要绑定合法的负责会话（session-... 格式）' } }
        const sessions = await listSessionBriefs(ctx)
        if (sessions !== null && !sessions.some((s) => s.sessionId === next.wakeSessionId)) return { status: 400, body: { error: '负责会话不存在：' + next.wakeSessionId } }
      }
      const saved = await saveSettings(dataDir, patch)
      invalidateState()
      const wst = await readWakeState(dataDir)
      const pend = await readPending(dataDir)
      return { body: { ok: true, state: wakeStateOf(saved, wst, pend.items.length) } }
    }),

    '/__ks/wake/test': route(async () => {
      const settings = await loadSettings(dataDir)
      const sid = String(settings.wakeSessionId || '').trim()
      if (!sid) return { status: 400, body: { error: '还没绑定负责会话（wakeSessionId）' } }
      if (!SESSION_ID_RE.test(sid)) return { status: 400, body: { error: '负责会话 id 不合法（需要 session-... 格式）' } }
      const sessions = await listSessionBriefs(ctx)
      if (sessions !== null && !sessions.some((s) => s.sessionId === sid)) return { status: 400, body: { error: '负责会话不存在：' + sid } }
      const sc = typeof ctx?.get === 'function' ? ctx.get('sessionController') : undefined
      if (!sc || typeof sc.prompt !== 'function') return { status: 409, body: { error: 'sessionController 不可用，无法发送测试唤醒' } }
      if (typeof sc.state === 'function') {
        try {
          const st = await sc.state({ sessionId: sid }, AbortSignal.timeout(8000))
          if (st && st.running === true) return { status: 409, body: { error: '负责会话正在运行，稍后再试' } }
        } catch {
          /* ignore */
        }
      }
      const requestId = 'kuaishou-tide-test-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
      await sc.prompt({ requestId, sessionId: sid, mode: 'queue', content: [{ type: 'text', text: '快手潮：唤醒通道测试（来自面板）' }] }, AbortSignal.timeout(20000))
      return { body: { ok: true, sent: true, sessionId: sid } }
    }),

    '/__ks/model/status': route(async () => {
      const settings = await loadSettings(dataDir)
      return { body: { ok: true, ...(await modelStatusOf(settings, dataDir)) } }
    }),

    '/__ks/model/routes': route(async () => {
      const settings = await loadSettings(dataDir)
      return { body: routeStatus(settings, { dataDir, profile: settings.modelProfile }) }
    }),

    '/__ks/model/test': route(async () => {
      const settings = await loadSettings(dataDir)
      const r = await testModel(settings, { dataDir, profile: settings.modelProfile })
      return { body: { ok: r.ok === true, ...(r.ok ? { reply: r.reply, provider: r.provider, model: r.model, routeSource: r.routeSource, ms: r.ms } : {}), ...(r.error ? { error: r.error } : {}), ms: r.ms } }
    }),

    '/__ks/interact': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      return { body: await doInteract(settings, body || {}, { defaultDry: true }) }
    }),

    '/__ks/guard': route(async ({ body }) => {
      const settings = await loadSettings(dataDir)
      const comments = Array.isArray(body?.comments) ? body.comments : []
      const r = runGuardSkeletonPatrol({ settings, comments })
      return { body: { ok: true, dry: true, status: 'unverified', note: '评论守护骨架：只判定不真写（真实回复未验证，会被拒绝）', results: r } }
    }),

    '/__ks/ledger': route(async () => ({ body: { ok: true, ledger: API_LEDGER } })),
  }

  const disposers = []
  for (const [path, handler] of Object.entries(routes)) {
    try {
      const d = server.register({ kind: 'exact', path, handler })
      if (typeof d === 'function') disposers.push(d)
    } catch (e) {
      console.warn(`[kuaishou-tide] 注册路由 ${path} 失败：${e?.message ?? e}`)
    }
  }
  return () => {
    for (const d of disposers) {
      try {
        d()
      } catch {
        /* ignore */
      }
    }
  }
}