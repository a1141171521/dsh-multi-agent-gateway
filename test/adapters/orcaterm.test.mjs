/**
 * OrcaTerm（`orcaterm`）适配器单测。
 *
 * ## fixture 出处
 *
 * 全部取自 2026-11-27 的真机抓包（`OrcaTerm Global 1.6.7` + WebView2 远程调试，
 * 抓的是 Rust 侧 `plugin:http` 的 IPC 载荷），再用 `fetch` 直连复现：
 *
 * | fixture | 出处 |
 * |---|---|
 * | `CONV_OK` | `POST /assistant/conversation` **200** `{code:0,data:{id:…}}` |
 * | `SSE_DONE` | `POST /assistant/chat` **200** `text/event-stream`，帧里有 `content` / `reasoningContent` |
 * | `SSE_NOT_LOADED` | `TokenHub/hy4` 逐字返回 `data: [ERROR]: [LLM_ERROR]: LLM(TokenHub/hy4) is not loaded.` |
 *
 * ⚠️ 不编造上游没给过的东西：这一版上游**没有** usage 帧、**没有**额度接口，
 * 所以这里也不测这两项（适配器如实声明成不支持）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { OrcatermAdapter, ORCATERM_MODELS } from '../../lib/adapters/orcaterm.js'

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

function makeCtx(fetchImpl, extra = {}) {
  const facts = new Map()
  return {
    config: { upstream: {} },
    log: silent,
    http: async () => ({ ok: false, status: 599, kind: 'unknown', headers: new Headers(), body: null, text: '' }),
    cache: { get: () => undefined, set() {}, delete() {}, keys: () => [] },
    facts: { get: (k) => facts.get(k), set: (k, v) => facts.set(k, v) },
    now: () => Date.now(),
    fetch: fetchImpl,
    ...extra,
    factsStore: facts,
  }
}

const record = (credentials = { token: 'jwt-abc', userId: 'fixture-orcaterm-user' }) => ({
  id: 'orcaterm:test',
  agentId: 'orcaterm',
  label: 'test',
  credentials,
})

const CONV_OK = JSON.stringify({ code: 0, data: { id: 'conv-1' }, message: 'OK' })

function sseResponse(frames, done = true) {
  const body = frames.map((f) => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : '')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** 一次 completion 动作被拆成多帧（真机就是这样逐字吐的）。 */
function completionFrames(answer) {
  const json = JSON.stringify({ action: 'completion', thinking: '想一想', taskCompletion: answer })
  const mid = Math.floor(json.length / 2)
  return [
    { id: 'm1', content: json.slice(0, mid), reasoningContent: '', reasoning: false, type: 'ai', code: 0 },
    { id: 'm1', content: '', reasoningContent: '先想一下', reasoning: true, type: 'ai', code: 0 },
    { id: 'm1', content: json.slice(mid), reasoningContent: '', reasoning: false, type: 'ai', code: 0 },
  ]
}

/** 收集一次对话的全部事件。 */
async function run(adapter, payload, ctx, signal = new AbortController().signal) {
  const events = []
  for await (const event of adapter.requestChatStream(payload, record(), ctx, signal)) events.push(event)
  return events
}

test('OrcaTerm：模型表与客户端选择器一一对齐（9 项，hy4 标注未加载）', () => {
  assert.equal(ORCATERM_MODELS.length, 9)
  assert.deepEqual(
    ORCATERM_MODELS.map((m) => m.id),
    [
      'TokenHub/hy4',
      'TokenHub/hy3',
      'TokenHub/kimi-k3',
      'TokenHub/glm-5.3-flash',
      'TokenHub/glm-5.3',
      'TokenHub/glm-5.2',
      'TokenHub/deepseek-v4.1-flash',
      'TokenHub/deepseek-v4-flash',
      'TokenHub/deepseek-v4-pro',
    ],
  )
  const hy4 = ORCATERM_MODELS.find((m) => m.id === 'TokenHub/hy4')
  assert.equal(hy4.loaded, false, 'hy4 上游没加载，必须标注')
  assert.equal(ORCATERM_MODELS.filter((m) => m.loaded).length, 8)
})

test('OrcaTerm：目录里带 TokenHub/ 前缀、思考档位 low/high/max、倍率按限时免费记 0', async () => {
  const adapter = new OrcatermAdapter()
  const list = await adapter.getModelMetaList(record(), makeCtx(async () => new Response('')))
  assert.equal(list.length, 9)
  for (const item of list) {
    assert.equal(item.agentId, 'orcaterm')
    assert.equal(item.agentName, 'OrcaTerm')
    assert.equal(item.multiplier, 0)
    assert.equal(item.multiplierSource, 'client:限时免费')
    assert.deepEqual(item.reasoningEfforts, ['low', 'high', 'max'])
    assert.equal(item.reasoning, true)
  }
})

