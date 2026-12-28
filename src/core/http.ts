/**
 * HTTP 层：一次调用 = 一次上游尝试。
 *
 * 只做四件事，但每件都不能省：
 *   1. **超时**（`AbortSignal.timeout` 或外部 signal 合并）—— 上游挂住不能拖死 DSH；
 *   2. **错误分类**（`classify`）—— 路由器唯一的决策输入；
 *   3. **请求 id / Retry-After 提取** —— 排查与退避都要；
 *   4. **凭证脱敏后的日志** —— 硬规则，任何日志不许出现完整 token。
 *
 * 刻意**不做自动重试**：重试是核心层（`router`）的职责，因为它要决定
 * 「换账号」还是「同一个号再来一次」，而这一层看不见账号。
 */

import { classify, flattenBody, parseRequestId, parseRetryAfter } from './errors.js'
import { redactSecret } from './crypto.js'
import { readFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { isIPv4 } from 'node:net'
import type { ErrorKind, HttpFn, HttpInit, HttpResult, Logger } from './types.js'

/**
 * 本插件自己的版本号 —— 给默认 `user-agent` 用。
 *
 * ⚠️ **必须从 `package.json` 读，不能写死**。原先这里是字面量
 * `'dsh-multi-agent-gateway/0.2.1'`，于是每次发版都会漏改一处：
 * 版本号散布在 4 个文件（`package.json` / `package-lock.json` /
 * `plugin.json` / 这里），发版时改前三个、忘第四个是常态，
 * 结果是对上游宣称了一个不存在的版本。发 `0.2.2` 时顺手改成自读。
 *
 * 路径用 `import.meta.url` 相对定位：`src/core/http.ts` 与 `lib/core/http.js`
 * 都在根目录下一层，`../../package.json` 两边都对。
 *
 * 读不到就退回 `0.0.0` 并**不抛错** —— UA 只是礼貌性标识，
 * 不能因为读不到文件就让整条 HTTP 链路起不来。
 */
let cachedVersion: string | undefined
export function pluginVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion
  try {
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    const version = typeof parsed === 'object' && parsed !== null
      ? (parsed as { version?: unknown }).version
      : undefined
    cachedVersion = typeof version === 'string' && version !== '' ? version : '0.0.0'
  } catch {
    cachedVersion = '0.0.0'
  }
  return cachedVersion
}

/** 把两个 signal 合成一个（Node 20+ 有 `AbortSignal.any`，这里留个兜底）。 */
function combineSignals(left: AbortSignal | undefined, right: AbortSignal | undefined): AbortSignal | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([left, right])
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  left.addEventListener('abort', abort, { once: true })
  right.addEventListener('abort', abort, { once: true })
  return controller.signal
}

/** 判断一个异常是不是超时/中止。 */
export function isAbortError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const name = (error as { name?: unknown }).name
  return name === 'AbortError' || name === 'TimeoutError'
}

/** 公共 DNS-over-HTTPS 端点：用 IP 直连，避免再次依赖本机 DNS。 */
const DEFAULT_DOH_ENDPOINTS = [
  'https://223.5.5.5/resolve',
  'https://dns.alidns.com/resolve',
  'https://1.12.12.12/resolve',
] as const
const DOH_TIMEOUT_MS = 2000
/** 备选解析重试的总预算与单 IP 预算（黑洞 IP 连接挂住时及时换下一个）。 */
const PUBLIC_DNS_BUDGET_MS = 12_000
const PUBLIC_DNS_ATTEMPT_MS = 4000

/** 备选 IP 请求的原始响应（与 `fetch` 路径共用同一套分类与日志）。 */
export interface RawTransportResponse {
  status: number
  headers: Headers
  text: string
}

