/**
 * `createHttp` 传输层容错回归。
 *
 * 背景（2026-12-23 真机）：本机 DNS 把 `qwenwork.ai` 解析到 155.102.113.2 /
 * 163.181.251.2 两个 TCP 443 不通的地址，千问国际版余额与 OAuth 刷新全部
 * `HTTP 0`；同一时刻用公共 DNS 解析出来的地址请求 `/user/v2/quota` 返回 200。
 *
 * 这里用注入的 fetch / DNS / IP 请求证明：
 *   - 默认（未开启 publicDnsFallback）完全不改变行为；
 *   - 开启后仅在传输层失败时用公共 DoH 的 A 记录换 IP 重试；
 *   - 已拿到 HTTP 响应（含 500）不触发备选解析；
 *   - 公共 DNS 失败或备选 IP 也失败时，返回 status 0 且 message 带原始原因；
 *   - 取消后不再发起备选请求。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createHttp, resolvePublicDns } from '../lib/core/http.js'

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const collectingLog = () => {
  const lines = []
  const log = { debug(...a) { lines.push(['debug', ...a]) }, info(...a) { lines.push(['info', ...a]) }, warn(...a) { lines.push(['warn', ...a]) }, error(...a) { lines.push(['error', ...a]) } }
  log.child = () => log
  return { log, lines }
}
const jsonResponse = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const netError = (code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`connect ${code}`), { code }) })

test('transport: default behaviour stays plain fetch (no DoH, no retry)', async () => {
  let fetches = 0
  let dnsCalls = 0
  let ipRequests = 0
  const http = createHttp(silent, 5000, {
    fetchImpl: async () => { fetches++; throw netError('ETIMEDOUT') },
    resolvePublicDns: async () => { dnsCalls++; return ['203.0.113.10'] },
    requestViaIp: async () => { ipRequests++; return { status: 200, headers: new Headers(), text: '{}' } },
  })
  const result = await http('https://example.test/user/v2/quota')
  assert.equal(result.ok, false)
  assert.equal(result.status, 0)
  assert.equal(result.kind, 'network')
  assert.match(result.message, /fetch failed/)
  assert.equal(fetches, 1)
  assert.equal(dnsCalls, 0)
  assert.equal(ipRequests, 0)
})

test('transport: publicDnsFallback retries the quoted host on a public-DNS IP and keeps host/SNI', async () => {
  const seen = []
  const http = createHttp(silent, 5000, {
    fetchImpl: async () => { throw netError('ETIMEDOUT') },
    resolvePublicDns: async (hostname, timeoutMs) => {
      seen.push({ hostname, timeoutMs })
      return ['203.0.113.10']
    },
    requestViaIp: async (url, ip, init, headers, timeoutMs) => {
      seen.push({ url: url.toString(), ip, method: init.method, hasAuth: Boolean(headers.authorization), timeoutMs })
      return { status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: '{"code":"ok","data":{"remaining":526.7127}}' }
    },
  })
  const result = await http('https://qwenwork.ai/user/v2/quota?x=1', {
    headers: { authorization: 'Bearer test-token', accept: 'application/json' },
    publicDnsFallback: true,
  })
  assert.equal(result.ok, true)
  assert.equal(result.status, 200)
  assert.equal(result.kind, 'none')
  assert.equal(result.body.data.remaining, 526.7127)
  assert.equal(seen[0].hostname, 'qwenwork.ai')
  const attempt = seen[1]
  assert.equal(attempt.url, 'https://qwenwork.ai/user/v2/quota?x=1')
  assert.equal(attempt.ip, '203.0.113.10')
  assert.equal(attempt.hasAuth, true)
  assert.equal(attempt.timeoutMs <= 4000, true)
})

test('transport: an HTTP error response is never a transport failure (no DoH retry)', async () => {
  let dnsCalls = 0
  const http = createHttp(silent, 5000, {
    fetchImpl: async () => jsonResponse(500, { code: 'boom' }),
    resolvePublicDns: async () => { dnsCalls++; return ['203.0.113.10'] },
    requestViaIp: async () => { throw new Error('must not be called') },
  })
  const result = await http('https://qwenwork.ai/user/v2/quota', { publicDnsFallback: true })
  assert.equal(result.ok, false)
  assert.equal(result.status, 500)
  assert.equal(dnsCalls, 0)
})

test('transport: tries remaining public IPs, skips failed ones, and succeeds on a later IP', async () => {
  const tried = []
  const http = createHttp(silent, 5000, {
    fetchImpl: async () => { throw netError('ETIMEDOUT') },
    resolvePublicDns: async () => ['203.0.113.1', '203.0.113.2'],
    requestViaIp: async (_url, ip) => {
      tried.push(ip)
      if (ip === '203.0.113.1') throw netError('ETIMEDOUT')
      return { status: 200, headers: new Headers(), text: '{"code":"ok"}' }
    },
  })
  const result = await http('https://qwenwork.ai/user/v2/quota', { publicDnsFallback: true })
  assert.equal(result.ok, true)
  assert.deepEqual(tried, ['203.0.113.1', '203.0.113.2'])
})

test('transport: when DoH returns no address or all backups fail, status stays 0 with a useful message', async () => {
  const noDns = createHttp(silent, 5000, {
    fetchImpl: async () => { throw netError('ETIMEDOUT') },
    resolvePublicDns: async () => [],
    requestViaIp: async () => { throw new Error('must not be called') },
  })
  const first = await noDns('https://qwenwork.ai/user/v2/quota', { publicDnsFallback: true })
  assert.equal(first.status, 0)
  assert.equal(first.kind, 'network')
  assert.match(first.message, /fetch failed/)
  assert.match(first.message, /公共 DNS/)

  const allBad = createHttp(silent, 5000, {
    fetchImpl: async () => { throw netError('ETIMEDOUT') },
    resolvePublicDns: async () => ['203.0.113.1', '203.0.113.2'],
    requestViaIp: async () => { throw netError('ECONNREFUSED') },
  })
  const second = await allBad('https://qwenwork.ai/user/v2/quota', { publicDnsFallback: true })
  assert.equal(second.status, 0)
  assert.match(second.message, /备选地址重试失败/)
  assert.match(second.message, /connect ECONNREFUSED/)
})

test('transport: a cancelled request never calls DoH or backup IPs', async () => {
  let dnsCalls = 0
  let ipCalls = 0
  const controller = new AbortController()
  controller.abort()
  const http = createHttp(silent, 5000, {
    fetchImpl: async () => { throw netError('ETIMEDOUT') },
    resolvePublicDns: async () => { dnsCalls++; return ['203.0.113.1'] },
    requestViaIp: async () => { ipCalls++; return { status: 200, headers: new Headers(), text: '{}' } },
  })
  const result = await http('https://qwenwork.ai/user/v2/quota', { publicDnsFallback: true, signal: controller.signal })
  assert.equal(result.status, 0)
  assert.equal(dnsCalls, 0)
  assert.equal(ipCalls, 0)
})

test('resolvePublicDns parses only A records from a DNS-JSON answer', async () => {
  const queries = []
  const ips = await resolvePublicDns('qwenwork.ai', 1000, undefined, async (url) => {
    queries.push(String(url))
    return new Response(JSON.stringify({
      Status: 0,
      Answer: [
        { name: 'qwenwork.ai.', type: 5, data: 'alias.example.' },
        { name: 'qwenwork.ai.', type: 1, data: '203.0.113.10' },
        { name: 'qwenwork.ai.', type: 1, data: '203.0.113.10' },
        { name: 'qwenwork.ai.', type: 1, data: '203.0.113.11' },
      ],
    }), { status: 200 })
  }, ['https://223.5.5.5/resolve'])
  assert.deepEqual(ips, ['203.0.113.10', '203.0.113.11'])
  assert.equal(queries[0], 'https://223.5.5.5/resolve?name=qwenwork.ai&type=A')
})

test('resolvePublicDns falls through to the next endpoint and returns [] when all fail', async () => {
  const queries = []
  const ips = await resolvePublicDns('qwenwork.ai', 1000, undefined, async (url) => {
    queries.push(String(url))
    if (String(url).includes('223.5.5.5')) throw new Error('down')
    return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '203.0.113.20' }] }), { status: 200 })
  }, ['https://223.5.5.5/resolve', 'https://dns.alidns.com/resolve'])
  assert.deepEqual(ips, ['203.0.113.20'])
  assert.equal(queries.length, 2)

  const none = await resolvePublicDns('qwenwork.ai', 1000, undefined, async () => new Response('bad', { status: 500 }), ['https://223.5.5.5/resolve'])
  assert.deepEqual(none, [])
})
