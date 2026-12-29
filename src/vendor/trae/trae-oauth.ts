/**
 * Trae 网页授权登录（与官方客户端同协议）：
 *
 * - `buildTraeOAuthUrl`：拼 `https://www.trae.cn/authorization?...`（17 个参数，含 `auth_callback_url`）；
 * - `startTraeOAuthFlow`：起 `127.0.0.1` 本机回调服务器（默认 18080，被占用时回退随机端口），
 *   等 Trae 授权页回调 `?refreshToken=…&userInfo=…&userJwt=…`；
 * - `parseTraeOAuthCallback`：解析回调（token 直传；PKCE `code` 形态明确报「暂不支持」）；
 * - `exchangeTraeOAuthCallback`：`ExchangeToken` 换 access/refresh（refresh 会轮换），
 *   再 `GetUserInfo` 补齐 uid / 昵称 / 脱敏手机号。
 *
 * 与本地读取（`trae-local-auth.ts`，读取本机客户端登录态）并存：两条路径拿到的凭据结构一致，
 * 续期统一走 `trae-refresh.ts`。本模块只接收授权回调，不写 Trae 客户端文件、不落盘凭据。
 */

import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  TRAE_EXCHANGE_PATH,
  TRAE_IDE_VERSION,
  TRAE_OAUTH_HOST,
  TRAE_REQUEST_TIMEOUT_MS,
  TRAE_USER_INFO_PATH,
} from './trae-product.js'
import {
  buildTraeCredential,
  parseTraeExchangeResponse,
  parseTraeUserInfoResponse,
  type TraeCredential,
  type TraeExchangeResult,
  type TraeUserInfoResult,
} from './trae-identity.js'
import { traeOAuthHeaders } from './trae-headers.js'

/** Trae 授权页使用的 client_id（与 `dsh-connect-trae` 的 SOLO 契约一致）。 */
export const TRAE_OAUTH_CLIENT_ID = 'en1oxy7wnw8j9n'
/** 授权链接里的 `plugin_version`（官方插件的版本号形态，非本插件版本）。 */
export const TRAE_OAUTH_PLUGIN_VERSION = '2.3.62834'
/** Trae 授权页固定回调端口（被占用时自动回退随机端口）。 */
export const TRAE_OAUTH_CALLBACK_PORT = 18080
/** 登录会话有效期（10 分钟）。 */
export const TRAE_LOGIN_TIMEOUT_MS = 10 * 60 * 1000
/** 授权回调路径。 */
export const TRAE_OAUTH_CALLBACK_PATH = '/authorize'

/** 一次授权会话的机器标识（32 hex 随机，各次登录独立）。 */
export interface TraeOAuthDeviceSession {
  machineId: string
  deviceId: string
}

/** 生成登录用的 machineId / deviceId（各 16 字节随机 → 32 hex）。 */
export function generateTraeOAuthSession(): TraeOAuthDeviceSession {
  return {
    machineId: randomBytes(16).toString('hex'),
    deviceId: randomBytes(16).toString('hex'),
  }
}

/**
 * 由 machineId + deviceId 派生 `login_trace_id`（hex16）。
 *
 * 取拼接串的**尾部 16 字符**（不足左侧补 0），让回调能被关联回本次登录会话。
 */
export function traeOAuthTraceId(machineId: string, deviceId: string): string {
  const joined = machineId + deviceId
  return joined.length >= 16 ? joined.slice(-16) : joined.padStart(16, '0')
}

/**
 * 构建 Trae 授权登录 URL。
 *
 * 回调地址的参数名是 `auth_callback_url`（不是 `callback_url` / `redirect_uri`）——
 * 名字错了授权页会一直停在「认证中」。其余参数缺一个都可能走不到本地回调分支。
 */
export function buildTraeOAuthUrl(input: {
  machineId: string
  deviceId: string
  callbackUrl: string
  consoleHost?: string
  clientId?: string
  ideVersion?: string
}): string {
  const base = (input.consoleHost ?? 'https://www.trae.cn').replace(/\/+$/, '')
  const params = new URLSearchParams({
    login_version: '1',
    auth_from: 'solo',
    login_channel: 'native_ide',
    plugin_version: TRAE_OAUTH_PLUGIN_VERSION,
    auth_type: 'local',
    client_id: input.clientId ?? TRAE_OAUTH_CLIENT_ID,
    redirect: '0',
    login_trace_id: traeOAuthTraceId(input.machineId, input.deviceId),
    auth_callback_url: input.callbackUrl,
    machine_id: input.machineId,
    device_id: input.deviceId,
    x_device_id: input.deviceId,
    x_machine_id: input.machineId,
    x_device_brand: 'PC',
    x_device_type: 'PC',
    x_os_version: '1.0',
    x_app_version: input.ideVersion ?? TRAE_IDE_VERSION,
    x_app_type: 'stable',
  })
  return `${base}/authorization?${params.toString()}`
}

