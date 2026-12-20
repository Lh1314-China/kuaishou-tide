// lib/patrol.js
/**
 * 自动巡检（默认关）：
 *   热榜 → 本轮新条目 → 关键词筛选 → 规则（或模型）挑选 → 历史 / 记忆 / 日记 / 月报归档 / 运行日志
 *   · 手动巡检不计自动轮数；热榜失败仍写日记并如实记错
 *   · 自动赞/藏只记「拟赞/拟藏」：真实互动未验证，绝不联网写
 *   · 新热词入唤醒队列（type=hot），供负责会话唤醒
 * ============================================================================
 */
import { addHistory, readHistory } from './history.js'
import { appendMemory } from './memory.js'
import { dayKey, writeDiary, writeDigest } from './diary.js'
import { appendRunLog } from './runlog.js'
import { enqueue } from './inbox.js'
import { shouldAutoLike, shouldAutoFav, shouldReply } from './interact.js'
import { chat, extractJson } from './model.js'

function matchKeyword(text, keywords) {
  const kws = Array.isArray(keywords) ? keywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean) : []
  if (!kws.length) return ''
  const hay = String(text ?? '').toLowerCase()
  for (const k of kws) if (hay.includes(k)) return k
  return ''
}

function templateSay(picked) {
  if (!picked.length) return '今天热榜没有挑到合适的新条目。'
  return `今天挑了几条热榜：${picked.map((p) => `《${p.title}》`).join('、')}。`
}

