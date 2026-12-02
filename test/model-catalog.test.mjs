/** Runtime model catalogs: fake adapters and temporary data only; no upstream calls. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { GatewayRuntime } from '../lib/runtime.js'
import { resolveConfig } from '../lib/config.js'
import { BaseAdapter } from '../lib/adapters/base.js'

const AGENT = 'catalog'
const silent = { debug() {}, info() {}, warn() {}, error() {} }
const live = (id = 'live') => [{
  id, name: id, agentId: AGENT, agentName: 'Catalog',
  contextWindow: 128_000, reasoning: true, multiplier: 0.25,
}]
const builtin = () => [{ id: 'builtin', name: 'Builtin', agentId: AGENT, agentName: 'Catalog' }]

function harness(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mag-model-catalog-'))
  const calls = []
  let get = options.get ?? (() => live())
  let source = 'live'
  const adapter = new BaseAdapter({
    id: AGENT, name: 'Catalog', implemented: true,
    capabilities: {
      checkIn: false, quota: false, models: true, tasks: false, chat: true,
      reasoning: true, source: 'static', accountFree: options.accountFree === true,
    },
  })
  adapter.getModelMetaList = async (record, ctx) => {
    calls.push(record.id)
    source = 'live'
    const outcome = await get(record, ctx)
    if (Array.isArray(outcome)) return outcome
    source = outcome.source
    return outcome.items
  }
  if (options.sourceFlag !== false) adapter.modelListSource = () => source
  const config = resolveConfig({
    dataDir: dir, gateway: { routing: options.routing ?? 'round-robin' },
    agents: { [AGENT]: { enabled: true, visible: true, models: { mode: 'all' } } },
  }, { knownAgentIds: [AGENT], defaultDataDir: dir })
  const runtime = new GatewayRuntime({ config, adapters: [adapter], dshLogger: silent })
  // Any accidental real HTTP invocation fails the test before reaching fetch.
  runtime.contextOf(AGENT).http = async () => assert.fail('model catalog tests must not call upstream HTTP')
  const add = (label, patch = {}) => runtime.accounts.add({
    agentId: AGENT, label, credentials: { token: `fixture-${label}` }, ...patch,
  })
  const seed = (items = live('persisted')) => {
    runtime.accounts.cacheModels(AGENT, items, 'fixture live catalog')
    runtime.accounts.persistState()
    return items
  }
  const persisted = () => JSON.parse(readFileSync(runtime.accounts.statePath, 'utf8')).models?.[AGENT]
  const logs = () => runtime.ring.tail(100).map((entry) => `${entry.message} ${entry.detail ?? ''}`).join('\n')
  const cleanup = () => {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
  return { runtime, adapter, add, calls, seed, persisted, logs, cleanup, setGet(fn) { get = fn } }
}

for (const failure of ['exception', 'empty', 'fallback']) {
  test(`modelsOf: first account ${failure}, second account supplies live catalog`, async () => {
    const h = harness()
    try {
      const a = h.add('A')
      const b = h.add('B')
      h.setGet((record) => {
        if (record.id === b.id) return live('from-B')
        if (failure === 'exception') throw new Error('fixture catalog 503')
        return failure === 'empty' ? [] : { items: builtin(), source: 'fallback' }
      })
      const expected = live('from-B')
      assert.deepEqual(await h.runtime.modelsOf(AGENT, true), expected)
      assert.deepEqual(h.calls, [a.id, b.id])
      assert.deepEqual(h.persisted().items, expected, 'only the live second catalog is persisted')
      assert.match(h.persisted().source, new RegExp(b.id))
      assert.match(h.logs(), failure === 'exception' ? /fixture catalog 503/ : failure === 'empty' ? /目录为空/ : /adapter fallback/)
      assert.deepEqual(await h.runtime.modelsOf(AGENT), expected)
      assert.equal(h.calls.length, 2, 'non-force reads the populated live memory cache')
    } finally { h.cleanup() }
  })
}

test('modelsOf: invalid/disabled/route-off accounts are skipped and usable precedes penalized', async () => {
  const h = harness()
  try {
    const invalid = h.add('invalid')
    h.runtime.accounts.markInvalid(invalid.id)
    h.add('disabled', { enabled: false })
    h.add('route-off', { routeChat: false })
    const penalized = h.add('penalized')
    h.runtime.accounts.markFailure(penalized.id, { kind: 'quota', message: 'chat quota verdict', at: 10 }, 1, 60_000)
    const usable = h.add('usable')
    h.setGet((record) => record.id === usable.id ? [] : live('from-penalized'))
    const before = structuredClone(h.runtime.accounts.stateSnapshot().health)
    assert.deepEqual(await h.runtime.modelsOf(AGENT, true), live('from-penalized'))
    assert.deepEqual(h.calls, [usable.id, penalized.id])
    assert.deepEqual(h.runtime.accounts.stateSnapshot().health, before, 'directory failures/successes preserve dialogue verdicts')
  } finally { h.cleanup() }
})

test('modelsOf: catalog preferences stay inside health tiers', async () => {
  const h = harness()
  try {
    const a = h.add('A')
    const b = h.add('B')
    h.setGet((record) => record.id === a.id ? [] : live('B'))
    await h.runtime.modelsOf(AGENT, true)
    h.runtime.accounts.markFailure(b.id, { kind: 'quota', message: 'chat quota', at: 10 }, 1, 60_000)
    h.calls.length = 0
    h.setGet(() => live('A'))
    assert.deepEqual(await h.runtime.modelsOf(AGENT, true), live('A'))
    assert.deepEqual(h.calls, [a.id], 'last directory success never outranks a currently usable account')
  } finally { h.cleanup() }
})

test('modelsOf: expired penalties and invalid dialogue verdicts are never rewritten', async () => {
  const h = harness()
  try {
    const invalid = h.add('invalid')
    h.runtime.accounts.markFailure(invalid.id, { kind: 'auth', message: 'expired auth penalty', at: 1 }, 1, 1, 1)
    h.runtime.accounts.markInvalid(invalid.id)
    const usable = h.add('usable')
    h.runtime.accounts.markFailure(usable.id, { kind: 'quota', message: 'old quota', at: 1 }, 1, 1, 1)
    const before = structuredClone(h.runtime.accounts.stateSnapshot().health)
    await h.runtime.modelsOf(AGENT, true)
    assert.deepEqual(h.calls, [usable.id])
    assert.deepEqual(h.runtime.accounts.stateSnapshot().health, before)
  } finally { h.cleanup() }
})

test('modelsOf: empty response preserves persisted metadata and timestamp', async () => {
  const h = harness({ get: () => [] })
  try {
    h.add('A')
    const expected = h.seed()
    const before = h.persisted()
    assert.deepEqual(await h.runtime.modelsOf(AGENT, true), expected)
    assert.deepEqual(h.persisted(), before)
    h.setGet(() => live('recovered'))
    assert.deepEqual(await h.runtime.modelsOf(AGENT), live('recovered'), 'empty response did not populate memory cache')
    assert.equal(h.calls.length, 2)
  } finally { h.cleanup() }
})

test('modelsOf: fallback keeps old real catalog but still tries all accounts', async () => {
  const h = harness({ get: () => ({ items: builtin(), source: 'fallback' }) })
  try {
    const a = h.add('A')
    const b = h.add('B')
    const expected = h.seed()
    const before = h.persisted()
    assert.deepEqual(await h.runtime.modelsOf(AGENT, true), expected)
    assert.deepEqual(h.calls, [a.id, b.id])
    assert.deepEqual(h.persisted(), before)
    assert.match(h.logs(), /降级为落盘缓存/)
    h.setGet(() => live('recovered'))
    assert.deepEqual(await h.runtime.modelsOf(AGENT), live('recovered'), 'fallback and stale disk result never replace live memory cache')
  } finally { h.cleanup() }
})

test('modelsOf: all failures use real persisted catalog across runtime restart', async () => {
  const h = harness()
  let restarted
  try {
    h.add('A')
    h.add('B')
    const expected = h.seed()
    const before = h.persisted()
    h.runtime.dispose()
    h.adapter.getModelMetaList = async (record) => {
      h.calls.push(record.id)
      throw new Error('fixture network down')
    }
    restarted = new GatewayRuntime({ config: h.runtime.config, adapters: [h.adapter], dshLogger: silent })
    assert.deepEqual(await restarted.modelsOf(AGENT, true), expected)
    assert.equal(h.calls.length, 2)
    assert.deepEqual(h.persisted(), before)
  } finally {
    restarted?.dispose()
    h.cleanup()
  }
})

test('modelsOf: nonempty built-in fallback survives subsequent empty/throwing accounts without being cached', async () => {
  const h = harness()
  try {
    const a = h.add('A')
    const b = h.add('B')
    const c = h.add('C')
    h.setGet((record) => {
      if (record.id === a.id) return { items: builtin(), source: 'fallback' }
      if (record.id === b.id) return []
      throw new Error('fixture final failure')
    })
    assert.deepEqual(await h.runtime.modelsOf(AGENT, true), builtin())
    assert.deepEqual(h.calls, [a.id, b.id, c.id])
    assert.equal(h.persisted(), undefined)
    assert.equal(h.runtime.accounts.cachedModels(AGENT), undefined)
    assert.match(h.logs(), /使用内置模型表/)
    h.setGet(() => live('recovered'))
    assert.deepEqual(await h.runtime.modelsOf(AGENT), live('recovered'), 'built-in fallback did not fill memory cache')
  } finally { h.cleanup() }
})

test('modelsOf: forced failures preserve the previously populated live memory cache', async () => {
  const h = harness()
  try {
    h.add('A')
    const expected = await h.runtime.modelsOf(AGENT)
    const before = h.persisted()
    h.setGet(() => ({ items: builtin(), source: 'fallback' }))
    assert.deepEqual(await h.runtime.modelsOf(AGENT, true), expected)
    assert.deepEqual(h.persisted(), before)
    h.setGet(() => [])
    assert.deepEqual(await h.runtime.modelsOf(AGENT, true), expected)
    assert.deepEqual(h.persisted(), before)
    assert.deepEqual(await h.runtime.modelsOf(AGENT), expected)
    assert.equal(h.calls.length, 3)
  } finally { h.cleanup() }
})

for (const configuration of ['disabled', 'invalid', 'route-off']) {
  test(`modelsOf: configured ${configuration} account never becomes anonymous, even on account-free adapter`, async () => {
    const h = harness({ accountFree: true })
    try {
      const record = h.add('A', configuration === 'disabled' ? { enabled: false } : configuration === 'route-off' ? { routeChat: false } : {})
      if (configuration === 'invalid') h.runtime.accounts.markInvalid(record.id)
      assert.deepEqual(await h.runtime.modelsOf(AGENT, true), [])
      assert.deepEqual(h.calls, [])
      const expected = h.seed()
      assert.deepEqual(await h.runtime.modelsOf(AGENT, true), expected)
      assert.deepEqual(h.calls, [], 'existing stale cache is returned without anonymous network requests')
      assert.match(h.logs(), /没有有效目录账号/)
    } finally { h.cleanup() }
  })
}

test('modelsOf: genuinely unconfigured account-free platform reads the public catalog', async () => {
  const h = harness({ accountFree: true })
  try {
    assert.deepEqual(await h.runtime.modelsOf(AGENT, true), live())
    assert.deepEqual(h.calls, [`${AGENT}:anonymous`])
    assert.equal(h.runtime.accounts.byAgent(AGENT).length, 0, 'anonymous record is never persisted')
  } finally { h.cleanup() }
})

test('modelsOf: unconfigured account-required platform skips upstream and preserves stale directory', async () => {
  const h = harness()
  try {
    assert.deepEqual(await h.runtime.modelsOf(AGENT, true), [])
    const expected = h.seed()
    assert.deepEqual(await h.runtime.modelsOf(AGENT, true), expected)
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.runtime.exposedAgentIds(), [], 'stale catalog does not bypass account exposure gate')
  } finally { h.cleanup() }
})

test('modelsOf: adapters without modelListSource keep supporting nonempty live catalogs', async () => {
  const h = harness({ sourceFlag: false })
  try {
    h.add('A')
    assert.deepEqual(await h.runtime.modelsOf(AGENT, true), live())
    assert.deepEqual(h.persisted().items, live())
  } finally { h.cleanup() }
})

test('modelsOf: directory refresh leaves chat round-robin cursor untouched and prefers prior directory success', async () => {
  const h = harness()
  try {
    const a = h.add('A')
    const b = h.add('B')
    h.runtime.accounts.setCursor(AGENT, 1)
    h.setGet((record) => record.id === a.id ? [] : live('B'))
    await h.runtime.modelsOf(AGENT, true)
    assert.deepEqual(h.calls, [a.id, b.id])
    assert.equal(h.runtime.accounts.cursor(AGENT), 1)
    h.calls.length = 0
    await h.runtime.modelsOf(AGENT, true)
    assert.deepEqual(h.calls, [b.id], 'forced refresh avoids repeatedly starting with bad account A')
    assert.equal(h.runtime.accounts.cursor(AGENT), 1)
  } finally { h.cleanup() }
})

test('modelsOf: all failures rotate the catalog starting account even with quota-first routing', async () => {
  const h = harness({ routing: 'quota-first', get: () => [] })
  try {
    const a = h.add('A')
    const b = h.add('B')
    const c = h.add('C')
    h.runtime.accounts.setCursor(AGENT, 5)
    await h.runtime.modelsOf(AGENT, true)
    assert.deepEqual(h.calls, [a.id, b.id, c.id])
    h.calls.length = 0
    await h.runtime.modelsOf(AGENT, true)
    assert.deepEqual(h.calls, [b.id, c.id, a.id])
    h.calls.length = 0
    await h.runtime.modelsOf(AGENT, true)
    assert.deepEqual(h.calls, [c.id, a.id, b.id])
    assert.equal(h.runtime.accounts.cursor(AGENT), 5)
  } finally { h.cleanup() }
})

test('modelsOf: forced reentry coalesces pending request and keeps adapter source flag serialized', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const h = harness()
  try {
    const a = h.add('A')
    const b = h.add('B')
    let active = 0
    let maximum = 0
    h.setGet(async (record) => {
      active += 1
      maximum = Math.max(maximum, active)
      try {
        if (record.id === a.id) {
          await gate
          return { items: builtin(), source: 'fallback' }
        }
        return live('B')
      } finally { active -= 1 }
    })
    const first = h.runtime.modelsOf(AGENT, true)
    await Promise.resolve()
    const second = h.runtime.modelsOf(AGENT, true)
    const third = h.runtime.modelsOf(AGENT)
    release()
    assert.deepEqual(await Promise.all([first, second, third]), [live('B'), live('B'), live('B')])
    assert.deepEqual(h.calls, [a.id, b.id])
    assert.equal(maximum, 1, 'source flag belongs to exactly one serial getModelMetaList call')
    assert.deepEqual(h.persisted().items, live('B'))
    h.calls.length = 0
    await h.runtime.modelsOf(AGENT, true)
    assert.deepEqual(h.calls, [b.id], 'completed inflight entry has been cleared')
  } finally {
    release()
    h.cleanup()
  }
})

test('modelsOf: absent adapter does not leave a resolved empty inflight forever', async () => {
  const h = harness({ accountFree: true })
  try {
    h.runtime.registry.unregister(AGENT)
    assert.deepEqual(await h.runtime.modelsOf(AGENT), [])
    h.runtime.registry.register(h.adapter)
    assert.deepEqual(await h.runtime.modelsOf(AGENT), live())
    assert.deepEqual(h.calls, [`${AGENT}:anonymous`])
  } finally { h.cleanup() }
})
