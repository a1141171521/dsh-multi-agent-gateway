import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GatewayRuntime } from '../lib/runtime.js'
import { resolveConfig } from '../lib/config.js'
import { QianwenAdapter, QianwenIntlAdapter } from '../lib/adapters/qianwen.js'
import { RaccoonAdapter } from '../lib/adapters/raccoon.js'

const NOW = 1_800_000_000_000
const JWT = 'e30.' + Buffer.from(JSON.stringify({ exp: NOW / 1000 + 7200 })).toString('base64url') + '.fixture'
const silent = { debug() {}, info() {}, warn() {}, error() {} }
const constructors = [QianwenAdapter, QianwenIntlAdapter, RaccoonAdapter]
const json = (body, status = 200, kind = 'none') => ({ ok: status >= 200 && status < 300, status, kind, headers: new Headers(), body, text: JSON.stringify(body) })
const stream = () => new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
const mint = (key = 'fixture-key') => json({ access_token: key, base_url: 'https://fixture.invalid', ttl_ms: 7_200_000 }, 201)
const rotated = (patch = {}) => json({ device_token: JWT + '-rotated', refresh_token: 'fixture-refresh-2', expires_in: 7200, ...patch })
function catalog(id, name) {
  return id === 'raccoon'
    ? { code: 0, data: { categories: [{ type: 'chat', models: [{ name, billing_effective_multiplier: 0.1 }] }] } }
    : { schema_version: 2, catalog: [{ key: name, price_factor: 0.1, enable: true }] }
}
function harness(Adapter) {
  const dir = mkdtempSync(join(tmpdir(), 'mag-platform-regression-'))
  const adapter = Adapter === RaccoonAdapter ? new Adapter({ authFileCandidates: [] }) : new Adapter()
  const id = adapter.id
  const config = resolveConfig({ dataDir: dir, agents: { [id]: { enabled: true, visible: true, models: { mode: 'all' } } } }, { knownAgentIds: [id], defaultDataDir: dir })
  const runtime = new GatewayRuntime({ config, adapters: [adapter], dshLogger: silent })
  const record = runtime.accounts.add({ agentId: id, label: 'fixture', credentials: { token: JWT } })
  const ctx = runtime.contextOf(id)
  let now = NOW
  ctx.now = () => now
  ctx.http = async () => assert.fail('Unexpected HTTP request')
  ctx.fetch = async () => assert.fail('Unexpected model request')
  const close = () => { runtime.dispose(); rmSync(dir, { recursive: true, force: true }) }
  return { adapter, id, runtime, record, ctx, close, config, setNow(value) { now = value } }
}
async function chat(h, signal = new AbortController().signal) {
  const events = []
  for await (const e of h.adapter.requestChatStream({ model: 'fixture-model', messages: [{ role: 'user', content: 'fixture' }] }, h.record, h.ctx, signal)) events.push(e)
  return events
}

