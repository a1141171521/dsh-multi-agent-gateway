/**
 * Trae 刷新令牌（ExchangeToken）。
 *
 * 移植自参考实现 `dsh-our-free-model`（MIT）的 `vendor/channel-pack/src/refresh.ts`：
 *
 *  1. **当前契约**：`POST {host}/trae/api/v3/oauth/ExchangeToken`，按 edition 选
 *     ClientID（桌面端 `ono9krqynydwx5` / SOLO `en1oxy7wnw8j9n`）与 PlatformCode，
 *     带 `DeviceInfo` 与 `DeviceProof`（用本机 `storage.json` 里的设备私钥对
 *     `POST\npath\nclientId\nrefreshToken\ntimestamp\nnonce` 做 SHA-256 RSA 签名）。
 *  2. **旧契约回退**：本机没有设备密钥对（旧安装 / 仅 CLI）或当前契约失败时，
 *     退回 `/cloudide/api/v3/trae/oauth/ExchangeToken`（`ClientSecret: "-"`、`UserID`）。
 *
 * 刷新主机：凭据自带 `host` 优先；否则 CN / SOLO(CN) 用实测过的
 * `https://api.trae.cn`；`sg` / `solo-sg` 没有实测主机，只能靠凭据的 `host`。
 * 刷新令牌**会轮换**：响应里带了新的 `RefreshToken` 就必须写回。
 */

import { randomBytes, sign } from 'node:crypto'
import { hostname } from 'node:os'

export type TraeRefreshEdition = 'cn' | 'sg' | 'solo' | 'solo-sg'

/** 当前契约的令牌交换路径（相对凭据主机）。 */
export const TRAE_EXCHANGE_TOKEN_PATH = '/trae/api/v3/oauth/ExchangeToken'
/** 旧契约路径，仅作为回退。 */
export const TRAE_LEGACY_EXCHANGE_TOKEN_PATH = '/cloudide/api/v3/trae/oauth/ExchangeToken'
/** 桌面端 ClientID（cn / sg 共用）。 */
export const TRAE_DESKTOP_CLIENT_ID = 'ono9krqynydwx5'
/** SOLO 包 ClientID（solo / solo-sg 共用）。 */
export const TRAE_SOLO_CLIENT_ID = 'en1oxy7wnw8j9n'

export interface TraeRefreshContract {
  path: string
  clientId: string
  platformCode: string
}

/** 当前契约：`/trae/api/v3`，按 edition 选 ClientID，总是带 DeviceProof。 */
export const TRAE_REFRESH_CONTRACTS: Record<TraeRefreshEdition, TraeRefreshContract> = {
  cn: { path: TRAE_EXCHANGE_TOKEN_PATH, clientId: TRAE_DESKTOP_CLIENT_ID, platformCode: 'IDE_PC' },
  sg: { path: TRAE_EXCHANGE_TOKEN_PATH, clientId: TRAE_DESKTOP_CLIENT_ID, platformCode: 'IDE_PC' },
  solo: { path: TRAE_EXCHANGE_TOKEN_PATH, clientId: TRAE_SOLO_CLIENT_ID, platformCode: 'SOLO_PC' },
  'solo-sg': { path: TRAE_EXCHANGE_TOKEN_PATH, clientId: TRAE_SOLO_CLIENT_ID, platformCode: 'SOLO_PC' },
}

/** 各 edition 实测可用的刷新主机；`sg` / `solo-sg` 特意留空（未验证，不猜）。 */
export const TRAE_DEFAULT_REFRESH_HOST: Partial<Record<TraeRefreshEdition, string>> = {
  cn: 'https://api.trae.cn',
  solo: 'https://api.trae.cn',
}

export interface TraeRefreshDevice {
  deviceId: string
  machineId: string
  deviceName?: string
  deviceModel?: string
  appVersion?: string
  deviceBrand?: string
  deviceCpu?: string
  osVersion?: string
  deviceKeyPair?: { privateKeyPEM: string; publicKeyPEM: string }
}

