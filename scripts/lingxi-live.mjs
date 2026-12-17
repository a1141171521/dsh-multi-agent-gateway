/**
 * 直接用编译后的 lib/adapters/lingxi-rpc.js 跑一轮，验证新通道。
 *
 * 与 scripts/lingxi-ask.mjs 的区别：那个是手写协议探针，这个跑的是**真正
 * 会装进插件的代码**。任何回归都会在这里先暴露。
 */
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { CredentialVault } = require('../lib/core/crypto.js')
const { LingxiAppServer, classifyLingxiFailure } = require('../lib/adapters/lingxi-rpc.js')
const { toLingxiModelTier } = require('../lib/adapters/lingxi.js')

const DIR = `${process.env.USERPROFILE}/.dsh/multi-agent-gateway`
const raw = JSON.parse(readFileSync(`${DIR}/accounts.enc.json`, 'utf8'))
const acc = new CredentialVault(DIR).open(raw.envelope).find(a => a.id.startsWith('lingxi:'))
const sid = /wps_sid=([^;]+)/.exec(acc.credentials.cookie)[1]

const authDir = mkdtempSync(join(tmpdir(), 'dsh-lingxi-auth-'))
const authFile = join(authDir, 'auth.json')
writeFileSync(authFile, JSON.stringify({ auth_mode: 'wps_sid', wps_sid: { value: '' } }), 'utf8')
const ws = mkdtempSync(join(tmpdir(), 'dsh-lingxi-ws-'))

console.log('tier(deepseek-v4.1-flash) =>', toLingxiModelTier('deepseek-v4.1-flash'))
console.log('tier(max) =>', toLingxiModelTier('max'))

let server
try {
  server = await LingxiAppServer.open({
    exePath: `${process.env.APPDATA}/WPS 灵犀/app_server_link/service/lingxi.exe`,
    dataDir: `${process.env.APPDATA}/WPS 灵犀/app-server-data`,
    sid,
    authFile,
    deviceId: 'dsh-multi-agent-gateway',
    log: (m, d) => console.log(`[log] ${m}${d ? ' | ' + d : ''}`),
  })
  console.log('opened ok')

  const sessionId = await server.startSession(ws)
  console.log('session:', sessionId)
  await server.subscribe(sessionId)
  console.log('subscribed')

  let sawEvent = 0
  const off = server.onEvent((e) => {
    sawEvent++
    if (e.type === 'text') process.stdout.write(e.delta)
    else console.log('\n[event]', JSON.stringify(e).slice(0, 200))
  })

  const runId = await server.startRun({
    sessionId,
    text: '你好，请只回复两个字：收到',
    model: { provider: 'lingxi', model_name: 'pro' },
  })
  console.log('run_id:', runId)

  await new Promise((r) => setTimeout(r, 12000))
  off()
  console.log('\nevents:', sawEvent)
} catch (err) {
  console.log('FAILED:', err?.kind ?? '(no kind)', err?.message)
} finally {
  if (server) await server.dispose()
  try { rmSync(ws, { recursive: true, force: true }) } catch {}
  try { rmSync(authDir, { recursive: true, force: true }) } catch {}
}
process.exit(0)