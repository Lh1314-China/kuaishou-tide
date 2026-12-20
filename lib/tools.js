// lib/tools.js
/**
 * 工具注册契约层：
 *   · toToolParameters()：把属性简写表编译成标准 JSON Schema
 *     { type:'object', properties:{...}, required?:[], additionalProperties:false }
 *     —— 属性节点不携带布尔 required；title 等保留字字段不透传
 *   · losslessJson()：递归去掉 undefined 键，数组里的 undefined → null，
 *     NaN / Infinity → null，保证输出可 JSON 往返。
 * ============================================================================
 */

export function toToolParameters(shorthand = {}) {
  const src = shorthand && typeof shorthand === 'object' ? shorthand : {}
  const properties = {}
  const required = []
  for (const [name, raw] of Object.entries(src)) {
    const spec = raw && typeof raw === 'object' ? raw : { type: 'string' }
    const prop = {}
    if (typeof spec.type === 'string') prop.type = spec.type
    if (typeof spec.description === 'string') prop.description = spec.description
    if (Array.isArray(spec.enum)) prop.enum = [...spec.enum]
    if (Array.isArray(spec.items)) prop.items = { type: 'string' }
    else if (spec.items && typeof spec.items === 'object') prop.items = { ...spec.items }
    else if (spec.type === 'array') prop.items = { type: 'string' }
    if (spec.default !== undefined) prop.default = spec.default
    properties[name] = prop
    if (spec.required === true) required.push(name)
  }
  const schema = {
    type: 'object',
    properties,
    additionalProperties: false,
  }
  if (required.length) schema.required = required
  return schema
}

/** 递归规整为 lossless JSON 值 */
export function lossless(value, depth = 0) {
  if (value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (value === null || typeof value !== 'object') return value
  if (depth > 12) return null
  if (typeof value.toJSON === 'function') return lossless(value.toJSON(), depth + 1)
  if (Array.isArray(value)) return value.map((v) => lossless(v, depth + 1))
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue
    out[k] = lossless(v, depth + 1)
  }
  return out
}

export const losslessJson = lossless

export function isLossless(value) {
  try {
    const normalized = lossless(value)
    const round = JSON.parse(JSON.stringify(normalized))
    return JSON.stringify(round) === JSON.stringify(normalized)
  } catch {
    return false
  }
}