for (const Adapter of constructors) {
  const id = new Adapter().id
  test(`${id}: force refresh reaches the upstream through both caches`, async () => {
    const h = harness(Adapter)
    try {
      let version = 1, calls = 0
      h.ctx.http = async () => { calls++; return json(catalog(id, `fixture-v${version}`)) }
      assert.equal((await h.runtime.modelsOf(id, true))[0].id, 'fixture-v1')
      version = 2
      assert.equal((await h.runtime.modelsOf(id))[0].id, 'fixture-v1')
      assert.equal(calls, 1)
      assert.equal((await h.runtime.modelsOf(id, true))[0].id, 'fixture-v2')
      assert.equal(calls, 2)
    } finally { h.close() }
  })
  test(`${id}: directory success does not clear risk health`, async () => {
    const h = harness(Adapter)
    try {
      h.runtime.accounts.markFailure(h.record.id, { kind: 'risk_control', message: 'fixture risk', at: NOW }, 1, 60_000, NOW)
      const before = structuredClone(h.runtime.accounts.health(h.record.id))
      h.ctx.http = async () => json(catalog(id, 'fixture-live'))
      await h.runtime.modelsOf(id, true)
      assert.deepEqual(h.runtime.accounts.health(h.record.id), before)
    } finally { h.close() }
  })
  for (const kind of ['quota', 'rate_limit', 'risk_control']) {
    test(`${id}: credential-only probe preserves ${kind} health`, async () => {
      const h = harness(Adapter)
      try {
        h.runtime.accounts.markFailure(h.record.id, { kind, message: 'fixture health', at: NOW }, 1, 60_000, NOW)
        const before = structuredClone(h.runtime.accounts.health(h.record.id))
        h.ctx.http = async () => id === 'raccoon' ? json({ code: 0, data: { available_points: 0 } }) : mint()
        const result = await h.runtime.testAccount(h.record.id)
        assert.equal(result.ok, true)
        assert.equal(result.scope, 'credentials')
        assert.equal(result.healthRestored, false)
        assert.deepEqual(h.runtime.accounts.health(h.record.id), before)
      } finally { h.close() }
    })
  }
  test(`${id}: credential probe can clear a prior auth error`, async () => {
    const h = harness(Adapter)
    try {
      h.runtime.accounts.markFailure(h.record.id, { kind: 'auth', message: 'fixture auth', at: NOW }, 1, 60_000, NOW)
      h.ctx.http = async () => id === 'raccoon' ? json({ code: 0, data: { available_points: 0 } }) : mint()
      assert.equal((await h.runtime.testAccount(h.record.id)).healthRestored, true)
      assert.equal(h.runtime.accounts.health(h.record.id).lastError, undefined)
    } finally { h.close() }
  })
  test(`${id}: manual recovery keeps a prior model limitation`, async () => {
    const h = harness(Adapter)
    try {
      h.runtime.accounts.markFailure(h.record.id, { kind: 'risk_control', message: 'fixture risk', at: 1 }, 1, 1, 1)
      h.ctx.http = async () => id === 'raccoon' ? json({ code: 0, data: { available_points: 9 } }) : mint()
      const result = await h.runtime.recoverNow()
      assert.equal(result.restored, 0)
      assert.equal(h.runtime.accounts.health(h.record.id).lastError.kind, 'risk_control')
    } finally { h.close() }
  })
}