/** `createHttp` 的测试缝；生产不传即使用全局 fetch、公共 DoH 与 node:https。 */
export interface HttpFactoryOptions {
  fetchImpl?: typeof fetch
  resolvePublicDns?: (hostname: string, timeoutMs: number, signal?: AbortSignal) => Promise<string[]>
  requestViaIp?: (
    url: URL,
    ip: string,
    init: HttpInit,
    headers: Record<string, string>,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<RawTransportResponse>
}

/** 把 fetch 的 `TypeError: fetch failed` 展开成可排查的底层原因。 */
function describeTransportError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = (error as { cause?: unknown }).cause
  if (cause instanceof AggregateError && cause.errors.length > 0) {
    return `${error.message}: ${cause.errors.slice(0, 2).map((item) => describeTransportError(item)).join('; ')}`
  }
  if (cause instanceof Error) {
    if (cause.message !== '' && cause.message !== error.message) return `${error.message}: ${cause.message}`
    return error.message
  }
  if (cause !== null && typeof cause === 'object' && 'code' in cause) {
    const code = (cause as { code?: unknown }).code
    if (typeof code === 'string' && code !== '') return `${error.message} (${code})`
  }
  return error.message
}

/**
 * 用公共 DNS-over-HTTPS 解析 A 记录。
 *
 * 只在传输层失败后按需调用；全部端点失败返回 `[]`，由调用方保留原始错误。
 */
export async function resolvePublicDns(
  hostname: string,
  timeoutMs: number = DOH_TIMEOUT_MS,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  endpoints: readonly string[] = DEFAULT_DOH_ENDPOINTS,
): Promise<string[]> {
  for (const endpoint of endpoints) {
    if (signal?.aborted) return []
    try {
      const query = `${endpoint}?name=${encodeURIComponent(hostname)}&type=A`
      const timeout = AbortSignal.timeout(timeoutMs)
      const response = await fetchImpl(query, {
        headers: { accept: 'application/dns-json' },
        signal: signal === undefined ? timeout : combineSignals(signal, timeout),
      })
      if (!response.ok) continue
      const data = (await response.json()) as { Status?: unknown; Answer?: unknown }
      if (data.Status !== 0 || !Array.isArray(data.Answer)) continue
      const ips: string[] = []
      for (const answer of data.Answer) {
        if (answer === null || typeof answer !== 'object') continue
        const entry = answer as { type?: unknown; data?: unknown }
        if (entry.type !== 1 || typeof entry.data !== 'string') continue
        const ip = entry.data.trim()
        if (isIPv4(ip) && !ips.includes(ip)) ips.push(ip)
      }
      if (ips.length > 0) return ips
    } catch {
      // 换下一个 DoH 端点；全部失败由调用方处理
    }
  }
  return []
}

/**
 * 直连指定 IP 发起 HTTPS 请求：Host 与 TLS SNI 仍是原域名，证书照常校验。
 * 只有 TCP 连接目标换成了备选解析出来的地址。
 */
function requestViaIp(
  url: URL,
  ip: string,
  init: HttpInit,
  headers: Record<string, string>,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<RawTransportResponse> {
  return new Promise<RawTransportResponse>((resolve, reject) => {
    let settled = false
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      callback()
    }
    const outbound: Record<string, string> = {}
    for (const [key, value] of Object.entries(headers)) outbound[key.toLowerCase()] = value
    // 不向备选路径要压缩体：这里直接读原始字节，没有 fetch 的自动解压。
    delete outbound['accept-encoding']
    outbound.host = url.host
    if (init.body !== undefined && outbound['content-length'] === undefined) {
      outbound['content-length'] = String(Buffer.byteLength(init.body, 'utf8'))
    }
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = externalSignal === undefined ? timeout : combineSignals(externalSignal, timeout)
    let request: ReturnType<typeof httpsRequest>
    try {
      request = httpsRequest({
        host: ip,
        port: url.port === '' ? 443 : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: init.method ?? 'GET',
        // IP 字面量不能当 SNI；域名则必须保留，证书仍按原域名校验。
        ...(isIPv4(url.hostname) ? {} : { servername: url.hostname }),
        headers: outbound,
        ...(signal === undefined ? {} : { signal }),
      }, (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
        })
        response.on('end', () => {
          const responseHeaders = new Headers()
          for (const [key, value] of Object.entries(response.headers)) {
            if (value === undefined) continue
            if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item)
            else responseHeaders.set(key, value)
          }
          finish(() => resolve({
            status: response.statusCode ?? 0,
            headers: responseHeaders,
            text: Buffer.concat(chunks).toString('utf8'),
          }))
        })
        response.on('error', (error) => finish(() => reject(error)))
      })
    } catch (error) {
      finish(() => reject(error))
      return
    }
    request.on('error', (error) => finish(() => reject(error)))
    if (init.body !== undefined) request.write(init.body)
    request.end()
  })
}

