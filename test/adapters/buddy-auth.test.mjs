import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BuddyAdapter, BUDDY_CN, BUDDY_INTL } from '../../lib/adapters/buddy.js'
import { GatewayRuntime } from '../../lib/runtime.js'
import { resolveConfig } from '../../lib/config.js'

const NOW = 1_800_000_000_000
const REFRESH = '/v2/plugin/auth/token/refresh'
const CONFIG = '/v3/config'
const CHAT = '/v2/chat/completions'
const QUOTA = '/v2/billing/meter/get-user-resource'
const catalog = { code: 0, data: { models: [{ id: 'cheap-model', name: 'Cheap', credits: 'x0.1', reasoning: { supportedEfforts: ['high'] } }] } }
const empty = { code: 0, data: { models: null } }
const balance = { code: 0, data: { Response: { Data: { Accounts: [] } } } }
const stream = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":1}}\n\ndata: [DONE]\n\n'
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const refreshed = (extra = {}) => json({ code: 0, data: { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600, ...extra } })
const quotaReply = () => json(balance)
const jwt = (exp) => `fixture.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.signature`

function fixture(product, credentials = {}) {
  const adapter = new BuddyAdapter(product)
  const record = { id: `${product.agentId}:fixture`, agentId: product.agentId, label: 'fixture', enabled: true, credentials: { token: 'old-access', uid: 'fixture-uid', ...credentials }, createdAt: 0, updatedAt: 0 }
  const calls = [], patches = [], logs = [], store = new Map()
  let handler = async (path) => path === CONFIG ? json(catalog) : path === QUOTA ? quotaReply() : new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  const send = async (url, init = {}) => {
    const call = { path: new URL(url).pathname, ...init, headers: Object.fromEntries(new Headers(init.headers)) }
    calls.push(call)
    return handler(call.path, call)
  }
  const log = { debug(){}, info(){}, error(m){logs.push(m)}, warn(m){logs.push(m)} }
  const ctx = {
    config: { upstream: { apiBaseUrl: '' }, requestTimeoutMs: 5000 }, now: () => NOW, log,
    cache: { get: k => store.get(k), set: (k,v) => store.set(k,v), delete: k => store.delete(k), keys: () => [...store.keys()] },
    fetch: send,
    http: async (url, init) => {
      const response = await send(url, init)
      const text = await response.text()
      const body = JSON.parse(text)
      return { ok: response.ok, status: response.status, body, text, headers: response.headers, kind: adapter.detectError(response.status, body, response.headers) }
    },
    onCredentialsRefreshed: (id, patch) => patches.push({ id, patch: { ...patch } }),
  }
  const chat = async (signal = new AbortController().signal) => {
    const events = []
    for await (const e of adapter.requestChatStream({ model: 'cheap-model', messages: [{ role: 'user', content: 'hello' }] }, record, ctx, signal)) events.push(e)
    return events
  }
  return { adapter, record, ctx, calls, patches, logs, store, chat, setHandler(fn) { handler = fn } }
}