for (const Adapter of [QianwenAdapter, QianwenIntlAdapter]) {
  const id = new Adapter().id
  test(`${id}: refresh rotates credentials before a request, using the regional gateway`, async () => {
    const h = harness(Adapter)
    try {
      h.record.credentials = { token: JWT, refreshToken: 'fixture-refresh-1', expiresAt: NOW - 1 }
      const calls = []
      h.ctx.http = async (url, init) => {
        calls.push({ url, init })
        assert.equal(url, `${h.adapter.profile.defaultApiOrigin}/api/v1/deviceToken/refresh`)
        assert.equal(init.method, 'POST')
        assert.deepEqual(JSON.parse(init.body), { refresh_token: 'fixture-refresh-1' })
        assert.equal(new Headers(init.headers).has('authorization'), false)
        return rotated()
      }
      assert.equal(h.runtime.publicAccount(h.record).autoRefresh, true)
      const next = await h.adapter.getCredentials(h.record, h.ctx)
      assert.equal(next.token, JWT + '-rotated')
      assert.equal(next.refreshToken, 'fixture-refresh-2')
      assert.equal(h.record.credentials.refreshAttempt, undefined)
      assert.equal(calls.length, 1)
      h.runtime.dispose()
      const restarted = new GatewayRuntime({ config: h.config, adapters: [new Adapter()], dshLogger: silent })
      try {
        assert.equal(restarted.accounts.get(h.record.id).credentials.token, next.token)
        assert.equal(restarted.accounts.get(h.record.id).credentials.refreshToken, next.refreshToken)
      } finally { restarted.dispose() }
    } finally { h.close() }
  })
  test(`${id}: same-account refresh is single-flight`, async () => {
    const h = harness(Adapter)
    try {
      h.record.credentials = { token: JWT, refreshToken: 'fixture-refresh', expiresAt: NOW - 1 }
      let calls = 0, release
      const gate = new Promise(resolve => { release = resolve })
      h.ctx.http = async () => { calls++; await gate; return rotated() }
      const first = h.adapter.getCredentials(h.record, h.ctx)
      const second = h.adapter.getCredentials(h.record, h.ctx)
      await Promise.resolve(); release()
      const values = await Promise.all([first, second])
      assert.equal(calls, 1)
      assert.equal(values[0].token, values[1].token)
    } finally { h.close() }
  })
  test(`${id}: rejected refresh is retained as a re-login requirement`, async () => {
    const h = harness(Adapter)
    try {
      h.record.credentials = { token: JWT, refreshToken: 'fixture-refresh', expiresAt: NOW - 1 }
      let calls = 0
      h.ctx.http = async () => { calls++; return json({ error: 'invalid_grant' }, 400) }
      await assert.rejects(h.adapter.getCredentials(h.record, h.ctx), /refresh failed/)
      await assert.rejects(h.adapter.getCredentials(h.record, h.ctx), /sign in again/)
      assert.equal(calls, 1)
      assert.equal(h.runtime.publicAccount(h.record).autoRefresh, false)
    } finally { h.close() }
  })
  test(`${id}: 5xx preserves credentials and observes refresh cooldown`, async () => {
    const h = harness(Adapter)
    try {
      h.record.credentials = { token: JWT, refreshToken: 'fixture-refresh', expiresAt: NOW - 1 }
      let calls = 0
      h.ctx.http = async () => { calls++; return json({ message: 'fixture outage' }, 503) }
      await assert.rejects(h.adapter.getCredentials(h.record, h.ctx))
      await assert.rejects(h.adapter.getCredentials(h.record, h.ctx))
      assert.equal(calls, 1)
      assert.equal(h.record.credentials.refreshToken, 'fixture-refresh')
      h.setNow(NOW + 5001)
      await assert.rejects(h.adapter.getCredentials(h.record, h.ctx))
      assert.equal(calls, 2)
    } finally { h.close() }
  })
  test(`${id}: unknown or malformed rotation outcome is never replayed after restart`, async () => {
    const h = harness(Adapter)
    try {
      h.record.credentials = { token: JWT, refreshToken: 'fixture-refresh', expiresAt: NOW - 1 }
      h.ctx.http = async () => json({ device_token: 'fixture-new-but-incomplete' })
      await assert.rejects(h.adapter.getCredentials(h.record, h.ctx), /incomplete rotation/)
      h.runtime.dispose()
      const restarted = new GatewayRuntime({ config: h.config, adapters: [new Adapter()], dshLogger: silent })
      try {
        const ctx = restarted.contextOf(id)
        ctx.now = () => NOW
        ctx.http = async () => assert.fail('A rotation with unknown outcome must not be replayed')
        await assert.rejects(restarted.registry.get(id).getCredentials(restarted.accounts.get(h.record.id), ctx), /sign in again/)
      } finally { restarted.dispose() }
    } finally { h.close() }
  })
  test(`${id}: late refresh cannot overwrite manually replaced credentials`, async () => {
    const h = harness(Adapter)
    try {
      h.record.credentials = { token: JWT, refreshToken: 'fixture-refresh', expiresAt: NOW - 1 }
      let release
      h.ctx.http = () => new Promise(resolve => { release = resolve })
      const pending = h.adapter.getCredentials(h.record, h.ctx)
      await Promise.resolve(); await Promise.resolve()
      h.runtime.accounts.setCredentials(h.record.id, { token: 'fixture-manual-new', refreshToken: 'fixture-manual-refresh' })
      release(rotated())
      await assert.rejects(pending, /Credentials changed/)
      assert.equal(h.record.credentials.token, 'fixture-manual-new')
    } finally { h.close() }
  })
  test(`${id}: key 401 remints once, replays once, then caches the working key`, async () => {
    const h = harness(Adapter)
    try {
      let mints = 0, chats = 0
      h.ctx.http = async () => mint(`fixture-key-${++mints}`)
      h.ctx.fetch = async (_url, init) => {
        chats++
        const access = new Headers(init.headers).get('authorization')
        return access === 'Bearer fixture-key-1' ? new Response('{}', { status: 401 }) : stream()
      }
      assert.ok((await chat(h)).some(e => e.type === 'text'))
      assert.ok((await chat(h)).some(e => e.type === 'text'))
      assert.equal(mints, 2)
      assert.equal(chats, 3)
    } finally { h.close() }
  })
  test(`${id}: persistent key 401 stops after one replay and invalidates the rejected key`, async () => {
    const h = harness(Adapter)
    try {
      let mints = 0, chats = 0
      h.ctx.http = async () => mint(`fixture-key-${++mints}`)
      h.ctx.fetch = async () => { chats++; return new Response('{}', { status: 401 }) }
      assert.equal((await chat(h)).find(e => e.type === 'error').failure.kind, 'auth')
      assert.equal(mints, 2)
      assert.equal(chats, 2)
      assert.equal(h.ctx.facts.get(`${id}:mint:${h.record.id}`), undefined)
    } finally { h.close() }
  })
  test(`${id}: concurrent cold requests share one model-key mint`, async () => {
    const h = harness(Adapter)
    try {
      let mints = 0
      h.ctx.http = async () => { mints++; return mint() }
      h.ctx.fetch = async () => stream()
      await Promise.all([chat(h), chat(h)])
      assert.equal(mints, 1)
    } finally { h.close() }
  })
  test(`${id}: business failure with a nonempty catalog is fallback, not live`, async () => {
    const h = harness(Adapter)
    try {
      h.ctx.http = async () => json({ ...catalog(id, 'fixture-ghost'), code: 401 })
      const list = await h.adapter.getModelMetaList(h.record, h.ctx, { force: true })
      assert.equal(list.some(m => m.id === 'fixture-ghost'), false)
      assert.equal(h.adapter.modelListSource(), 'fallback')
    } finally { h.close() }
  })
}