export async function runPatrol({ reader, dataDir, settings = {}, manual = false, model = null, now = new Date() } = {}) {
  const errors = []
  const date = dayKey(now)
  let items = []
  try {
    const r = await reader.hotRank({ page: 'home' })
    items = Array.isArray(r.items) ? r.items : []
  } catch (e) {
    errors.push('热榜读取失败：' + String(e?.message ?? e).slice(0, 200))
  }

  const old = await readHistory(dataDir).catch(() => [])
  const seenIds = new Set(old.map((e) => String(e.id)))
  const poolEntries = items.map((it, i) => ({
    id: String(it.id || it.name),
    kind: 'hot',
    title: String(it.name || it.id),
    text: `热度 ${it.hotValue || '未提供'}`,
    rank: Number.isFinite(Number(it.rank)) ? Number(it.rank) : i,
    keyword: matchKeyword(it.name, settings.keywords),
    url: 'https://www.kuaishou.com/',
  }))
  const kws = Array.isArray(settings.keywords) ? settings.keywords.filter(Boolean) : []
  let candidates = poolEntries.filter((e) => (kws.length ? Boolean(e.keyword) : true))
  const fresh = candidates.filter((e) => !seenIds.has(`${e.id}|${date}`) && !seenIds.has(e.id))
  const pickN = Math.max(1, Math.min(10, Number(settings.pickPerRound) || 2))
  let picked = fresh.slice(0, pickN)
  let aiReason = ''

  if (settings.smartPick && settings.modelOn && model && picked.length > 1) {
    try {
      const list = picked.map((e, i) => `${i + 1}. ${e.title}`).join('\n')
      const out = await chat(model, {
        system: '你是内容筛选助手。只返回 JSON：{"pick":[序号]}。',
        user: `口味：${model.taste || ''}\n候选：\n${list}\n最多选 ${pickN} 条。`,
        maxTokens: 200,
        temperature: 0.2,
        timeoutMs: model.timeoutMs,
      })
      const j = extractJson(out.text)
      const idxs = Array.isArray(j.pick) ? j.pick.map((n) => Number(n) - 1).filter((n) => n >= 0 && n < picked.length) : []
      if (idxs.length) {
        picked = [...new Set(idxs)].slice(0, pickN).map((i) => picked[i])
        aiReason = '模型挑选'
      }
    } catch (e) {
      errors.push('模型挑选失败，已回退规则：' + String(e?.message ?? e).slice(0, 120))
    }
  }

  for (const e of poolEntries) {
    if (!picked.find((p) => p.id === e.id)) {
      const why = kws.length && !e.keyword ? 'keyword-miss' : seenIds.has(e.id) || seenIds.has(`${e.id}|${date}`) ? 'seen' : 'not-picked'
      e.skipReason = why
    }
  }
  const marked = picked.map((p) => ({ ...p, date, at: now.toISOString(), picked: true, seen: true, aiReason }))
  if (poolEntries.length) {
    await addHistory(
      dataDir,
      poolEntries.map((e) => ({ ...e, date, at: now.toISOString(), picked: Boolean(picked.find((p) => p.id === e.id)), seen: true })),
    ).catch((e) => errors.push('写历史失败：' + String(e?.message ?? e).slice(0, 120)))
  }

  // 自动赞/藏：只记拟操作（真实互动未验证）
  const planned = []
  const autoWritable = settings.dryRunDefault === false
  for (const p of autoWritable ? marked : []) {
    const l = shouldAutoLike(p, settings)
    const f = shouldAutoFav(p, settings)
    if (l.like) planned.push({ id: p.id, action: 'like', status: 'unverified', applied: false })
    if (f.fav) planned.push({ id: p.id, action: 'fav', status: 'unverified', applied: false })
  }

  if (settings.rememberTo !== 'none') {
    for (const p of marked) {
      await appendMemory(dataDir, { at: now.toISOString(), type: 'work', id: p.id, title: p.title, text: p.text || '热榜条目' }).catch(
        (e) => errors.push('写记忆失败：' + String(e?.message ?? e).slice(0, 120)),
      )
    }
  }

  let say = templateSay(marked)
  if (settings.smartDiary && settings.modelOn && model) {
    try {
      const out = await chat(model, {
        system: '用第一人称写一句不超过 80 字的日记收尾，不要编造没发生过的事。',
        user: `今天巡检挑中：${marked.map((p) => p.title).join('、') || '无'}；错误：${errors.join('；') || '无'}`,
        maxTokens: 160,
        temperature: 0.5,
        timeoutMs: model.timeoutMs,
      })
      if (out.text) say = out.text.replace(/\s+/g, ' ').slice(0, 160)
    } catch (e) {
      errors.push('模型日记失败，已回退模板：' + String(e?.message ?? e).slice(0, 120))
    }
  }

  const body = [
    `共取热榜 ${poolEntries.length} 条，新条目 ${fresh.length} 条，挑中 ${marked.length} 条。`,
    ...marked.map((p) => `- ${p.title}${p.text ? '（' + p.text + '）' : ''}`),
    planned.length ? `拟互动（未验证，未执行）：${planned.map((x) => `${x.action}:${x.id}`).join('、')}` : '',
    errors.length ? `错误：\n${errors.map((e) => '- ' + e).join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n')

  let diaryOk = true
  try {
    await writeDiary(dataDir, { date, body, say })
    await writeDigest(dataDir, { date, body: `${body}\n\n${say}` })
  } catch (e) {
    diaryOk = false
    errors.push('写日记失败：' + String(e?.message ?? e).slice(0, 120))
  }

  const ok = errors.length === 0
  const lastResult = ok
    ? `巡检完成：热榜 ${poolEntries.length} 条，新 ${fresh.length}，挑中 ${marked.length}`
    : `巡检完成但有错误：${errors[0]}`

  await appendRunLog(dataDir, {
    ts: now.toISOString(),
    type: 'patrol',
    manual: manual === true,
    ok,
    pool: poolEntries.length,
    fresh: fresh.length,
    picked: marked.length,
    planned: planned.length,
    diaryOk,
    errors,
    lastResult,
  }).catch(() => {})

  if (marked.length) {
    await enqueue(
      dataDir,
      marked.map((p) => ({ type: 'hot', id: `hot:${p.id}:${date}`, title: p.title, text: p.text || '' })),
    ).catch(() => {})
  }

  return { ok, lastResult, pool: poolEntries.length, fresh: fresh.length, picked: marked.map((p) => ({ id: p.id, title: p.title })), planned, errors }
}

/** 评论守护骨架：只判定不真写；真实回复永远不执行（未验证） */
export function runGuardSkeleton({ settings = {}, comments = [] } = {}) {
  return comments.map((c) => {
    const d = shouldReply(c, settings)
    return { id: String(c.id ?? ''), reply: false, wouldReply: d.reply === true, why: d.why, status: 'unverified' }
  })
}