/**
 * Trae CN **agent-v3 对话协议**（`POST /api/agent/v3/create_agent_task`）。
 *
 * 为什么需要它：Trae CN 的旧对话端点 `llm_utils_chat` 对 2026-12 之后的账号
 * 返回 `403 {"code":4011,"message":"access_rejected [U002]"}`（实测），而
 * Trae 官方客户端 / SOLO 实际走的是 agent-v3 协议：
 *
 *   1. 请求体是 JSON，经协商的 AES-256-GCM 加密（密钥、salt、nonce、AAD 见下），
 *      base64 后作为 HTTP body；对应头 `X-Request-Pin` / `X-Requested-At` /
 *      `X-Requested-At-Ms`。
 *   2. 响应是自定义 SSE：`output`（response / reasoning_content）、`tool_call`
 *      （增量 arguments）、`token_usage`、`turn_completion` / `done`、`error`。
 *   3. 工具调用走 `mcp_tool_list` + `mcp_tool_name` + `available_tool_list`，
 *      由本插件把 OpenAI 形态的 `tools` 仓成 Trae 的 `client_*` 工具。
 *
 * 协议事实来自参考实现 `dsh-connect-trae`（MIT）的 `lib/index.js`；
 * 本文件只做「纯函数 + 可注入 fetch」的独立移植，不依赖任何全局状态，
 * 方便离线单测（加密、扁平化、工具映射、SSE 翻译都是纯函数）。
 *
 * 本文件不做任何网络请求之外的副作用；不读取本机文件（身份由调用方传入）。
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'

// ───────────────────────── 常量 ─────────────────────────

/** agent-v3 任务创建端点（CN）。 */
export const TRAE_AGENT_V3_PATH = '/api/agent/v3/create_agent_task'
/** agent-v3 / 资源上传的源站（CN）。 */
export const TRAE_AGENT_V3_ORIGIN = 'https://api5-normal.mchost.guru'
/** 请求体加密的协商密钥（可被环境变量覆盖；非机密——客户端内置）。 */
export const TRAE_AGENT_V3_BASE_KEY_HEX =
  '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955'
/** 身份缺少版本号时的兜底版本（参考实现同值）。 */
export const TRAE_AGENT_V3_FALLBACK_VERSION = '3.4.38'
/** `available_tool_list` 最少槽位数。 */
export const TRAE_AGENT_V3_AVAILABLE_TOOL_SLOTS = 16
/** 工具调用无名字时的占位槽位前缀。 */
const TOOL_SLOT_PREFIX = '__trae_client_tool_slot_'
/** 历史图片占位文本（本轮未重新附上的图片）。 */
export const TRAE_HISTORICAL_IMAGE_PLACEHOLDER =
  '[历史图片（早前轮次已发过，本轮未重新附上）]'
/** Trae 客户端拼进上下文的终端说明（固定文本）。 */
const AVAILABLE_TERMINAL_TEXT =
  '<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>'

const SYSTEM_ROLES = new Set(['system', 'developer'])
const TEXT_PART_TYPES = new Set(['text', 'input_text', 'output_text'])
const IMAGE_PART_TYPES = new Set(['image_url', 'image', 'input_image'])

/** 各 edition 的版本码（请求头 `x-app-version-code` 等）。 */
const VERSION_CODE_BY_EDITION: Record<string, string> = {
  cn: '20261124',
  solo: '20261124',
  sg: '20260716',
  'solo-sg': '20260716',
}

const TRAE_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'

// ───────────────────────── 基础工具 ─────────────────────────

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part
        const record = asRecord(part)
        return record === undefined ? '' : asString(record.text)
      })
      .join('')
  }
  return ''
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

// ───────────────────────── 请求体加密 ─────────────────────────

/** 可注入的随机源（单测用）。 */
export interface TraeAgentV3EncryptRandom {
  salt: Buffer
  nonce: Buffer
}

/**
 * 加密 agent-v3 请求体。
 *
 * 密钥 = 协商密钥 XOR salt（前 8 字节）；AAD = `requestedAt` 的 ASCII；
 * 输出 `base64(nonce(12) || ciphertext || tag(16))`。
 */
