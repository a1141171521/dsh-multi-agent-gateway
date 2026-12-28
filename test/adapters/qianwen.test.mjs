/**
 * 千问办公（qianwen）适配器单测。
 *
 * ## fixture 出处（2026-11-21 本机真打，客户端 2.1.0）
 *
 * | fixture | 出处 |
 * |---|---|
 * | `MINT_BODY` | `POST /api/desktop-sessions` **201**（只带 `Authorization: Bearer <JWT>`）|
 * | `MINT_401` | 同上不带鉴权 → 401 `Request denied by JWT Auth check. JWT is missing.` |
 * | `ELIGIBLE_BODY` | `POST /api/marketing/eligibility/ensure` **200** `{eligibility:"eligible",…}` |
 * | `CLAIM_BODY` | claim 的信封形状（`{code:"ok",data:{…}}`，来自客户端 `benefitEnvelope`）|
 *
 * ⚠️ 没真打过的形状不编：claim 的**具体 benefici 内容**上游没回给我们看过，
 * 所以这里只测「把 claim_status / credits 翻成 TaskResult」这条映射。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { QianwenAdapter, QianwenIntlAdapter, QIANWEN_MODELS, QIANWEN_CAMPAIGN_ID } from '../../lib/adapters/qianwen.js'

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.x'

/** 造一个带内存 facts 的 ctx。 */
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

const record = (credentials = {}) => ({ id: 'qianwen:test', agentId: 'qianwen', label: 'test', credentials })

const MINT_BODY = {
  access_token: 'sk-mm-v1.test-token',
  base_url: 'https://api9.qwenwork.cn',
  expires_at_ms: Date.now() + 7_200_000,
  ttl_ms: 7_200_000,
  session_id: '00000000-0000-4000-8000-000000000000',
}

