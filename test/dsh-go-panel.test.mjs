// dsh-go 原生面板：清单、四个视图、数据与动作。
//
// 这些测试不依赖 dsh-go App：桥接协议是纯 JSON + 回调，假一个 runtime 就能覆盖。
// 真机渲染仍要在 App 里看（视图组件由 App 决定长什么样）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  DSH_GO_LOGIN_PANEL_ID,
  DSH_GO_MODELS_PANEL_ID,
  DSH_GO_PANEL_ID,
  buildFreeTokenPanelData,
  buildFreeTokenPanelView,
  buildLoginPanelData,
  buildLoginPanelView,
  buildModelsPanelData,
  buildModelsPanelView,
  installDshGoPanel,
} from '../lib/dsh-go/panel.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function fakeRuntime(overrides = {}) {
  const calls = []
  const runtime = {
    snapshotState: () => ({
      enabled: true,
      agents: [
        {
          agentId: 'opencode',
          name: 'OpenCode',
          visible: true,
          enabled: true,
          capabilities: { accountFree: true },
          accounts: [],
          exposedCount: 11,
        },
        {
          agentId: 'qoder',
          name: 'Qoder',
          visible: true,
          enabled: true,
          capabilities: { accountFree: false },
          accounts: [
            {
              id: 'acc-1',
              label: 'Qoder 主号',
              enabled: true,
              health: { state: 'ok' },
              quota: { remaining: 1200, total: 2000, unit: 'credits' },
            },
          ],
          exposedCount: 3,
        },
        {
          agentId: 'hidden',
          name: '隐藏平台',
          visible: false,
          enabled: true,
          accounts: [],
          exposedCount: 99,
        },
      ],
      totals: { accounts: 1, enabledAccounts: 1, degraded: 0 },
    }),
    requestSummary: () => ({ total: 10, today: 4, ok: 9, failed: 1 }),
    agentConfig: (agentId) => ({
      name: agentId,
      models: { mode: 'selected', selected: 'm1,m2' },
    }),
    modelsOf: async () => [
      { id: 'm1', name: 'Model 1', multiplier: 0, free: true },
      { id: 'm2', name: 'Model 2', multiplier: 2 },
    ],
    addAccount: (input) => {
      calls.push(['addAccount', input])
      return { id: 'acc-new', label: input.label, agentId: input.agentId }
    },
    updateAccount: (id, patch) => {
      calls.push(['updateAccount', id, patch])
      return { id, ...patch }
    },
    removeAccount: (id) => {
      calls.push(['removeAccount', id])
      return true
    },
    testAccount: async (id) => {
      calls.push(['testAccount', id])
      return { ok: true }
    },
    loginStart: async (agentId, label) => {
      calls.push(['loginStart', agentId, label])
      return { loginId: 'login-1', userCode: 'ABCD-EFGH', verificationUrl: 'https://example.com/device' }
    },
    loginPoll: async (loginId) => {
      calls.push(['loginPoll', loginId])
      return { status: 'ready', message: '登录成功' }
    },
    loginCancel: (loginId) => {
      calls.push(['loginCancel', loginId])
      return true
    },
    runCheckIn: async (input) => {
      calls.push(['runCheckIn', input])
      return { ok: true, attempted: 1, succeeded: 1 }
    },
    ...overrides,
  }
  return { runtime, calls }
}

function registerAll(runtime, options = {}) {
  const panels = new Map()
  const ctx = {
    inject(names, callback) {
      assert.deepEqual(names, ['dshGo'])
      callback({
        dshGo: {
          panel(id, definition) {
            panels.set(id, definition)
          },
        },
      })
    },
  }
  assert.equal(installDshGoPanel(ctx, runtime, options), true)
  return panels
}

test('package.json 声明三个面板，id 与宿主注册一致', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.dshGo?.v, 1)
  const panels = pkg.dshGo?.contributes?.panels ?? []
  assert.deepEqual(
    panels.map((panel) => panel.id),
    [DSH_GO_PANEL_ID, DSH_GO_LOGIN_PANEL_ID, DSH_GO_MODELS_PANEL_ID],
  )
  for (const panel of panels) {
    assert.deepEqual(panel.placement, ['features', 'session.tab', 'plugin'])
    const title = panel.title?.zh ?? panel.title
    assert.ok(typeof title === 'string' && title.length <= 16)
  }
})

test('三个视图都是合法 JSON，大小在 32 KiB 以内', () => {
  const agents = [{ label: 'Qoder', value: 'qoder' }]
  const views = [
    buildFreeTokenPanelView('zh'),
    buildLoginPanelView('zh', agents),
    buildModelsPanelView('zh', agents),
  ]
  for (const view of views) {
    const text = JSON.stringify(view)
    assert.ok(Buffer.byteLength(text, 'utf8') < 32 * 1024)
    assert.equal(view.type, 'stack')
  }
  const overview = views[0]
  const table = overview.children.find((node) => node.type === 'table')
  assert.deepEqual(table.columns, ['平台', '通道', '账号', '模型', '状态'])
  const overviewActions = overview.children.filter((node) => node.type === 'actions')
  assert.equal(overviewActions.length, 1)
  assert.deepEqual(overviewActions[0].items.map((item) => item.action), ['refresh', 'checkin', 'openLogin', 'openModels'])

  const login = views[1]
  assert.equal(login.children[0].submit, 'start')
  const models = views[2]
  assert.equal(models.children[2].type, 'text')
  const modelActions = models.children[1]
  assert.deepEqual(modelActions.items.map((item) => item.action), ['load', 'save'])
})