export function encryptTraeAgentV3Body(
  plaintext: string,
  baseKeyHex: string = TRAE_AGENT_V3_BASE_KEY_HEX,
  random: TraeAgentV3EncryptRandom = { salt: randomBytes(8), nonce: randomBytes(12) },
  nowMs: number = Date.now(),
): { body: string; pin: string; requestedAt: string } {
  const key = Buffer.from(baseKeyHex, 'hex')
  for (let i = 0; i < 8; i++) key[i] ^= random.salt[i]!
  const nonce = random.nonce
  const requestedAt = String(Math.floor(nowMs / 1000))
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(requestedAt, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return {
    body: Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64'),
    pin: random.salt.toString('hex'),
    requestedAt,
  }
}

/** 解包加密体（仅单测 / 排障用：验证加解密对称）。 */
export function decryptTraeAgentV3Body(
  body: string,
  pin: string,
  requestedAt: string,
  baseKeyHex: string = TRAE_AGENT_V3_BASE_KEY_HEX,
): string {
  const raw = Buffer.from(body, 'base64')
  const nonce = raw.subarray(0, 12)
  const ciphertext = raw.subarray(12, raw.length - 16)
  const tag = raw.subarray(raw.length - 16)
  const key = Buffer.from(baseKeyHex, 'hex')
  const salt = Buffer.from(pin, 'hex')
  for (let i = 0; i < 8; i++) key[i] ^= salt[i]!
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(Buffer.from(requestedAt, 'utf8'))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

// ───────────────────────── 请求头 ─────────────────────────

/** 与 `trae-local-auth.ts` 的 `TraeInstallIdentity` 结构兼容的最小形状。 */
export interface TraeAgentV3Identity {
  machineId: string
  deviceId: string
  appVersion?: string
  buildVersion?: string
  deviceBrand?: string
  deviceCpu?: string
  deviceName?: string
  deviceModel?: string
  osVersion?: string
  platform?: string
  edition?: string
}

export interface TraeAgentV3Credential {
  accessToken: string
  userId: string
}

function versionCodeOf(identity: TraeAgentV3Identity, edition: string): string {
  const build = identity.buildVersion?.trim() ?? ''
  if (/^\d+$/.test(build)) return build
  return VERSION_CODE_BY_EDITION[edition] ?? VERSION_CODE_BY_EDITION['cn']!
}

function deviceCpuOf(identity: TraeAgentV3Identity): string {
  const raw = identity.deviceCpu?.trim() ?? ''
  return raw !== '' ? raw : 'Intel'
}

function deviceBrandOf(identity: TraeAgentV3Identity): string {
  const raw = identity.deviceBrand?.trim() ?? ''
  return raw !== '' ? raw : 'All Series'
}

function osVersionOf(identity: TraeAgentV3Identity): string {
  const raw = identity.osVersion?.trim() ?? ''
  if (raw !== '') return raw
  const platform = identity.platform ?? process.platform
  return platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows 11 Pro' : 'Linux'
}

/**
 * 构造 agent-v3 请求头（`X-Request-Pin` / `X-Requested-At` 来自加密结果）。
 */
export function buildTraeAgentV3Headers(
  credential: TraeAgentV3Credential,
  identity: TraeAgentV3Identity,
  pin: string,
  requestedAt: string,
  nowMs: number = Date.now(),
): Record<string, string> {
  const requestId = randomUUID()
  const traceId = requestId.replaceAll('-', '').slice(0, 32)
  const edition = identity.edition ?? 'cn'
  const version = identity.appVersion?.trim() || TRAE_AGENT_V3_FALLBACK_VERSION
  const platform = identity.platform ?? process.platform
  const headers: Record<string, string> = {
    Authorization: `Cloud-IDE-JWT ${credential.accessToken}`,
    'X-Ide-Token': credential.accessToken,
    'X-Cloudide-Token': credential.accessToken,
    'x-uid': credential.userId,
    'x-app-id': TRAE_APP_ID,
    'x-machine-id': identity.machineId,
    'x-device-id': identity.deviceId,
    'x-device-type': platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : platform,
    'x-device-brand': encodeURIComponent(deviceBrandOf(identity)),
    'x-device-cpu': deviceCpuOf(identity),
    'x-os-version': encodeURIComponent(osVersionOf(identity)),
    'x-app-version': version,
    'x-ide-version': version,
    'App-Version': version,
    'x-app-version-code': versionCodeOf(identity, edition),
    'x-ide-version-code': versionCodeOf(identity, edition),
    'x-ide-version-type': 'stable',
    'x-plugin-channel': 'stable_cn',
    'Package-Type': 'stable_cn',
    'X-User-Region': 'CN',
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'X-Lgw-Req-Sdk-Type': '3',
    'x-custom-trace-id': traceId,
    'x-flow-traceparent': `04-${traceId}-${traceId.slice(0, 16)}-01`,
    Traceparent: `00-${traceId}-${traceId.slice(0, 16)}-01`,
    'request-traffic-type': 'prod',
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'User-Agent': 'TraeClient/TTNet',
    'x-request-id': requestId,
    'x-trae-request-id': requestId,
    'X-Request-Pin': pin,
    'X-Requested-At': requestedAt,
    'X-Requested-At-Ms': String(nowMs),
  }
  return headers
}

/** 模型目录 / 资源上传等普通接口用的基础头（不含 agent-v3 专属字段）。 */
export function buildTraeBaseHeaders(
  credential: TraeAgentV3Credential & { machineId?: string; deviceId?: string },
  identity: TraeAgentV3Identity,
  edition: string = identity.edition ?? 'cn',
): Record<string, string> {
  const version = identity.appVersion?.trim() || TRAE_AGENT_V3_FALLBACK_VERSION
  const platform = identity.platform ?? process.platform
  return {
    Authorization: `Cloud-IDE-JWT ${credential.accessToken}`,
    'X-Ide-Token': credential.accessToken,
    'X-Cloudide-Token': credential.accessToken,
    'x-plugin-channel': 'icube-ai',
    'User-Agent': `Trae/${identity.appVersion?.trim() || identity.buildVersion?.trim() || 'unknown'}`,
    'x-app-id': TRAE_APP_ID,
    'x-uid': credential.userId,
    'x-machine-id': identity.machineId,
    'x-device-id': identity.deviceId,
    'x-device-type': platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : platform,
    'x-device-brand': encodeURIComponent(deviceBrandOf(identity)),
    'x-device-cpu': deviceCpuOf(identity),
    'x-os-version': encodeURIComponent(osVersionOf(identity)),
    'x-app-version': version,
    'x-ide-version': version,
    'x-app-version-code': versionCodeOf(identity, edition),
    'x-ide-version-code': versionCodeOf(identity, edition),
    'x-ide-version-type': 'stable',
    'request-traffic-type': 'prod',
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
}

// ───────────────────────── 消息扁平化 ─────────────────────────

interface FlattenContext {
  currentImageIndex: number
}

function contentPartsOf(content: unknown): unknown[] {
  if (content === null || content === undefined) return []
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (Array.isArray(content)) return content
  return [content]
}

function textOfPart(part: unknown): string {
  if (typeof part === 'string') return part
  const record = asRecord(part)
  if (record === undefined) return ''
  const type = asString(record.type)
  if (TEXT_PART_TYPES.has(type)) return String(record.text ?? record.content ?? '')
  if (type === '' && 'text' in record) return asString(record.text)
  return ''
}

function imageUrlOfPart(part: unknown): string | undefined {
  const record = asRecord(part)
  if (record === undefined) return undefined
  const imageUrl = record.image_url
  if (typeof imageUrl === 'string' && imageUrl !== '') return imageUrl
  const imageUrlObject = asRecord(imageUrl)
  if (imageUrlObject !== undefined) {
    const url = asString(imageUrlObject.url)
    if (url !== '') return url
  }
  const type = asString(record.type)
  if (IMAGE_PART_TYPES.has(type) || 'image_url' in record) {
    for (const key of ['url', 'image', 'data']) {
      const value = record[key]
      if (typeof value === 'string' && value !== '') return value
      const nested = asRecord(value)
      if (nested !== undefined) {
        const url = asString(nested.url)
        if (url !== '') return url
      }
    }
  }
  return undefined
}

function renderContent(content: unknown, current: boolean, context: FlattenContext): string {
  const pieces: string[] = []
  for (const part of contentPartsOf(content)) {
    if (imageUrlOfPart(part) !== undefined) {
      if (current) {
        context.currentImageIndex += 1
        pieces.push(`[Image #${context.currentImageIndex}]`)
      } else {
        pieces.push(TRAE_HISTORICAL_IMAGE_PLACEHOLDER)
      }
      continue
    }
    const text = textOfPart(part)
    if (text !== '') pieces.push(text)
  }
  return pieces.join('\n').trim()
}

function toolCallArgumentsText(args: unknown): string {
  if (args === null || args === undefined) return ''
  if (typeof args === 'string') return args
  try {
    return JSON.stringify(args)
  } catch {
    return ''
  }
}

function flattenMessages(messages: unknown[], context: FlattenContext): { prompt: string; systemPrompt: string } {
  // 末尾连续的 user 消息属于「当前这一轮」——其中的图片标成 [Image #n]。
  let turnStart = messages.length
  while (turnStart > 0 && asRecord(messages[turnStart - 1])?.role === 'user') turnStart -= 1

  const systemTexts: string[] = []
  const blocks: string[] = []
  const callNames = new Map<string, string>()
  for (const raw of messages) {
    const message = asRecord(raw)
    if (message === undefined) continue
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const record = asRecord(call)
        if (record === undefined) continue
        const id = asString(record.id ?? record.call_id)
        const fn = asRecord(record.function)
        if (id !== '' && fn !== undefined) callNames.set(id, asString(fn.name))
      }
    }
  }
  messages.forEach((raw, index) => {
    const message = asRecord(raw)
    if (message === undefined) return
    const role = asString(message.role)
    if (SYSTEM_ROLES.has(role)) {
      const text = renderContent(message.content, false, context)
      if (text !== '') systemTexts.push(text)
      return
    }
    if (role === 'user') {
      blocks.push(`User: ${renderContent(message.content, index >= turnStart, context)}`)
      return
    }
    if (role === 'assistant') {
      let text = 'Assistant: ' + renderContent(message.content, false, context)
      const calls: unknown[] = []
      if (Array.isArray(message.tool_calls)) calls.push(...message.tool_calls)
      if (message.function_call !== undefined && message.function_call !== null) {
        calls.push({ id: message.tool_call_id, function: message.function_call })
      }
      for (const call of calls) {
        const record = asRecord(call)
        if (record === undefined) continue
        const fn = asRecord(record.function)
        const name = asString(fn?.name ?? record.name) || 'tool'
        const id = asString(record.id ?? record.call_id)
        const args = toolCallArgumentsText(fn?.arguments ?? record.arguments)
        text += `\n[Assistant called tool ${name} (call_id=${id}) with arguments: ${args}]`
      }
      blocks.push(text)
      return
    }
    if (role === 'tool' || role === 'function') {
      const id = asString(message.tool_call_id ?? message.call_id)
      const name = asString(message.name) || callNames.get(id) || ''
      const text = renderContent(message.content, false, context)
      blocks.push(`Tool result (call_id=${id}${name === '' ? '' : `, name=${name}`}):\n${text}`)
      return
    }
    blocks.push(`${role || 'user'}: ${renderContent(message.content, false, context)}`)
  })
  if (blocks.length === 0) throw new Error('messages must contain a non-system message')
  return { prompt: blocks.join('\n\n'), systemPrompt: systemTexts.join('\n\n') }
}

function flattenMessagesForAgentV3(
  messages: unknown[],
): { prompt: string; systemPrompt: string } {
  const context: FlattenContext = { currentImageIndex: 0 }
  const systemTexts: string[] = []
  const turns: Record<string, unknown>[] = []
  for (const raw of messages) {
    const message = asRecord(raw)
    if (message === undefined) continue
    const role = asString(message.role)
    if (SYSTEM_ROLES.has(role)) {
      const text = renderContent(message.content, false, context)
      if (text !== '') systemTexts.push(text)
    } else {
      turns.push(message)
    }
  }
  if (turns.length === 0) throw new Error('messages must contain a non-system message')
  if (asString(turns[turns.length - 1]!.role) === 'user') {
    return flattenMessages(messages, context)
  }
  // 末尾是 assistant/tool：上游的「当前轮」要求以 user 结尾，否则变成
  // 「继续处理历史」的 transcript 形式（工具结果续写场景）。
  const formatted: string[] = []
  for (const message of turns) {
    const role = asString(message.role)
    const text = renderContent(message.content, false, context)
    if (role === 'assistant') {
      const parts: string[] = []
      if (text !== '') parts.push('Assistant: ' + text)
      const calls: unknown[] = []
      if (Array.isArray(message.tool_calls)) calls.push(...message.tool_calls)
      if (message.function_call !== undefined && message.function_call !== null) {
        calls.push({ id: message.tool_call_id, function: message.function_call })
      }
      for (const call of calls) {
        const record = asRecord(call)
        if (record === undefined) continue
        const fn = asRecord(record.function)
        const name = asString(fn?.name ?? record.name) || 'tool'
        const id = asString(record.id ?? record.call_id)
        const args = toolCallArgumentsText(fn?.arguments ?? record.arguments)
        parts.push(`Assistant [tool_call ${name}(${id})]: ${args}`)
      }
      formatted.push(parts.length > 0 ? parts.join('\n\n') : 'Assistant:')
      continue
    }
    if (role === 'tool' || role === 'function') {
      const id = asString(message.tool_call_id ?? message.call_id)
      formatted.push(`Tool(${id}): ${text}`)
      continue
    }
    if (role === 'user') {
      formatted.push('User: ' + text)
      continue
    }
    formatted.push(`${role || 'user'}: ${text}`)
  }
  return {
    prompt:
      '## Conversation Transcript\n\n' +
      formatted.filter((part) => part.length > 0).join('\n\n') +
      '\n\nContinue directly from the latest tool outputs above. Do NOT re-read files already shown in the transcript unless they changed.',
    systemPrompt: systemTexts.join('\n\n'),
  }
}

// ───────────────────────── 工具映射 ─────────────────────────

export interface TraeClientToolSpec {
  name: string
  label: string
  full_label: string
  description: string
  input_schema: string
}

export interface TraeToolInfo {
  servers: Array<{
    server_name: string
    server_label: string
    defer_loading: boolean
    defer_loading_server_name: string
    tools: TraeClientToolSpec[]
  }>
  names: Record<string, string[]>
  allowed: Set<string>
  available: string[]
}

function isSchemaLike(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.type === 'string') return true
  return ['properties', 'items', 'enum', 'oneOf', 'anyOf', 'allOf'].some((key) =>
    Object.hasOwn(record, key),
  )
}