for (const product of [BUDDY_CN, BUDDY_INTL]) {
  test(`${product.agentId}: catalog sends login uid and all enterprise identity headers`, async () => {
    const h = fixture(product, { enterpriseId: 'fixture-enterprise' })
    const list = await h.adapter.getModelMetaList(h.record, h.ctx)
    assert.equal(list[0].multiplier, 0.1)
    const headers = h.calls[0].headers
    assert.equal(headers['x-user-id'], 'fixture-uid')
    assert.equal(headers['x-enterprise-id'], 'fixture-enterprise')
    assert.equal(headers['x-tenant-id'], 'fixture-enterprise')
    assert.equal(headers['x-domain'], product.apiDomain)
    assert.equal(headers['user-agent'], product.userAgent, 'identity fix preserves the established catalog channel')
  })

  for (const body of [empty, { code: 0, data: { models: [] } }, { code: 6004, data: catalog.data }]) {
    test(`${product.agentId}: empty/error catalog is fallback and preserves reasoning facts: ${JSON.stringify(body)}`, async () => {
      const h = fixture(product)
      await h.adapter.getModelMetaList(h.record, h.ctx)
      const before = structuredClone([...h.store])
      h.setHandler(() => json(body))
      assert.ok((await h.adapter.getModelMetaList(h.record, h.ctx)).length > 0)
      assert.equal(h.adapter.modelListSource(), 'fallback')
      assert.deepEqual([...h.store], before)
      assert.ok(h.logs.some(m => /回退/.test(m)))
    })
  }

  test(`${product.agentId}: quota and chat accept persisted uid; enterprise headers require uid`, async () => {
    const h = fixture(product, { enterpriseId: 'fixture-enterprise' })
    await h.adapter.getQuota(h.record, h.ctx)
    await h.chat()
    for (const { headers } of h.calls) assert.equal(headers['x-user-id'], 'fixture-uid')
    const missing = fixture(product, { uid: '', enterpriseId: 'fixture-enterprise' })
    await missing.adapter.getModelMetaList(missing.record, missing.ctx)
    await missing.adapter.getQuota(missing.record, missing.ctx)
    for (const { headers } of missing.calls) {
      assert.equal(headers['x-user-id'], undefined)
      assert.equal(headers['x-enterprise-id'], undefined)
      assert.equal(headers['x-tenant-id'], undefined)
    }
  })

  test(`${product.agentId}: config 200 with nonempty models never authenticates a fake token`, async () => {
    const h = fixture(product)
    h.setHandler(path => path === CONFIG ? json(catalog) : json({ code: 12153, msg: 'invalid token' }, 401))
    const result = await h.adapter.validateCredentials(h.record, h.ctx)
    assert.equal(result.ok, false)
    assert.equal(result.kind, 'auth')
    assert.equal(h.calls.filter(c => c.path === CHAT).length, 1)
  })

  test(`${product.agentId}: real minimal streamed response validates, empty 200 stays unknown`, async () => {
    const h = fixture(product)
    const result = await h.adapter.validateCredentials(h.record, h.ctx)
    assert.equal(result.ok, true)
    const call = h.calls.find(c => c.path === CHAT)
    assert.equal(JSON.parse(call.body).max_tokens, 1)
    assert.equal(JSON.parse(call.body).model, 'cheap-model')
    h.setHandler(path => path === CONFIG ? json(empty) : new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    const unknown = await h.adapter.validateCredentials(h.record, h.ctx)
    assert.equal(unknown.ok, false)
    assert.equal(unknown.kind, 'unknown')
  })

  test(`${product.agentId}: empty and zero usage envelopes never authenticate by themselves`, async () => {
    for (const usage of [{}, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }]) {
      const h = fixture(product)
      h.setHandler(path => path === CONFIG ? json(catalog) : new Response(`data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`))
      const result = await h.adapter.validateCredentials(h.record, h.ctx)
      assert.equal(result.ok, false)
      assert.equal(result.kind, 'unknown')
    }
  })

  test(`${product.agentId}: near-expiry refresh uses headers and persists rotated credentials before catalog`, async () => {
    const h = fixture(product, { refreshToken: 'old-refresh', expiresAt: NOW + 20_000, enterpriseId: 'fixture-enterprise' })
    h.setHandler(path => path === REFRESH ? refreshed({ domain: product.apiDomain }) : json(catalog))
    await h.adapter.getModelMetaList(h.record, h.ctx)
    assert.deepEqual(h.calls.map(c => c.path), [REFRESH, CONFIG])
    const first = h.calls[0]
    assert.equal(first.method, 'POST')
    assert.equal(first.headers['x-refresh-token'], 'old-refresh')
    assert.equal(first.headers['x-auth-refresh-source'], 'workbuddy')
    assert.equal(first.headers['x-user-id'], 'fixture-uid')
    assert.equal(first.headers['x-domain'], product.apiDomain)
    assert.equal(first.body, undefined, 'refresh token is carried in headers only')
    assert.equal(h.calls[1].headers.authorization, 'Bearer new-access')
    assert.equal(h.record.credentials.refreshToken, 'new-refresh')
    assert.equal(h.record.credentials.expiresAt, NOW + 3600_000)
    assert.equal(h.record.credentials.uid, 'fixture-uid')
    assert.equal(h.patches.length, 1)
    assert.equal(h.patches[0].patch.refreshToken, 'new-refresh')
  })

  test(`${product.agentId}: chat, quota, tasks and check-in enter proactive refresh before sending business request`, async () => {
    const actions = [h => h.chat(), h => h.adapter.getQuota(h.record, h.ctx)]
    if (product.hasGrowthTasks) actions.push(h => h.adapter.fetchAvailableTasks(h.record, h.ctx))
    if (product.hasDailyCheckin) actions.push(h => h.adapter.checkIn(h.record, h.ctx))
    for (const action of actions) {
      const h = fixture(product, { refreshToken: 'old-refresh', expiresAt: NOW - 1000 })
      h.setHandler(path => path === REFRESH ? refreshed() : path === CHAT ? new Response(stream) : path === QUOTA ? quotaReply() : path.endsWith('/tasks') ? json({ code: 0, data: { tasks: [] } }) : json({ code: 0, data: { today_checked_in: true } }))
      await action(h)
      assert.equal(h.calls[0].path, REFRESH)
      for (const call of h.calls.slice(1)) assert.equal(call.headers.authorization, 'Bearer new-access')
    }
  })

  test(`${product.agentId}: JWT exp fallback refreshes, valid and manual credentials stay unchanged`, async () => {
    const h = fixture(product, { token: jwt((NOW - 1000) / 1000), refreshToken: 'old-refresh' })
    h.setHandler(path => path === REFRESH ? refreshed() : json(catalog))
    await h.adapter.getModelMetaList(h.record, h.ctx)
    assert.equal(h.calls[0].path, REFRESH)
    for (const creds of [{ refreshToken: 'old-refresh', expiresAt: NOW + 900_000 }, { expiresAt: NOW - 1000 }, { refreshToken: 'old-refresh' }]) {
      const fresh = fixture(product, creds)
      await fresh.adapter.getModelMetaList(fresh.record, fresh.ctx)
      assert.deepEqual(fresh.calls.map(c => c.path), [CONFIG])
    }
  })

  test(`${product.agentId}: concurrent catalog/quota/chat refresh once per account`, async () => {
    const h = fixture(product, { refreshToken: 'old-refresh', expiresAt: NOW - 1 })
    let release
    const gate = new Promise(resolve => { release = resolve })
    h.setHandler(async path => {
      if (path === REFRESH) { await gate; return refreshed() }
      return path === CONFIG ? json(catalog) : path === QUOTA ? quotaReply() : new Response(stream)
    })
    const jobs = [h.adapter.getModelMetaList(h.record, h.ctx), h.adapter.getQuota(h.record, h.ctx), h.chat()]
    await Promise.resolve()
    assert.equal(h.calls.filter(c => c.path === REFRESH).length, 1)
    release()
    await Promise.all(jobs)
    assert.equal(h.patches.length, 1)
    for (const call of h.calls.filter(c => c.path !== REFRESH)) assert.equal(call.headers.authorization, 'Bearer new-access')
  })

  test(`${product.agentId}: auth rejection retries once with rotated token, preserving payload and signal`, async () => {
    const h = fixture(product, { refreshToken: 'old-refresh' })
    h.setHandler((path, call) => path === REFRESH ? refreshed() : call.headers.authorization === 'Bearer old-access' ? json({ code: 12153, msg: 'token expired' }, 401) : new Response(stream))
    const signal = new AbortController().signal
    const events = await h.chat(signal)
    assert.equal(events.some(e => e.type === 'error'), false)
    assert.deepEqual(h.calls.map(c => c.path), [CHAT, REFRESH, CHAT])
    assert.equal(h.calls[0].body, h.calls[2].body)
    assert.equal(h.calls[0].signal, signal)
    assert.equal(h.calls[2].signal, signal)
    assert.equal(h.calls[2].headers.authorization, 'Bearer new-access')
  })

  test(`${product.agentId}: quota business auth error triggers refresh; unrelated rejection does not`, async () => {
    const h = fixture(product, { refreshToken: 'old-refresh' })
    h.setHandler((path, call) => path === REFRESH ? refreshed() : call.headers.authorization === 'Bearer old-access' ? json({ code: 401, msg: 'invalid token' }) : quotaReply())
    const quota = await h.adapter.getQuota(h.record, h.ctx)
    assert.equal(quota.error, undefined)
    assert.deepEqual(h.calls.map(c => c.path), [QUOTA, REFRESH, QUOTA])
    const restricted = fixture(product, { refreshToken: 'old-refresh' })
    restricted.setHandler(() => json({ code: 11140, msg: '账号存在异常行为' }, 403))
    const events = await restricted.chat()
    assert.equal(events.find(e => e.type === 'error').failure.kind, 'risk_control')
    assert.equal(restricted.calls.length, 1)
  })

  test(`${product.agentId}: refresh response failures retain old credentials and cool repeated attempts`, async () => {
    for (const reply of [() => json({ code: 12153 }, 401), () => json({ code: 9, data: { accessToken: 'invalid-new' } }), () => json({ code: 0, data: {} })]) {
      const h = fixture(product, { refreshToken: 'old-refresh', expiresAt: NOW - 1 })
      h.setHandler(path => path === REFRESH ? reply() : json(catalog))
      const before = { ...h.record.credentials }
      await h.adapter.getModelMetaList(h.record, h.ctx)
      await h.adapter.getModelMetaList(h.record, h.ctx)
      assert.deepEqual(h.record.credentials, before)
      assert.equal(h.patches.length, 0)
      assert.equal(h.calls.filter(c => c.path === REFRESH).length, 1)
      assert.equal(h.logs.join('').includes('old-refresh'), false)
    }
  })

  test(`${product.agentId}: missing refresh rotation retains old refresh token and a new login wins races`, async () => {
    const h = fixture(product, { refreshToken: 'old-refresh', expiresAt: NOW - 1 })
    h.setHandler(path => path === REFRESH ? refreshed({ refreshToken: '' }) : json(catalog))
    await h.adapter.getModelMetaList(h.record, h.ctx)
    assert.equal(h.record.credentials.refreshToken, 'old-refresh')
    const raced = fixture(product, { refreshToken: 'old-refresh', expiresAt: NOW - 1 })
    raced.setHandler(path => {
      if (path === REFRESH) { raced.record.credentials = { token: 'manual-new-login', uid: 'new-uid' }; return refreshed() }
      return json(catalog)
    })
    await raced.adapter.getModelMetaList(raced.record, raced.ctx)
    assert.equal(raced.record.credentials.token, 'manual-new-login')
    assert.equal(raced.patches.length, 0)
  })
}