test('OrcaTerm：思考档位原样透传（low / max 都进 modelDesc.kwargs）', async () => {
  const bodies = []
  const adapter = new OrcatermAdapter()
  for (const effort of ['low', 'max']) {
    const ctx = makeCtx(async (url, init) => {
      if (String(url).includes('/assistant/conversation')) return new Response(CONV_OK, { status: 200 })
      bodies.push(JSON.parse(init.body))
      return sseResponse(completionFrames('好'))
    })
    await run(adapter, { model: 'TokenHub/kimi-k3', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: effort }, ctx)
  }
  assert.equal(bodies[0].user.setting.modelDesc.kwargs.reasoning_effort, 'low')
  assert.equal(bodies[1].user.setting.modelDesc.kwargs.reasoning_effort, 'max')
  assert.equal(bodies[0].user.setting.model, 'TokenHub/kimi-k3')
})

test('OrcaTerm：用户原话必须包进 ACP 信封（直接塞文本会被上游当成空消息）', async () => {
  const bodies = []
  const headers = []
  const adapter = new OrcatermAdapter()
  const ctx = makeCtx(async (url, init) => {
    headers.push(init.headers)
    if (String(url).includes('/assistant/conversation')) return new Response(CONV_OK, { status: 200 })
    bodies.push(JSON.parse(init.body))
    return sseResponse(completionFrames('好'))
  })
  await run(adapter, { model: 'TokenHub/kimi-k3', messages: [{ role: 'user', content: '你好' }] }, ctx)
  const envelope = JSON.parse(bodies[0].input.input)
  assert.equal(envelope._format, 'acp-prompt')
  assert.equal(envelope.version, 1)
  assert.deepEqual(envelope.prompt, [{ type: 'text', text: '你好' }])
  assert.equal(bodies[0].input.type, 'start')
  assert.equal(bodies[0].stream, true)
  assert.equal(bodies[0].conversationId, 'cid-conv-1-orcaterm')
  // 回归：少了 content-type，上游会回 JSON 而不是 SSE（真机踩过）
  for (const h of headers) assert.equal(h['content-type'], 'application/json')
})

test('OrcaTerm：流式帧里的思维链单独发，正文从 JSON 动作里取 taskCompletion', async () => {
  const adapter = new OrcatermAdapter()
  const ctx = makeCtx(async (url) => {
    if (String(url).includes('/assistant/conversation')) return new Response(CONV_OK, { status: 200 })
    return sseResponse(completionFrames('收到，已经处理完了。'))
  })
  const events = await run(adapter, { model: 'TokenHub/kimi-k3', messages: [{ role: 'user', content: 'hi' }] }, ctx)
  const reasoning = events.filter((e) => e.type === 'reasoning').map((e) => e.text).join('')
  const text = events.filter((e) => e.type === 'text').map((e) => e.text).join('')
  assert.equal(reasoning, '先想一下')
  assert.equal(text, '收到，已经处理完了。')
  assert.equal(events.at(-1).type, 'finish')
})

test('OrcaTerm：action=ask 时把 question 与 options 一起给出', async () => {
  const adapter = new OrcatermAdapter()
  const ctx = makeCtx(async (url) => {
    if (String(url).includes('/assistant/conversation')) return new Response(CONV_OK, { status: 200 })
    return sseResponse([
      { id: 'm', content: JSON.stringify({ action: 'ask', thinking: '要问清楚', question: '你想查哪台机器？', options: ['本机', '远程'] }), reasoning: false, type: 'ai', code: 0 },
    ])
  })
  const events = await run(adapter, { model: 'TokenHub/kimi-k3', messages: [{ role: 'user', content: '查一下' }] }, ctx)
  const text = events.filter((e) => e.type === 'text').map((e) => e.text).join('')
  assert.match(text, /你想查哪台机器/)
  assert.match(text, /1\. 本机/)
  assert.match(text, /2\. 远程/)
})

test('OrcaTerm：action=review 想调它自己的工具时，如实说「代跑不了」而不是假装成功', async () => {
  const adapter = new OrcatermAdapter()
  const ctx = makeCtx(async (url) => {
    if (String(url).includes('/assistant/conversation')) return new Response(CONV_OK, { status: 200 })
    return sseResponse([
      { id: 'm', content: JSON.stringify({ action: 'review', tool: { name: 'fetch', type: 'mcp', args: { url: 'https://x' } } }), reasoning: false, type: 'ai', code: 0 },
    ])
  })
  const events = await run(adapter, { model: 'TokenHub/kimi-k3', messages: [{ role: 'user', content: '查天气' }] }, ctx)
  const text = events.filter((e) => e.type === 'text').map((e) => e.text).join('')
  assert.match(text, /fetch/)
  assert.match(text, /无法代跑|执行不了/)
})