/** 是否 DSH 的「参数表」简写 `{ field: schema }` 而不是 JSON Schema。 */
function looksLikePropertyMap(source: Record<string, unknown>): boolean {
  const names = Object.keys(source)
  if (names.length === 0) return true
  for (const name of names) if (name === 'properties' || name === 'parameters') return false
  return names.every((name) => isSchemaLike(source[name]))
}

function compileDslLeaf(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  if (record.type !== 'json') return value
  const { type: _dropped, ...rest } = record
  return rest
}

function normalizeSchemaNode(value: unknown, allowWrap: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeSchemaNode(item, false))
  if (typeof value !== 'object' || value === null) return value
  const source = value as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(source)) {
    if (key === 'required' && typeof entry === 'boolean') continue
    result[key] = normalizeSchemaNode(entry, key === 'parameters')
  }
  const properties = source.properties
  if (typeof properties === 'object' && properties !== null && !Array.isArray(properties)) {
    const promoted: string[] = []
    if (Array.isArray(source.required)) {
      for (const name of source.required) {
        if (typeof name === 'string' && !promoted.includes(name)) promoted.push(name)
      }
    }
    for (const [name, property] of Object.entries(properties as Record<string, unknown>)) {
      if (
        typeof property === 'object' &&
        property !== null &&
        (property as Record<string, unknown>).required === true &&
        !promoted.includes(name)
      ) {
        promoted.push(name)
      }
    }
    if (promoted.length > 0) result.required = promoted
  } else if (allowWrap && looksLikePropertyMap(source)) {
    const declared: Record<string, unknown> = {}
    const promoted: string[] = []
    for (const [name, entry] of Object.entries(result)) {
      declared[name] = compileDslLeaf(entry)
      if ((source[name] as Record<string, unknown> | undefined)?.required === true) promoted.push(name)
    }
    return {
      type: 'object',
      properties: declared,
      ...(promoted.length > 0 ? { required: promoted } : {}),
    }
  }
  return JSON.stringify(result) === JSON.stringify(value) ? value : result
}

/** 把一份 OpenAI 工具定义里的 parameters 归一成 Trae 能接受的对象型 JSON Schema。 */
export function normalizeTraeToolSchema(value: unknown): unknown {
  return normalizeSchemaNode(value, true)
}

/** 从 OpenAI 风格的 payload 提取工具清单（client 服务器 + 允许列表）。 */
export function toolSpecsOf(payload: Record<string, unknown>): TraeToolInfo {
  const empty: TraeToolInfo = { servers: [], names: {}, allowed: new Set(), available: [] }
  const rawTools = payload.tools
  if (!Array.isArray(rawTools) || rawTools.length === 0) return empty

  let choiceName = ''
  const toolChoice = payload.tool_choice
  if (typeof toolChoice === 'string') {
    const lowered = toolChoice.trim().toLowerCase()
    if (lowered === 'none') return empty
    if (!['', 'auto', 'required', 'any'].includes(lowered)) choiceName = toolChoice.trim()
  } else {
    const choice = asRecord(toolChoice)
    if (choice !== undefined) {
      const fn = asRecord(choice.function) ?? choice
      const name = asString(fn.name).trim()
      if (name !== '') choiceName = name
    }
  }

  const specs: TraeClientToolSpec[] = []
  const names: string[] = []
  for (const raw of rawTools) {
    const tool = asRecord(raw)
    if (tool === undefined) continue
    const fn = asRecord(tool.function) ?? tool
    const name = asString(fn.name).trim()
    if (name === '' || names.includes(name)) continue
    if (choiceName !== '' && name !== choiceName) continue
    let parameters: unknown = { type: 'object', properties: {} }
    const rawParameters = fn.parameters
    if (typeof rawParameters === 'string') {
      try {
        parameters = normalizeTraeToolSchema(JSON.parse(rawParameters))
      } catch {
        parameters = { type: 'object', properties: {} }
      }
    } else if (asRecord(rawParameters) !== undefined) {
      parameters = normalizeTraeToolSchema(rawParameters)
    }
    names.push(name)
    specs.push({
      name,
      label: name,
      full_label: 'client_' + name,
      description: asString(fn.description),
      input_schema: JSON.stringify(parameters),
    })
  }
  if (specs.length === 0) return empty
  const servers = [
    {
      server_name: 'client',
      server_label: 'client',
      defer_loading: false,
      defer_loading_server_name: 'client',
      tools: specs,
    },
  ]
  return {
    servers,
    names: { client: names },
    allowed: new Set(names),
    available: names.map((name) => 'client_' + name),
  }
}