/**
 * 造一个 `HttpFn`。
 *
 * @param log - 日志器（会打每个请求的方法/主机/状态/耗时；**不含凭证**）。
 * @param defaultTimeoutMs - 缺省超时。
 */
export function createHttp(log: Logger, defaultTimeoutMs = 60000, options: HttpFactoryOptions = {}): HttpFn {
  const doFetch = options.fetchImpl ?? fetch
  // DoH 始终走全局 fetch：注入的 fetchImpl 只用于模拟主请求的传输层行为，
  // 不能让测试桩把备选 DNS 查询也一起拦掉。
  const resolveHost = options.resolvePublicDns
    ?? ((hostname: string, timeoutMs: number, signal?: AbortSignal) => resolvePublicDns(hostname, timeoutMs, signal, fetch))
  const requestIp = options.requestViaIp ?? requestViaIp
  const impl: HttpFn = async (url: string, init: HttpInit = {}): Promise<HttpResult> => {
    const method = init.method ?? 'GET'
    const timeoutMs = init.timeoutMs ?? defaultTimeoutMs
    const started = Date.now()
    let host = url
    try {
      host = new URL(url).host
    } catch {
      // url 不合法时原样打出来，让上游的报错说话。
    }

    let signal: AbortSignal | undefined
    try {
      signal = combineSignals(init.signal, AbortSignal.timeout(timeoutMs))
    } catch {
      signal = init.signal
    }

    const headers: Record<string, string> = { ...(init.headers ?? {}) }
    if (headers['user-agent'] === undefined) headers['user-agent'] = `dsh-multi-agent-gateway/${pluginVersion()}`

    const toResult = (status: number, responseHeaders: Headers, rawText: string): HttpResult => {
      const ok = status >= 200 && status < 300
      const text = init.raw === true ? '' : rawText
      let body: unknown = text
      if (init.raw !== true && text !== '') {
        try {
          body = JSON.parse(text)
        } catch {
          body = text
        }
      } else if (text === '') {
        body = undefined
      }

      const kind = classify(status, body ?? text, responseHeaders)
      const retryAfterMs = parseRetryAfter(responseHeaders, Date.now())
      const requestId = parseRequestId(responseHeaders)
      const elapsed = Date.now() - started
      const summary = `${method} ${host} -> ${status} (${elapsed}ms)`
      if (ok && (kind === 'none' || kind === 'not_found')) {
        log.debug(summary)
      } else if (kind === 'not_found') {
        // 能力探测里的 404 是正常结果，不刷 warn。
        log.debug(summary)
      } else {
        const detail = flattenBody(body ?? text, 500)
        log.warn(summary, redactSecret(detail) || '(空响应体)')
      }

      const result: HttpResult = {
        ok,
        status,
        kind,
        headers: responseHeaders,
        body,
        text,
      }
      if (requestId !== undefined) result.requestId = requestId
      if (retryAfterMs !== undefined) result.retryAfterMs = retryAfterMs
      if (!ok) result.message = flattenBody(body ?? text, 400) || `HTTP ${status}`
      return result
    }

    let transportError: unknown
    try {
      const response = await doFetch(url, {
        method,
        headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        ...(signal === undefined ? {} : { signal }),
        redirect: 'follow',
      })
      let text = ''
      try {
        text = init.raw === true ? '' : await response.text()
      } catch (error) {
        text = ''
        log.warn(`${method} ${host} 响应体读取失败`, error instanceof Error ? error.message : String(error))
      }
      return toResult(response.status, response.headers, text)
    } catch (error) {
      transportError = error
    }

    const message = isAbortError(transportError)
      ? `请求超时（${timeoutMs}ms）或已被取消`
      : describeTransportError(transportError)
    const kind: ErrorKind = 'network'
    log.warn(`${method} ${host} 传输层失败`, message)

    let fallbackNote = ''
    if (init.publicDnsFallback === true && init.signal?.aborted !== true) {
      let target: URL | undefined
      try {
        target = new URL(url)
      } catch {
        target = undefined
      }
      if (target !== undefined && target.protocol === 'https:' && target.hostname !== '') {
        log.warn(`${method} ${host} 原生解析失败，改用公共 DNS 备选地址重试`, message)
        const ips = await resolveHost(target.hostname, DOH_TIMEOUT_MS, init.signal)
        if (ips.length === 0) {
          fallbackNote = '公共 DNS 备选解析未取得可用地址'
        } else {
          const deadline = Date.now() + PUBLIC_DNS_BUDGET_MS
          let lastError = ''
          for (const ip of ips) {
            if (init.signal?.aborted === true) break
            const remaining = deadline - Date.now()
            if (remaining <= 0) {
              lastError = lastError === '' ? '备选地址重试预算耗尽' : lastError
              break
            }
            try {
              const attempt = await requestIp(target, ip, init, headers, Math.min(PUBLIC_DNS_ATTEMPT_MS, remaining), init.signal)
              log.info(`${method} ${host} 经公共 DNS 备选地址重试成功`, `${ip} -> ${attempt.status}`)
              return toResult(attempt.status, attempt.headers, attempt.text)
            } catch (error) {
              lastError = describeTransportError(error)
            }
          }
          fallbackNote = `公共 DNS 备选地址重试失败（${lastError === '' ? '已取消' : lastError}）`
        }
      }
    }
    if (fallbackNote !== '') log.warn(`${method} ${host} 备选解析仍未成功`, fallbackNote)
    return {
      ok: false,
      status: 0,
      kind,
      headers: new Headers(),
      body: undefined,
      text: '',
      message: fallbackNote === '' ? message : `${message}；${fallbackNote}`,
    }
  }
  return impl
}

