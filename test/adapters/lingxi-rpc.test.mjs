/**
 * 灵犀 JSON-RPC 传输层。
 *
 * 这些用例**不 spawn 进程** —— 用假的 child 驱动 `LingxiAppServer` 的协议分支。
 * 守的是 2026-12-16 真机踩出来的那几条时序坑。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const { classifyLingxiFailure, LingxiAppServer } = await import('../../lib/adapters/lingxi-rpc.js')

test('Lingxi rpc: v7code 40337 归 quota，不能归 auth', () => {
  assert.equal(classifyLingxiFailure({ v7code: 40337 }), 'quota')
  assert.equal(classifyLingxiFailure({ result: 'CreditInsufficient' }), 'quota')
})

test('Lingxi rpc: 风控独立成 risk_control', () => {
  assert.equal(classifyLingxiFailure({ result: 'RiskControl' }), 'risk_control')
  assert.equal(classifyLingxiFailure({ result: 'TriggerAbuse' }), 'risk_control')
})

test('Lingxi rpc: 先认 result 名，再退回文本匹配', () => {
  // 带 401 字样但 result 明确是权益不足 —— 必须按 result 走。
  assert.equal(classifyLingxiFailure({ result: 'CreditInsufficient', message: 'HTTP 401' }), 'quota')
  // 没有 result 时才看文本。
  assert.equal(classifyLingxiFailure({ message: 'HTTP 403 Forbidden' }), 'auth')
})

test('Lingxi rpc: 会话不存在要能和普通参数错分开', () => {
  assert.equal(classifyLingxiFailure({ result: 'SessionNotExisted' }), 'not_found')
  assert.equal(classifyLingxiFailure({ result: 'InvalidArgument', v7code: 400000007 }), 'bad_request')
})

/**
 * 用一个假的 child_process 拼出 `LingxiAppServer`，直接喂 JSON-RPC 报文。
 *
 * 这是唯一能稳定复现「订阅时序」而不真的起进程的办法。
 */
function harness() {
  const fake = new EventEmitter()
  fake.stdout = new PassThrough()
  fake.stderr = new PassThrough()
  fake.stdin = new PassThrough()
  fake.kill = () => { setImmediate(() => fake.emit('exit', 0, null)) }

  const written = []
  fake.stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) written.push(JSON.parse(line))
  })

  const reply = (id, result) => fake.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  const notify = (method, params) => fake.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)

  return { fake, written, reply, notify }
}

test('Lingxi rpc: 订阅要带上 run_id，否则服务端会立刻收摊', async () => {
  const { fake, written, reply } = harness()
  const progress = { stage: 'init' }

  // 拦下所有 request：按顺序应答，并记录调用顺序。
  const originalWrite = fake.stdin.write.bind(fake.stdin)
  fake.stdin.write = (chunk, cb) => {
    const frame = JSON.parse(String(chunk))
    if (frame.method === 'initialize') setImmediate(() => reply(frame.id, { protocol_version: '2026-08-13', capabilities: {} }))
    else if (frame.method === 'account/login/start') setImmediate(() => reply(frame.id, { logged_in: true }))
    else if (frame.method === 'session/start') setImmediate(() => reply(frame.id, { session_id: 's1' }))
    else if (frame.method === 'run/start') { progress.stage = 'run'; setImmediate(() => reply(frame.id, { run_id: 'r1' })) }
    else if (frame.method === 'session/subscribe') {
      progress.stage = 'subscribe'
      setImmediate(() => reply(frame.id, { subscription_id: 'sub1' }))
    }
    return originalWrite(chunk, cb)
  }

  const RealSpawn = await import('node:child_process')
  const realSpawnFn = RealSpawn.spawn
  // 用 module 级替换不现实；这里直接构造并注入。
  const server = Object.create(LingxiAppServer.prototype)
  server.child = fake
  server.pending = new Map()
  server.eventHandlers = new Set()
  server.log = () => {}
  server.nextId = 1
  server.buffer = ''
  server.closed = false
  server.exitReason = ''
  server.subscriptionId = ''
  server.started = false
  server.options = { runTimeoutMs: 5000 }
  fake.stdout.setEncoding('utf8')
  fake.stdout.on('data', (chunk) => server.onData(chunk))

  await server.handshake()
  const sessionId = await server.startSession('/tmp/ws')
  assert.equal(sessionId, 's1')

  const runId = await server.startRun({ sessionId, text: 'hi', model: { provider: 'lingxi', model_name: 'pro' } })
  assert.equal(runId, 'r1')
  assert.equal(progress.stage, 'run')

  // 关键：订阅发生在 run/start 之后，且带上了 run_id。
  const subId = await server.subscribe(sessionId, runId)
  assert.equal(subId, 'sub1')
  assert.equal(progress.stage, 'subscribe')

  const subscribeFrame = written.find((frame) => frame.method === 'session/subscribe')
  assert.equal(subscribeFrame.params.run_id, 'r1', '订阅必须绑到本轮 run 上')
  assert.equal(typeof RealSpawn.spawn, 'function')
})