/** 补齐到至少 16 个槽位；缺位用占位名。 */
export function availableToolListForUpstream(available: readonly string[]): string[] {
  const unique: string[] = []
  for (const name of available) {
    if (name !== '' && !unique.includes(name)) unique.push(name)
  }
  const slots = Math.max(TRAE_AGENT_V3_AVAILABLE_TOOL_SLOTS, unique.length)
  const out = [...unique]
  for (let i = out.length; i < slots; i++) out.push(`${TOOL_SLOT_PREFIX}${i}`)
  return out
}

// ───────────────────────── 任务请求体 ─────────────────────────

/** ISO 日期（旧）：仅用于测试 / 调试。 */
function dateInShanghai(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)
}

function weekdayInShanghai(now: Date): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', weekday: 'long' }).format(now)
}

/** 构造 `render_context.variables`（Trae 渲染上下文变量表）。 */
export function renderTraeAgentV3Variables(
  userId: string,
  deviceId: string,
  modelKey: string,
  prompt: string,
  systemPrompt: string,
  identity: TraeAgentV3Identity,
  now: Date = new Date(),
): Record<string, unknown> {
  const date = dateInShanghai(now)
  const weekday = weekdayInShanghai(now)
  const platform = identity.platform ?? process.platform
  const systemType = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : 'Linux'
  const shell = platform === 'win32' ? 'powershell7+' : platform === 'darwin' ? 'zsh' : 'bash'
  return {
    agent_name: 'Agent',
    agent_type: 'solo_agent',
    is_solo_mode: true,
    is_in_chat_mode: false,
    is_in_plan_v2: true,
    finish_tool_name: 'finish',
    response_can_be_text: true,
    native_function_call: true,
    is_auto_mode: false,
    powered_by: modelKey,
    date,
    current_time: date.replace(/-/g, '') + ' 00:00:00, ' + weekday,
    user_timezone: 'Asia/Shanghai',
    workspace_folder: '',
    workspace_folders: '',
    workspace_rule: '',
    global_rule: '',
    left_turns: null,
    enable_multi_agent_reader: false,
    sub_agents: null,
    parent_agent_instruction: null,
    user_auto_run_prompt: null,
    custom_agent_prompt: systemPrompt !== '' ? systemPrompt : null,
    system_type: systemType,
    locale: 'zh-cn',
    language_settings: 'zh-cn',
    environment_context: '',
    os_version: osVersionOf(identity),
    available_commands: null,
    actived_environments: '',
    supported_environments: '',
    init_env_enabled: 'true',
    has_terminal_info: true,
    max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals: AVAILABLE_TERMINAL_TEXT,
    terminal_shell_type: shell,
    memory_info: null,
    project_chat_memory_folder: '',
    chat_memory_folder: '',
    project_id_for_chat_memory: '',
    enable_chat_memory_with_history: false,
    enable_todo_list: true,
    empty_todo_list: true,
    current_filename: '',
    brand: 'Trae',
    hash_workspace: false,
    hash_code: 0,
    hash_file: 0,
    hash_folder: 0,
    is_command: false,
    identifier: '',
    is_inline_chat: false,
    badge_clickable: true,
    workspace_path: '',
    file_path: null,
    is_workspace_folder_changed: false,
    is_worktree: false,
    home_dir: '',
    unique_user_id: deviceId || userId,
    workspace_id: '',
    user_data_dir: '',
    skills_dir: null,
    vm_session_base_dir: null,
    work_dir: null,
    upload_dir: null,
    design_libraries_dir: null,
    enable_terminal_tool: null,
    enable_plan_mode: null,
    language: '',
    raw_input: prompt,
    input: prompt,
    user_input: prompt,
    doc_type: '',
    sandbox_mode_enabled: 'true',
    sandbox_filesystem_config: '',
    sandbox_network_config: null,
    ralph_loop_context: null,
    is_scheduled_task: null,
  }
}

/** 由首条 user 消息确定性派生会话 id（同一对话多轮复用）。 */
export function deriveTraeConversationId(messages: unknown[], scope: string): string {
  let basis = ''
  for (const raw of messages) {
    const message = asRecord(raw)
    if (message === undefined || message.role !== 'user') continue
    const content = message.content
    if (typeof content === 'string') {
      basis = content.trim()
    } else if (Array.isArray(content)) {
      const pieces: string[] = []
      for (const part of content) {
        if (typeof part === 'string') pieces.push(part)
        else {
          const text = textOfPart(part)
          if (text !== '') pieces.push(text)
          else {
            const url = imageUrlOfPart(part)
            if (url !== undefined) {
              pieces.push('[image:' + createHash('sha256').update(url).digest('hex').slice(0, 16) + ']')
            }
          }
        }
      }
      basis = pieces.join('\n').trim()
    } else {
      const record = asRecord(content)
      basis = record === undefined ? '' : textOfPart(record) || asString(record.content)
    }
    break
  }
  if (basis === '') basis = JSON.stringify(messages.slice(0, 1))
  const digest = createHash('sha256').update(`agent-v3-first|${scope}|${basis}`).digest()
  const raw = Buffer.from(digest.subarray(0, 16))
  raw[6] = (raw[6]! & 0x0f) | 0x40
  raw[8] = (raw[8]! & 0x3f) | 0x80
  const hex = raw.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * 构造 agent-v3 任务请求体（明文 JSON 对象）。
 *
 * `imageIds` 是本轮图片经资源上传后得到的 id（首版可为空）。
 */
export function buildTraeAgentV3TaskBody(
  payload: Record<string, unknown>,
  modelKey: string,
  credential: TraeAgentV3Credential,
  identity: TraeAgentV3Identity,
  toolInfo: TraeToolInfo = toolSpecsOf(payload),
  imageIds: readonly string[] = [],
): Record<string, unknown> {
  const messages = payload.messages
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('messages must be a non-empty array')
  }
  const { prompt, systemPrompt } = flattenMessagesForAgentV3(messages)
  const userId = String(credential.userId ?? '')
  const deviceId = String(identity.deviceId ?? '')
  if (userId === '') throw new Error('Trae credential has no userId')
  if (deviceId === '') throw new Error('Trae identity has no deviceId')
  const query = JSON.stringify([
    { type: 'text', data: { content: prompt } },
    ...imageIds.map((id) => ({ type: 'image', data: { image_id: id } })),
  ])
  const variables = renderTraeAgentV3Variables(userId, deviceId, modelKey, prompt, systemPrompt, identity)
  const rawRules =
    systemPrompt === ''
      ? []
      : [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: systemPrompt, rule_type: 'always_apply' }]
  const body: Record<string, unknown> = {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: '',
    conversation_id: deriveTraeConversationId(messages, userId),
    session_id: randomBytes(12).toString('hex'),
    user_id: userId,
    device_id: deviceId,
    ide_version: identity.appVersion?.trim() || TRAE_AGENT_V3_FALLBACK_VERSION,
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent',
    function: 'solo_agent',
    config_name: modelKey,
    model_name: modelKey,
    config_source: 1,
    agent_version: 'v3',
    mode_type: 2,
    is_solo_mode: true,
    session_type: 'side_chat',
    permission_profile_id: 'auto_approval',
    extra: { auth_token: credential.accessToken, user_scope: 'marscode' },
    query,
    user_input: {
      id: randomBytes(12).toString('hex'),
      messages: [
        { type: 'text', text_content: prompt },
        ...imageIds.map((id) => ({ type: 'image', image_id: id })),
      ],
      query,
    },
    history_id_list: [],
    missing_history: null,
    available_tool_list: availableToolListForUpstream(toolInfo.available),
    mcp_tool_list: toolInfo.servers,
    mcp_tool_name: toolInfo.names,
    render_context: { variables: JSON.stringify(variables), references: {} },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: true,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: rawRules,
  }
  if (typeof payload.reasoning_effort === 'string' && payload.reasoning_effort !== '') {
    body.reasoning_effort_level = payload.reasoning_effort
  }
  return body
}

// ───────────────────────── SSE 翻译 ─────────────────────────

export type TraeV3EventKind =
  | 'authentication'
  | 'soft_rate'
  | 'hard_credit'
  | 'client'
  | 'not_found'
  | 'server'

