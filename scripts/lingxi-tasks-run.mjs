/**
 * 用编译后的适配器本体跑一遍签到 / 任务 / 余额。
 *
 * 前面几个脚本是探针；这个走的是会装进插件的代码路径。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { CredentialVault } = require('../lib/core/crypto.js')
const { LingxiAdapter } = require('../lib/adapters/lingxi.js')

const DIR = `${process.env.USERPROFILE}/.dsh/multi-agent-gateway`
const raw = JSON.parse(readFileSync(`${DIR}/accounts.enc.json`, 'utf8'))
const acc = new CredentialVault(DIR).open(raw.envelope).find(a => a.id.startsWith('lingxi:'))

const adapter = new LingxiAdapter(
  async () => { throw new Error('unused') },
  'C:/unused/lingxi.exe',
  'C:/unused/data',
)

const record = { id: acc.id, agentId: 'lingxi', label: acc.label, credentials: { cookie: acc.credentials.cookie }, enabled: true }
const ctx = {
  now: () => Date.now(),
  log: { debug() {}, info() {}, warn() {}, error() {} },
  http: async (url, options) => {
    const res = await fetch(url, {
      method: options.method,
      headers: options.headers,
      body: options.body,
    })
    const text = await res.text()
    let body
    try { body = JSON.parse(text) } catch { body = {} }
    return { ok: res.ok, status: res.status, body }
  },
  facts: new Map(),
}

console.log('capabilities:', JSON.stringify({
  checkIn: adapter.capabilities.checkIn,
  tasks: adapter.capabilities.tasks,
  quota: adapter.capabilities.quota,
}))

const before = await adapter.getQuota(record, ctx)
console.log('balance before:', before.remaining)

const tasks = await adapter.fetchAvailableTasks(record, ctx)
console.log('available tasks:', tasks.map(t => `${t.id}(${t.kind},+${t.reward})`).join('  ') || '(none)')

for (const task of tasks) {
  const result = await adapter.executeTask(task, record, ctx)
  console.log(`  execute ${task.id} -> ok=${result.ok} credits=${result.credits ?? '-'} ${result.message ?? ''}`)
  await new Promise(r => setTimeout(r, 900))
}

const check = await adapter.checkIn(record, ctx)
console.log('checkIn:', JSON.stringify({ ok: check.ok, credits: check.credits, coveredToday: check.coveredToday, message: check.message }))

const after = await adapter.getQuota(record, ctx)
console.log('balance after:', after.remaining)