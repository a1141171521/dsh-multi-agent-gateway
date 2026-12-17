/**
 * 两轮连发，验证同一会话复用 + 每轮重新订阅。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { CredentialVault } = require('../lib/core/crypto.js')
const { LingxiAdapter } = require('../lib/adapters/lingxi.js')

const d = `${process.env.USERPROFILE}/.dsh/multi-agent-gateway`
const a = new CredentialVault(d).open(JSON.parse(readFileSync(`${d}/accounts.enc.json`, 'utf8')).envelope)
  .find(x => x.id.startsWith('lingxi:'))

const adapter = new LingxiAdapter(async () => { throw new Error('unused') })
const record = { id: a.id, agentId: 'lingxi', label: a.label, credentials: { cookie: a.credentials.cookie }, enabled: true }
const ctx = {
  now: () => Date.now(),
  log: { debug() {}, info() {}, warn() {}, error() {} },
  http: async (u, o) => {
    const r = await fetch(u, { method: o.method, headers: o.headers, body: o.body })
    let b
    try { b = JSON.parse(await r.text()) } catch { b = {} }
    return { ok: r.ok, status: r.status, body: b }
  },
  facts: new Map(),
}

async function turn(text) {
  const t0 = Date.now()
  let out = ''
  let firstAt = null
  let usage = null
  for await (const ev of adapter.requestChatStream(
    { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: text }] },
    record, ctx, new AbortController().signal,
  )) {
    if (ev.type === 'text') { if (firstAt === null) firstAt = Date.now() - t0; out += ev.text }
    else if (ev.type === 'usage') usage = ev.usage
    else if (ev.type === 'error') { console.log('  ERROR', JSON.stringify(ev.failure)); return }
  }
  console.log(`  first token: ${firstAt ?? '-'}ms   total: ${Date.now() - t0}ms`)
  console.log(`  usage: ${JSON.stringify(usage)}`)
  console.log(`  text: ${out.slice(0, 120)}`)
}

console.log('turn 1:')
await turn('你好')
console.log('turn 2 (same session):')
await turn('用一句话说明你在干什么')

await adapter.shutdown()
process.exit(0)