/** 授权回调里解出的原始凭证字段。 */
export interface TraeOAuthCallbackInfo {
  /** 优先取 `query.refreshToken`，缺失时回退 `userJwt.RefreshToken`。 */
  refreshToken: string
  /** 无 refreshToken 时的兜底 access token（`userJwt.Token`）。 */
  accessToken: string
  uid: string
  nickname: string
  /** 回调字段名是 `TenantID`（不是 EnterpriseID）。 */
  enterpriseId: string
  /** PKCE 新流程携带的授权码（`code` / `authCodeInfo.code`）；本实现暂不支持该流程。 */
  authCode?: string
}

/** 回调解析结果（带失败原因，方便回调页与日志给出可读提示）。 */
export type TraeOAuthCallbackParseResult =
  | { ok: true; info: TraeOAuthCallbackInfo }
  | { ok: false; reason: string; authCodeFlow: boolean }

/** 解析回调里 URL 编码的 JSON 参数（容错双重编码）。 */
function parseJsonParam(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null || raw.length === 0) return undefined
  const candidates = [raw]
  try {
    const unescaped = decodeURIComponent(raw)
    if (unescaped !== raw) candidates.push(unescaped)
  } catch {
    // 非法编码：只用原串。
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // 试下一个。
    }
  }
  return undefined
}