test('WorkBuddy autoRefresh reflects implemented path and usable credential fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mag-buddy-auto-refresh-'))
  const adapter = new BuddyAdapter(BUDDY_CN)
  const config = resolveConfig({ dataDir: dir }, { knownAgentIds: [adapter.id], defaultDataDir: dir })
  const runtime = new GatewayRuntime({ config, adapters: [adapter], dshLogger: { debug(){},info(){},warn(){},error(){} } })
  try {
    for (const [credentials, expected] of [[{ token: 't', refreshToken: 'r' }, true], [{ token: 't' }, false], [{ refreshToken: 'r' }, false]]) {
      const { record } = fixture(BUDDY_CN, credentials)
      record.credentials = credentials
      assert.equal(runtime.publicAccount(record).autoRefresh, expected)
    }
  } finally { runtime.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test('CN static fallback omits stale hy3 variants while a live account catalog remains authoritative', async () => {
  const h = fixture(BUDDY_CN)
  h.setHandler(() => json(empty))
  const fallback = await h.adapter.getModelMetaList(h.record, h.ctx)
  assert.equal(fallback.some(m => ['hy3', 'hy3-x'].includes(m.id)), false)
  h.setHandler(() => json({ code: 0, data: { models: [{ id: 'hy3', credits: 'x0.2' }] } }))
  const live = await h.adapter.getModelMetaList(h.record, h.ctx)
  assert.equal(live[0].id, 'hy3')
  assert.equal(h.adapter.modelListSource(), 'live')
})

for (const kind of ['quota', 'risk_control', 'rate_limit', 'auth']) {
  test(`refresh callback persists rotation and preserves ${kind} dialogue verdict appropriately`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mag-buddy-refresh-health-'))
    const adapter = new BuddyAdapter(BUDDY_CN)
    const config = resolveConfig({ dataDir: dir }, { knownAgentIds: [adapter.id], defaultDataDir: dir })
    const logger = { debug(){}, info(){}, warn(){}, error(){} }
    const runtime = new GatewayRuntime({ config, adapters: [adapter], dshLogger: logger })
    let restarted
    try {
      const record = runtime.accounts.add({ agentId: adapter.id, label: 'fixture', credentials: { token: 'old-access', uid: 'fixture-uid', refreshToken: 'old-refresh', expiresAt: NOW - 1 } })
      runtime.accounts.markFailure(record.id, { kind, message: 'existing dialogue verdict', at: NOW }, 1, 24 * 3600_000, NOW)
      const before = structuredClone(runtime.accounts.health(record.id))
      const ctx = runtime.contextOf(adapter.id)
      ctx.now = () => NOW
      ctx.http = async (url) => {
        assert.ok(url.endsWith(REFRESH))
        const response = refreshed()
        const body = await response.json()
        return { ok: true, status: 200, body, headers: response.headers, text: JSON.stringify(body), kind: 'none' }
      }
      ctx.fetch = async () => json(empty)
      await adapter.getModelMetaList(record, ctx)
      assert.equal(adapter.modelListSource(), 'fallback')
      if (kind === 'auth') assert.equal(runtime.accounts.health(record.id).state, 'ok')
      else assert.deepEqual(runtime.accounts.health(record.id), before)
      runtime.dispose()
      restarted = new GatewayRuntime({ config, adapters: [adapter], dshLogger: logger })
      assert.equal(restarted.accounts.get(record.id).credentials.token, 'new-access')
      assert.equal(restarted.accounts.get(record.id).credentials.refreshToken, 'new-refresh')
      assert.equal(restarted.accounts.get(record.id).credentials.uid, 'fixture-uid')
      if (kind !== 'auth') assert.deepEqual(restarted.accounts.health(record.id), before)
    } finally { restarted?.dispose(); runtime.dispose(); rmSync(dir, { recursive: true, force: true }) }
  })
}