// 来源 fixture：2.3.4 桌面端 getDesktopOriginAttributionHeaders；真实账单单变量
// 对照确认 x-mm-client-request-source=qwenwork_desktop → source=desktop。
for (const Adapter of [QianwenAdapter, QianwenIntlAdapter]) {
  for (const protocol of ['chat', 'responses']) {
    test(`${new Adapter().id}：${protocol} 带桌面计量来源，每次调用使用独立轮次`, async () => {
      const calls = []
      let mintCalls = 0
      const ctx = makeCtx(async (url) => {
        assert.ok(url.endsWith('/api/desktop-sessions'))
        mintCalls++
        return { ok: true, status: 201, kind: 'none', headers: new Headers(), body: MINT_BODY, text: JSON.stringify(MINT_BODY) }
      }, {
        fetch: async (url, init) => {
          calls.push({ url, headers: new Headers(init.headers), body: JSON.parse(init.body), signal: init.signal })
          const sse = protocol === 'chat'
            ? 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'
            : 'data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":1}}}\n\n'
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        },
      })
      const adapter = new Adapter()
      const abort = new AbortController()
      const payload = { model: 'pro', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 }
      for (let index = 0; index < 2; index++) {
        // Responses 目前没有公开目录路由；直接验证保留的出站路径，防止后续启用时漏头。
        const stream = protocol === 'chat'
          ? adapter.requestChatStream(payload, record({ token: JWT }), ctx, abort.signal)
          : adapter.streamResponses(payload, { access: MINT_BODY.access_token, baseUrl: MINT_BODY.base_url }, ctx, abort.signal)
        const events = []
        for await (const event of stream) events.push(event)
        assert.ok(events.some(event => event.type === 'text' && event.text === 'OK'))
      }
      const deviceType = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : 'unknown'
      for (const call of calls) {
        assert.equal(call.url, `${MINT_BODY.base_url}/v1/${protocol === 'chat' ? 'chat/completions' : 'responses'}`)
        assert.equal(call.headers.get('authorization'), `Bearer ${MINT_BODY.access_token}`)
        assert.equal(call.headers.get('content-type'), 'application/json')
        assert.equal(call.headers.get('accept'), 'text/event-stream')
        assert.equal(call.headers.get('x-mm-client-request-source'), 'qwenwork_desktop')
        assert.equal(call.headers.get('x-mm-device-type'), deviceType)
        assert.match(call.headers.get('x-mm-client-request-id'), /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
        assert.match(call.headers.get('x-mm-client-trace-id'), /^[a-f0-9]{32}$/)
        assert.equal(call.body.model, payload.model)
        assert.equal(call.body.stream, true)
        assert.equal(call.body[protocol === 'chat' ? 'max_tokens' : 'max_output_tokens'], 16)
        assert.equal(call.signal, abort.signal)
      }
      assert.notEqual(calls[0].headers.get('x-mm-client-request-id'), calls[1].headers.get('x-mm-client-request-id'))
      assert.notEqual(calls[0].headers.get('x-mm-client-trace-id'), calls[1].headers.get('x-mm-client-trace-id'))
      assert.equal(mintCalls, protocol === 'chat' ? 1 : 0, '轮次独立不应导致已缓存 key 重签')
    })
  }
}

test('千问办公：余额与 OAuth 刷新请求允许公共 DNS 备选地址重试', async () => {
  const calls = []
  const http = async (url, init) => {
    calls.push({ url, fallback: init.publicDnsFallback })
    if (url.endsWith('/api/desktop-sessions')) {
      return { ok: true, status: 201, kind: 'none', headers: new Headers(), body: MINT_BODY, text: JSON.stringify(MINT_BODY) }
    }
    if (url.endsWith('/user/v2/quota')) {
      return { ok: true, status: 200, kind: 'none', headers: new Headers(), body: { code: 'ok', data: { remaining: 9.5, exceeded: false } }, text: '{}' }
    }
    if (url.endsWith('/auth/oauth/token')) {
      return { ok: true, status: 200, kind: 'none', headers: new Headers(), body: { access_token: 'fixture-native-token', refresh_token: 'fixture-refresh-2', expires_in: 3600 }, text: '{}' }
    }
    throw new Error('unexpected ' + url)
  }
  const ctx = makeCtx(http, { now: () => Date.now() })
  const adapter = new QianwenAdapter()
  const quota = await adapter.getQuota(record({ token: JWT }), ctx)
  assert.equal(quota.remaining, 9.5)
  const creds = { token: JWT, refreshToken: 'fixture-refresh', expiresAt: Date.now() - 1, authProtocol: 'native-oauth-iam-business', oauthClientId: 'qwenwork-desktop-app' }
  const refreshed = await adapter.getCredentials(record(creds), ctx)
  assert.equal(refreshed.token, 'fixture-native-token')
  const quotaCall = calls.find((c) => c.url.endsWith('/user/v2/quota'))
  const refreshCall = calls.find((c) => c.url.endsWith('/auth/oauth/token'))
  assert.equal(quotaCall.fallback, true)
  assert.equal(refreshCall.fallback, true)
})

test('千问办公：模型表与客户端目录一一对齐（13 个 mode，含 price_factor 倍率）', () => {
  assert.equal(QIANWEN_MODELS.length, 13)
  const ids = QIANWEN_MODELS.map((m) => m.id)
  assert.deepEqual(ids, [
    'flash', 'pro', 'qwen4-max', 'qwen3.8-max-preview', 'qwen3.8-flash', 'ling-3.1-flash',
    'deepseek-flash', 'deepseek-v4-pro', 'glm-5.3', 'glm-5.3-flash', 'kimi-k3.1-pro', 'minimax-m3.1-flash', 'step-5-preview',
  ])
  // GPT 槽位已按产品口径移除：客户端 UI 不展示的一律不出现
  assert.equal(ids.some((id) => id.startsWith('gpt')), false)
  const byId = new Map(QIANWEN_MODELS.map((m) => [m.id, m]))
  assert.equal(byId.get('pro').multiplier, 1)
  assert.equal(byId.get('flash').multiplier, 0.1)
  // 国内版目录与静态表都声明 DeepSeek-V4.1-Flash 支持图片；
  // 国际版曾出现 is_vl:false 的目录错误，这里锁住国内版不被带偏。
  assert.equal(byId.get('deepseek-flash').vl, true)
  assert.equal(byId.get('kimi-k3.1-pro').multiplier, 2.4)
})

test('千问办公：思考档位透传 reasoning_effort（核心层给什么就发什么）', async () => {
  const bodies = []
  const http = async (url) => {
    if (url.endsWith('/api/desktop-sessions')) {
      return { ok: true, status: 201, kind: 'none', headers: new Headers(), body: { access_token: 'sk-mm-v1.t', base_url: 'https://api9.example', expires_at_ms: Date.now() + 7_200_000, ttl_ms: 7_200_000 }, text: '{}' }
    }
    throw new Error('unexpected ' + url)
  }
  const ctx = makeCtx(http, {
    fetch: async (url, init) => {
      bodies.push(JSON.parse(init.body))
      const sse = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const adapter = new QianwenAdapter()
  for await (const _ of adapter.requestChatStream(
    { model: 'pro', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' },
    record({ token: JWT }),
    ctx,
    new AbortController().signal,
  )) {
    void _
  }
  assert.equal(bodies[0].reasoning_effort, 'high')
})

test('千问办公：错误分类（401/403/404/429/5xx/400）', () => {
  const adapter = new QianwenAdapter()
  assert.equal(adapter.detectError(401, null, new Headers()), 'auth')
  assert.equal(adapter.detectError(403, null, new Headers()), 'quota')
  assert.equal(adapter.detectError(404, null, new Headers()), 'not_found')
  assert.equal(adapter.detectError(429, null, new Headers()), 'rate_limit')
  assert.equal(adapter.detectError(503, null, new Headers()), 'server')
  // 未知模型也是 400 invalid_request（实测 qwen3-max / gpt-5.5）→ 归到 bad_request
  assert.equal(adapter.detectError(400, { error: { code: 'invalid_request' } }, new Headers()), 'bad_request')
})

test('千问办公：对话把 reasoning_content 与 content 分开透传，且 key 只签一次', async () => {
  const sse =
    'data: {"choices":[{"delta":{"reasoning_content":"想一下"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n' +
    'data: [DONE]\n\n'
  let mintCalls = 0
  const http = async (url) => {
    if (url.endsWith('/api/desktop-sessions')) {
      mintCalls++
      return { ok: true, status: 201, kind: 'none', headers: new Headers(), body: MINT_BODY, text: JSON.stringify(MINT_BODY) }
    }
    throw new Error(`unexpected http ${url}`)
  }
  const ctx = makeCtx(http, {
    fetch: async () =>
      new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  })
  const adapter = new QianwenAdapter()
  const run = async () => {
    const events = []
    for await (const event of adapter.requestChatStream(
      { model: 'qwen3.7-plus', messages: [{ role: 'user', content: 'hi' }] },
      record({ token: JWT }),
      ctx,
      new AbortController().signal,
    )) {
      events.push(event)
    }
    return events
  }
  const first = await run()
  assert.equal(first.some((e) => e.type === 'reasoning' && e.text === '想一下'), true)
  assert.equal(first.some((e) => e.type === 'text' && e.text === '你好'), true)
  await run()
  assert.equal(mintCalls, 1, '第二次对话应该复用 2 小时 key')
})

test('千问办公：资格 eligible → 出现「领取欢迎礼」，ineligible → 出现「完成首个任务」', async () => {
  const adapter = new QianwenAdapter()
  const eligible = async (url) => {
    assert.ok(url.includes('/api/marketing/eligibility/ensure'))
    return {
      ok: true,
      status: 200,
      kind: 'none',
      headers: new Headers(),
      body: { campaign_id: QIANWEN_CAMPAIGN_ID, eligibility: 'eligible', has_personal_account: true, should_redirect: false },
      text: '{}',
    }
  }
  const tasks = await adapter.fetchAvailableTasks(record({ token: JWT }), makeCtx(eligible))
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].id, `welcome-gift:${QIANWEN_CAMPAIGN_ID}`)
  assert.equal(tasks[0].kind, 'activity')

  const ineligible = async () => ({
    ok: true,
    status: 200,
    kind: 'none',
    headers: new Headers(),
    body: { campaign_id: QIANWEN_CAMPAIGN_ID, eligibility: 'ineligible' },
    text: '{}',
  })
  const tasks2 = await adapter.fetchAvailableTasks(record({ token: JWT }), makeCtx(ineligible))
  assert.equal(tasks2[0].id, 'first-task')
})

test('千问办公：领欢迎礼成功 → ok + credits，并写幂等事实', async () => {
  const adapter = new QianwenAdapter()
  const http = async (url) => {
    assert.ok(url.endsWith('/api/marketing/benefits/claim'))
    return {
      ok: true,
      status: 200,
      kind: 'none',
      headers: new Headers(),
      body: { code: 'ok', data: { campaign_id: QIANWEN_CAMPAIGN_ID, claim_status: 'succeeded', benefit: { credits: 100 } } },
      text: '{}',
    }
  }
  const ctx = makeCtx(http)
  const result = await adapter.executeTask(
    { id: `welcome-gift:${QIANWEN_CAMPAIGN_ID}`, title: '领取欢迎礼', kind: 'activity', params: { campaignId: QIANWEN_CAMPAIGN_ID } },
    record({ token: JWT }),
    ctx,
  )
  assert.equal(result.ok, true)
  assert.equal(result.credits, 100)
  assert.equal(ctx.factsStore.get('qianwen:gift:qianwen:test') !== undefined, true)

  // 「完成首个任务」不能假装成功
  const unsupported = await adapter.executeTask(
    { id: 'first-task', title: '完成首个任务', kind: 'activity', params: { campaignId: QIANWEN_CAMPAIGN_ID } },
    record({ token: JWT }),
    ctx,
  )
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.kind, 'unsupported')
})

test('千问办公：登录走浏览器设备流 —— 生成与客户端一致的那条 sign-in 链接', async () => {
  const adapter = new QianwenAdapter()
  const start = await adapter.beginLogin(
    makeCtx(async () => ({ ok: true, status: 200, kind: 'none', headers: new Headers(), body: {}, text: '{}' })),
  )
  // 浏览器授权 = runtime 的默认形态（不声明 local），链接必须打到 sign-in
  assert.equal(start.mode, undefined)
  const url = new URL(start.authUrl)
  assert.equal(url.origin + url.pathname, 'https://gateway.qwenwork.cn/users/sign-in')
  assert.equal(url.searchParams.get('biz_variant'), 'qoderwork')
  const callback = new URL(url.searchParams.get('oauth_callback'))
  assert.equal(callback.pathname, '/device/selectAccounts')
  assert.equal(callback.searchParams.get('client_id'), 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb')
  assert.equal(callback.searchParams.get('redirect_uri'), 'qwenwork-cn://')
  assert.equal(callback.searchParams.get('challenge_method'), 'S256')
  assert.equal((callback.searchParams.get('challenge') ?? '').length, 43)
  const state = start.state
  assert.equal(state.kind, 'device')
  assert.equal(typeof state.nonce, 'string')
})

test('千问办公：登录会话状态丢了要明确报错（不能当成成功）', async () => {
  const adapter = new QianwenAdapter()
  const outcome = await adapter.pollLogin(
    null,
    makeCtx(async () => ({ ok: true, status: 200, kind: 'none', headers: new Headers(), body: {}, text: '{}' })),
  )
  assert.equal(outcome.status, 'failed')
  assert.match(outcome.message, /重新点「登录」/)
})

test('千问办公：401 领取 → auth 且不可重试', async () => {
  const adapter = new QianwenAdapter()
  const http = async () => ({ ok: false, status: 401, kind: 'auth', headers: new Headers(), body: null, text: '' })
  const result = await adapter.executeTask(
    { id: 'welcome-gift:x', title: '领取欢迎礼', kind: 'activity', params: { campaignId: 'x' } },
    record({ token: JWT }),
    makeCtx(http),
  )
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'auth')
  assert.equal(result.retryable, false)
})