export interface TraeRefreshCredential {
  refreshToken?: string
  userId?: string
  host?: string
  edition?: string
  /**
   * 凭据来源（我们的扁平凭据里的 `source`）。
   *
   * - `browser`：本插件「网页授权登录」拿到的凭据。它的 refreshToken 由官方授权页签发，
   *   只能走旧契约 `/cloudide/api/v3/trae/oauth/ExchangeToken` + SOLO ClientID
   *   （`en1oxy7wnw8j9n`）+ `ClientSecret:'-'`——与官方客户端 / 参考插件同一套协议；
   *   v3 新契约只认桌面客户端自己登录产生的 refreshToken（还要求设备私钥签名匹配），
   *   拿它去刷只会失败并把一次性 refresh token 白白消费掉。
   * - `local` / `local-cli` / 缺省：桌面客户端或手工粘贴的凭据，仍按 v3 优先、旧契约回退。
   */
  source?: string
}

/** 刷新 HTTP 调用结果（与 `ctx.http` 的 `HttpResult` 结构兼容的最小子集）。 */
export interface TraeRefreshHttpResult {
  ok: boolean
  status: number
  body?: unknown
  message?: string
  /** 上游错误响应体原文（失败时用于识别业务码，如 `20103 refresh token expired`）。 */
  text?: string
}

export type TraeRefreshHttp = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; timeoutMs?: number; signal?: AbortSignal },
) => Promise<TraeRefreshHttpResult>

export interface TraeRefreshOptions {
  http: TraeRefreshHttp
  signal?: AbortSignal
  device?: TraeRefreshDevice
  platform?: string
  /** 测试注入：固定时间戳（秒）与 nonce（hex）。 */
  timestamp?: number
  nonce?: string
  /**
   * `true` 时先试旧契约（浏览器授权登录的 refresh token 必须这样刷）；
   * 缺省时按 `credential.source === 'browser'` 自动判断。
   */
  preferLegacy?: boolean
  /** 旧契约请求体里的 ClientID；缺省时浏览器授权用 SOLO ClientID，其余用 `contract.clientId`。 */
  legacyClientId?: string
}

function trimNonEmpty(value: unknown): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

/** 取出刷新主机：凭据自带优先，否则按 edition 取默认；缺失则抛错。 */
export function traeRefreshHostOf(credential: TraeRefreshCredential): string {
  const claimed = trimNonEmpty(credential.host)
  if (claimed !== '') return claimed
  const fallback = TRAE_DEFAULT_REFRESH_HOST[credential.edition as TraeRefreshEdition]
  if (fallback === undefined) throw new Error('Trae refresh host is missing')
  return fallback
}

function normalizeHost(host: string): string {
  const value = host.trim()
  if (value === '') throw new Error('Trae refresh host is missing')
  return value.replace(/\/+$/, '')
}

function osInfo(platform: string): string {
  return platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : platform
}

/**
 * 构造官方客户端签名的原文（六段用**换行**连接，不是空格）：
 * `POST` / `path` / `clientId` / `refreshToken` / `timestamp` / `nonce`。
 * 空格版本会被上游以 `20403 Token device not match` 拒绝。
 */
export function traeDeviceProofMessage(input: {
  path: string
  clientId: string
  refreshToken: string
  timestamp: number
  nonce: string
}): string {
  return ['POST', input.path, input.clientId, input.refreshToken, String(input.timestamp), input.nonce].join('\n')
}

/** 用本机设备私钥给 DeviceProof 签名（SHA-256 RSA → base64）。 */
export function signTraeDeviceProof(input: {
  path: string
  clientId: string
  refreshToken: string
  privateKeyPEM: string
  timestamp?: number
  nonce?: string
}): { Signature: string; Timestamp: number; Nonce: string } {
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000)
  const nonce = input.nonce ?? randomBytes(16).toString('hex')
  const message = traeDeviceProofMessage({
    path: input.path,
    clientId: input.clientId,
    refreshToken: input.refreshToken,
    timestamp,
    nonce,
  })
  return {
    Signature: sign('sha256', Buffer.from(message), input.privateKeyPEM).toString('base64'),
    Timestamp: timestamp,
    Nonce: nonce,
  }
}

