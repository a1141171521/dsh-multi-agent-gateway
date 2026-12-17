/**
 * Probe the WPS Lingxi AI gateway with a real signed-in account cookie.
 *
 * Reads the encrypted account store, decrypts it with the plugin's own vault,
 * and replays the requests the desktop client actually issues to
 * `ai-gateway.wps.cn`. Nothing is written back.
 *
 *   node scripts/lingxi-probe.mjs [--models] [--chat] [--stream] [--tools]
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { CredentialVault } = require('../lib/core/crypto.js')

const DSH_HOME = process.env.DSH_HOME || `${process.env.USERPROFILE}\\.dsh`
const DIR = `${DSH_HOME}/multi-agent-gateway`
const GATEWAY = 'https://ai-gateway.wps.cn'

function loadAccounts() {
  const raw = JSON.parse(readFileSync(`${DIR}/accounts.enc.json`, 'utf8'))
  const vault = new CredentialVault(DIR)
  return vault.open(raw.envelope)
}

function pickLingxi(accounts) {
  return (Array.isArray(accounts) ? accounts : []).filter(a => String(a.id ?? '').startsWith('lingxi:'))
}

function cookieHeader(cred) {
  const jar = cred?.cookies ?? cred?.cookieJar ?? cred
  if (typeof jar === 'string') return jar
  if (Array.isArray(jar)) return jar.map(c => `${c.name}=${c.value}`).join('; ')
  if (jar && typeof jar === 'object') return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ')
  return ''
}

async function call(path, body, cookie, extraHeaders = {}) {
  const res = await fetch(`${GATEWAY}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream, application/json',
      cookie,
      'X-Client-Type': 'lingxi',
      'X-Client-Lang': 'zh-CN',
      ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  return res
}

const args = new Set(process.argv.slice(2))
const accounts = loadAccounts()
const lingxi = pickLingxi(accounts)
console.log('total accounts:', accounts.length)
console.log('lingxi accounts:', lingxi.length)
if (lingxi.length === 0) process.exit(1)
const acc = lingxi[0]
console.log('account keys:', Object.keys(acc).join(','))
const cred = acc.credentials ?? acc.credential ?? acc
console.log('cred keys:', Object.keys(cred).join(','))
const cookie = cookieHeader(cred)
console.log('cookie length:', cookie.length)

if (args.has('--models')) {
  for (const p of ['/api/v3/models', '/api/v1/models', '/api/v3/model/list']) {
    try {
      const res = await call(p, null, cookie)
      const text = await res.text()
      console.log(`\n=== GET ${p} -> ${res.status} ===`)
      console.log(text.slice(0, 1500))
    } catch (e) {
      console.log(`\n=== GET ${p} -> ERR ${e.message}`)
    }
  }
}

if (args.has('--chat') || args.has('--stream') || args.has('--tools')) {
  const body = {
    model: process.env.LINGXI_MODEL || 'deepseek-v3',
    stream: args.has('--stream'),
    messages: [{ role: 'user', content: '你好，请只回复两个字：收到' }],
  }
  if (args.has('--tools')) {
    body.tools = [{
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get the weather for a city',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    }]
    body.messages = [{ role: 'user', content: 'What is the weather in Beijing? Use the tool.' }]
  }
  const res = await call('/api/v3/chat/completions', body, cookie)
  console.log(`\n=== POST /api/v3/chat/completions -> ${res.status} ===`)
  if (args.has('--stream')) {
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let all = ''
    const started = Date.now()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = dec.decode(value, { stream: true })
      all += chunk
      process.stdout.write(chunk)
      if (all.length > 4000) { await reader.cancel(); break }
    }
    console.log(`\n[stream bytes] ${all.length} in ${Date.now() - started}ms`)
  } else {
    const text = await res.text()
    console.log(text.slice(0, 3000))
  }
}