/** 请求体 / 流处理返回的错误种类（已映射到本插件的 `ErrorKind`）。 */
export type TraeAgentV3ErrorKind = 'auth' | 'rate_limit' | 'quota' | 'bad_request' | 'not_found' | 'server' | 'network'

/**
 * 流内翻译时把 agent-v3 的已分类错误写成旧流协议认识的数字码：
 * - `auth` → `-2`（本地保留码，`classifyTraeStreamError` 认它）；
 * - `rate_limit` → `4011`、`quota` → `4008`、`bad_request` → `4001`、`server` → `3003`；
 * - 其余（`network` / `not_found` / 未知）→ `-1`。
 */
const AGENT_V3_ERROR_CODE_BY_KIND: Record<string, number> = {
  auth: -2,
  authentication: -2,
  rate_limit: 4011,
  soft_rate: 4011,
  quota: 4008,
  hard_credit: 4008,
  bad_request: 4001,
  client: 4001,
  server: 3003,
}

/** 把 agent-v3 的 HTTP 失败分类成参考实现的内部种类。 */
export function classifyTraeAgentV3Failure(
  status: number,
  body: string,
): { status: number; kind: TraeV3EventKind } {
  let code: unknown
  try {
    code = (JSON.parse(body) as Record<string, unknown>).code
  } catch {
    code = undefined
  }
  if (code === 1001 || code === '1001') return { status: 401, kind: 'authentication' }
  if (status === 403 && (code === 4011 || code === '4011' || /access_rejected/i.test(body))) {
    return { status: 429, kind: 'soft_rate' }
  }
  if (status === 401) return { status, kind: 'authentication' }
  if (status === 402) return { status, kind: 'hard_credit' }
  if (status === 429) return { status, kind: 'soft_rate' }
  if (status === 404) return { status, kind: 'not_found' }
  if (status >= 500) return { status, kind: 'server' }
  return { status, kind: 'client' }
}

/** agent-v3 失败种类 → 本插件的 `ErrorKind`。 */
export function errorKindOfAgentV3(kind: TraeV3EventKind): 'auth' | 'rate_limit' | 'quota' | 'bad_request' | 'not_found' | 'server' {
  switch (kind) {
    case 'authentication':
      return 'auth'
    case 'soft_rate':
      return 'rate_limit'
    case 'hard_credit':
      return 'quota'
    case 'not_found':
      return 'not_found'
    case 'server':
      return 'server'
    default:
      return 'bad_request'
  }
}

interface TraeV3Usage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  reasoning_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
  cached_tokens?: number
  prompt_cache_hit_tokens?: number
  prompt_cache_miss_tokens?: number
  credits?: number
  credit?: number
  original_credits?: number
  billable?: boolean
  prompt_tokens_details?: Record<string, unknown>
  completion_tokens_details?: Record<string, unknown>
}

function mergeTraeV3Usage(target: Record<string, unknown>, data: unknown): void {
  const source = asRecord(asRecord(data)?.usage) ?? asRecord(data)
  if (source === undefined) return
  const fields = [
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'reasoning_tokens',
    'cache_creation_input_tokens',
    'cache_read_input_tokens',
    'cached_tokens',
    'prompt_cache_hit_tokens',
    'prompt_cache_miss_tokens',
  ]
  for (const field of fields) {
    const value = numberValue(source[field])
    if (value !== undefined && value >= 0) target[field] = value
  }
  if (target.prompt_tokens === undefined && typeof source.input_tokens === 'number') {
    target.prompt_tokens = source.input_tokens
  }
  if (target.completion_tokens === undefined && typeof source.output_tokens === 'number') {
    target.completion_tokens = source.output_tokens
  }
  for (const field of ['credits', 'credit', 'original_credits']) {
    if (source[field] !== undefined) target[field] = source[field]
  }
  if (source.billable !== undefined) target.billable = Boolean(source.billable)
  for (const field of ['prompt_tokens_details', 'completion_tokens_details']) {
    const nested = asRecord(source[field])
    if (nested !== undefined) {
      target[field] = { ...(asRecord(target[field]) ?? {}), ...nested }
    }
  }
  if (target.total_tokens === undefined) {
    target.total_tokens = (numberValue(target.prompt_tokens) ?? 0) + (numberValue(target.completion_tokens) ?? 0)
  }
}

function mapTraeV3FinishReason(reason: string): string {
  switch (reason) {
    case 'end_turn':
      return 'stop'
    case 'tool_use':
      return 'tool_calls'
    case 'max_tokens':
      return 'length'
    case 'stop':
    case 'length':
    case 'tool_calls':
    case 'content_filter':
    case 'network_error':
      return reason
    default:
      return 'stop'
  }
}

interface TraeV3ToolSlot {
  id: string
  name: string
  fragments: unknown[]
}

function mergeToolArguments(fragments: readonly unknown[]): Record<string, unknown> {
  // 真实上游会把参数 JSON 任意切分（甚至在 key / 字符串中间断开），
  // 先把所有 string 片段按到达顺序拼成一条完整 JSON 再解析；
  // 拼不出来时才回退到「逐片解析 + 按 key 合并」（兼容对象片段）。
  if (fragments.length > 0 && fragments.every((fragment) => typeof fragment === 'string')) {
    const joined = (fragments as string[]).join('')
    if (joined.trim() !== '') {
      try {
        const parsed = asRecord(JSON.parse(joined))
        if (parsed !== undefined) return parsed
      } catch {
        // 回退到逐片合并。
      }
    }
  }
  const merged: Record<string, unknown> = {}
  let anyKey = false
  for (const fragment of fragments) {
    let value: unknown = fragment
    if (typeof fragment === 'string') {
      try {
        value = JSON.parse(fragment)
      } catch {
        continue
      }
    }
    const record = asRecord(value)
    if (record === undefined) continue
    for (const [key, entry] of Object.entries(record)) {
      anyKey = true
      if (typeof entry === 'string') {
        const previous = merged[key]
        if (typeof previous === 'string') {
          merged[key] = entry.startsWith(previous) ? entry : previous + entry
        } else if (previous === undefined) {
          merged[key] = entry
        }
      } else if (merged[key] === undefined) {
        merged[key] = entry
      }
    }
  }
  if (!anyKey) {
    for (let i = fragments.length - 1; i >= 0; i--) {
      const candidate = fragments[i]
      let value: unknown = candidate
      if (typeof candidate === 'string') {
        try {
          value = JSON.parse(candidate)
        } catch {
          continue
        }
      }
      const record = asRecord(value)
      if (record !== undefined) return { ...record }
    }
  }
  return merged
}

function unwrapToolCall(
  rawName: string,
  args: Record<string, unknown>,
  allowedNames: ReadonlySet<string>,
): { name: string; args: Record<string, unknown> } {
  const name = rawName.trim()
  if (name.startsWith(TOOL_SLOT_PREFIX)) return { name: '', args }
  let resolved = name
  if (!allowedNames.has(resolved) && resolved.startsWith('client_')) {
    const stripped = resolved.slice('client_'.length)
    if (allowedNames.has(stripped)) resolved = stripped
  }
  if (resolved === 'run_mcp') {
    const innerName = asString(args.tool_name ?? args.name).trim()
    if (innerName !== '') {
      let inner = innerName
      if (!allowedNames.has(inner) && inner.startsWith('client_')) {
        const stripped = inner.slice('client_'.length)
        if (allowedNames.has(stripped)) inner = stripped
      }
      let innerArgs: unknown = args.args ?? args.arguments
      if (typeof innerArgs === 'string') {
        try {
          innerArgs = JSON.parse(innerArgs)
        } catch {
          innerArgs = { arguments: innerArgs }
        }
      }
      const record = asRecord(innerArgs) ?? {}
      return allowedNames.has(inner) ? { name: inner, args: record } : { name: '', args: record }
    }
  }
  return allowedNames.has(resolved) ? { name: resolved, args } : { name: '', args }
}