for (const body of [
  { code: 200003, message: 'authorization_verify_error' },
  { code: 200001, message: 'authorization_empty_error' },
  { code: 0, data: {} },
  {},
]) {
  test(`raccoon: HTTP 200 invalid balance is not a successful probe (${JSON.stringify(body)})`, async () => {
    const h = harness(RaccoonAdapter)
    try {
      h.ctx.http = async () => json(body)
      const result = await h.adapter.validateCredentials(h.record, h.ctx)
      assert.equal(result.ok, false)
      assert.equal(result.kind, body.code && body.code !== 0 ? 'auth' : 'unknown')
    } finally { h.close() }
  })
}

test('raccoon: HTTP 200 auth business code preserves the upstream quota error', async () => {
  const h = harness(RaccoonAdapter)
  try {
    h.ctx.http = async () => json({ code: 200003, message: 'authorization_verify_error' })
    const quota = await h.adapter.getQuota(h.record, h.ctx)
    assert.match(quota.error, /200003.*authorization_verify_error/)
    assert.equal(quota.remaining, undefined)
  } finally { h.close() }
})

for (const Adapter of [QianwenAdapter, QianwenIntlAdapter]) {
  const id = new Adapter().id
  test(`${id}: an unknown expiry refreshes once on a real API 401`, async () => {
    const h = harness(Adapter)
    try {
      h.record.credentials = { token: 'fixture-opaque-login', refreshToken: 'fixture-refresh' }
      let rotations = 0, quotaCalls = 0
      h.ctx.http = async (url, init) => {
        if (url.endsWith('/deviceToken/refresh')) { rotations++; return rotated() }
        assert.ok(url.endsWith('/user/v2/quota'))
        quotaCalls++
        return new Headers(init.headers).get('authorization') === 'Bearer fixture-opaque-login'
          ? json({}, 401, 'auth') : json({ code: 'ok', data: { remaining: 9 } })
      }
      assert.equal((await h.adapter.getQuota(h.record, h.ctx)).remaining, 9)
      assert.equal(rotations, 1)
      assert.equal(quotaCalls, 2)
    } finally { h.close() }
  })
  test(`${id}: unsupported refresh protocols are not advertised`, async () => {
    const h = harness(Adapter)
    try {
      h.record.credentials = { token: JWT, refreshToken: 'fixture-refresh', authProtocol: 'fixture-unknown-protocol' }
      assert.equal(h.runtime.publicAccount(h.record).autoRefresh, false)
      assert.equal((await h.adapter.getCredentials(h.record, h.ctx)).token, JWT)
    } finally { h.close() }
  })
  test(`${id}: 403 model risk is not reminted or relabeled as quota`, async () => {
    const h = harness(Adapter)
    try {
      let mints = 0
      h.ctx.http = async () => { mints++; return mint() }
      h.ctx.fetch = async () => new Response('{"message":"abnormal request detected by risk control"}', { status: 403 })
      assert.equal((await chat(h)).find(e => e.type === 'error').failure.kind, 'risk_control')
      assert.equal(mints, 1)
    } finally { h.close() }
  })
  test(`${id}: manual credential replacement invalidates the model-key identity`, async () => {
    const h = harness(Adapter)
    try {
      let mints = 0
      h.ctx.http = async () => mint(`fixture-key-${++mints}`)
      h.ctx.fetch = async () => stream()
      await chat(h)
      h.runtime.accounts.setCredentials(h.record.id, { token: 'fixture-different-login' })
      await chat(h)
      assert.equal(mints, 2)
    } finally { h.close() }
  })
  test(`${id}: cancellation after a 401 prevents the replay`, async () => {
    const h = harness(Adapter)
    try {
      let mints = 0, chats = 0
      const abort = new AbortController()
      h.ctx.http = async () => { mints++; return mint() }
      h.ctx.fetch = async () => { chats++; abort.abort(); return new Response('{}', { status: 401 }) }
      const events = await chat(h, abort.signal)
      assert.equal(events.find(e => e.type === 'error').failure.kind, 'aborted')
      assert.equal(chats, 1)
      assert.equal(mints, 1)
    } finally { h.close() }
  })
  test(`${id}: refresh intent preserves auth health until rotated credentials arrive`, async () => {
    const h = harness(Adapter)
    try {
      h.record.credentials = { token: JWT, refreshToken: 'fixture-refresh', expiresAt: NOW - 1 }
      h.runtime.accounts.markFailure(h.record.id, { kind: 'auth', message: 'fixture auth', at: NOW }, 1, 60_000, NOW)
      h.ctx.http = async () => {
        assert.equal(h.runtime.accounts.health(h.record.id).lastError.kind, 'auth')
        return rotated()
      }
      await h.adapter.getCredentials(h.record, h.ctx)
      assert.equal(h.runtime.accounts.health(h.record.id).lastError, undefined)
    } finally { h.close() }
  })
}

