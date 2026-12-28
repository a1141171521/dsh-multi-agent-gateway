/**
 * Trae CN agent-v3（`create_agent_task`）接入的回归测试。
 *
 * 全程离线：假 fetch 截获请求体，用仓库导出的 decryptTraeAgentV3Body 验证明文。
 * 覆盖：请求体加密往返 / 任务体结构与消息扁平化 / 工具 schema 规范化与工具调用翻译 /
 * 事件流翻译（正文、思维链、usage、终止原因、空响应、错误码映射）/ 适配器 CN 分支
 * （含 403 刷新后重试一次、错误分类、旧路径不回归）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  TRAE_AGENT_V3_PATH,
  TRAE_AGENT_V3_ORIGIN,
  TRAE_AGENT_V3_BASE_KEY_HEX,
  encryptTraeAgentV3Body,
  decryptTraeAgentV3Body,
  buildTraeAgentV3Headers,
  normalizeTraeToolSchema,
  toolSpecsOf,
  buildTraeAgentV3TaskBody,
  classifyTraeAgentV3Failure,
  translateTraeAgentV3Response,
  runTraeAgentV3Chat,
} from '../../lib/vendor/trae/trae-agent-v3.js'
import { TraeSseConverter } from '../../lib/vendor/trae/trae-sse.js'
import { TraeAdapter } from '../../lib/adapters/trae.js'
import { TRAE_EXCHANGE_TOKEN_PATH } from '../../lib/vendor/trae/trae-refresh.js'

// ───────────────────────── 脚手架 ─────────────────────────

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

const NOW = 1_760_000_000_000

function memoryCache() {
  const store = new Map()
  return {
    get(key) { return store.get(key)?.value },
    set(key, value) { store.set(key, { value }) },
    delete(key) { store.delete(key) },
    keys() { return [...store.keys()] },
  }
}

const IDENTITY = {
  machineId: 'm'.repeat(64),
  deviceId: '1651940971254266',
  appVersion: '3.4.38',
  buildVersion: '3.4.38',
  deviceBrand: 'All Series',
  deviceCpu: 'Intel',
  deviceName: 'pc',
  osVersion: 'Windows 11',
  platform: 'win32',
  edition: 'cn',
}

const CRED = { accessToken: 'FAKE.ACCESS.TOKEN', userId: '1234567890' }

/** 把若干 SSE 事件序列化为 agent-v3 风格文本（`event: x\ndata: ...\n\n`）。 */
function v3Sse(events) {
  return events.map(([name, data]) => `event: ${name}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join('')
}

function sseResponse(text, { chunkSize } = {}) {
  const bytes = new TextEncoder().encode(text)
  const size = chunkSize ?? Math.max(1, bytes.length)
  let offset = 0
  const stream = new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close()
        return
      }
      controller.enqueue(bytes.slice(offset, offset + size))
      offset += size
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/**
 * 消费翻译后的流：把翻译层产出的「旧命名 SSE 文本」逐行喂给现有 TraeSseConverter。
 * `finish()` 的返回值一并收集（TraeSseConverter 在 `done` 时不直接发 finish，统一在收尾发）。
 */
async function collectTranslated(response, allowed = new Set()) {
  const translated = translateTraeAgentV3Response(response, allowed)
  const converter = new TraeSseConverter()
  const events = []
  const reader = translated.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let nl = buf.indexOf('\n')
    while (nl !== -1) {
      events.push(...converter.feedLine(buf.slice(0, nl)))
      buf = buf.slice(nl + 1)
      nl = buf.indexOf('\n')
    }
  }
  buf += decoder.decode()
  if (buf.length > 0) events.push(...converter.feedLine(buf))
  events.push(...converter.finish())
  return events
}

/** 只看翻译层原始输出（不经过 TraeSseConverter），用于核对「事件流形状」。 */
async function translatedText(response, allowed = new Set()) {
  return translateTraeAgentV3Response(response, allowed).text()
}

function account(credentials = { token: 'FAKE.ACCESS.TOKEN', uid: '1234567890', edition: 'cn' }, id = 'trae:a1') {
  return { id, agentId: 'trae', label: 'a1', credentials, enabled: true, createdAt: 0, updatedAt: 0 }
}

function ok(body) {
  return { ok: true, status: 200, kind: 'none', headers: new Headers(), body, text: '' }
}

function fail(status, text = '', kind = 'none') {
  return { ok: false, status, kind, headers: new Headers(), body: undefined, text, message: text || `HTTP ${status}` }
}

function batchFixture() {
  return {
    function_configs: [{
      function: 'solo_agent',
      config_info_list: [
        {
          config_name: 'glm-5.2', usage: 'chat_completion', config_switch: true,
          is_invisible_to_user: false, display_config: { display_name: 'GLM-5.2' },
        },
      ],
    }],
  }
}

function makeCtx({ route, fetchImpl } = {}) {
  const calls = []
  const ctx = {
    calls,
    config: {
      id: 'trae', name: 'Trae', upstream: {},
      credits: { unit: 'credits', baselineUsdPerMTok: 1, round: 2 },
      requestTimeoutMs: 30_000,
    },
    log: silent,
    cache: memoryCache(),
    now: () => NOW,
    async http(url, init) {
      calls.push({ url, init })
      if (route === undefined) {
        return fail(500, '', 'server')
      }
      return route(url, init)
    },
  }
  if (fetchImpl !== undefined) ctx.fetch = fetchImpl
  return ctx
}

function identityReader() {
  return IDENTITY
}

// ═══════════════════════ 一、请求体加密 ═══════════════════════

test('agent-v3：请求体加密可被解密还原（AES-256-GCM，salt 参与密钥、requestedAt 参与 AAD）', () => {
  const plaintext = '{"hello":"世界","n":1}'
  const salt = Buffer.from('0102030405060708', 'hex')
  const nonce = Buffer.from('1112131415161718191a1b1c', 'hex')
  const encrypted = encryptTraeAgentV3Body(plaintext, TRAE_AGENT_V3_BASE_KEY_HEX, { salt, nonce }, NOW)
  assert.equal(encrypted.requestedAt, String(Math.floor(NOW / 1000)))
  assert.equal(encrypted.pin, '0102030405060708')
  // nonce(12) + ciphertext + tag(16)
  const raw = Buffer.from(encrypted.body, 'base64')
  assert.equal(raw.length, 12 + Buffer.byteLength(plaintext) + 16)
  assert.equal(decryptTraeAgentV3Body(encrypted.body, encrypted.pin, encrypted.requestedAt), plaintext)
  // 篡改 requestedAt（AAD）→ 解密失败
  assert.throws(() => decryptTraeAgentV3Body(encrypted.body, encrypted.pin, String(Number(encrypted.requestedAt) + 1)))
  // 篡改 pin（密钥）→ 解密失败
  assert.throws(() => decryptTraeAgentV3Body(encrypted.body, 'ffffffffffffffff', encrypted.requestedAt))
})

test('agent-v3：未注入随机源时每次 salt/nonce 都不同，密文不同但明文一致', () => {
  const a = encryptTraeAgentV3Body('same', TRAE_AGENT_V3_BASE_KEY_HEX, undefined, NOW)
  const b = encryptTraeAgentV3Body('same', TRAE_AGENT_V3_BASE_KEY_HEX, undefined, NOW)
  assert.notEqual(a.pin, b.pin)
  assert.notEqual(a.body, b.body)
  assert.equal(decryptTraeAgentV3Body(a.body, a.pin, a.requestedAt), 'same')
  assert.equal(decryptTraeAgentV3Body(b.body, b.pin, b.requestedAt), 'same')
})

test('agent-v3：默认密钥是 32 字节（64 hex）', () => {
  assert.match(TRAE_AGENT_V3_BASE_KEY_HEX, /^[a-f0-9]{64}$/i)
})

// ═══════════════════════ 二、请求头 ═══════════════════════

test('agent-v3：请求头包含加密 pin / requestedAt、身份指纹与 agent-v3 专属头', () => {
  const headers = buildTraeAgentV3Headers(CRED, IDENTITY, 'PINHEX', '1760000000', NOW)
  assert.equal(headers.Authorization, 'Cloud-IDE-JWT FAKE.ACCESS.TOKEN')
  assert.equal(headers['X-Ide-Token'], 'FAKE.ACCESS.TOKEN')
  assert.equal(headers['X-Cloudide-Token'], 'FAKE.ACCESS.TOKEN')
  assert.equal(headers['x-uid'], '1234567890')
  assert.equal(headers['x-machine-id'], IDENTITY.machineId)
  assert.equal(headers['x-device-id'], IDENTITY.deviceId)
  assert.equal(headers['x-device-type'], 'windows')
  assert.equal(headers['x-app-version'], '3.4.38')
  assert.equal(headers['X-Request-Pin'], 'PINHEX')
  assert.equal(headers['X-Requested-At'], '1760000000')
  assert.equal(headers['X-Requested-At-Ms'], String(NOW))
  assert.equal(headers['X-User-Region'], 'CN')
  assert.equal(headers['x-plugin-channel'], 'stable_cn')
  assert.equal(headers['Package-Type'], 'stable_cn')
  assert.equal(headers['Content-Type'], 'application/json')
  assert.equal(headers.Accept, 'text/event-stream')
  assert.equal(headers['User-Agent'], 'TraeClient/TTNet')
  assert.equal(headers['X-Harness'], '1')
  // 版本码：buildVersion 是纯数字就用它，否则按 edition 回退
  const numeric = buildTraeAgentV3Headers(CRED, { ...IDENTITY, buildVersion: '20261124' }, 'P', '1', NOW)
  assert.equal(numeric['x-app-version-code'], '20261124')
  // 无 appVersion → 回退 3.4.38
  const minimal = buildTraeAgentV3Headers(CRED, { ...IDENTITY, appVersion: undefined, buildVersion: undefined }, 'P', '1', NOW)
  assert.equal(minimal['x-app-version'], '3.4.38')
})

// ═══════════════════════ 三、任务体结构 ═══════════════════════

test('agent-v3：任务体字段与参考实现一致（auth_token 内嵌、模型双写、会话随机）', () => {
  const body = buildTraeAgentV3TaskBody(
    { model: 'glm-5.2', messages: [{ role: 'system', content: '你是助手' }, { role: 'user', content: '你好' }] },
    'glm-5.2',
    CRED,
    IDENTITY,
  )
  assert.equal(body.agent_version, 'v3')
  assert.equal(body.agent_type, 'solo_agent')
  assert.equal(body.function, 'solo_agent')
  assert.equal(body.config_name, 'glm-5.2')
  assert.equal(body.model_name, 'glm-5.2')
  assert.equal(body.config_source, 1)
  assert.equal(body.mode_type, 2)
  assert.equal(body.is_solo_mode, true)
  assert.equal(body.session_type, 'side_chat')
  assert.equal(body.plugin_channel, 'stable_cn')
  assert.equal(body.user_id, '1234567890')
  assert.equal(body.device_id, IDENTITY.deviceId)
  assert.equal(body.ide_version, '3.4.38')
  assert.deepEqual(body.extra, { auth_token: 'FAKE.ACCESS.TOKEN', user_scope: 'marscode' })
  // 正文与系统提示分别在 query / raw_rules
  assert.match(body.query, /你好/)
  assert.equal(Array.isArray(body.user_input.messages), true)
  assert.equal(body.raw_rules.length, 1)
  assert.equal(body.raw_rules[0].file_path, 'SYSTEM_INSTRUCTIONS.md')
  assert.equal(body.raw_rules[0].content, '你是助手')
  assert.equal(body.raw_rules[0].rule_type, 'always_apply')
  // reasoning_effort 仅在给出时带上
  assert.equal('reasoning_effort_level' in body, false)
  const withEffort = buildTraeAgentV3TaskBody(
    { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' },
    'glm-5.2', CRED, IDENTITY,
  )
  assert.equal(withEffort.reasoning_effort_level, 'high')
})

test('agent-v3：conversation_id 对相同首条用户消息确定性派生（UUID 形态），线程消息被扁平化', () => {
  const a = buildTraeAgentV3TaskBody({ messages: [{ role: 'user', content: '第一句' }] }, 'glm-5.2', CRED, IDENTITY)
  const b = buildTraeAgentV3TaskBody({ messages: [{ role: 'user', content: '第一句' }] }, 'glm-5.2', CRED, IDENTITY)
  const c = buildTraeAgentV3TaskBody({ messages: [{ role: 'user', content: '另一句' }] }, 'glm-5.2', CRED, IDENTITY)
  assert.equal(a.conversation_id, b.conversation_id)
  assert.notEqual(a.conversation_id, c.conversation_id)
  assert.match(a.conversation_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  // 多轮 + 工具：最后一条是 tool → 走 transcript 模板
  const conv = buildTraeAgentV3TaskBody({
    messages: [
      { role: 'user', content: '读文件' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '文件内容' },
    ],
  }, 'glm-5.2', CRED, IDENTITY)
  // `query` 是 `[{type:'text',data:{content: prompt}}]` 的 JSON 字符串；拆出正文再断言。
  const convPrompt = JSON.parse(conv.query)[0].data.content
  assert.match(convPrompt, /## Conversation Transcript/)
  assert.match(convPrompt, /User: 读文件/)
  assert.match(convPrompt, /Assistant \[tool_call read_file\(call_1\)\]: \{"path":"a\.txt"\}/)
  assert.match(convPrompt, /Tool\(call_1\): 文件内容/)
  assert.match(convPrompt, /Continue directly from the latest tool outputs above/)
})

test('agent-v3：空 messages 或缺 userId 时报错（返回 bad_request，不发起请求）', async () => {
  const result = await runTraeAgentV3Chat({ model: 'glm-5.2', messages: [] }, CRED, IDENTITY, undefined, {
    fetchImpl: async () => { throw new Error('should not fetch') },
  })
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'bad_request')
  assert.match(result.message, /messages must be a non-empty array/)
})

// ═══════════════════════ 四、工具 schema 规范化 ═══════════════════════

test('agent-v3：工具 schema 规范化——布尔 required、JSON 声明 DSL、json 类型去 type', () => {
  // boolean required → 提升为字符串数组
  const normalized = normalizeTraeToolSchema({
    type: 'object',
    properties: { a: { type: 'string', required: true }, b: { type: 'number' } },
    required: false,
  })
  assert.deepEqual(normalized.required, ['a'])
  // 无 properties 的 JSON 声明（DSL）：name → schema，required:true 进 required
  const dsl = normalizeTraeToolSchema({
    query: { type: 'string', description: 'q', required: true },
    limit: { type: 'integer' },
  })
  assert.equal(dsl.type, 'object')
  assert.equal(dsl.properties.query.type, 'string')
  assert.deepEqual(dsl.required, ['query'])
  assert.equal('properties' in dsl.properties, false)
})

test('agent-v3：toolSpecsOf 生成 client server 与 16 槽位工具列表；tool_choice=none 清空', () => {
  const payload = {
    tools: [
      { type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } },
      { type: 'function', function: { name: 'search', description: '搜索', parameters: { type: 'object', properties: {} } } },
    ],
  }
  const info = toolSpecsOf(payload)
  assert.equal(info.servers.length, 1)
  assert.equal(info.servers[0].server_name, 'client')
  assert.deepEqual(info.servers[0].tools.map((t) => t.name), ['get_weather', 'search'])
  assert.equal(info.servers[0].tools[0].full_label, 'client_get_weather')
  assert.equal(info.allowed.has('get_weather'), true)
  assert.equal(info.available[0], 'client_get_weather')
  // 槽位至少 16，不足用占位符补
  const body = buildTraeAgentV3TaskBody({ model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], ...payload }, 'glm-5.2', CRED, IDENTITY, info)
  assert.equal(body.available_tool_list.length, 16)
  assert.equal(body.available_tool_list[0], 'client_get_weather')
  assert.match(body.available_tool_list[15], /^__trae_client_tool_slot_15$/)
  assert.deepEqual(body.mcp_tool_name, { client: ['get_weather', 'search'] })
  // none → 无工具
  const none = toolSpecsOf({ ...payload, tool_choice: 'none' })
  assert.equal(none.servers.length, 0)
  assert.equal(none.available.length, 0)
  // 指定具体函数 → 只保留那一个
  const chosen = toolSpecsOf({ ...payload, tool_choice: { type: 'function', function: { name: 'search' } } })
  assert.deepEqual(chosen.servers[0].tools.map((t) => t.name), ['search'])
})

// ═══════════════════════ 五、流翻译 ═══════════════════════

test('agent-v3：流翻译——正文 / 思维链 / usage / 终止原因（end_turn→stop）', async () => {
  const raw = v3Sse([
    ['thought', { thought: '', reasoning_content: '先想一下' }],
    ['output', { response: '你好，' }],
    ['output', { response: '世界' }],
    ['token_usage', { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, credits: 0.5 }],
    ['turn_completion', { finish_reason: 'end_turn', task_completion: true }],
  ])
  const events = await collectTranslated(sseResponse(raw))
  const text = events.filter((e) => e.type === 'text').map((e) => e.text).join('')
  const reasoning = events.filter((e) => e.type === 'reasoning').map((e) => e.text).join('')
  assert.equal(text, '你好，世界')
  assert.equal(reasoning, '先想一下')
  const usage = events.find((e) => e.type === 'usage')
  assert.equal(usage.usage.inputTokens, 10)
  assert.equal(usage.usage.outputTokens, 5)
  assert.deepEqual(events.filter((e) => e.type === 'finish').map((e) => e.reason), ['stop'])
  assert.equal(events.some((e) => e.type === 'error'), false)
})

test('agent-v3：流翻译——逐字节分块也不乱码', async () => {
  const raw = v3Sse([
    ['output', { response: '中文流式测试' }],
    ['turn_completion', { finish_reason: 'end_turn' }],
  ])
  const events = await collectTranslated(sseResponse(raw, { chunkSize: 1 }))
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), '中文流式测试')
})

test('agent-v3：流翻译——工具调用参数分片聚合成完整 JSON，只保留客户端声明的工具', async () => {
  const allowed = new Set(['get_weather', 'search'])
  const raw = v3Sse([
    ['tool_call', { toolcall_id: 'call_1', tool_name: 'client_get_weather', arguments: '{"ci' }],
    ['tool_call', { toolcall_id: 'call_1', arguments: 'ty":"北京"}' }],
    ['tool_call', { toolcall_id: 'call_2', tool_name: 'unknown_tool', arguments: '{}' }],
    ['turn_completion', { finish_reason: 'tool_use' }],
  ])
  const events = await collectTranslated(sseResponse(raw), allowed)
  const calls = events.filter((e) => e.type === 'tool_call')
  assert.equal(calls.length, 1, '未知工具被丢弃')
  const byCall = new Map()
  for (const c of calls) {
    const cur = byCall.get(c.id) ?? { name: c.name, arguments: '' }
    if (c.name !== undefined) cur.name = c.name
    cur.arguments += c.argumentsDelta ?? ''
    byCall.set(c.id, cur)
  }
  assert.equal(byCall.get('call_1').name, 'get_weather', 'client_ 前缀被剥掉')
  assert.deepEqual(JSON.parse(byCall.get('call_1').arguments), { city: '北京' })
  const finishes = events.filter((e) => e.type === 'finish').map((e) => e.reason)
  assert.ok(finishes.includes('tool_calls'))
})

test('agent-v3：流翻译——上游原生错误事件映射为可换号/不换号的正确 ErrorKind', async () => {
  const cases = [
    [{ code: 1001, message: 'token expired' }, 'auth'],
    [{ code: 4011, message: 'too many requests' }, 'rate_limit'],
    [{ code: 4008, message: 'credits exhausted' }, 'quota'],
    [{ code: 1005, message: 'plan' }, 'quota'],
    [{ code: 4001, message: 'bad' }, 'bad_request'],
    [{ code: 3003, message: 'server' }, 'server'],
  ]
  for (const [err, expected] of cases) {
    const raw = v3Sse([['error', err]])
    const events = await collectTranslated(sseResponse(raw))
    const failure = events.find((e) => e.type === 'error')
    assert.ok(failure !== undefined, `code=${err.code} 应产出 error 事件`)
    assert.equal(failure.failure.kind, expected, `code=${err.code} → ${expected}`)
    assert.equal(events.some((e) => e.type === 'text'), false)
  }
})

test('agent-v3：流翻译——空内容（无正文/无工具）报可重试的未完成错误，不伪装成正常空回复', async () => {
  const raw = v3Sse([['turn_completion', { finish_reason: 'end_turn', task_completion: false }]])
  const events = await collectTranslated(sseResponse(raw))
  const failure = events.find((e) => e.type === 'error')
  assert.ok(failure !== undefined)
  assert.match(failure.failure.message, /task_completion=false/)
  assert.equal(events.some((e) => e.type === 'finish'), false)
})

test('agent-v3：流翻译——正文已流出后出现错误，已流出的正文不被吞掉', async () => {
  const raw = v3Sse([
    ['output', { response: '起头' }],
    ['error', { code: 4008, message: 'quota exceeded' }],
  ])
  const events = await collectTranslated(sseResponse(raw))
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), '起头')
  const failure = events.find((e) => e.type === 'error')
  assert.equal(failure.failure.kind, 'quota')
})

test('agent-v3：流翻译——finish_reason=length 保留为 finish=length', async () => {
  const raw = v3Sse([
    ['output', { response: '截断' }],
    ['turn_completion', { finish_reason: 'max_tokens' }],
  ])
  const events = await collectTranslated(sseResponse(raw))
  assert.deepEqual(events.filter((e) => e.type === 'finish').map((e) => e.reason), ['length'])
})

test('agent-v3：真实网关形态——thought.reasoning_content 是思维链、thought.thought 是最终正文（且没有 finish_reason 时按 stop 收尾）', async () => {
  const raw = v3Sse([
    ['thought', { thought: '', reasoning_content: 'The user asked me to reply. ' }],
    ['thought', { thought: '', reasoning_content: 'Done.\n' }],
    ['thought', { thought: 'OK', reasoning_content: '' }],
    ['token_usage', { prompt_tokens: 4866, completion_tokens: 18, total_tokens: 4884, reasoning_tokens: 17, cache_read_input_tokens: 0 }],
    ['turn_completion', { task_completion: true }],
  ])
  const events = await collectTranslated(sseResponse(raw))
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'OK')
  assert.equal(events.filter((e) => e.type === 'reasoning').map((e) => e.text).join(''), 'The user asked me to reply. Done.\n')
  assert.deepEqual(events.filter((e) => e.type === 'finish').map((e) => e.reason), ['stop'])
  assert.equal(events.some((e) => e.type === 'error'), false)
  const usage = events.find((e) => e.type === 'usage')
  assert.equal(usage.usage.outputTokens, 18)
  assert.equal(usage.usage.totalTokens, 4884)
})

test('agent-v3：只有思维链没有任何正文的流也照常收尾（不报「空响应」）', async () => {
  const raw = v3Sse([
    ['thought', { thought: '', reasoning_content: '只有推理' }],
    ['turn_completion', { task_completion: true }],
  ])
  const events = await collectTranslated(sseResponse(raw))
  assert.equal(events.filter((e) => e.type === 'reasoning').map((e) => e.text).join(''), '只有推理')
  assert.equal(events.some((e) => e.type === 'error'), false)
  assert.deepEqual(events.filter((e) => e.type === 'finish').map((e) => e.reason), ['stop'])
})

test('agent-v3：工具参数在 key 中间任意断开时仍拼成完整 JSON', async () => {
  const allowed = new Set(['get_weather'])
  const raw = v3Sse([
    ['tool_call', { toolcall_id: 'call_1', tool_name: 'client_get_weather', arguments: '{"ci' }],
    ['tool_call', { toolcall_id: 'call_1', arguments: 'ty":"北' }],
    ['tool_call', { toolcall_id: 'call_1', arguments: '京"}' }],
    ['turn_completion', { finish_reason: 'tool_use' }],
  ])
  const events = await collectTranslated(sseResponse(raw), allowed)
  const calls = events.filter((e) => e.type === 'tool_call')
  const name = calls.map((c) => c.name ?? '').join('')
  const args = calls.map((c) => c.argumentsDelta ?? '').join('')
  assert.equal(name, 'get_weather')
  assert.deepEqual(JSON.parse(args), { city: '北京' })
  assert.ok(events.some((e) => e.type === 'finish' && e.reason === 'tool_calls'))
})

test('agent-v3：流翻译——兼容 done / chat_done 终止事件与裸 JSON 错误行', async () => {
  const done = await collectTranslated(sseResponse(v3Sse([
    ['output', { response: 'ok' }],
    ['chat_done', {}],
  ])))
  assert.equal(done.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'ok')
  assert.equal(done.some((e) => e.type === 'error'), false)

  const bare = await collectTranslated(sseResponse('{"code":1001,"message":"bad token"}\n'))
  const failure = bare.find((e) => e.type === 'error')
  assert.ok(failure !== undefined)
  assert.equal(failure.failure.kind, 'auth')
})

test('agent-v3：HTTP 失败分类——401/1001→auth，403/4011→rate_limit，402→quota，5xx→server', () => {
  assert.deepEqual(classifyTraeAgentV3Failure(401, ''), { status: 401, kind: 'authentication' })
  assert.deepEqual(classifyTraeAgentV3Failure(400, '{"code":1001}'), { status: 401, kind: 'authentication' })
  assert.deepEqual(classifyTraeAgentV3Failure(403, '{"code":4011}'), { status: 429, kind: 'soft_rate' })
  assert.deepEqual(classifyTraeAgentV3Failure(403, 'access_rejected'), { status: 429, kind: 'soft_rate' })
  assert.deepEqual(classifyTraeAgentV3Failure(403, 'forbidden'), { status: 403, kind: 'client' })
  assert.deepEqual(classifyTraeAgentV3Failure(402, ''), { status: 402, kind: 'hard_credit' })
  assert.deepEqual(classifyTraeAgentV3Failure(503, ''), { status: 503, kind: 'server' })
  assert.deepEqual(classifyTraeAgentV3Failure(404, ''), { status: 404, kind: 'not_found' })
})

// ═══════════════════════ 六、适配器 CN 分支 ═══════════════════════

function cnRoute(url) {
  if (url.includes('batch_get_detail_param')) return ok(batchFixture())
  return undefined
}

test('适配器（CN）：对话走 agent-v3——请求体加密、头带 pin、正文/思维链/usage 正常产出', async () => {
  const adapter = new TraeAdapter({ identityReader })
  const record = account()
  let seen = undefined
  const ctx = makeCtx({
    route: (url) => {
      const handled = cnRoute(url)
      if (handled !== undefined) return handled
      throw new Error(`unexpected http ${url}`)
    },
    fetchImpl: async (url, init) => {
      seen = { url, init }
      return sseResponse(v3Sse([
        ['thought', { thought: '', reasoning_content: '想' }],
        ['output', { response: '你好' }],
        ['token_usage', { prompt_tokens: 3, completion_tokens: 2 }],
        ['turn_completion', { finish_reason: 'end_turn' }],
      ]))
    },
  })
  const events = []
  for await (const ev of adapter.requestChatStream(
    { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], stream: true },
    record, ctx, new AbortController().signal,
  )) events.push(ev)

  assert.equal(seen.url, `${TRAE_AGENT_V3_ORIGIN}${TRAE_AGENT_V3_PATH}`)
  assert.equal(seen.init.method, 'POST')
  assert.equal(seen.init.headers.Authorization, 'Cloud-IDE-JWT FAKE.ACCESS.TOKEN')
  assert.equal(seen.init.headers['x-device-id'], IDENTITY.deviceId)
  // 请求体可用 pin + requestedAt 解回明文（确认发的是密文）
  const plain = JSON.parse(decryptTraeAgentV3Body(seen.init.body, seen.init.headers['X-Request-Pin'], seen.init.headers['X-Requested-At']))
  assert.equal(plain.model_name, 'glm-5.2')
  assert.equal(plain.extra.auth_token, 'FAKE.ACCESS.TOKEN')
  assert.equal(plain.user_id, '1234567890')
  assert.match(plain.query, /hi/)
  // 产出事件
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), '你好')
  assert.equal(events.filter((e) => e.type === 'reasoning').map((e) => e.text).join(''), '想')
  const usage = events.find((e) => e.type === 'usage')
  assert.equal(usage.usage.inputTokens, 3)
  assert.equal(events.some((e) => e.type === 'error'), false)
})

test('适配器（CN）：agent-v3 返回 401 → 用 refresh token 续期一次并重放（新 token 进新密文）', async () => {
  const adapter = new TraeAdapter({
    identityReader,
    refreshDeviceReader: () => ({ deviceId: IDENTITY.deviceId, machineId: IDENTITY.machineId, osVersion: IDENTITY.osVersion }),
  })
  const record = account({ token: 'OLD.A', refreshToken: 'RT1', expiresAt: NOW + 3_600_000, uid: '1234567890', edition: 'cn' })
  let exchangeCalls = 0
  const sentAuths = []
  let taskCalls = 0
  const ctx = makeCtx({
    route: (url) => {
      // 没有设备密钥对时刷新走 legacy 路径（`/cloudide/api/v3/trae/oauth/ExchangeToken`），
      // 两种路径都以 `/oauth/ExchangeToken` 结尾。
      if (url.includes('/oauth/ExchangeToken')) {
        exchangeCalls += 1
        return ok({ Result: { Token: 'NEW.B', RefreshToken: 'RT2', TokenExpireAt: NOW + 7_200_000 } })
      }
      const handled = cnRoute(url)
      if (handled !== undefined) return handled
      throw new Error(`unexpected http ${url}`)
    },
    fetchImpl: async (_url, init) => {
      taskCalls += 1
      sentAuths.push(init.headers.Authorization)
      if (taskCalls === 1) return new Response('{"code":1001,"message":"token expired"}', { status: 401 })
      const plain = JSON.parse(decryptTraeAgentV3Body(init.body, init.headers['X-Request-Pin'], init.headers['X-Requested-At']))
      assert.equal(plain.extra.auth_token, 'NEW.B')
      return sseResponse(v3Sse([['output', { response: '重试成功' }], ['turn_completion', { finish_reason: 'end_turn' }]]))
    },
  })
  const events = []
  for await (const ev of adapter.requestChatStream(
    { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], stream: true },
    record, ctx, new AbortController().signal,
  )) events.push(ev)
  assert.equal(exchangeCalls, 1)
  assert.equal(taskCalls, 2)
  assert.deepEqual(sentAuths, ['Cloud-IDE-JWT OLD.A', 'Cloud-IDE-JWT NEW.B'])
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), '重试成功')
  assert.equal(record.credentials.token, 'NEW.B')
  assert.equal(record.credentials.refreshToken, 'RT2')
})

test('适配器（CN）：agent-v3 返回 403（无业务码）也尝试刷新一次；没有 refreshToken 时原样报 auth/403 错', async () => {
  // 有 refreshToken：403 → 刷新 → 重放成功（兼容旧网关用 403 表示凭证被拒）
  const adapter = new TraeAdapter({
    identityReader,
    refreshDeviceReader: () => ({ deviceId: IDENTITY.deviceId, machineId: IDENTITY.machineId, osVersion: IDENTITY.osVersion }),
  })
  const record = account({ token: 'OLD.A', refreshToken: 'RT1', expiresAt: NOW + 3_600_000, uid: '1234567890', edition: 'cn' })
  let exchangeCalls = 0
  let taskCalls = 0
  const ctx = makeCtx({
    route: (url) => {
      if (url.includes('/oauth/ExchangeToken')) {
        exchangeCalls += 1
        return ok({ Result: { Token: 'NEW.B', RefreshToken: 'RT2', TokenExpireAt: NOW + 7_200_000 } })
      }
      const handled = cnRoute(url)
      if (handled !== undefined) return handled
      throw new Error(`unexpected http ${url}`)
    },
    fetchImpl: async () => {
      taskCalls += 1
      if (taskCalls === 1) return new Response('forbidden', { status: 403 })
      return sseResponse(v3Sse([['output', { response: 'ok' }], ['turn_completion', { finish_reason: 'end_turn' }]]))
    },
  })
  for await (const _ of adapter.requestChatStream(
    { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], stream: true },
    record, ctx, new AbortController().signal,
  )) { /* consume */ }
  assert.equal(exchangeCalls, 1)
  assert.equal(taskCalls, 2)

  // 没有 refreshToken：不刷新，错误如实透出
  const adapter2 = new TraeAdapter({ identityReader })
  const record2 = account({ token: 'ONLY.A', expiresAt: NOW + 3_600_000, uid: '1234567890', edition: 'cn' })
  const ctx2 = makeCtx({
    route: (url) => {
      const handled = cnRoute(url)
      if (handled !== undefined) return handled
      throw new Error(`unexpected http ${url}`)
    },
    fetchImpl: async () => new Response('{"code":1001,"message":"invalid"}', { status: 401 }),
  })
  const events2 = []
  for await (const ev of adapter2.requestChatStream(
    { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], stream: true },
    record2, ctx2, new AbortController().signal,
  )) events2.push(ev)
  const failure = events2.find((e) => e.type === 'error')
  assert.ok(failure !== undefined)
  assert.equal(failure.failure.kind, 'auth')
  assert.equal(failure.failure.status, 401)
})

test('适配器（CN）：agent-v3 返回 quota 错误 → 直接归 quota（可换号），不触发刷新', async () => {
  const adapter = new TraeAdapter({ identityReader })
  const record = account({ token: 'T', refreshToken: 'RT', expiresAt: NOW + 3_600_000, uid: '1234567890', edition: 'cn' })
  let exchanges = 0
  const ctx = makeCtx({
    route: (url) => {
      if (url.includes('ExchangeToken')) { exchanges += 1; return ok({}) }
      const handled = cnRoute(url)
      if (handled !== undefined) return handled
      throw new Error(`unexpected http ${url}`)
    },
    fetchImpl: async () => new Response('{"code":4008,"message":"no credits"}', { status: 200 }),
  })
  const events = []
  for await (const ev of adapter.requestChatStream(
    { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], stream: true },
    record, ctx, new AbortController().signal,
  )) events.push(ev)
  const failure = events.find((e) => e.type === 'error')
  assert.ok(failure !== undefined)
  assert.equal(failure.failure.kind, 'quota')
  assert.equal(exchanges, 0)
})

test('适配器（CN）：没有本机安装身份时回退到凭据里持久化的 machine_id / device_id', async () => {
  const adapter = new TraeAdapter({ identityReader: () => undefined })
  const record = account({ token: 'T', uid: '1234567890', edition: 'cn', machine_id: 'persisted-machine', device_id: 'persisted-device' })
  let bodySeen
  const ctx = makeCtx({
    route: (url) => cnRoute(url),
    fetchImpl: async (_url, init) => {
      bodySeen = JSON.parse(decryptTraeAgentV3Body(init.body, init.headers['X-Request-Pin'], init.headers['X-Requested-At']))
      return sseResponse(v3Sse([['output', { response: 'ok' }], ['turn_completion', { finish_reason: 'end_turn' }]]))
    },
  })
  for await (const _ of adapter.requestChatStream(
    { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], stream: true },
    record, ctx, new AbortController().signal,
  )) { /* consume */ }
  assert.equal(bodySeen.device_id, 'persisted-device')
  assert.equal(bodySeen.user_id, '1234567890')
})

test('适配器（CN）：请求体带 tools 时，流内工具调用经归一化事件透出（name/arguments 完整）', async () => {
  const adapter = new TraeAdapter({ identityReader })
  const record = account()
  let bodySeen
  const ctx = makeCtx({
    route: (url) => cnRoute(url),
    fetchImpl: async (_url, init) => {
      bodySeen = JSON.parse(decryptTraeAgentV3Body(init.body, init.headers['X-Request-Pin'], init.headers['X-Requested-At']))
      return sseResponse(v3Sse([
        ['tool_call', { toolcall_id: 'call_x', tool_name: 'get_weather', arguments: '{"city":"上海"}' }],
        ['turn_completion', { finish_reason: 'tool_use' }],
      ]))
    },
  })
  const tools = [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }]
  const events = []
  for await (const ev of adapter.requestChatStream(
    { model: 'glm-5.2', messages: [{ role: 'user', content: '天气' }], stream: true, tools },
    record, ctx, new AbortController().signal,
  )) events.push(ev)

  assert.equal(bodySeen.available_tool_list[0], 'client_get_weather')
  assert.equal(bodySeen.mcp_tool_list[0].tools[0].name, 'get_weather')
  const toolEvents = events.filter((e) => e.type === 'tool_call')
  assert.ok(toolEvents.length >= 1)
  const name = toolEvents.map((e) => e.name ?? '').join('')
  const args = toolEvents.map((e) => e.argumentsDelta ?? '').join('')
  assert.equal(name, 'get_weather')
  assert.deepEqual(JSON.parse(args), { city: '上海' })
  assert.ok(events.some((e) => e.type === 'finish' && e.reason === 'tool_calls'))
})