test('Lingxi rpc: 每轮都要重新订阅，不能复用上一轮的 subscription_id', async () => {
  const { fake, written, reply } = harness()
  const server = Object.create(LingxiAppServer.prototype)
  server.child = fake
  server.pending = new Map()
  server.eventHandlers = new Set()
  server.log = () => {}
  server.nextId = 1
  server.buffer = ''
  server.closed = false
  server.exitReason = ''
  server.subscriptionId = ''
  server.started = true
  server.options = { runTimeoutMs: 5000 }
  fake.stdout.setEncoding('utf8')
  fake.stdout.on('data', (chunk) => server.onData(chunk))

  let n = 0
  const originalWrite = fake.stdin.write.bind(fake.stdin)
  fake.stdin.write = (chunk, cb) => {
    const frame = JSON.parse(String(chunk))
    if (frame.method === 'session/subscribe') {
      n += 1
      const id = `sub${n}`
      setImmediate(() => reply(frame.id, { subscription_id: id }))
    }
    return originalWrite(chunk, cb)
  }

  const first = await server.subscribe('s1', 'r1')
  const second = await server.subscribe('s1', 'r2')
  assert.equal(first, 'sub1')
  assert.equal(second, 'sub2', '第二轮必须拿到新的 subscription_id')
  assert.equal(written.filter((f) => f.method === 'session/subscribe').length, 2)
})

test('Lingxi rpc: component.content 的 delta 要原样转成 text 事件', async () => {
  const { fake } = harness()
  const server = Object.create(LingxiAppServer.prototype)
  server.pending = new Map()
  server.eventHandlers = new Set()
  server.log = () => {}
  server.nextId = 1
  server.buffer = ''
  server.closed = false
  server.exitReason = ''
  server.subscriptionId = ''
  server.child = fake

  const seen = []
  server.onEvent((event) => seen.push(event))

  const emit = (method, params) => server.onSubscriptionEvent({ event: method, data: params })
  emit('component.content', { type: 'c_text', delta: '你' })
  emit('component.content', { type: 'c_text', delta: '好' })
  emit('component.content', { type: 'c_reasoning', delta: '想' })
  emit('run.end', { credit_consumed: 0 })

  assert.deepEqual(seen.map((e) => e.type), ['text', 'text', 'reasoning', 'end'])
  assert.equal(seen[0].delta, '你')
  assert.equal(seen[1].delta, '好')
})

test('Lingxi rpc: token_usage.updated 要转成 usage 事件', async () => {
  const { fake } = harness()
  const server = Object.create(LingxiAppServer.prototype)
  server.eventHandlers = new Set()
  server.log = () => {}
  server.buffer = ''
  server.closed = false
  server.child = fake

  const seen = []
  server.onEvent((event) => seen.push(event))
  server.onSubscriptionEvent({
    event: 'token_usage.updated',
    data: { usage: { input_tokens: 10, output_tokens: 2 } },
  })
  assert.equal(seen[0].type, 'usage')
  assert.equal(seen[0].usage.output_tokens, 2)
})

test('Lingxi rpc: subscription.end 的 not_running 不算失败', async () => {
  const { fake } = harness()
  const server = Object.create(LingxiAppServer.prototype)
  server.eventHandlers = new Set()
  server.log = () => {}
  server.buffer = ''
  server.closed = false
  server.child = fake

  const seen = []
  server.onEvent((event) => seen.push(event))
  server.onSubscriptionEvent({ event: 'session/subscription/end', data: { reason: 'not_running' } })
  assert.equal(seen.length, 0, 'not_running 不该被当成错误推给调用方')

  server.onSubscriptionEvent({ event: 'session/subscription/end', data: { reason: 'transport_error' } })
  assert.equal(seen.length, 1)
  assert.match(seen[0].finishReason, /^error:/)
})