test('qianwen: declared native OAuth business sessions use the shipped form refresh contract', async () => {
  const h = harness(QianwenAdapter)
  try {
    h.record.credentials = { token: JWT, refreshToken: 'fixture-refresh', expiresAt: NOW - 1,
      authProtocol: 'native-oauth-iam-business', oauthClientId: 'qwenwork-desktop-app' }
    h.ctx.http = async (url, init) => {
      assert.equal(url, 'https://qwenwork.cn/auth/oauth/token')
      assert.equal(init.publicDnsFallback, true)
      assert.equal(new Headers(init.headers).get('content-type'), 'application/x-www-form-urlencoded')
      assert.deepEqual(Object.fromEntries(new URLSearchParams(init.body)), {
        grant_type: 'refresh_token', client_id: 'qwenwork-desktop-app', refresh_token: 'fixture-refresh',
      })
      return json({ access_token: 'fixture-native-access', refresh_token: 'fixture-native-refresh', expires_in: 3600 })
    }
    assert.equal((await h.adapter.getCredentials(h.record, h.ctx)).token, 'fixture-native-access')
  } finally { h.close() }
})

for (const Adapter of [QianwenAdapter, QianwenIntlAdapter]) {
  const id = new Adapter().id
  test(`${id}: web-domain quota and native OAuth refresh opt into public DNS fallback`, async () => {
    const h = harness(Adapter)
    try {
      h.record.credentials = { token: JWT, refreshToken: 'fixture-refresh', expiresAt: NOW - 1 }
      const seen = []
      h.ctx.http = async (url, init) => {
        seen.push({ url, fallback: init.publicDnsFallback, timeoutMs: init.timeoutMs })
        return url.includes('/user/v2/quota')
          ? json({ code: 'ok', data: { remaining: 12.5, exceeded: false } })
          : rotated()
      }
      await h.adapter.getCredentials(h.record, h.ctx)
      const quota = await h.adapter.getQuota(h.record, h.ctx)
      assert.equal(quota.remaining, 12.5)
      assert.equal(quota.error, undefined)
      const quotaCall = seen.find((item) => item.url.endsWith('/user/v2/quota'))
      assert.equal(quotaCall.fallback, true)
      assert.equal(quotaCall.timeoutMs, 15_000)
    } finally { h.close() }
  })
  test(`${id}: transport-level quota failure keeps a useful reason instead of bare HTTP 0`, async () => {
    const h = harness(Adapter)
    try {
      h.ctx.http = async () => ({ ok: false, status: 0, kind: 'network', headers: new Headers(), body: undefined, text: '', message: 'fetch failed: connect ETIMEDOUT 203.0.113.1:443' })
      const quota = await h.adapter.getQuota(h.record, h.ctx)
      assert.equal(quota.remaining, undefined)
      assert.match(quota.error, /网络错误/)
      assert.match(quota.error, /connect ETIMEDOUT 203\.0\.113\.1/)
      assert.doesNotMatch(quota.error, /HTTP 0/)
    } finally { h.close() }
  })
}

test('runtime: successful chat-scope probes can restore model health', async () => {
  const h = harness(QianwenAdapter)
  try {
    h.runtime.accounts.markFailure(h.record.id, { kind: 'risk_control', message: 'fixture risk', at: NOW }, 1, 60_000, NOW)
    h.adapter.validateCredentials = async () => ({ ok: true, scope: 'chat', message: 'fixture model probe' })
    assert.equal((await h.runtime.testAccount(h.record.id)).healthRestored, true)
    assert.equal(h.runtime.accounts.health(h.record.id).lastError, undefined)
  } finally { h.close() }
})
