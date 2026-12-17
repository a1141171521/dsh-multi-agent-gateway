/**
 * 官方 app-server 的完整握手 + 一轮真实对话。
 *
 * 协议取自客户端 out/main/index.js：
 *   initialize{protocol_version, client_info, capabilities, device_id, device_name}
 *   → notify("initialized")
 *   → request("account/login/start", {auth_mode:"wps_sid", wps_sid})
 *   → session/start → session/subscribe → run/start
 * 事件：component.content(delta) 是增量，component.end 是收尾。
 *
 *   node scripts/lingxi-ask.mjs --ask "你好"
 */
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { CredentialVault } = require('../lib/core/crypto.js')

const EXE = `${process.env.APPDATA}/WPS 灵犀/app_server_7.3.0/service/lingxi.exe`
const DATA_DIR = `${process.env.APPDATA}/WPS 灵犀/app-server-data`
const DIR = `${process.env.USERPROFILE}/.dsh/multi-agent-gateway`
const PROTOCOL = '2026-08-13'

function readSid() {
  const raw = JSON.parse(readFileSync(`${DIR}/accounts.enc.json`, 'utf8'))
  const acc = new CredentialVault(DIR).open(raw.envelope).find(a => a.id.startsWith('lingxi:'))
  const jar = new Map()
  for (const p of acc.credentials.cookie.split(';')) {
    const t = p.trim(); const i = t.indexOf('=')
    if (i > 0) jar.set(t.slice(0, i), t.slice(i + 1))
  }
  return jar.get('wps_sid')
}

const argv = process.argv.slice(2)
const askIdx = argv.indexOf('--ask')
const question = askIdx >= 0 ? argv[askIdx + 1] : '你好，请只回复两个字：收到'
const model = process.env.LINGXI_MODEL || 'deepseek-v4.1-flash'

const authDir = mkdtempSync(join(tmpdir(), 'lingxi-auth-'))
const authFile = join(authDir, 'auth.json')
writeFileSync(authFile, JSON.stringify({ auth_mode: 'wps_sid', wps_sid: { value: '' } }), 'utf8')

const workspace = join(tmpdir(), `lingxi-ws-${randomUUID().slice(0, 8)}`)
mkdirSync(workspace, { recursive: true })

const child = spawn(EXE, ['-stdin', '-data-dir', DATA_DIR, '-auth-file', authFile, '-client-type', 'lingxi_claw'],
  { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })

let seq = 0
const pending = new Map()
const textParts = []
const reasoningParts = []
let usage = null
let runEnd = null
let componentEndText = null

child.stdout.setEncoding('utf8')
let buf = ''
child.stdout.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg); pending.delete(msg.id); continue
    }
    const method = String(msg.method ?? '')
    if (method.startsWith('session/subscription')) onEvent(msg.params)
  }
})
child.stderr.on('data', () => {})

function onEvent(p) {
  const ev = String(p?.event ?? p?.type ?? '').replace(/\./g, '/')
  const d = p?.data ?? {}
  if (ev === 'component/content') {
    if (d.type === 'c_text' && typeof d.delta === 'string') textParts.push(d.delta)
    if (d.type === 'c_reasoning' && typeof d.delta === 'string') reasoningParts.push(d.delta)
  } else if (ev === 'component/end') {
    if (d.type === 'c_text') {
      const fc = d.full_content
      componentEndText = typeof fc === 'string' ? fc : (fc?.text ?? null)
    }
    if (d.type === 'c_token_usage') usage = d.full_content ?? null
  } else if (ev === 'run/end') {
    runEnd = d
  }
}

function rpc(method, params, timeoutMs = 120000) {
  const id = `desktop_${++seq}`
  return new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(id); resolve({ error: { message: 'timeout' } }) }, timeoutMs)
    pending.set(id, (m) => { clearTimeout(timer); resolve(m) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n')
}

const steps = []; const t0 = Date.now()
const mark = (s) => steps.push(`${String(Date.now() - t0).padStart(6)}ms  ${s}`)

const deviceId = createHash('sha256').update('dsh-multi-agent-gateway').digest('hex')

const init = await rpc('initialize', {
  protocol_version: PROTOCOL,
  client_info: { name: 'wps-lingxi-desktop', version: '7.3.0' },
  capabilities: { bash_approval: false, skill_management: true, timer_task: true, auth_refresh: true },
  device_id: deviceId,
  device_name: 'DSH-HOST',
}, 20000)
mark('initialize')
if (init.error) { console.log('initialize failed:', JSON.stringify(init.error)); child.kill(); process.exit(1) }
console.log('server:', JSON.stringify(init.result?.server_info))
console.log('formats:', JSON.stringify(init.result?.capabilities?.supported_api_formats))

notify('initialized')

const login = await rpc('account/login/start', { auth_mode: 'wps_sid', wps_sid: readSid() }, 120000)
mark('account/login/start')
if (login.error) { console.log('login failed:', JSON.stringify(login.error)); child.kill(); process.exit(1) }
console.log('login:', JSON.stringify(login.result).slice(0, 300))

const sess = await rpc('session/start', {
  client_type: 'lingxi_claw',
  session_type: 'cowork_client',
  workspace_dir: workspace,
})
mark('session/start')
if (sess.error) { console.log('session/start failed:', JSON.stringify(sess.error)); child.kill(); process.exit(1) }
const sessionId = sess.result.session_id
console.log('session_id:', sessionId)

const sub = await rpc('session/subscribe', { session_id: sessionId })
mark('session/subscribe')
if (sub.error) { console.log('subscribe failed:', JSON.stringify(sub.error)); child.kill(); process.exit(1) }

const run = await rpc('run/start', {
  session_id: sessionId,
  agent_input: {
    text: question,
    files: [], file_ids: [], refs: [],
    expect_model: model,
    permission_mode: 'default',
    reasoning_effort: 'low',
    current_mode: 'agent',
    browser_plugin_enabled: false,
  },
})
mark('run/start')
if (run.error) { console.log('run/start failed:', JSON.stringify(run.error)); child.kill(); process.exit(1) }
console.log('run_id:', run.result?.run_id)

const deadline = Date.now() + 120000
while (!runEnd && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
mark('run/end')

const streamed = textParts.join('')
console.log('\n--- timing ---'); console.log(steps.join('\n'))
console.log('\n--- streamed delta ---')
console.log(streamed)
console.log('\n--- component.end full ---')
console.log(componentEndText ?? '(none)')
if (reasoningParts.length) { console.log('\n--- reasoning ---'); console.log(reasoningParts.join('').slice(0, 400)) }
console.log('\n--- usage ---'); console.log(JSON.stringify(usage))
console.log('\n--- run/end ---'); console.log(JSON.stringify(runEnd)?.slice(0, 600))

child.kill()
try { rmSync(workspace, { recursive: true, force: true }) } catch {}
process.exit(0)