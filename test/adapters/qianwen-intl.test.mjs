/**
 * 千问办公国际版（qianwen-intl）适配器单测。
 *
 * 真机证据（2026-11-22，本机 QwenWork 2.0.0 / build 2.0.0-26111901）：
 * - `POST https://gateway.qwenwork.ai/api/desktop-sessions` → 201，base_url = api1.qwenwork.ai
 * - `GET https://gateway.qwenwork.ai/api/desktop/chat-modes` → 200，schema_version 2，11 条
 * - `GET https://qwenwork.ai/user/v2/quota` → 200
 * - `POST {base_url}/v1/chat/completions` 流式 200，含 reasoning_content；tools 200。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  QianwenAdapter,
  QianwenIntlAdapter,
  QIANWEN_INTL_MODELS,
  qianwenIntlAppPaths,
} from '../../lib/adapters/qianwen.js'

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.x'

function makeCtx(http, extra = {}) {
  const facts = new Map()
  return {
    config: { upstream: {} },
    log: silent,
    http,
    cache: { get: () => undefined, set() {}, delete() {}, keys: () => [] },
    facts: { get: (k) => facts.get(k), set: (k, v) => facts.set(k, v) },
    now: () => Date.now(),
    ...extra,
    factsStore: facts,
  }
}

const record = (credentials = {}) => ({ id: 'qianwen-intl:test', agentId: 'qianwen-intl', label: 'test', credentials })

const MINT_BODY = {
  access_token: 'sk-mm-v1.intl-token',
  base_url: 'https://api1.qwenwork.ai',
  expires_at_ms: Date.now() + 7_200_000,
  ttl_ms: 7_200_000,
  session_id: '00000000-0000-4000-8000-000000000000',
}

const LIVE_CATALOG = {
  schema_version: 2,
  catalog: [
    {
      key: 'qwen3.8-flash',
      i18n: { display_name: { zh: '实时标准', en: 'Live Standard' }, description: { zh: '实时描述' } },
      price_factor: 0.2,
      is_reasoning: true,
      is_vl: true,
      max_input_tokens: 500000,
      enable: true,
    },
    {
      key: 'gpt-6.1-sol',
      i18n: { display_name: { zh: '实时旗舰' } },
      price_factor: 2,
      is_reasoning: true,
      is_vl: true,
      max_input_tokens: 1000000,
      enable: true,
    },
    {
      key: 'glm-5.3',
      i18n: { display_name: { zh: '高级' } },
      price_factor: 1,
      is_reasoning: true,
      is_vl: false,
      enable: true,
    },
    {
      key: 'glm-5.3',
      i18n: { display_name: { zh: '重复 GLM' } },
      price_factor: 9,
      enable: true,
    },
    {
      key: 'brand-new-model',
      i18n: { display_name: { zh: '新模型' } },
      price_factor: 0.5,
      is_reasoning: true,
      is_vl: false,
      enable: true,
    },
  ],
}

test('千问国际版：模型表与官方 catalog 对齐（去重后 9 个，保留首条 glm-5.3）', () => {
  assert.equal(QIANWEN_INTL_MODELS.length, 9)
  assert.deepEqual(
    QIANWEN_INTL_MODELS.map((m) => m.id),
    [
      'qwen3.8-flash',
      'glm-5.3',
      'gpt-6.1-sol',
      'qwen4-max',
      'qwen3.8-max',
      'deepseek-flash',
      'glm-5.3-flash',
      'kimi-k3.1-pro',
      'minimax-m3.1-flash',
    ],
  )
  const byId = new Map(QIANWEN_INTL_MODELS.map((m) => [m.id, m]))
  // catalog 里 glm-5.3 出现两次（高级 / GLM-5.3），客户端保留第一条。
  assert.equal(byId.get('glm-5.3').name, '高级')
  assert.equal(byId.get('glm-5.3').multiplier, 1)
  assert.equal(byId.get('qwen3.8-flash').multiplier, 0.1)
  assert.equal(byId.get('qwen3.8-max').multiplier, 1.9)
  assert.equal(byId.get('kimi-k3.1-pro').multiplier, 2.6)
  assert.deepEqual(byId.get('gpt-6.1-sol').efforts, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(byId.get('minimax-m3.1-flash').efforts, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  // 上游目录对 deepseek-flash 标 is_vl:false，但真机 image_url 请求 200；
  // 静态兜底也必须按实测声明图片能力，否则目录失败时又会退回纯文本。
  assert.equal(byId.get('deepseek-flash').vl, true)
})

test('千问国际版：身份、路径与国内版分开', () => {
  const adapter = new QianwenIntlAdapter()
  assert.equal(adapter.id, 'qianwen-intl')
  assert.equal(adapter.name, '千问办公国际版')
  const paths = qianwenIntlAppPaths()
  assert.match(paths.dir, /QwenWork$/)
  assert.match(paths.auth, /QwenWork[\\/]auth-v2\.dat$/)
})

test('千问国际版：换 key 走 gateway.qwenwork.ai，对话走 mint 返回的 base_url', async () => {
  const calls = []
  const http = async (url, init) => {
    calls.push({ url, init })
    if (url === 'https://gateway.qwenwork.ai/api/desktop-sessions') {
      return { ok: true, status: 201, kind: 'none', headers: new Headers(), body: MINT_BODY, text: JSON.stringify(MINT_BODY) }
    }
    throw new Error(`unexpected http ${url}`)
  }
  let chatBody
  const ctx = makeCtx(http, {
    fetch: async (url, init) => {
      chatBody = JSON.parse(init.body)
      const sse = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const adapter = new QianwenIntlAdapter()
  for await (const _ of adapter.requestChatStream(
    { model: 'qwen3.8-flash', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' },
    record({ token: JWT }),
    ctx,
    new AbortController().signal,
  )) {
    void _
  }
  assert.equal(calls[0].url, 'https://gateway.qwenwork.ai/api/desktop-sessions')
  assert.equal(new Headers(calls[0].init.headers).get('x-qwenwork-version'), '2.0.0')
  assert.equal(chatBody.model, 'qwen3.8-flash')
  assert.equal(chatBody.reasoning_effort, 'high')
  assert.equal(chatBody.stream, true)
})

test('千问国际版：gpt-6.1-sol 不支持的 none 档会被丢弃，不会发成 400', async () => {
  const http = async (url) => {
    if (url.endsWith('/api/desktop-sessions')) {
      return { ok: true, status: 201, kind: 'none', headers: new Headers(), body: MINT_BODY, text: JSON.stringify(MINT_BODY) }
    }
    throw new Error(`unexpected http ${url}`)
  }
  let chatBody
  const ctx = makeCtx(http, {
    fetch: async (_url, init) => {
      chatBody = JSON.parse(init.body)
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const adapter = new QianwenIntlAdapter()
  for await (const _ of adapter.requestChatStream(
    { model: 'gpt-6.1-sol', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'none' },
    record({ token: JWT }),
    ctx,
    new AbortController().signal,
  )) {
    void _
  }
  assert.equal('reasoning_effort' in chatBody, false)
})

test('千问国际版：模型元数据按模型声明 efforts，不把七档一刀切', async () => {
  const adapter = new QianwenIntlAdapter()
  const list = await adapter.getModelMetaList(record({ token: JWT }), makeCtx(async () => { throw new Error('no http') }))
  const gpt = list.find((m) => m.id === 'gpt-6.1-sol')
  const minimax = list.find((m) => m.id === 'minimax-m3.1-flash')
  const flash = list.find((m) => m.id === 'qwen3.8-flash')
  assert.equal(gpt.reasoningEfforts.includes('none'), false)
  assert.equal(minimax.reasoningEfforts.includes('none'), false)
  assert.equal(flash.reasoningEfforts.includes('none'), true)
  assert.equal(gpt.contextWindow, 1_000_000)
})

test('千问国际版：模型目录实时拉取，重复 key 保留首条，未知模型不编造档位', async () => {
  const calls = []
  const http = async (url) => {
    calls.push(url)
    return {
      ok: true,
      status: 200,
      kind: 'none',
      headers: new Headers(),
      body: LIVE_CATALOG,
      text: JSON.stringify(LIVE_CATALOG),
    }
  }
  const adapter = new QianwenIntlAdapter()
  const list = await adapter.getModelMetaList(record({ token: JWT }), makeCtx(http))
  assert.equal(calls[0], 'https://gateway.qwenwork.ai/api/desktop/chat-modes')
  assert.deepEqual(list.map((m) => m.id), ['qwen3.8-flash', 'gpt-6.1-sol', 'glm-5.3', 'brand-new-model'])
  assert.equal(list[0].name, '实时标准')
  assert.equal(list[0].description, '实时描述')
  assert.equal(list[0].multiplier, 0.2)
  assert.equal(list[0].contextWindow, 500000)
  assert.equal(list[1].name, '实时旗舰')
  assert.equal(list[1].reasoningEfforts.includes('none'), false)
  // 第二个 glm-5.3 是重复项，保留首条「高级」和 ×1
  assert.equal(list[2].name, '高级')
  assert.equal(list[2].multiplier, 1)
  // 静态表里没有的新模型可以出现，但不会凭空声明思考档位
  assert.equal(list[3].name, '新模型')
  assert.deepEqual(list[3].reasoningEfforts, [])
  assert.equal(adapter.modelListSource(), 'live')
})

test('千问国际版：目录接口失败时回退静态表，不把选择器清空', async () => {
  const adapter = new QianwenIntlAdapter()
  const list = await adapter.getModelMetaList(record({ token: JWT }), makeCtx(async () => ({
    ok: false,
    status: 500,
    kind: 'server',
    headers: new Headers(),
    body: { error: 'boom' },
    text: '{"error":"boom"}',
  })))
  assert.equal(list.length, QIANWEN_INTL_MODELS.length)
  assert.equal(list[0].id, 'qwen3.8-flash')
  assert.equal(adapter.modelListSource(), 'fallback')
})

test('千问国内版：也能实时拉同一套 chat-modes 目录', async () => {
  const calls = []
  const http = async (url) => {
    calls.push(url)
    return {
      ok: true,
      status: 200,
      kind: 'none',
      headers: new Headers(),
      body: {
        qwork: [
          { key: 'flash', i18n: { display_name: { zh: '实时标准' } }, price_factor: 0.1, is_reasoning: true, is_vl: true, enable: true },
          { key: 'cn-new-model', i18n: { display_name: { zh: '国内新模型' } }, price_factor: 0.3, is_reasoning: true, is_vl: false, enable: true },
        ],
      },
      text: '{}',
    }
  }
  const adapter = new QianwenAdapter()
  const list = await adapter.getModelMetaList(record({ token: JWT }), makeCtx(http))
  assert.equal(calls[0], 'https://gateway.qwenwork.cn/api/desktop/chat-modes')
  assert.deepEqual(list.map((m) => m.id), ['flash', 'cn-new-model'])
  assert.equal(list[0].name, '实时标准')
  assert.equal(list[1].name, '国内新模型')
  assert.equal(adapter.modelListSource(), 'live')
})

test('千问国际版：余额接口走 qwenwork.ai/user/v2/quota', async () => {
  let called
  const http = async (url) => {
    called = url
    return {
      ok: true,
      status: 200,
      kind: 'none',
      headers: new Headers(),
      body: { code: 'ok', data: { remaining: 698.8343, exceeded: false } },
      text: '{"code":"ok"}',
    }
  }
  const adapter = new QianwenIntlAdapter()
  const quota = await adapter.getQuota(record({ token: JWT }), makeCtx(http))
  assert.equal(called, 'https://qwenwork.ai/user/v2/quota')
  assert.equal(quota.remaining, 698.8343)
  assert.equal(quota.unit, 'usd')
})

test('千问国际版：目录 is_vl=false 的 DeepSeek-V4.1-Flash 仍按实测声明图片输入', async () => {
  const catalog = {
    schema_version: 2,
    catalog: [
      {
        key: 'deepseek-flash',
        i18n: { display_name: { zh: 'DeepSeek-V4.1-Flash' }, description: { zh: '视觉推理，擅长编程与智能体任务' } },
        price_factor: 0.2,
        is_reasoning: true,
        // 上游目录的实际值；真机带 image_url 请求仍返回 200 且 usage.image_tokens=184。
        is_vl: false,
        max_input_tokens: 1000000,
        enable: true,
      },
      {
        key: 'glm-5.3',
        i18n: { display_name: { zh: '高级' } },
        price_factor: 1,
        is_reasoning: true,
        is_vl: false,
        enable: true,
      },
    ],
  }
  const http = async () => ({
    ok: true,
    status: 200,
    kind: 'none',
    headers: new Headers(),
    body: catalog,
    text: JSON.stringify(catalog),
  })
  const adapter = new QianwenIntlAdapter()
  const list = await adapter.getModelMetaList(record({ token: JWT }), makeCtx(http))
  const deepseek = list.find((m) => m.id === 'deepseek-flash')
  const glm = list.find((m) => m.id === 'glm-5.3')
  assert.deepEqual(deepseek.inputModalities, ['text', 'image'])
  assert.deepEqual(glm.inputModalities, ['text'])
})

test('千问国际版：没有欢迎礼接口时活动任务如实为空', async () => {
  const adapter = new QianwenIntlAdapter()
  assert.deepEqual(await adapter.fetchAvailableTasks(record({ token: JWT }), makeCtx(async () => {
    throw new Error('should not call http')
  })), [])
})