/** 从 JSON 对象读字符串（数字也转成字符串）。 */
function jsonString(source: Record<string, unknown> | undefined, key: string): string {
  if (source === undefined) return ''
  const value = source[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/**
 * 修复回调 `userInfo.ScreenName` 的双重编码乱码。
 *
 * 尝试 latin1 → utf8 回转；修不出来且不含 CJK 时回退成「用户+uid末4位」，
 * 避免把乱码写进凭据 / 账号标签。
 */
export function fixTraeNicknameMojibake(raw: string, uid: string): string {
  if (raw.length === 0) return raw
  try {
    const fixed = Buffer.from(raw, 'latin1').toString('utf8')
    if (
      fixed.length > 0 &&
      !fixed.includes('\uFFFD') &&
      [...fixed].every((ch) => ch.charCodeAt(0) >= 32)
    ) {
      return fixed
    }
  } catch {
    // 解码失败：走下面的兜底。
  }
  if (!/[\u4e00-\u9fff]/.test(raw)) return `用户${uid.slice(-4)}`
  return raw
}

/**
 * 解析 Trae 授权回调 URL。
 *
 * 真实回调形如 `http://127.0.0.1:18080/authorize?refreshToken=…&userInfo={…}&userJwt={…}`，
 * 直接回传 token（不是 `?code=` 换取）。带 `code` / `authCodeInfo` 的回调是合法的 PKCE 新流程，
 * 单独识别为 `authCodeFlow: true`，不误报成「缺少 refreshToken」。
 */
export function parseTraeOAuthCallbackDetailed(rawUrl: string): TraeOAuthCallbackParseResult {
  let query: URLSearchParams
  try {
    query = new URL(rawUrl.startsWith('http') ? rawUrl : `http://127.0.0.1${rawUrl}`).searchParams
  } catch {
    return { ok: false, reason: '回调 URL 无法解析', authCodeFlow: false }
  }

  const userInfo = parseJsonParam(query.get('userInfo'))
  const userJwt = parseJsonParam(query.get('userJwt'))

  let refreshToken = query.get('refreshToken') ?? ''
  const uid = jsonString(userInfo, 'UserID')
  const nicknameRaw = jsonString(userInfo, 'ScreenName')
  const enterpriseId = jsonString(userInfo, 'TenantID')
  const jwtToken = jsonString(userJwt, 'Token')
  const jwtRefresh = jsonString(userJwt, 'RefreshToken')

  if (refreshToken.length === 0) refreshToken = jwtRefresh

  const authCodeInfo = parseJsonParam(query.get('authCodeInfo'))
  const authCodeCandidates: string[] = [
    query.get('code') ?? '',
    query.get('authCode') ?? '',
    jsonString(authCodeInfo, 'code'),
    jsonString(authCodeInfo, 'authCode'),
    query.get('authCodeInfo') ?? '',
  ]
  const authCode = authCodeCandidates.find((candidate) => candidate.trim().length > 0)?.trim() ?? ''

  const info: TraeOAuthCallbackInfo = {
    refreshToken,
    accessToken: refreshToken.length === 0 ? jwtToken : '',
    uid,
    nickname: fixTraeNicknameMojibake(nicknameRaw, uid),
    enterpriseId,
  }
  if (authCode.length > 0) info.authCode = authCode

  if (info.refreshToken.length === 0 && info.accessToken.length === 0) {
    if (authCode.length > 0) {
      return {
        ok: false,
        authCodeFlow: true,
        reason:
          '上游返回了 PKCE 授权码（code/authCodeInfo），本实现暂不支持该流程；请确认 TRAE 授权页是否已切换到新流程',
      }
    }
    return {
      ok: false,
      authCodeFlow: false,
      reason: '回调未携带 refreshToken / userJwt.Token / code',
    }
  }
  return { ok: true, info }
}

/** 解析 Trae 授权回调；无效时返回 undefined。 */
export function parseTraeOAuthCallback(rawUrl: string): TraeOAuthCallbackInfo | undefined {
  const result = parseTraeOAuthCallbackDetailed(rawUrl)
  return result.ok ? result.info : undefined
}

/** 换取凭据用的最小 HTTP 客户端形状（对齐 `ctx.http`，测试可注入）。 */
export interface TraeOAuthHttpResult {
  ok: boolean
  status: number
  body: unknown
  message?: string
}

export type TraeOAuthHttp = (
  url: string,
  init: {
    method: string
    headers: Record<string, string>
    body: string
    timeoutMs?: number
    signal?: AbortSignal
  },
) => Promise<TraeOAuthHttpResult>

export interface TraeOAuthExchangeOptions {
  http: TraeOAuthHttp
  /** 默认 `https://api.trae.com.cn`（网页授权与 GetUserInfo 的宿主）。 */
  oauthHost?: string
  clientId?: string
  ideVersion?: string
  nowMs?: number
  signal?: AbortSignal
}

function asRecord(body: unknown): Record<string, unknown> | undefined {
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    return body as Record<string, unknown>
  }
  if (typeof body === 'string' && body.trim() !== '') {
    try {
      const parsed = JSON.parse(body) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // 非 JSON（可能是网关 HTML 错误页）。
    }
  }
  return undefined
}

/** 从上游响应里取一句可读的错误说明（不回显 token）。 */
function errorDetailOf(body: unknown): string {
  const record = asRecord(body)
  if (record !== undefined) {
    for (const key of ['message', 'Message', 'msg', 'Msg', 'error_description', 'Error']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim().slice(0, 160)
    }
  }
  return ''
}

/**
 * 用回调解出的凭证换取最终凭据。
 *
 * 1. 有 refreshToken → `POST {oauthHost}/cloudide/api/v3/trae/oauth/ExchangeToken`，
 *    body `{ClientID, RefreshToken, ClientSecret:'-', UserID:''}`，响应即新 access + 轮换后的 refresh；
 * 2. 无 refreshToken → 只用 `userJwt.Token` 兜底，不走 ExchangeToken；
 * 3. `GetUserInfo` 补齐 uid / 昵称 / 脱敏手机号；失败不阻塞（回退回调 `userInfo`）。
 */
export async function exchangeTraeOAuthCallback(
  callback: TraeOAuthCallbackInfo,
  session: TraeOAuthDeviceSession,
  options: TraeOAuthExchangeOptions,
): Promise<TraeCredential> {
  const oauthHost = (options.oauthHost ?? TRAE_OAUTH_HOST).replace(/\/+$/, '')
  const clientId = options.clientId ?? TRAE_OAUTH_CLIENT_ID
  const ideVersion = options.ideVersion ?? TRAE_IDE_VERSION
  const timeoutMs = TRAE_REQUEST_TIMEOUT_MS
  const signal = options.signal

  let exchange: TraeExchangeResult
  if (callback.refreshToken.length > 0) {
    const response = await options.http(`${oauthHost}${TRAE_EXCHANGE_PATH}`, {
      method: 'POST',
      headers: traeOAuthHeaders(),
      body: JSON.stringify({
        ClientID: clientId,
        RefreshToken: callback.refreshToken,
        ClientSecret: '-',
        UserID: '',
      }),
      timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    })
    const parsed = response.ok ? parseTraeExchangeResponse(asRecord(response.body) ?? {}) : undefined
    if (!response.ok || parsed === undefined || parsed.accessToken === '') {
      const detail = response.ok ? '' : errorDetailOf(response.body)
      throw new Error(
        `TRAE ExchangeToken 失败（HTTP ${response.status}）${detail === '' ? '' : `：${detail}`}`,
      )
    }
    exchange = parsed
  } else {
    exchange = {
      accessToken: callback.accessToken,
      refreshToken: '',
      tokenExpireAt: 0,
      tokenExpireDuration: 0,
      refreshExpireAt: 0,
    }
  }

  let userInfo: TraeUserInfoResult = {
    uid: callback.uid,
    screenName: callback.nickname,
    enterpriseId: callback.enterpriseId,
    phone: '',
    email: '',
  }
  try {
    const fetched = await options.http(`${oauthHost}${TRAE_USER_INFO_PATH}`, {
      method: 'POST',
      headers: { ...traeOAuthHeaders(), 'X-Cloudide-Token': exchange.accessToken },
      body: JSON.stringify({ ReqSource: 'IDE', IDEVersion: ideVersion }),
      timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    })
    if (fetched.ok) {
      const parsed = parseTraeUserInfoResponse(asRecord(fetched.body) ?? {})
      if (parsed !== undefined) {
        userInfo = {
          uid: parsed.uid !== '' ? parsed.uid : userInfo.uid,
          screenName: parsed.screenName !== '' ? parsed.screenName : userInfo.screenName,
          enterpriseId: parsed.enterpriseId !== '' ? parsed.enterpriseId : userInfo.enterpriseId,
          phone: parsed.phone,
          email: parsed.email,
        }
      }
    }
  } catch {
    // 容错：沿用回调 userInfo。
  }

  if (userInfo.uid === '') {
    throw new Error('TRAE 未能确定 uid（回调 userInfo 与 GetUserInfo 均为空）')
  }
  if (exchange.accessToken === '') {
    throw new Error('TRAE 换 token 后没有 accessToken')
  }
  return buildTraeCredential(exchange, userInfo, session, options.nowMs ?? Date.now())
}

/** 授权会话的当前落定状态（供 `pollLogin` 非阻塞地查询）。 */
export type TraeOAuthFlowOutcome =
  | { status: 'pending' }
  | { status: 'ready'; info: TraeOAuthCallbackInfo }
  | { status: 'failed'; message: string }

/** 一次等待回调的本机授权会话。 */
export interface TraeOAuthFlow {
  readonly machineId: string
  readonly deviceId: string
  /** 实际监听端口（可能不是 18080）。 */
  readonly port: number
  readonly callbackUrl: string
  readonly authUrl: string
  /** 等待授权回调；成功得到回调信息，失败 / 超时 / 被取消时 reject。可重复调用（已落定的结果保持不变）。 */
  waitForCallback(): Promise<TraeOAuthCallbackInfo>
  /** 非阻塞查询：回调是否已到、已失败，或仍在等待。 */
  getOutcome(): TraeOAuthFlowOutcome
  /** 关闭本机回调服务器并清除超时定时器（可重复调用）。 */
  close(): void
  /** 取消会话（新的登录发起 / 会话被丢弃时调用），尚未回调则以 message reject。 */
  cancel(message?: string): void
}

export interface TraeOAuthFlowOptions {
  /** 首选端口，默认 18080；被占用时自动回退随机端口。传 0 直接用随机端口。 */
  preferredPort?: number
  consoleHost?: string
  clientId?: string
  ideVersion?: string
  /** 超时（毫秒），默认 10 分钟。 */
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * 启动本机回调服务器并返回待授权会话。
 *
 * - 仅监听 `127.0.0.1`；只接受 `GET /authorize` 回调；其它路径返回 404 不影响会话；
 * - 收到合法回调：HTTP 200 并落定 `waitForCallback()`，随即关闭服务器；
 * - 收到非法 `/authorize` 回调（缺 token / 只有 PKCE code）：HTTP 400 + 原因，并 reject；
 * - 超时：reject「TRAE 登录超时…」并关闭服务器；
 * - 服务器与定时器均 `unref()`，不会阻止宿主进程退出。
 */
export async function startTraeOAuthFlow(options: TraeOAuthFlowOptions = {}): Promise<TraeOAuthFlow> {
  const preferredPort = options.preferredPort ?? TRAE_OAUTH_CALLBACK_PORT
  const timeoutMs = options.timeoutMs ?? TRAE_LOGIN_TIMEOUT_MS
  const session = generateTraeOAuthSession()
  const consoleHost = (options.consoleHost ?? 'https://www.trae.cn').replace(/\/+$/, '')

  let resolveCallback!: (info: TraeOAuthCallbackInfo) => void
  let rejectCallback!: (error: Error) => void
  const callbackPromise = new Promise<TraeOAuthCallbackInfo>((resolve, reject) => {
    resolveCallback = resolve
    rejectCallback = reject
  })
  // 调用方尚未 waitForCallback() 时也不能出现 unhandled rejection。
  callbackPromise.catch(() => {})

  let settled = false
  let outcome: TraeOAuthFlowOutcome = { status: 'pending' }
  let timer: ReturnType<typeof setTimeout> | undefined
  // 注意：`handleRequest` 到第一次 await 之后才会被赋值；HTTP 请求只可能在返回后到达。
  let handleRequest: (req: IncomingMessage, res: ServerResponse) => void = () => {}
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    handleRequest(req, res)
  })

  const close = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    try {
      server.close()
    } catch {
      // 已关闭。
    }
    try {
      server.closeAllConnections?.()
    } catch {
      // 忽略。
    }
  }

  const fail = (message: string): void => {
    if (settled) return
    settled = true
    outcome = { status: 'failed', message }
    close()
    rejectCallback(new Error(message))
  }

  const succeed = (info: TraeOAuthCallbackInfo): void => {
    if (settled) return
    settled = true
    outcome = { status: 'ready', info }
    close()
    resolveCallback(info)
  }

  handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const rawUrl = req.url ?? '/'
    let pathname = '/'
    try {
      pathname = new URL(rawUrl.startsWith('http') ? rawUrl : `http://127.0.0.1${rawUrl}`).pathname
    } catch {
      pathname = ''
    }
    const send = (status: number, text: string): void => {
      const body = Buffer.from(text, 'utf8')
      try {
        res.writeHead(status, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(body.length),
          'Cache-Control': 'no-store',
          Connection: 'close',
        })
        res.end(body)
      } catch {
        // 客户端已断开。
      }
    }
    if (pathname !== TRAE_OAUTH_CALLBACK_PATH) {
      send(404, 'Not found')
      return
    }
    if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
      send(405, 'Method not allowed')
      return
    }
    const parsed = parseTraeOAuthCallbackDetailed(rawUrl)
    if (!parsed.ok) {
      send(400, `TRAE 登录回调无效：${parsed.reason}`)
      fail(parsed.reason)
      return
    }
    // 先落定再回包：浏览器收到 200 后马上关页，不影响会话状态。
    const info = parsed.info
    send(200, '已收到 TRAE 授权，正在换取凭据…可以关闭此页面。')
    succeed(info)
  }

  const listen = (port: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        server.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      try {
        server.listen(port, '127.0.0.1')
      } catch (error) {
        server.removeListener('listening', onListening)
        server.removeListener('error', onError)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })

  try {
    try {
      await listen(preferredPort)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (preferredPort !== 0 && (code === 'EADDRINUSE' || code === 'EACCES')) {
        await listen(0)
      } else {
        throw error
      }
    }
  } catch (error) {
    close()
    throw new Error(
      `TRAE 无法在本机启动登录回调服务：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  server.on('error', () => {
    // 监听成功后的错误（罕见）：不抛出未处理的 error 事件。
  })
  server.unref()

  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : preferredPort
  const callbackUrl = `http://127.0.0.1:${port}${TRAE_OAUTH_CALLBACK_PATH}`
  const authUrl = buildTraeOAuthUrl({
    machineId: session.machineId,
    deviceId: session.deviceId,
    callbackUrl,
    consoleHost,
    ...(options.clientId === undefined ? {} : { clientId: options.clientId }),
    ...(options.ideVersion === undefined ? {} : { ideVersion: options.ideVersion }),
  })

  timer = setTimeout(() => {
    fail('TRAE 登录超时（10 分钟），请重新发起登录')
  }, timeoutMs)
  timer.unref?.()

  options.signal?.addEventListener(
    'abort',
    () => {
      fail('TRAE 登录已取消')
    },
    { once: true },
  )

  return {
    machineId: session.machineId,
    deviceId: session.deviceId,
    port,
    callbackUrl,
    authUrl,
    waitForCallback: (): Promise<TraeOAuthCallbackInfo> => callbackPromise,
    getOutcome: (): TraeOAuthFlowOutcome => outcome,
    close,
    cancel: (message?: string): void => {
      fail(message ?? 'TRAE 登录已取消')
    },
  }
}