test('OrcaTerm：hy4 上游未加载 → 直接给 not_found，不发请求', async () => {
  let calls = 0
  const adapter = new OrcatermAdapter()
  const ctx = makeCtx(async () => {
    calls += 1
    return new Response(CONV_OK, { status: 200 })
  })
  const events = await run(adapter, { model: 'TokenHub/hy4', messages: [{ role: 'user', content: 'hi' }] }, ctx)
  assert.equal(calls, 0)
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'error')
  assert.equal(events[0].failure.kind, 'not_found')
  assert.match(events[0].failure.message, /未加载|not loaded/)
})

test('OrcaTerm：上游逐字返回 [ERROR] not loaded 时也要报成 not_found（不静默空转）', async () => {
  const adapter = new OrcatermAdapter()
  const ctx = makeCtx(async (url) => {
    if (String(url).includes('/assistant/conversation')) return new Response(CONV_OK, { status: 200 })
    return sseResponse(['[ERROR]: [LLM_ERROR]: LLM(TokenHub/hy4) is not loaded.'])
  })
  const events = await run(adapter, { model: 'TokenHub/kimi-k3', messages: [{ role: 'user', content: 'hi' }] }, ctx)
  assert.equal(events[0].type, 'error')
  assert.equal(events[0].failure.kind, 'not_found')
})

test('OrcaTerm：建会话 401 → auth 错误，提示重新登录客户端', async () => {
  const adapter = new OrcatermAdapter()
  const ctx = makeCtx(async () => new Response('{"code":401}', { status: 401 }))
  const events = await run(adapter, { model: 'TokenHub/kimi-k3', messages: [{ role: 'user', content: 'hi' }] }, ctx)
  assert.equal(events[0].type, 'error')
  assert.equal(events[0].failure.kind, 'auth')
  assert.match(events[0].failure.message, /重新登录|登录态/)
})

test('OrcaTerm：同一段历史复用上游会话，只发最后一句（不再建会话）', async () => {
  const conversations = []
  const chatBodies = []
  const adapter = new OrcatermAdapter()
  const ctx = makeCtx(async (url, init) => {
    if (String(url).includes('/assistant/conversation')) {
      conversations.push(1)
      return new Response(CONV_OK, { status: 200 })
    }
    chatBodies.push(JSON.parse(init.body))
    return sseResponse(completionFrames('第一轮回答'))
  })

  const first = [{ role: 'user', content: '第一句' }]
  await run(adapter, { model: 'TokenHub/kimi-k3', messages: first }, ctx)
  assert.equal(conversations.length, 1)

  const second = [
    { role: 'user', content: '第一句' },
    { role: 'assistant', content: '第一轮回答' },
    { role: 'user', content: '第二句' },
  ]
  await run(adapter, { model: 'TokenHub/kimi-k3', messages: second }, ctx)
  assert.equal(conversations.length, 1, '第二轮应复用会话')
  assert.equal(JSON.parse(chatBodies[1].input.input).prompt[0].text, '第二句')
})

test('OrcaTerm：detectError 分类（401/403/404/429/5xx/0）', () => {
  const adapter = new OrcatermAdapter()
  const headers = new Headers()
  assert.equal(adapter.detectError(401, null, headers), 'auth')
  assert.equal(adapter.detectError(403, null, headers), 'quota')
  assert.equal(adapter.detectError(404, null, headers), 'not_found')
  assert.equal(adapter.detectError(429, null, headers), 'rate_limit')
  assert.equal(adapter.detectError(502, null, headers), 'server')
  assert.equal(adapter.detectError(0, null, headers), 'network')
})

test('OrcaTerm：没有 token 且本机没有客户端时，报 auth 并说清楚去哪登录', async () => {
  const adapter = new OrcatermAdapter()
  const ctx = makeCtx(async () => new Response(''), { factsStore: new Map() })
  // 本机装了客户端时 data.bin 是真存在的，所以这里把 APPDATA 指到空目录，模拟「没装」。
  const saved = process.env.APPDATA
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaterm-nohome-'))
  process.env.APPDATA = empty
  try {
    const events = []
    for await (const event of adapter.requestChatStream({ model: 'TokenHub/kimi-k3', messages: [{ role: 'user', content: 'hi' }] }, record({}), ctx, new AbortController().signal)) {
      events.push(event)
    }
    assert.equal(events[0].type, 'error')
    assert.equal(events[0].failure.kind, 'auth')
    assert.match(events[0].failure.message, /OrcaTerm/)
  } finally {
    process.env.APPDATA = saved
    fs.rmSync(empty, { recursive: true, force: true })
  }
})