/** 当前契约请求里的 `DeviceInfo` 块。 */
export function traeDeviceInfoBody(
  contract: TraeRefreshContract,
  device: TraeRefreshDevice,
  platform: string = process.platform,
): Record<string, unknown> {
  const os = osInfo(platform)
  return {
    DeviceID: device.deviceId,
    MachineID: device.machineId,
    PlatformCode: contract.platformCode,
    DeviceType: 'PC',
    ...(device.deviceName === undefined ? {} : { DeviceName: device.deviceName }),
    ...(device.deviceModel === undefined ? {} : { DeviceModel: device.deviceModel }),
    ...(device.appVersion === undefined ? {} : { ClientVersion: device.appVersion }),
    ...(device.deviceKeyPair === undefined ? {} : { DevicePublicKey: device.deviceKeyPair.publicKeyPEM }),
    ...(device.deviceBrand === undefined ? {} : { DeviceBrand: device.deviceBrand }),
    ...(device.deviceCpu === undefined ? {} : { DeviceCPU: device.deviceCpu }),
    OSInfo: os,
    OSVersion: device.osVersion ?? `${os} ${hostname()}`,
  }
}

/** 当前契约的完整请求体（含 DeviceProof）。 */
export function buildTraeCurrentRefreshBody(
  credential: TraeRefreshCredential,
  contract: TraeRefreshContract,
  device: TraeRefreshDevice & { deviceKeyPair: { privateKeyPEM: string; publicKeyPEM: string } },
  options: { platform?: string; timestamp?: number; nonce?: string } = {},
): Record<string, unknown> {
  const refreshToken = credential.refreshToken ?? ''
  return {
    ClientID: contract.clientId,
    ClientSecret: '',
    RefreshToken: refreshToken,
    DeviceInfo: traeDeviceInfoBody(contract, device, options.platform ?? process.platform),
    DeviceProof: signTraeDeviceProof({
      path: contract.path,
      clientId: contract.clientId,
      refreshToken,
      privateKeyPEM: device.deviceKeyPair.privateKeyPEM,
      ...(options.timestamp === undefined ? {} : { timestamp: options.timestamp }),
      ...(options.nonce === undefined ? {} : { nonce: options.nonce }),
    }),
    ...(device.appVersion === undefined ? {} : { IDEVersion: device.appVersion }),
  }
}

/** 旧契约请求体（无设备块；ClientID 仍按 edition 区分）。 */
export function buildTraeLegacyRefreshBody(credential: TraeRefreshCredential, clientId: string): Record<string, unknown> {
  return {
    ClientID: clientId,
    ClientSecret: '-',
    RefreshToken: credential.refreshToken ?? '',
    UserID: credential.userId ?? '',
  }
}

export interface TraeRefreshOutcome {
  accessToken: string
  refreshToken?: string
  expiresAtMs: number
  refreshExpiresAtMs?: number
}

function toMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 0xe8d4a51000 ? value : value * 1000
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim()
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed)
      return numeric > 0xe8d4a51000 ? numeric : numeric * 1000
    }
    const parsed = Date.parse(trimmed)
    if (!Number.isNaN(parsed)) return parsed
  }
  return undefined
}

/**
 * 从 ExchangeToken 失败响应里读上游错误码（`ResponseMetadata.Error.Code`），
 * 用于区分「refresh token 无效 / 过期」这类不可重试的错误。读不到返回 undefined。
 */
export function traeRefreshErrorCode(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const body = payload as Record<string, unknown>
  const metadata = body['ResponseMetadata'] ?? body['responseMetadata']
  if (typeof metadata !== 'object' || metadata === null) return undefined
  const error = (metadata as Record<string, unknown>)['Error'] ?? (metadata as Record<string, unknown>)['error']
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as Record<string, unknown>)['Code'] ?? (error as Record<string, unknown>)['code']
  if (typeof code === 'number' && Number.isFinite(code)) return String(code)
  return typeof code === 'string' && code !== '' ? code : undefined
}

/** 解析一次 ExchangeToken 响应；缺 token 或过期时间非法时抛出带标签的错误。 */
export function parseTraeRefreshOutcome(payload: unknown, label: string): TraeRefreshOutcome {
  const body = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
  const resultCandidate = body['Result'] ?? body['result']
  const result = typeof resultCandidate === 'object' && resultCandidate !== null ? (resultCandidate as Record<string, unknown>) : undefined
  const tokenRaw = result?.['Token'] ?? result?.['token'] ?? result?.['accessToken']
  const accessToken = typeof tokenRaw === 'string' ? tokenRaw : ''
  if (accessToken === '') {
    const code = traeRefreshErrorCode(payload)
    // 上游把「refresh token 无效 / 过期」也放在 HTTP 200 的响应体里（Result 为空），
    // 必须把业务码带进错误信息，调用方才能判断这是不可重试的 auth 失败。
    throw new Error(code === undefined ? `${label} returned no token` : `${label} returned no token (upstream code ${code})`)
  }
  const expiryRaw = result?.['TokenExpireAt'] ?? result?.['tokenExpireAt']
  const expiresAtMs = toMs(expiryRaw)
  if (expiresAtMs === undefined) throw new Error(`${label} returned an invalid expiry`)
  const refreshRaw = result?.['RefreshToken'] ?? result?.['refreshToken']
  const refreshToken = typeof refreshRaw === 'string' && refreshRaw !== '' ? refreshRaw : undefined
  const refreshExpiryRaw = result?.['RefreshExpireAt'] ?? result?.['refreshExpireAt']
  const refreshExpiresAtMs = toMs(refreshExpiryRaw)
  return {
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    expiresAtMs,
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
  }
}