test('总览数据：只统计可见平台，隐藏平台不出现', () => {
  const { runtime } = fakeRuntime()
  const data = buildFreeTokenPanelData(runtime, 'zh')
  assert.equal(data.accounts, 1)
  assert.equal(data.models, 14)
  assert.equal(data.today, 4)
  assert.equal(data.failCaption, '失败 1')
  assert.deepEqual(data.platformRows[0], ['OpenCode', '免账号', '0', '11', '可用'])
  assert.deepEqual(data.platformRows[1], ['Qoder', '账号', '1', '3', '可用'])
  assert.equal(data.accountRows[0].title, 'Qoder 主号')
})

test('未实现的平台不进 DSH Go 登录与模型下拉，已实现的灵犀进', () => {
  // 过滤判据是 `implemented !== false`：灵犀协议落地后必须进下拉（否则用户
  // 在 DSH Go 里看不到它），而未实现的占位平台仍然要被挡掉。
  const { runtime } = fakeRuntime()
  const state = runtime.snapshotState()
  state.agents.push({ agentId: 'lingxi', name: 'WPS Lingxi', visible: true, implemented: true, accounts: [] })
  state.agents.push({ agentId: 'pending', name: 'Pending', visible: true, implemented: false, accounts: [] })
  runtime.snapshotState = () => state
  const options = buildModelsPanelData(runtime, 'opencode', null, null, 'en').agentOptions
  assert.deepEqual(options.map(item => item.value), ['opencode', 'qoder', 'lingxi'])
  assert.deepEqual(buildLoginPanelData(runtime, null, 'en').agentOptions, options)
})

test('登录页：开始登录、轮询成功、打开链接', async () => {
  const { runtime, calls } = fakeRuntime()
  const panels = registerAll(runtime)
  const definition = panels.get(DSH_GO_LOGIN_PANEL_ID)

  let emitted = null
  const cancel = definition.data({}, (value) => {
    emitted = value
  }, { locale: 'zh' })
  assert.match(emitted.statusText, /选择平台/)
  cancel()

  const start = definition.actions.start({}, {
    value: { values: { 'data.form.agent': 'opencode', 'data.form.label': '手机' } },
  })
  assert.equal(start.pending.timeoutMs, 60_000)
  assert.deepEqual(await start.result(), { toast: '已生成登录码' })
  assert.deepEqual(calls[0], ['loginStart', 'opencode', '手机'])

  assert.deepEqual(definition.actions.open(), { link: 'https://example.com/device' })

  const poll = definition.actions.poll()
  assert.deepEqual(await poll.result(), { toast: '登录成功' })
  assert.deepEqual(calls[1], ['loginPoll', 'login-1'])
})

test('模型页：拉取模型、切换勾选、保存', async () => {
  const { runtime, calls } = fakeRuntime()
  const saved = []
  const panels = registerAll(runtime, {
    writeModelPolicy: async (agentId, mode, selected) => {
      saved.push({ agentId, mode, selected })
    },
  })
  const definition = panels.get(DSH_GO_MODELS_PANEL_ID)

  definition.actions.pickAgent({}, { value: { value: 'qoder' } })
  const load = definition.actions.load()
  assert.equal(load.pending.timeoutMs, 60_000)
  assert.deepEqual(await load.result(), { toast: '已拉取 2 个模型' })

  // 当前策略是 m1,m2；点 m2 取消，保存后应只剩 m1。
  definition.actions.toggle({}, { value: { modelId: 'm2' } })
  const save = definition.actions.save()
  assert.deepEqual(await save.result(), { toast: '已保存 1 个模型' })
  assert.deepEqual(saved, [{ agentId: 'qoder', mode: 'selected', selected: ['m1'] }])
})

test('模型数据：带出当前勾选', () => {
  const { runtime } = fakeRuntime()
  const data = buildModelsPanelData(runtime, 'qoder', null, null, 'zh')
  assert.equal(data.selectedCount, 2)
  assert.match(data.hint, /拉取模型/)
})

test('模型数据：volatile 引用对象也能读出勾选', () => {
  const { runtime } = fakeRuntime({
    agentConfig: () => ({
      name: 'qoder',
      models: { mode: { get: () => 'selected' }, selected: { get: () => 'm1,m2' } },
    }),
  })
  const data = buildModelsPanelData(runtime, 'qoder', null, null, 'zh')
  assert.equal(data.selectedCount, 2)
})

test('没有 dshGo 的主机静默跳过', () => {
  const { runtime } = fakeRuntime()
  assert.equal(installDshGoPanel({}, runtime), false)
  let called = false
  const ctx = {
    inject(names, callback) {
      assert.deepEqual(names, ['dshGo'])
      called = true
      callback({})
    },
  }
  assert.equal(installDshGoPanel(ctx, runtime), false)
  assert.equal(called, true)
})