/**
 * 把 agent-v3 的 SSE 响应翻译成 TraeSseConverter 认识的旧命名事件行
 * （`output` / `token_usage` / `done` / `error`）。
 */
async function* translateTraeAgentV3Lines(
  response: Response,
  allowedNames: ReadonlySet<string>,
): AsyncGenerator<string> {
  if (response.body === null) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let eventName = ''
  let dataLines: string[] = []
  let sawField = false
  let errorSeen = false
  let finalized = false
  {
    let sawTerminal = false
    let taskCompletion: boolean | undefined
    let sawText = false
    /** 是否透出过思维链（`thought` / `reasoning_content`）。真实网关里推理模型的最终回答
     *  会出现在 `thought.thought`（`reasoning_content` 为空串），或只有思维链没有正文；
     *  这类流不是「空响应」，必须照常收尾而不是报错。 */
    let sawReasoning = false
    let finishReason: string | undefined
    let reportedError = ''
    const usage: Record<string, unknown> = {}
    const toolSlots = new Map<string, TraeV3ToolSlot>()
    const toolOrder: string[] = []

    const emitOutput = (text: string, reasoning: string): string | undefined => {
      if (text === '' && reasoning === '') return undefined
      const delta: Record<string, unknown> = {}
      if (text !== '') {
        delta.response = text
        sawText = true
      }
      if (reasoning !== '') delta.reasoning_content = reasoning
      if (reasoning !== '') sawReasoning = true
      return `event: output\ndata: ${JSON.stringify(delta)}\n\n`
    }
    // 已分类错误 → TraeSseConverter 认识的数字码。`auth` 没有上游数字码，用本地保留码 `-2`；
    // `rate_limit` / `quota` 复用上游业务码口径（4011 / 4008），`bad_request` 用 4001，`server` 用 3003。
    const emitError = (err: unknown, classified?: TraeV3EventKind | 'network'): string => {
      const record = asRecord(err) ?? { message: asString(err) }
      errorSeen = true
      const message = asString(record.message) || 'agent-v3 error'
      const code = numberValue(record.code)
      if (!reportedError) reportedError = message
      const wireCode =
        classified !== undefined
          ? AGENT_V3_ERROR_CODE_BY_KIND[classified] ?? -1
          : // 上游原生 `event: error` / 裸 JSON 的 code：把它的业务码口径映射到旧流认识的口径
            // （`1001` 是 agent-v3 的鉴权失败码，旧流没有对应数字码 → 本地码 `-2`）。
            code === 1001
            ? -2
            : code ?? -1
      return `event: error\ndata: ${JSON.stringify({ ...record, code: wireCode, message })}\n\n`
    }

    const dispatch = (name: string, data: string): string | undefined => {
      if (name === 'error') {
        if (data === '') return emitError(undefined)
        // 上游 `event: error` 的 data 是 JSON 对象（可能带 code / message）；先解析出来，
        // 否则 asRecord(字符串) 为 undefined，业务码（1001/4008/4011…）会全部丢失。
        let parsed: unknown = data
        try {
          parsed = JSON.parse(data)
        } catch {
          // 非 JSON：保留原串作为 message。
        }
        return emitError(parsed)
      }
      if (name === '') {
        try {
          const record = asRecord(JSON.parse(data))
          if (record !== undefined && (record.code !== undefined || record.error !== undefined)) {
            return emitError(record)
          }
        } catch {
          // 非 JSON 的裸事件：忽略。
        }
        return undefined
      }
      let record: Record<string, unknown> | undefined
      try {
        record = asRecord(JSON.parse(data))
      } catch {
        record = undefined
      }
      if (record === undefined) return undefined
      switch (name) {
        case 'metadata':
        case 'timing_cost':
          return `event: ${name}\ndata: ${data}\n\n`
        case 'thought':
          // 与参考实现一致：`thought` 事件里 `thought` 字段是正文（实测 CN 网关推理模型：
          // 中间帧 `reasoning_content` 带思维链增量、`thought` 为空串；最后一帧 `thought` 是最终回答），
          // `reasoning_content` 是思维链。
          return emitOutput(textValue(record.thought), textValue(record.reasoning_content))
        case 'output':
        case 'message':
          return emitOutput(
            textValue(record.response ?? record.content ?? record.message),
            textValue(record.reasoning_content ?? record.reasoning),
          )
        case 'tool_call': {
          const id = asString(record.toolcall_id ?? record.tool_call_id ?? record.toolCallId).trim()
          const name2 = asString(record.tool_name ?? record.name).trim()
          if (id === '' && name2 === '') return undefined
          const key = id || 'name:' + name2
          let slot = toolSlots.get(key)
          if (slot === undefined) {
            slot = { id: id || 'call_' + randomBytes(12).toString('hex'), name: name2, fragments: [] }
            toolSlots.set(key, slot)
            toolOrder.push(key)
          }
          if (name2 !== '') slot.name = name2
          const args = record.arguments ?? record.args
          if (args !== undefined && args !== null && args !== '') slot.fragments.push(args)
          return undefined
        }
        case 'token_usage':
          mergeTraeV3Usage(usage, record)
          return undefined
        case 'turn_completion':
        case 'done':
        case 'chat_done': {
          sawTerminal = true
          if (name === 'turn_completion' && record.task_completion !== undefined) {
            taskCompletion = Boolean(record.task_completion)
          }
          const reason = asString(record.finish_reason ?? record.stop_reason)
          if (reason !== '') finishReason = mapTraeV3FinishReason(reason)
          return undefined
        }
        case 'error':
          return emitError(record)
        default:
          return undefined
      }
    }

    const buildToolCalls = (): Array<Record<string, unknown>> => {
      const calls: Array<Record<string, unknown>> = []
      for (const key of toolOrder) {
        const slot = toolSlots.get(key)!
        const args = mergeToolArguments(slot.fragments)
        const { name, args: resolved } = unwrapToolCall(slot.name, args, allowedNames)
        if (name === '') continue
        calls.push({
          index: calls.length,
          id: slot.id || 'call_' + randomBytes(12).toString('hex'),
          type: 'function',
          function: { name, arguments: JSON.stringify(resolved) },
        })
      }
      return calls
    }

    const flushUsage = (): string | undefined => {
      if (Object.keys(usage).length === 0) return undefined
      return `event: token_usage\ndata: ${JSON.stringify(usage)}\n\n`
    }

    const finalize = (): string | undefined => {
      if (finalized || errorSeen) return undefined
      finalized = true
      const calls = buildToolCalls()
      const terminalReason = finishReason ?? 'unknown'
      const hardStop = ['length', 'content_filter', 'network_error'].includes(terminalReason)
      if (calls.length > 0) {
        let out = `event: output\ndata: ${JSON.stringify({ tool_calls: calls })}\n\n`
        const u = flushUsage()
        if (u !== undefined) out += u
        out += `event: done\ndata: ${JSON.stringify({ finish_reason: hardStop ? terminalReason : 'tool_calls' })}\n\n`
        return out
      }
      if (sawText || sawReasoning) {
        let out = ''
        const u = flushUsage()
        if (u !== undefined) out += u
        out += `event: done\ndata: ${JSON.stringify({ finish_reason: hardStop ? terminalReason : 'stop' })}\n\n`
        return out
      }
      const message =
        (taskCompletion === false ? 'agent-v3 ended with task_completion=false' : 'agent-v3 returned no content') +
        `; finish_reason=${terminalReason}`
      return emitError(
        { message, finish_reason: terminalReason, task_completion: taskCompletion },
        terminalReason === 'network_error' ? 'network' : undefined,
      )
    }

    const handleEvent = (): string | undefined => {
      const name = eventName.trim()
      const data = dataLines.join('\n')
      eventName = ''
      dataLines = []
      if (name === '' && !(data.trimStart().startsWith('{'))) return undefined
      return dispatch(name, data)
    }

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        // ⚠️ 逐行处理必须在每次 `yield` 后**重新**取换行位置：yield 之后继续用旧的
        // `newline` 索引会切错行（曾导致缓冲区清空后自旋、流永远读不完）。
        for (;;) {
          const newline = buffer.indexOf('\n')
          if (newline === -1) break
          const rawLine = buffer.slice(0, newline).replace(/\r$/, '')
          buffer = buffer.slice(newline + 1)
          if (rawLine === '') {
            const out = handleEvent()
            if (out !== undefined) yield out
            if (errorSeen) return
            continue
          }
          if (rawLine.startsWith('event:')) {
            eventName = rawLine.slice(6).trim()
            sawField = true
          } else if (rawLine.startsWith('data:')) {
            dataLines.push(rawLine.slice(5).replace(/^ /, ''))
            sawField = true
          } else if (rawLine.startsWith(':')) {
            // 注释行。
          } else if (!sawField && rawLine.trimStart().startsWith('{')) {
            dataLines.push(rawLine)
          }
        }
        if (errorSeen || sawTerminal) break
      }
      buffer += decoder.decode()
      if (buffer.length > 0) {
        const rawLine = buffer.replace(/\r$/, '')
        if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).replace(/^ /, ''))
        else if (rawLine.startsWith('event:')) eventName = rawLine.slice(6).trim()
        else if (!sawField && rawLine.trimStart().startsWith('{')) dataLines.push(rawLine)
      }
      const pending = handleEvent()
      if (pending !== undefined) yield pending
      const tail = finalize()
      if (tail !== undefined) yield tail
    } catch (error) {
      if (!errorSeen) {
        yield emitError(
          { message: `agent-v3 stream error: ${error instanceof Error ? error.message : String(error)}` },
          'network',
        )
      }
    } finally {
      try {
        await reader.cancel()
      } catch {
        // ignore
      }
    }
  }
}