/**
 * 把 `AccountCredentials` 变成请求头。
 *
 * 三种形态都支持，因为不同 Agent 用不同形态（OpenCode 用 bearer，Qoder 用 cookie）：
 *   - `token` → `Authorization: Bearer <token>`
 *   - `cookie` → `Cookie: <cookie>`
 *   - `headers` → 原样合并（**允许覆盖**，方便个别 Agent 用 `x-api-key`）
 */
export function authHeaders(credentials: {
  token?: string
  cookie?: string
  headers?: Record<string, string>
}): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (typeof credentials.token === 'string' && credentials.token !== '') {
    headers.authorization = `Bearer ${credentials.token}`
  }
  if (typeof credentials.cookie === 'string' && credentials.cookie !== '') {
    headers.cookie = credentials.cookie
  }
  if (credentials.headers !== undefined) {
    for (const [key, value] of Object.entries(credentials.headers)) {
      if (typeof value === 'string' && value !== '') headers[key.toLowerCase()] = value
    }
  }
  return headers
}

/** 合并请求头（后者覆盖前者，键统一小写）。 */
export function mergeHeaders(...layers: Array<Record<string, string> | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const layer of layers) {
    if (layer === undefined) continue
    for (const [key, value] of Object.entries(layer)) out[key.toLowerCase()] = value
  }
  return out
}