async function postExchangeToken(
  http: TraeRefreshHttp,
  host: string,
  path: string,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
  label: string,
): Promise<TraeRefreshOutcome> {
  const result = await http(`${normalizeHost(host)}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: 30_000,
    ...(signal === undefined ? {} : { signal }),
  })
  if (!result.ok) throw new Error(`${label} failed (http ${result.status})`)
  let payload: unknown = result.body
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      // 非 JSON → 按缺 token 处理
    }
  }
  return parseTraeRefreshOutcome(payload, label)
}

/**
 * 用 refresh token 换新令牌：先试当前契约（有设备密钥对时），失败再退回旧契约。
 * 全部失败时抛出汇总错误 `Trae token refresh failed — <每次尝试的原因>`。
 *
 * ⚠️ 与参考实现一致：**当前契约失败后总是再试旧契约**（无论失败原因）——
 * 新契约依赖设备私钥签名，旧安装 / 密钥对不匹配时旧契约仍可能成功；
 * 多一次请求的代价远小于「本可续期却判死」。
 */
export async function refreshTraeCredential(
  credential: TraeRefreshCredential,
  options: TraeRefreshOptions,
): Promise<TraeRefreshOutcome> {
  const edition = credential.edition as TraeRefreshEdition
  const contract = TRAE_REFRESH_CONTRACTS[edition]
  if (contract === undefined) throw new Error(`Trae ${String(credential.edition)} refresh contract is not verified`)
  if (trimNonEmpty(credential.refreshToken) === '') throw new Error('Trae refresh token is missing')
  const host = traeRefreshHostOf(credential)
  const device = options.device
  const attempts: string[] = []
  // 浏览器授权登录的 refresh token 走旧契约 + SOLO ClientID；其余仍 v3 优先。
  const preferLegacy = options.preferLegacy === true || credential.source === 'browser'
  const legacyClientId = options.legacyClientId ?? (preferLegacy ? TRAE_SOLO_CLIENT_ID : contract.clientId)
  const tryLegacy = async (): Promise<TraeRefreshOutcome> => {
    const legacyBody = buildTraeLegacyRefreshBody(credential, legacyClientId)
    return postExchangeToken(options.http, host, TRAE_LEGACY_EXCHANGE_TOKEN_PATH, legacyBody, options.signal, 'Trae token refresh (legacy)')
  }
  const tryCurrent = async (): Promise<TraeRefreshOutcome> => {
    if (device?.deviceKeyPair === undefined) {
      throw new Error("no device keypair in this install's storage")
    }
    const body = buildTraeCurrentRefreshBody(credential, contract, { ...device, deviceKeyPair: device.deviceKeyPair }, {
      platform: options.platform ?? process.platform,
      ...(options.timestamp === undefined ? {} : { timestamp: options.timestamp }),
      ...(options.nonce === undefined ? {} : { nonce: options.nonce }),
    })
    return postExchangeToken(options.http, host, contract.path, body, options.signal, 'Trae token refresh')
  }
  let legacyTried = false
  if (preferLegacy) {
    legacyTried = true
    try {
      return await tryLegacy()
    } catch (error) {
      attempts.push(`${TRAE_LEGACY_EXCHANGE_TOKEN_PATH}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  try {
    return await tryCurrent()
  } catch (error) {
    attempts.push(`${contract.path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!legacyTried) {
    try {
      return await tryLegacy()
    } catch (error) {
      attempts.push(`${TRAE_LEGACY_EXCHANGE_TOKEN_PATH}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`Trae token refresh failed — ${attempts.join('; ')}`)
}