// ───────────────────────── 本轮图片上传 ─────────────────────────

/** 单张图片上限 8 MiB；单次请求图片总量上限 20 MiB。 */
const AGENT_V3_IMAGE_MAX_BYTES = 8 * 1024 * 1024
const AGENT_V3_IMAGES_MAX_BYTES = 20 * 1024 * 1024
const AGENT_V3_IMAGE_CACHE_MAX = 2048
const IMAGE_MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}
const UPLOAD_URL_PATH = '/api/ide/v1/get_resource_upload_url'
const UPLOAD_COMMIT_PATH = '/api/ide/v1/commit_resource_upload_result'

/** 图片上传 / 图片校验失败（带 HTTP 状态与映射后的 kind）。 */
class TraeAgentV3ImageError extends Error {
  status: number
  kind: TraeAgentV3ErrorKind
  constructor(message: string, status: number, kind?: TraeAgentV3ErrorKind) {
    super(message)
    this.status = status
    this.kind = kind ?? (status >= 500 ? 'server' : 'bad_request')
  }
}

function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return 'image/jpeg'
  }
  if (bytes.length >= 12 && Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  if (bytes.length >= 6 && Buffer.from(bytes.subarray(0, 6)).toString('ascii') === 'GIF8') {
    return 'image/gif'
  }
  return undefined
}

function imageSourceOf(url: string): { bytes: Buffer; mime: string } {
  const data = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/iu.exec(url)
  if (data === null) {
    throw new TraeAgentV3ImageError('unsupported image reference; expected a base64 data URL', 400)
  }
  const mime = data[1]!.toLowerCase()
  if (data[2]!.length > Math.ceil(AGENT_V3_IMAGE_MAX_BYTES / 3) * 4) {
    throw new TraeAgentV3ImageError('image exceeds the 8 MiB per-image limit', 413)
  }
  const bytes = Buffer.from(data[2]!, 'base64')
  if (bytes.length === 0) throw new TraeAgentV3ImageError('image data is empty', 400)
  if (bytes.length > AGENT_V3_IMAGE_MAX_BYTES) {
    throw new TraeAgentV3ImageError('image exceeds the 8 MiB per-image limit', 413)
  }
  if (sniffImageMime(bytes) !== mime) {
    throw new TraeAgentV3ImageError('image MIME type does not match its bytes', 400)
  }
  return { bytes, mime }
}

/** 末尾连续 user 消息段里的图片（本轮图片）。 */
function currentTurnTraeImages(messages: unknown[]): Array<{ bytes: Buffer; mime: string }> {
  let turnStart = messages.length
  const last = asRecord(messages[messages.length - 1])
  if (last !== undefined && asString(last.role).trim().toLowerCase() === 'user') {
    turnStart = messages.length - 1
    while (turnStart > 0) {
      const previous = asRecord(messages[turnStart - 1])
      if (previous !== undefined && asString(previous.role).trim().toLowerCase() === 'user') turnStart -= 1
      else break
    }
  }
  const images: Array<{ bytes: Buffer; mime: string }> = []
  let totalBytes = 0
  for (let index = turnStart; index < messages.length; index += 1) {
    const message = asRecord(messages[index])
    if (message === undefined || asString(message.role).trim().toLowerCase() !== 'user') continue
    for (const part of contentPartsOf(message.content)) {
      const url = imageUrlOfPart(part)
      if (url === undefined) continue
      const image = imageSourceOf(url)
      totalBytes += image.bytes.length
      if (totalBytes > AGENT_V3_IMAGES_MAX_BYTES) {
        throw new TraeAgentV3ImageError('images exceed the 20 MiB request limit', 413)
      }
      images.push(image)
    }
  }
  return images
}

function crc32Hex(bytes: Uint8Array): string {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

function imageHttpError(prefix: string, status: number, detail: string): TraeAgentV3ImageError {
  if (status === 401) return new TraeAgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, 401, 'auth')
  if (status === 429) return new TraeAgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, 429, 'rate_limit')
  if (status >= 500) return new TraeAgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, status, 'server')
  return new TraeAgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, 400, 'bad_request')
}

function unwrapUploadEnvelope(value: unknown): Record<string, unknown> {
  let current = value
  for (const key of ['Result', 'result', 'data', 'Data']) {
    const inner = asRecord(current)?.[key]
    if (asRecord(inner) !== undefined) current = inner
  }
  return asRecord(current) ?? {}
}

function firstUploadHost(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) {
    for (const entry of value) {
      const host = firstUploadHost(entry)
      if (host !== '') return host
    }
  }
  const record = asRecord(value)
  if (record !== undefined) {
    for (const key of ['host', 'url', 'upload_host', 'domain']) {
      const host = asString(record[key]).trim()
      if (host !== '') return host
    }
  }
  return ''
}

function overrideResourceIdOf(value: unknown): string {
  const record = asRecord(value)
  if (record !== undefined) {
    for (const key of ['override_resource_id', 'overrideResourceId']) {
      const id = asString(record[key]).trim()
      if (id !== '') return id
    }
    for (const entry of Object.values(record)) {
      const id = overrideResourceIdOf(entry)
      if (id !== '') return id
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) {
      const id = overrideResourceIdOf(entry)
      if (id !== '') return id
    }
  }
  return ''
}

/** 已上传图片 id 缓存（键：账号 + 图片 sha256；LRU 上限 2048）。 */
const agentV3ImageCache = new Map<string, string>()

interface TraeAgentV3FetchContext {
  origin: string
  baseKeyHex: string
  fetchImpl: typeof fetch
  now: () => number
}

async function uploadTraeAgentV3Image(
  client: TraeAgentV3FetchContext,
  credential: TraeAgentV3Credential,
  identity: TraeAgentV3Identity,
  image: { bytes: Buffer; mime: string },
  signal: AbortSignal | undefined,
): Promise<string> {
  const { bytes, mime } = image
  if (bytes.length === 0) throw new TraeAgentV3ImageError('image data is empty', 400)
  const ext = IMAGE_MIME_EXT[mime]
  if (ext === undefined) throw new TraeAgentV3ImageError(`unsupported image MIME type: ${mime}`, 400)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const cacheKey = `${credential.userId}\0${digest}`
  const cached = agentV3ImageCache.get(cacheKey)
  if (cached !== undefined) {
    agentV3ImageCache.delete(cacheKey)
    agentV3ImageCache.set(cacheKey, cached)
    return cached
  }
  const headers = {
    ...buildTraeBaseHeaders(credential, identity, identity.edition ?? 'cn'),
    Accept: 'application/json',
  }
  const filename = `${randomUUID()}.${ext}`
  const timeout = signal ?? AbortSignal.timeout(60_000)
  const metaResponse = await client.fetchImpl(`${client.origin}${UPLOAD_URL_PATH}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ targets: [filename], biz_type: 'image' }),
    signal: timeout,
  })
  if (!metaResponse.ok) {
    throw imageHttpError('image upload URL request failed', metaResponse.status, (await metaResponse.text()).slice(0, 300))
  }
  const info = unwrapUploadEnvelope(await metaResponse.json())
  const store = asRecord((Array.isArray(info.store_infos) ? info.store_infos : [])[0]) ?? {}
  const storeUri = asString(store.store_uri ?? store.storeUri).trim()
  const auth = asString(store.auth ?? store.Authorization).trim()
  const sessionKey = asString(info.session_key ?? info.sessionKey).trim()
  const override =
    asString(store.override_resource_id ?? store.overrideResourceId).trim() || overrideResourceIdOf(info)
  if (storeUri === '') throw new TraeAgentV3ImageError('image upload URL response has no store_uri', 400)
  let putUrl = storeUri
  if (!/^https?:\/\//iu.test(putUrl)) {
    const host = firstUploadHost(info.upload_hosts ?? info.uploadHosts)
    if (host === '') throw new TraeAgentV3ImageError('image upload URL response has no upload_hosts', 400)
    const base = (host.includes('://') ? host : `https://${host}`).replace(/\/+$/, '')
    putUrl = `${base}/${storeUri.replace(/^\/+/, '')}`
  }
  const putResponse = await client.fetchImpl(putUrl, {
    method: 'PUT',
    headers: {
      Authorization: auth,
      'Content-CRC32': crc32Hex(bytes),
      'Content-Type': mime,
    },
    body: Uint8Array.from(bytes).buffer,
    signal: timeout,
  })
  if (!putResponse.ok) {
    throw imageHttpError('image upload failed', putResponse.status, (await putResponse.text()).slice(0, 300))
  }
  await putResponse.arrayBuffer()
  let imageId = override || storeUri
  try {
    const commit = await client.fetchImpl(`${client.origin}${UPLOAD_COMMIT_PATH}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ oids: [storeUri], success_oids: [storeUri], session_key: sessionKey, biz_type: 'image' }),
      signal: timeout,
    })
    if (commit.ok) imageId = overrideResourceIdOf(await commit.json()) || imageId
  } catch {
    // 提交失败不致命：资源已上传，继续用 storeUri / override。
  }
  if (agentV3ImageCache.has(cacheKey)) agentV3ImageCache.delete(cacheKey)
  if (agentV3ImageCache.size >= AGENT_V3_IMAGE_CACHE_MAX) {
    const oldest = agentV3ImageCache.keys().next().value
    if (oldest !== undefined) agentV3ImageCache.delete(oldest)
  }
  agentV3ImageCache.set(cacheKey, imageId)
  return imageId
}

export type TraeAgentV3ChatResult =
  | { ok: true; response: Response; allowedNames: ReadonlySet<string> }
  | { ok: false; status: number; kind: TraeAgentV3ErrorKind; message: string }

export interface TraeAgentV3ChatOptions {
  /** 上游源站（默认 `TRAE_AGENT_V3_ORIGIN`；测试可注入）。 */
  origin?: string
  /** 协商密钥 hex（默认内置常量；测试可注入）。 */
  baseKeyHex?: string
  /** 注入 fetch（默认全局 fetch）。 */
  fetchImpl?: typeof fetch
  /** 注入时钟（测试用）。 */
  now?: () => number
}

/**
 * 走一次 agent-v3 任务创建请求。
 *
 * 成功返回「已翻译成旧命名事件」的 `Response`（status 200，SSE），调用方
 * 可以直接喂 `TraeSseConverter`；失败返回分类后的 `kind`（已映射到本插件的
 * `ErrorKind`）——调用方按既有方式产出 `error` 事件即可。
 */
export async function runTraeAgentV3Chat(
  payload: Record<string, unknown>,
  credential: TraeAgentV3Credential,
  identity: TraeAgentV3Identity,
  signal: AbortSignal | undefined,
  options: TraeAgentV3ChatOptions = {},
): Promise<TraeAgentV3ChatResult> {
  const origin = options.origin ?? TRAE_AGENT_V3_ORIGIN
  const baseKeyHex = options.baseKeyHex ?? TRAE_AGENT_V3_BASE_KEY_HEX
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now

  const requestedModel = asString(payload.model).trim()
  if (requestedModel === '') {
    return { ok: false, status: 400, kind: 'bad_request', message: 'request has no model' }
  }
  const toolInfo = toolSpecsOf(payload)
  let imageIds: string[] = []
  if (Array.isArray(payload.messages)) {
    const images = currentTurnTraeImages(payload.messages)
    try {
      for (const image of images) {
        imageIds.push(
          await uploadTraeAgentV3Image(
            { origin, baseKeyHex, fetchImpl, now },
            credential,
            identity,
            image,
            signal,
          ),
        )
      }
    } catch (error) {
      if (error instanceof TraeAgentV3ImageError) {
        return {
          ok: false,
          status: error.status,
          kind: error.kind,
          message: error.message,
        }
      }
      return {
        ok: false,
        status: 400,
        kind: 'bad_request',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }
  let plaintext: string
  try {
    plaintext = JSON.stringify(buildTraeAgentV3TaskBody(payload, requestedModel, credential, identity, toolInfo, imageIds))
  } catch (error) {
    return {
      ok: false,
      status: 400,
      kind: 'bad_request',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  const nowMs = now()
  const encrypted = encryptTraeAgentV3Body(plaintext, baseKeyHex, undefined, nowMs)
  const headers = buildTraeAgentV3Headers(credential, identity, encrypted.pin, encrypted.requestedAt, nowMs)

  let response: Response
  try {
    response = await fetchImpl(`${origin}${TRAE_AGENT_V3_PATH}`, {
      method: 'POST',
      headers,
      body: encrypted.body,
      signal: signal ?? AbortSignal.timeout(180_000),
    })
  } catch (error) {
    return {
      ok: false,
      status: 0,
      kind: 'network',
      message: `agent-v3 request failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!response.ok) {
    let text = ''
    try {
      text = (await response.text()).slice(0, 1024)
    } catch {
      // ignore
    }
    const classified = classifyTraeAgentV3Failure(response.status, text)
    const kind = errorKindOfAgentV3(classified.kind)
    // 404 在调用方（readChatStreamFailure）按 not_found 处理；network 与 kind 不相交。
    return {
      ok: false,
      status: classified.status,
      kind: kind as Exclude<TraeAgentV3ErrorKind, 'network'>,
      message: text || `Trae agent-v3 returned HTTP ${response.status}`,
    }
  }
  if (response.body === null) {
    return { ok: false, status: 200, kind: 'server', message: 'Trae agent-v3 returned no body' }
  }
  return { ok: true, response, allowedNames: toolInfo.allowed }
}

/**
 * 翻译入口：把 agent-v3 响应变成一条「旧命名事件流」的 `Response`
 * （供调用方复用现有 `TraeSseConverter` 读取管线）。
 */
export function translateTraeAgentV3Response(
  response: Response,
  allowedNames: ReadonlySet<string>,
): Response {
  const lines = translateTraeAgentV3Lines(response, allowedNames)
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await lines.next()
      if (next.done === true) {
        controller.close()
        return
      }
      controller.enqueue(encoder.encode(next.value))
    },
    async cancel() {
      await lines.return(undefined)
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}
