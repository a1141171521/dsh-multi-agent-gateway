/**
 * Trae（字节跳动 TRAE IDE / SOLO）适配器。
 *
 * 事实与实现来自参考实现 `dsh-our-free-model`（MIT）的 `vendor/channel-pack/src/`：
 * `trae.ts` / `trae-product.ts` / `trae-credits.ts` / `trae-errors.ts` /
 * `trae-adapter.ts` 的协议事实已搬进 `src/vendor/trae/`，本文件只做
 * 「接到我们的适配器接口」。
 *
 * ## 本期做了哪些能力
 *
 * | 能力 | 状态 | 说明 |
 * |---|---|---|
 * | 模型目录 | ✅ | `batch_get_detail_param`，多通道 + 白名单准入 |
 * | 每日签到 | ✅ | status + claim；9074 视为**可重试**并轮换签到设备号 |
 * | 积分余额 | ✅ | `ide_user_ent_usage` |
 * | 流式对话 | ✅ | 自定义 SOLO SSE → 归一化事件 |
 * | 活动任务 | ❌ | 上游没有独立的活动任务体系（capabilities.tasks = false） |
 * | 网页授权登录 | ✅ | 官方授权页 `https://www.trae.cn/authorization` → 本机 `127.0.0.1:18080` 回调 → ExchangeToken |
 * | 本机登录态 | ✅ | 直接读取 Trae 官方客户端（桌面 storage.json / CLI token），只读 |
 * | 自动续期 | ✅ | 走新契约 v3 ExchangeToken（DeviceProof 签名）+ 旧契约回退 |
 *
 * ## 登录方式
 *
 * 1. **网页授权（默认）**：`beginLogin` 起本机 `127.0.0.1` 回调服务并返回官方
 *    授权链接（`https://www.trae.cn/authorization?...`），浏览器里登录后 Trae
 *    回调 `?refreshToken=…&userInfo=…&userJwt=…`；`pollLogin` 用回调里的 refreshToken
 *    `ExchangeToken` 换新 access（并轮换 refreshToken）+ `GetUserInfo` 补齐 uid。
 *    这与官方客户端 / 参考插件 `dsh-our-free-model` 的登录协议一致，登录态由本插件
 *    独立持有（不依赖本机客户端是否还保持最新）。
 * 2. **兼容旧账号**：此前通过「读取登录态」录入的账号、手工粘贴的 access token 仍可用；
 *    凭据过期 / 被上游拒绝时走自动续期。
 *
 * ## 自动续期
 *
 * - 临期（5 分钟内）或真实鉴权失败时刷新一次；
 * - 先试官方客户端同款旧契约 `/cloudide/api/v3/trae/oauth/ExchangeToken`
 *   （`api.trae.com.cn`，client `en1oxy7wnw8j9n`，`ClientSecret:'-'`）——与网页授权
 *   同一套协议，登录拿到的 refreshToken 必须走这条（v3 新契约只认客户端自己登录
 *   产生的 refreshToken，签名设备也不匹配）；失败再试新契约 `/trae/api/v3/oauth/ExchangeToken`
 *   （用本机 `storage.json` 里的设备私钥给 `DeviceProof` 签名）；
 * - 刷新令牌**会轮换**：响应里的新 `RefreshToken` / `RefreshExpireAt` 写回账号库；
 *   同账号并发请求合并为一次刷新，失败 60 秒冷却，避免重复消费一次性 refresh token。
 *
 * ## 设备身份
 *
 * - 网页授权登录：每次登录独立生成随机 `machine_id` / `device_id`（与官方客户端登录同款）；
 * - 从本机客户端读到的登录态带**真实**的 `machine_id` / `device_id`（只读）；
 * - 手工粘贴的凭据没有「登录时刻」，按账号 id 确定性派生（`deriveMachineId` /
 *   `deriveDeviceId`），重启后不变、各账号互不相同。
 */

import { BaseAdapter } from './base.js'
import {
  TRAE_AGENT_HOST,
  TRAE_UG_HOST,
  TRAE_OAUTH_HOST,
  TRAE_CHAT_PATH,
  TRAE_BATCH_MODELS_PATH,
  TRAE_USER_INFO_PATH,
  TRAE_CHECKIN_STATUS_PATH,
  TRAE_CHECKIN_CLAIM_PATH,
  TRAE_ENT_USAGE_PATH,
  TRAE_REQUEST_TIMEOUT_MS,
  TRAE_FUNCTION,
  TRAE_FALLBACK_MODELS,
  TRAE_FALLBACK_MAX_OUTPUT_TOKENS,
  TRAE_DEFAULT_MAX_COMPLETION_TOKENS,
  buildTraeBatchModelsBody,
} from '../vendor/trae/trae-product.js'
import {
  deriveDeviceId,
  deriveMachineId,
  parseTraeUserInfoResponse,
  traeCredentialExpiresAtMs,
  toTraeCredential,
  type TraeCredential,
} from '../vendor/trae/trae-identity.js'
import {
  readTraeLocalAuth,
  resolveTraeIdentity,
  traeStorageCandidates,
  type TraeEdition,
  type TraeInstallIdentity,
  type TraeLocalAuthState,
} from '../vendor/trae/trae-local-auth.js'
import {
  refreshTraeCredential,
  type TraeRefreshDevice,
  type TraeRefreshEdition,
  type TraeRefreshHttpResult,
} from '../vendor/trae/trae-refresh.js'
import { traeCheckinHeaders, traeOAuthHeaders, traeSOLOHeaders } from '../vendor/trae/trae-headers.js'
import {
  TRAE_OAUTH_CALLBACK_PORT,
  TRAE_OAUTH_CLIENT_ID,
  TRAE_LOGIN_TIMEOUT_MS,
  exchangeTraeOAuthCallback,
  startTraeOAuthFlow,
  type TraeOAuthFlow,
  type TraeOAuthHttpResult,
} from '../vendor/trae/trae-oauth.js'
import {
  isTraeModelCallable,
  parseTraeBatchModelList,
  resolveTraeModelTarget,
  traeDisplayName,
  type TraeRemoteModel,
} from '../vendor/trae/trae-catalog.js'
import { buildOpenAiBody, transformToSOLOBody } from '../vendor/trae/trae-payload.js'
import { TraeSseConverter, isRotatableTraeStreamError } from '../vendor/trae/trae-sse.js'
import {
  runTraeAgentV3Chat,
  translateTraeAgentV3Response,
  type TraeAgentV3Identity,
} from '../vendor/trae/trae-agent-v3.js'
import {
  checkinGenerationPayload,
  classifyTraeCheckinError,
  isTraeCheckinBusy,
  parseTraeCheckinStatus,
  parseTraeCreditBalance,
  readCheckinGeneration,
  readTraeClaimCode,
} from '../vendor/trae/trae-credits.js'
import { classifyTraeError } from '../vendor/trae/trae-errors.js'
import type {
  AccountCredentials,
  AccountRecord,
  AdapterContext,
  AgentCapabilities,
  ChatRequest,
  CheckInResult,
  ErrorKind,
  HttpInit,
  HttpResult,
  ModelMeta,
  QuotaSnapshot,
  StreamEvent,
} from '../core/types.js'
import type { LoginPollResult, LoginStartResult } from '../core/login.js'

/** 模型目录缓存键（按账号）。 */
function catalogCacheKey(accountId: string): string {
  return `trae:catalog:${accountId}`
}

/** 签到设备轮换代次的缓存键（按账号）。 */
function checkinGenCacheKey(accountId: string): string {
  return `trae:checkin-gen:${accountId}`
}

/** 模型目录缓存 TTL（毫秒）。 */
const CATALOG_TTL_MS = 10 * 60 * 1000
/** 距过期不足 5 分钟就提前续期。 */
const TRAE_REFRESH_MARGIN_MS = 5 * 60 * 1000
/** 续期失败后的冷却：同一个 refresh token 60 秒内不重复尝试（它会轮换，重试只会一直失败）。 */
const TRAE_REFRESH_RETRY_MS = 60 * 1000
/** 本机登录态默认读取的 edition：本适配器的上游端点都是 CN 网关。 */
const TRAE_CN_EDITIONS: readonly TraeEdition[] = ['cn', 'solo']

/** 把秒 / 毫秒 / ISO 形态的过期时间归一成毫秒；无法解析返回 undefined。 */
function parseExpiryMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim()
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed)
      return numeric > 1e12 ? numeric : numeric * 1000
    }
    const parsed = Date.parse(trimmed)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  return undefined
}

/** 未知 edition 按 CN 桌面端处理（本适配器的对话/签到端点本来就是 CN）。 */
function normalizeRefreshEdition(edition: string | undefined): TraeRefreshEdition {
  switch (edition) {
    case 'cn':
    case 'sg':
    case 'solo':
    case 'solo-sg':
      return edition
    default:
      return 'cn'
  }
}

/** 网页授权换凭据用的最小 HTTP 客户端（形态对齐 `ctx.http`）。 */
type TraeOAuthHttpClient = (
  url: string,
  init: {
    method: string
    headers: Record<string, string>
    body: string
    timeoutMs?: number
    signal?: AbortSignal
  },
) => Promise<TraeOAuthHttpResult>

/** 构造参数（全部可选，仅为测试注入本机读取器/身份读取器；生产用默认真实读取）。 */
export interface TraeAdapterOptions {
  localAuthReader?: () => TraeLocalAuthState | undefined
  refreshDeviceReader?: (edition: TraeRefreshEdition) => TraeRefreshDevice | undefined
  /** 测试注入：取 agent-v3 需要的完整安装身份（默认读本机真实 storage.json）。 */
  identityReader?: (edition: TraeRefreshEdition) => TraeAgentV3Identity | undefined
  /** 测试注入：启动网页授权回调会话（默认 `startTraeOAuthFlow`，真实监听 127.0.0.1）。 */
  oauthFlowStarter?: (options: { preferredPort?: number }) => Promise<TraeOAuthFlow>
  /** 测试注入：用回调换凭据的 HTTP 客户端（默认走 `ctx.http`）。 */
  oauthHttp?: (ctx: AdapterContext) => TraeOAuthHttpClient
}

/** 凭据是否应走 CN 的 agent-v3 网关（只认 CN 区域：userRegion 优先，其次 host，最后 edition）。 */
function traeIsCnCredential(credential: TraeCredential): boolean {
  const region = credential.user_region?.trim().toLowerCase()
  if (region !== undefined && region !== '') {
    return region === 'cn' || region === 'china'
  }
  const host = credential.host?.trim().toLowerCase()
  if (host !== undefined && host !== '') {
    try {
      const hostname = new URL(host.includes('://') ? host : `https://${host}`).hostname
      if (hostname.endsWith('.trae.ai')) return false
      if (hostname.endsWith('.trae.cn') || hostname.endsWith('.trae.com.cn')) return true
      if (hostname.endsWith('.traeapi.us')) return false
    } catch {
      // 无法解析 host → 落回 edition。
    }
  }
  const edition = credential.edition?.trim().toLowerCase()
  if (edition === 'sg' || edition === 'solo-sg') return false
  return true
}

const CAPABILITIES: AgentCapabilities = {
  checkIn: true,
  quota: true,
  models: true,
  // 上游没有独立于签到之外的活动任务体系：不编一个出来。
  tasks: false,
  chat: true,
  reasoning: true,
  source: 'static',
  notes: {
    checkIn: '每日签到（status + claim）。命中业务码 9074「签到人数过多」时按可重试处理，并轮换签到设备号。',
    quota: '积分余额来自 /trae/api/v2/pay/ide_user_ent_usage，单位是 credits。',
    models: '模型目录来自 batch_get_detail_param（多通道），只保留在对话端点上真正可调用的通道。',
    tasks: '上游没有独立的活动任务接口（签到本身就是唯一的每日领取），这一项不适用。',
    chat: '流式对话走 SOLO 自定义 SSE，已转换成本插件的归一化事件；正文与思维链完整透出。',
    login:
      '网页授权登录：点「新建账号 / 登录」后浏览器打开 Trae 官方授权页，登录成功由本机回调（127.0.0.1:18080，占用时自动换端口）' +
      '换取令牌并保存；不读也不改 Trae 客户端文件。登录态临期会自动续期（refreshToken 轮换后写回）；' +
      '也兼容此前读取的本机登录态 / 手工粘贴的 access token。',
    credentials:
      '推荐用网页授权登录（令牌由本插件自己持有）；手工粘贴只需要 access token，' +
      '网页授权各次登录生成独立的设备指纹（machine_id / device_id），手工粘贴由本插件按账号自动派生。',
  },
}

/**
 * Trae 适配器。
 *
 * 产品常量只有一套：本适配器的目录 / 签到 / 余额 / 对话端点都是 CN 网关
 * （国际版 TRAE 的协议差异本期未验证，**不猜**）。
 *
 * 构造参数全部可选，只用于测试注入本机读取器；生产用默认的真实读取。
 */
export class TraeAdapter extends BaseAdapter {
  /** 同账号并发刷新合并。 */
  private readonly refreshInflight = new Map<string, Promise<TraeCredential | undefined>>()
  /** 刷新失败冷却（按 token + refreshToken，60 秒）。 */
  private readonly refreshFailures = new Map<string, { token: string; refreshToken: string; at: number }>()
  /** 测试注入：读取本机登录态（默认 `readTraeLocalAuth`）。 */
  private readonly localAuthReader: () => TraeLocalAuthState | undefined
  /** 测试注入：取某 edition 的本机安装身份（默认读真实 storage.json）。 */
  private readonly refreshDeviceReader: (edition: TraeRefreshEdition) => TraeRefreshDevice | undefined
  /** 测试注入：取 agent-v3 需要的完整安装身份（默认读真实 storage.json）。 */
  private readonly identityReader: (edition: TraeRefreshEdition) => TraeAgentV3Identity | undefined
  /** 测试注入：启动网页授权回调会话（默认 `startTraeOAuthFlow`）。 */
  private readonly oauthFlowStarter: (options: { preferredPort?: number }) => Promise<TraeOAuthFlow>
  /** 测试注入：用回调换凭据的 HTTP 客户端（默认走 `ctx.http`）。 */
  private readonly oauthHttp: (ctx: AdapterContext) => TraeOAuthHttpClient
  /** 当前挂着的网页授权会话（按登录状态对象身份索引，取消 / 结束 / 超时后清理）。 */
  private readonly oauthFlows = new Map<object, TraeOAuthFlow>()

  constructor(options: TraeAdapterOptions = {}) {
    super({
      id: 'trae',
      name: 'Trae',
      doc: 'https://www.trae.cn/',
      credentialHint:
        '点「登录」在浏览器里完成 Trae 官方授权（自动回调保存）；也可以手工粘贴 access token（请求头 Authorization 里 Cloud-IDE-JWT 后面的那串）。',
      capabilities: CAPABILITIES,
      implemented: true,
    })
    // ⚠️ 本适配器的目录 / 签到 / 余额 / 对话端点都是 CN 网关，所以默认只认 CN 系
    // 安装（Trae CN / TRAE SOLO CN）。国际版（sg / solo-sg）登录态不在这里误读。
    this.localAuthReader = options.localAuthReader ?? (() => readTraeLocalAuth({ editionFilter: TRAE_CN_EDITIONS }))
    this.refreshDeviceReader = options.refreshDeviceReader ?? ((edition) => this.readRefreshDevice(edition))
    this.identityReader = options.identityReader ?? ((edition) => this.readAgentV3Identity(edition))
    this.oauthFlowStarter = options.oauthFlowStarter ?? ((opts) => startTraeOAuthFlow(opts))
    this.oauthHttp = options.oauthHttp ?? ((ctx) => async (url, init) => {
      const result = await ctx.http(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        timeoutMs: init.timeoutMs ?? TRAE_REQUEST_TIMEOUT_MS,
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      })
      return {
        ok: result.ok,
        status: result.status,
        body: result.body,
        ...(result.message === undefined ? {} : { message: result.message }),
      }
    })
  }

  /**
   * 取 agent-v3 需要的完整安装身份（真实 machine_id / device_id / 版本 / 密钥对）。
   *
   * 优先用账号里持久化的真实机器标识（读取本机登录态时写回的），缺了再读本机安装；
   * 两者都没有时退回按账号派生的固定指纹（保证手工粘贴 token 的账号也能发起调用）。
   */
  private agentV3IdentityOf(
    record: AccountRecord,
    ctx: AdapterContext,
    credential: TraeCredential,
  ): TraeAgentV3Identity {
    const edition = credential.edition ?? 'cn'
    const installed = this.identityReader(edition)
    if (installed !== undefined) {
      return {
        ...installed,
        edition,
        ...(installed.buildVersion === undefined ? {} : { buildVersion: installed.buildVersion }),
        platform: installed.platform ?? process.platform,
      }
    }
    const persistedMachine = typeof record.credentials.machine_id === 'string' ? record.credentials.machine_id : ''
    const persistedDevice = typeof record.credentials.device_id === 'string' ? record.credentials.device_id : ''
    return {
      machineId: persistedMachine !== '' ? persistedMachine : deriveMachineId(record.id),
      deviceId: persistedDevice !== '' ? persistedDevice : deriveDeviceId(record.id),
      edition,
      platform: process.platform,
    }
  }

  /** 读本机某 edition 的完整安装身份（agent-v3 用；失败返回 undefined）。 */
  private readAgentV3Identity(edition: TraeRefreshEdition): TraeAgentV3Identity | undefined {
    try {
      const candidates = traeStorageCandidates().filter(
        (candidate) => candidate.source === 'desktop' && candidate.edition === (edition as TraeEdition),
      )
      if (candidates.length === 0) return undefined
      const identity: TraeInstallIdentity = resolveTraeIdentity(candidates, edition as TraeEdition)
      return {
        machineId: identity.machineId,
        deviceId: identity.deviceId,
        ...(identity.appVersion === undefined ? {} : { appVersion: identity.appVersion }),
        ...(identity.buildVersion === undefined ? {} : { buildVersion: identity.buildVersion }),
        ...(identity.deviceBrand === undefined ? {} : { deviceBrand: identity.deviceBrand }),
        ...(identity.deviceCpu === undefined ? {} : { deviceCpu: identity.deviceCpu }),
        ...(identity.deviceName === undefined ? {} : { deviceName: identity.deviceName }),
        ...(identity.deviceModel === undefined ? {} : { deviceModel: identity.deviceModel }),
        osVersion: identity.osVersion,
        platform: identity.platform,
        edition: identity.edition,
      }
    } catch {
      return undefined
    }
  }

  // ───────────────────── 凭证 ─────────────────────

  /** 从账号记录里取 TRAE 凭据（含派生出来的设备身份）。 */
  private credentialOf(record: AccountRecord): TraeCredential {
    return toTraeCredential(record.credentials as Record<string, unknown>, {
      machineId: deriveMachineId(record.id),
      deviceId: deriveDeviceId(record.id),
    })
  }

  /** 凭证 → 我们的扁平形状（回写用）。 */
  override async getCredentials(record: AccountRecord): Promise<AccountCredentials> {
    const credential = this.credentialOf(record)
    return {
      ...record.credentials,
      token: credential.access_token,
      uid: credential.uid,
      machine_id: credential.machine_id,
      device_id: credential.device_id,
    }
  }

  /**
   * 校验凭证：问一次上游的 `GetUserInfo`。
   *
   * 为什么用这个端点而不是「本地看看有没有 token」：手工粘贴的 token 很容易
   * 粘错 / 粘到别的东西（`Cloud-IDE-JWT ` 前缀、引号、截断）。
   * `GetUserInfo` 是**最轻的、能证明 token 真的有效**的请求，且顺带补上 uid。
   */
  override async validateCredentials(
    record: AccountRecord,
    ctx: AdapterContext,
  ): Promise<{ ok: boolean; message?: string; kind?: ErrorKind }> {
    const credential = this.credentialOf(record)
    if (credential.access_token.length === 0) {
      return { ok: false, message: '没有 access token，请先粘贴 Trae 的登录 token', kind: 'auth' }
    }
    let userInfo = await this.fetchUserInfo(credential, ctx)
    if (!userInfo.ok && userInfo.kind === 'auth' && this.canRefreshCredentials(record)) {
      // 真实鉴权失败（例如 token 被提前吊销）：用 refresh token 续期一次再验。
      const refreshed = await this.ensureFreshCredential(record, ctx, credential.access_token)
      if (refreshed !== undefined && refreshed.access_token !== credential.access_token) {
        userInfo = await this.fetchUserInfo(refreshed, ctx)
      }
    }
    if (userInfo.ok) {
      const label = userInfo.info.phone !== '' ? userInfo.info.phone : userInfo.info.screenName
      return { ok: true, message: `凭证可用（${label}）` }
    }
    return { ok: false, message: userInfo.message, kind: userInfo.kind }
  }

  /** 取用户信息（失败时返回原因，不抛）。 */
  private async fetchUserInfo(
    credential: TraeCredential,
    ctx: AdapterContext,
  ): Promise<
    | { ok: true; info: { uid: string; screenName: string; phone: string; email: string; enterpriseId: string } }
    | { ok: false; message: string; kind: ErrorKind }
  > {
    const result = await ctx.http(`${TRAE_OAUTH_HOST}${TRAE_USER_INFO_PATH}`, {
      method: 'POST',
      headers: {
        ...traeOAuthHeaders(),
        'X-Cloudide-Token': credential.access_token,
      },
      body: '{}',
      timeoutMs: TRAE_REQUEST_TIMEOUT_MS,
    })
    if (!result.ok) {
      return {
        ok: false,
        message: result.message ?? `GetUserInfo 失败（HTTP ${result.status}）`,
        kind: result.kind === 'none' ? 'auth' : result.kind,
      }
    }
    const body = typeof result.body === 'object' && result.body !== null
      ? (result.body as Record<string, unknown>)
      : undefined
    if (body === undefined) return { ok: false, message: 'GetUserInfo 响应不是对象', kind: 'unknown' }
    const info = parseTraeUserInfoResponse(body)
    if (info === undefined) {
      return { ok: false, message: 'GetUserInfo 响应里没有 UserID（token 可能不是 Trae 的）', kind: 'auth' }
    }
    return { ok: true, info }
  }

  // ───────────────────── 网页授权登录 ─────────────────────

  /**
   * 发起一次 Trae 网页授权登录。
   *
   * 起本机 `127.0.0.1` 回调服务（默认 18080，被占用时回退随机端口）并返回官方授权页
   * `https://www.trae.cn/authorization?...`。浏览器完成授权后 Trae 会把
   * `refreshToken / userInfo / userJwt` 回调到本机，`pollLogin` 再换本插件自己的令牌。
   *
   * ⚠️ 返回里**不带 `mode`**：客户端看到普通形态就会像其它平台一样打开 `authUrl`。
   */
  async beginLogin(ctx: AdapterContext): Promise<LoginStartResult> {
    // 同一适配器上再次发起：把上一次还没完成的回调会话取消掉，避免遗留监听。
    for (const [key, flow] of this.oauthFlows) {
      flow.cancel('已被新的登录会话取代')
      this.oauthFlows.delete(key)
    }
    let flow: TraeOAuthFlow
    try {
      flow = await this.oauthFlowStarter({ preferredPort: TRAE_OAUTH_CALLBACK_PORT })
    } catch (error) {
      throw new Error(
        `无法发起 Trae 网页授权登录：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const state: { kind: 'oauth'; startedAt: number; flow: TraeOAuthFlow } = {
      kind: 'oauth',
      startedAt: Date.now(),
      flow,
    }
    this.oauthFlows.set(state, flow)
    ctx.log.info(`[trae] 已生成登录链接`, `回调地址 ${flow.callbackUrl}`)
    return {
      authUrl: flow.authUrl,
      expiresInSec: TRAE_LOGIN_TIMEOUT_MS / 1000,
      state,
    }
  }

  /**
   * 轮询一次网页授权登录结果。
   *
   * - 回调未到：pending（浏览器里还没完成授权 / 用户没点登录）；
   * - 回调已到：用回调里的 refreshToken 走 `ExchangeToken`（与官方客户端同协议），再
   *   `GetUserInfo` 补齐 uid / 昵称 / 脱敏手机号，返回 ready（由宿主按 uid 建号 / 更新账号）；
   * - 回调失败（只有 PKCE code / 参数缺失）、换令牌失败、超时或会话异常：failed（该登录会话作废）。
   *
   * ⚠️ 只把回调地址当数据解析，不执行回调页面里的任何内容；令牌不经浏览器，只存在宿主进程里。
   */
  async pollLogin(state: unknown, ctx: AdapterContext): Promise<LoginPollResult> {
    const flowState = state as { kind?: unknown; startedAt?: unknown; flow?: TraeOAuthFlow } | undefined
    if (flowState === undefined || flowState.kind !== 'oauth' || flowState.flow === undefined) {
      return { status: 'failed', message: 'Trae 登录会话状态异常，请重新发起' }
    }
    const flow = flowState.flow
    const forget = (): void => {
      this.oauthFlows.delete(flowState as object)
    }
    // 宿主判定 10 分钟过期后不会再调 pollLogin；这里再兜一层，避免遗留监听。
    if (typeof flowState.startedAt === 'number' && Date.now() - flowState.startedAt > TRAE_LOGIN_TIMEOUT_MS + 30_000) {
      flow.cancel('TRAE 登录超时，请重新发起登录')
      forget()
      return { status: 'failed', message: 'TRAE 登录超时，请重新发起登录' }
    }
    const outcome = flow.getOutcome()
    if (outcome.status === 'pending') {
      return { status: 'pending', message: '等待浏览器完成 Trae 授权…' }
    }
    forget()
    if (outcome.status === 'failed') {
      flow.close()
      return { status: 'failed', message: `TRAE 登录失败：${outcome.message}` }
    }
    try {
      const credential = await exchangeTraeOAuthCallback(outcome.info, {
        machineId: flow.machineId,
        deviceId: flow.deviceId,
      }, {
        http: this.oauthHttp(ctx),
        oauthHost: TRAE_OAUTH_HOST,
        clientId: TRAE_OAUTH_CLIENT_ID,
        nowMs: ctx.now(),
      })
      const uid = credential.uid
      if (uid === '') {
        return { status: 'failed', message: 'TRAE 登录失败：未能确定账号 uid，请重试' }
      }
      const label = credential.nickname ?? credential.phone ?? credential.email ?? `Trae ${uid.slice(-4)}`
      const credentials: AccountCredentials = {
        token: credential.access_token,
        refreshToken: credential.refresh_token,
        ...(credential.expires_at === undefined ? {} : { expiresAt: Number(credential.expires_at) }),
        ...(credential.refresh_expires_at === undefined ? {} : { refreshExpiresAt: Number(credential.refresh_expires_at) }),
        uid,
        ...(credential.nickname === undefined ? {} : { nickname: credential.nickname }),
        ...(credential.phone === undefined ? {} : { phone: credential.phone }),
        ...(credential.email === undefined ? {} : { email: credential.email }),
        ...(credential.enterprise_id === undefined ? {} : { enterprise_id: credential.enterprise_id }),
        machine_id: credential.machine_id,
        device_id: credential.device_id,
        // 网页授权走的是官方 OAuth 宿主（api.trae.com.cn）；续期默认按 edition 选主机，
        // 这里显式记下登录来源，与旧版「读本机客户端」的凭据区分开。
        host: TRAE_OAUTH_HOST,
        edition: 'cn',
        userRegion: 'CN',
        source: 'browser',
        accountKey: uid,
      }
      return {
        status: 'ready',
        label,
        accountKey: uid,
        credentials,
        message: '已通过 Trae 官方网页授权登录',
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      ctx.log.warn('TRAE 网页授权换取令牌失败', `account=n/a`, reason.slice(0, 160))
      return { status: 'failed', message: `TRAE 登录失败：${reason}` }
    }
  }

  /** 该账号能否自动续期：有 token 且有 refresh token（refresh token 过期与否在刷新时再判）。 */
  canRefreshCredentials(record: AccountRecord): boolean {
    const raw = record.credentials
    const token = typeof raw.token === 'string' ? raw.token : ''
    const refresh = typeof raw.refreshToken === 'string' ? raw.refreshToken : ''
    return token !== '' && refresh !== ''
  }

  // ───────────────────── 自动续期 ─────────────────────

  /**
   * 确保凭证是新鲜的，并把补齐 / 续期后的字段回写。
   *
   * 1. **uid 缺失时补上**（问一次 `GetUserInfo`）—— uid 是签到设备身份的派生输入；
   * 2. **临期（5 分钟内）或真实鉴权失败（`rejectedToken`）时**用 refresh token 换新：
   *    - 同账号并发合并为一次；
   *    - 失败后同 token 60 秒冷却（refresh token 会轮换，重试只会浪费）；
   *    - 刷新用的是**真实设备私钥**签名的 v3 契约（没有密钥对时自动回退旧契约）；
   *    - 成功后把新 token / 轮换后的 refreshToken / 新过期时间写回账号库；
   *    - 失败时退回当前（旧）token 交给上游判错，若上游报 auth 再由 `authenticated*` 重试。
   *
   * @param rejectedToken 上游刚刚拒绝的 token（真实鉴权失败路径）；省略 = 仅按过期时间判断
   * @returns 可用的凭据；连 token 都没有时返回 undefined
   */
  private async ensureFreshCredential(
    record: AccountRecord,
    ctx: AdapterContext,
    rejectedToken?: string,
    signal?: AbortSignal,
  ): Promise<TraeCredential | undefined> {
    let credential = this.credentialOf(record)
    if (credential.access_token.length === 0) return undefined
    if (signal?.aborted === true) return credential

    // ① uid 缺失 → 补（签到与 X-Uid 头都要它）。
    if (credential.uid.length === 0) {
      const userInfo = await this.fetchUserInfo(credential, ctx)
      if (userInfo.ok) {
        credential = { ...credential, uid: userInfo.info.uid }
        this.persist(record, ctx, {
          uid: userInfo.info.uid,
          ...(userInfo.info.screenName === '' ? {} : { nickname: userInfo.info.screenName }),
          ...(userInfo.info.phone === '' ? {} : { phone: userInfo.info.phone }),
          ...(userInfo.info.email === '' ? {} : { email: userInfo.info.email }),
        })
      } else {
        ctx.log.debug(`补齐 uid 失败：${userInfo.message}`, `account=${record.id}`)
      }
    }

    // ② 是否该续期。
    const canRefresh = this.canRefreshCredentials(record) || credential.refresh_token.length > 0
    if (!canRefresh) return credential
    // 真实鉴权失败路径：已经被别的请求换成新 token 了 → 直接用新的。
    if (rejectedToken !== undefined && credential.access_token !== rejectedToken) return credential
    const now = ctx.now()
    const expiresAt = traeCredentialExpiresAtMs(credential)
    if (rejectedToken === undefined && (expiresAt === undefined || expiresAt - now > TRAE_REFRESH_MARGIN_MS)) {
      return credential
    }
    // refresh token 自己已经过期 → 刷不了，别浪费一次请求。
    const refreshExpiresAt = parseExpiryMs(credential.refresh_expires_at)
    if (refreshExpiresAt !== undefined && refreshExpiresAt <= now) {
      ctx.log.warn('TRAE refresh token 已过期，无法自动续期，请重新读取本机登录态或重新粘贴', `account=${record.id}`)
      return credential
    }

    // 同账号并发请求合并为一次刷新。
    const inflight = this.refreshInflight.get(record.id)
    if (inflight !== undefined) {
      await inflight
      return this.credentialOf(record)
    }
    // 失败冷却：同一个（token, refreshToken）组合 60 秒内不重试。
    const failed = this.refreshFailures.get(record.id)
    if (
      failed !== undefined &&
      failed.token === credential.access_token &&
      failed.refreshToken === credential.refresh_token &&
      now - failed.at < TRAE_REFRESH_RETRY_MS
    ) {
      return credential
    }

    const job = this.performRefresh(record, ctx, credential, signal)
    this.refreshInflight.set(record.id, job)
    try {
      return await job
    } finally {
      if (this.refreshInflight.get(record.id) === job) this.refreshInflight.delete(record.id)
    }
  }

  /** 真正执行一次续期并落盘；失败只记一条不含凭据原文的 warn，返回旧凭据。 */
  private async performRefresh(
    record: AccountRecord,
    ctx: AdapterContext,
    credential: TraeCredential,
    signal?: AbortSignal,
  ): Promise<TraeCredential | undefined> {
    const token = credential.access_token
    const refreshToken = credential.refresh_token
    const edition = normalizeRefreshEdition(credential.edition)
    const source = typeof record.credentials.source === 'string' ? record.credentials.source : undefined
    const browserLogin = source === 'browser'
    let device: TraeRefreshDevice | undefined
    if (!browserLogin) {
      try {
        device = this.refreshDeviceReader(edition)
      } catch {
        device = undefined
      }
    }
    try {
      const outcome = await refreshTraeCredential(
        {
          refreshToken,
          userId: credential.uid,
          ...(credential.host === undefined ? {} : { host: credential.host }),
          edition,
          ...(source === undefined ? {} : { source }),
        },
        {
          http: async (url, init) => this.refreshHttp(ctx, url, init),
          ...(signal === undefined ? {} : { signal }),
          ...(device === undefined ? {} : { device }),
          platform: process.platform,
          ...(browserLogin ? { preferLegacy: true } : {}),
        },
      )
      // 刷新期间用户可能已经换了号 / 重新读了本机登录态：不要把旧请求的结果盖上去。
      const current = this.credentialOf(record)
      if (current.access_token !== token || current.refresh_token !== refreshToken) {
        return current
      }
      const patch: AccountCredentials = {
        token: outcome.accessToken,
        // ⚠️ refresh token 会轮换：响应里带了新的就必须写回；没带才保留旧值。
        ...(outcome.refreshToken === undefined ? {} : { refreshToken: outcome.refreshToken }),
        expiresAt: outcome.expiresAtMs,
        ...(outcome.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAt: outcome.refreshExpiresAtMs }),
      }
      this.persist(record, ctx, patch)
      this.refreshFailures.delete(record.id)
      ctx.log.info('TRAE 登录态已自动续期', `account=${record.id}`)
      return this.credentialOf(record)
    } catch (error) {
      this.refreshFailures.set(record.id, { token, refreshToken, at: ctx.now() })
      const reason = error instanceof Error ? error.message : String(error)
      // ⚠️ 不把错误原文整段打出来：里面可能带响应片段。只留分类后的短原因。
      ctx.log.warn(
        'TRAE 续期失败，本轮沿用旧凭证（60 秒内不重复刷新）；若持续失败请重新网页授权登录（或重新粘贴/读取本机登录态）',
        `account=${record.id}`,
        reason.slice(0, 160),
      )
      return this.credentialOf(record)
    }
  }

  /** 给 `refreshTraeCredential` 用的 HTTP 适配器（超时 + 测试注入都走 `ctx.http`）。 */
  private async refreshHttp(
    ctx: AdapterContext,
    url: string,
    init: { method: string; headers: Record<string, string>; body: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<TraeRefreshHttpResult> {
    const result = await ctx.http(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      timeoutMs: init.timeoutMs ?? TRAE_REQUEST_TIMEOUT_MS,
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    })
    return {
      ok: result.ok,
      status: result.status,
      body: result.body,
      ...(result.message === undefined ? {} : { message: result.message }),
      ...(result.text === undefined || result.text === '' ? {} : { text: result.text }),
    }
  }

  /** 读某 edition 本机安装的真实身份（设备私钥对用于给 v3 刷新的 DeviceProof 签名）。 */
  private readRefreshDevice(edition: TraeRefreshEdition): TraeRefreshDevice | undefined {
    try {
      const candidates = traeStorageCandidates().filter(
        (candidate) => candidate.source === 'desktop' && candidate.edition === (edition as TraeEdition),
      )
      if (candidates.length === 0) return undefined
      const identity: TraeInstallIdentity = resolveTraeIdentity(candidates, edition as TraeEdition)
      return {
        deviceId: identity.deviceId,
        machineId: identity.machineId,
        ...(identity.deviceName === undefined ? {} : { deviceName: identity.deviceName }),
        ...(identity.deviceModel === undefined ? {} : { deviceModel: identity.deviceModel }),
        ...(identity.deviceBrand === undefined ? {} : { deviceBrand: identity.deviceBrand }),
        ...(identity.deviceCpu === undefined ? {} : { deviceCpu: identity.deviceCpu }),
        ...(identity.appVersion === undefined ? {} : { appVersion: identity.appVersion }),
        osVersion: identity.osVersion,
        ...(identity.deviceKeyPair === undefined ? {} : { deviceKeyPair: identity.deviceKeyPair }),
      }
    } catch {
      return undefined
    }
  }

  /** 把补齐 / 续期后的字段回写账号库（宿主没接回调时只记日志，不报错）。 */
  private persist(record: AccountRecord, ctx: AdapterContext, patch: AccountCredentials): void {
    // 先改内存里的记录：即使宿主没接回调，本次调用后续步骤也能看到新值。
    Object.assign(record.credentials, patch)
    if (typeof ctx.onCredentialsRefreshed !== 'function') return
    try {
      ctx.onCredentialsRefreshed(record.id, patch)
    } catch (error) {
      ctx.log.debug('凭证回写失败（不影响本次请求）', error instanceof Error ? error.message : String(error))
    }
  }

  // ───────────────────── 鉴权失败自动重试（真实 401/403） ─────────────────────

  /**
   * JSON 业务请求：非鉴权失败原样返回；真实鉴权失败（且可续期）时刷新一次并重放一次。
   *
   * `headersOf` 每次用最新凭据重建请求头（不同端点用不同头族）。
   */
  private async authenticatedHttp(
    record: AccountRecord,
    ctx: AdapterContext,
    url: string,
    init: Omit<HttpInit, 'headers'>,
    headersOf: (credential: TraeCredential) => Record<string, string>,
  ): Promise<HttpResult> {
    let credential = await this.ensureFreshCredential(record, ctx, undefined, init.signal)
    if (credential === undefined) {
      return { ok: false, status: 0, kind: 'auth', headers: new Headers(), body: undefined, text: '', message: '没有 access token' }
    }
    const rejectedToken = credential.access_token
    const first = await ctx.http(url, { ...init, headers: headersOf(credential) })
    if (first.ok || !this.canRefreshCredentials(record)) return first
    const kind = this.detectError(first.status, first.body ?? first.text, first.headers)
    if (kind !== 'auth') return first
    credential = await this.ensureFreshCredential(record, ctx, rejectedToken, init.signal)
    if (credential === undefined || credential.access_token === rejectedToken) return first
    return ctx.http(url, { ...init, headers: headersOf(credential) })
  }

  /**
   * 原始 Response 路径（SSE 对话）：真实 401/403 时刷新一次并用新 token 重放一次。
   * 只在拿到响应头后、尚未读取 body 前决定；重放前会先取消旧响应体。
   */
  private async authenticatedFetch(
    record: AccountRecord,
    ctx: AdapterContext,
    url: string,
    init: { method: string; body: string; signal: AbortSignal },
    headersOf: (credential: TraeCredential) => Record<string, string>,
  ): Promise<Response> {
    const send = ctx.fetch ?? fetch
    let credential = await this.ensureFreshCredential(record, ctx, undefined, init.signal)
    if (credential === undefined) {
      return send(url, { method: init.method, headers: {}, body: init.body, signal: init.signal })
    }
    const rejectedToken = credential.access_token
    const first = await send(url, { method: init.method, headers: headersOf(credential), body: init.body, signal: init.signal })
    // 上游对过期/被吊销的登录态既可能回 401 也可能回 403（参考实现把两者都归为凭据被拒）；
    // 这里只在可续期时尝试刷新一次，刷新不到新 token 就把原始响应原样交回去。
    if (first.ok || (first.status !== 401 && first.status !== 403) || !this.canRefreshCredentials(record)) return first
    const refreshed = await this.ensureFreshCredential(record, ctx, rejectedToken, init.signal)
    if (refreshed === undefined || refreshed.access_token === rejectedToken) return first
    try {
      await first.body?.cancel()
    } catch {
      // 取消失败不影响重放。
    }
    return send(url, { method: init.method, headers: headersOf(refreshed), body: init.body, signal: init.signal })
  }

  // ───────────────────── 模型目录 ─────────────────────

  /**
   * 模型目录：`batch_get_detail_param`（多通道）。
   *
   * ⚠️ **没有账号（= 没有 token）时返回空列表** —— 与 Qoder 适配器同样的取舍：
   * 不登录就一个模型也调不动，列出来只会让用户以为插件坏了。
   *
   * ⚠️ 远端整体失败时退回**兜底目录**（32 条），但把倍率留空（显示「未知倍率」）
   * 而不是编一个 —— 兜底表里没有倍率信息。
   */
  override async getModelMetaList(record: AccountRecord, ctx: AdapterContext): Promise<ModelMeta[]> {
    const credential = this.credentialOf(record)
    if (credential.access_token.length === 0) return []

    const catalog = await this.loadCatalog(record, ctx)
    if (catalog.length === 0) return this.fallbackModelMeta(record)

    const list: ModelMeta[] = []
    for (const model of catalog) {
      // ⚠️ 过硬性过滤：`is_custom_model === true` 的条目必然调不通（流内 4001）。
      // 解析层已经挡过一次，这里再挡一次是因为**目录可能来自缓存 / 兜底表**，
      // 而不同来源的可信度不同。判据是标志的值，不是模型名。
      if (!isTraeModelCallable(model)) continue
      list.push(this.toModelMeta(model))
    }
    return list
  }

  /** 单条远端条目 → `ModelMeta`。 */
  private toModelMeta(model: TraeRemoteModel): ModelMeta {
    const rate = model.creditsRate
    const efforts = this.reasoningOptions(model)
    return {
      id: model.id,
      // 展示名带倍率后缀（`GLM-5.2 · x0.08` / `· 免费`），与参考实现一致。
      name: traeDisplayName(model),
      agentId: this.id,
      agentName: this.name,
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(model.maxOutputTokens === undefined ? {} : { maxTokens: model.maxOutputTokens }),
      // ⚠️ 逐模型判定（`display_config.multimodal`），不按 provider 一刀切：
      // 漏报 `image` 会让 DSH 在**附件准入阶段**就把图片拒掉，
      // 而报错把原因指向模型、真实原因却是插件。
      ...(model.multimodal === true ? { inputModalities: ['text', 'image'] as ('text' | 'image')[] } : {}),
      ...(this.hasReasoning(model) ? { reasoning: true } : {}),
      // 思考档位：TRAE 的 wire 值是私有 id（`light` / `high` / `extra_high`），
      // **必须如实报给核心层翻译** —— 客户端只会说 OpenAI 的 8 个规范名，
      // 直接把它们发上去就是 400。不报的话选择器里一个档位行都没有。
      ...(efforts.length === 0 ? {} : { reasoningEfforts: efforts }),
      // 默认档：远端 `default_level` 就是官方客户端的选中项，照实上报
      // （不报的话核心层会用启发式猜一个，与官方行为不一致）。
      ...(this.defaultReasoningOption(model) === undefined
        ? {}
        : { defaultReasoningEffort: this.defaultReasoningOption(model) as string }),
      ...(rate === undefined ? {} : { multiplier: rate, multiplierSource: 'trae:consumption_rate' }),
      // ⚠️ 只有 0 才是真免费。`creditsRate === undefined` 是「上游没说」，不是免费。
      ...(rate === 0 ? { free: true } : {}),
      ...(this.describePricing(model) === undefined ? {} : { description: this.describePricing(model) }),
      updatedAt: Date.now(),
    }
  }

  /**
   * 该模型可选的思考档位（**wire 值原样**）。
   *
   * 判据与参考实现的 `reasoningFor` 一致：`support_thinking !== false` 且 `options` 非空。
   * 空数组 = 远端没声明可用档位（这时**不要**报，选择器不该出档位行）。
   */
  private reasoningOptions(model: TraeRemoteModel): string[] {
    const config = model.reasoningConfig
    if (config === undefined) return []
    if (config.supportThinking === false) return []
    return [...config.options]
  }

  /**
   * 远端声明的默认档（`default_level`）。
   *
   * ⚠️ **必须落在 `options` 内**才作数：参考实现踩过这个坑，DSH 会直接拿
   * `defaultEffort` 发请求，给一个不存在的档位会抛 `UNSUPPORTED_REASONING_EFFORT`。
   * 不在集合里时返回 undefined，交给核心层的启发式。
   */
  private defaultReasoningOption(model: TraeRemoteModel): string | undefined {
    const declared = model.reasoningConfig?.defaultLevel
    if (typeof declared !== 'string' || declared === '') return undefined
    return this.reasoningOptions(model).includes(declared) ? declared : undefined
  }

  /** 该模型能否声明思考档位（判据与参考实现的 `reasoningFor` 一致）。 */
  private hasReasoning(model: TraeRemoteModel): boolean {
    return this.reasoningOptions(model).length > 0
  }

  /** 描述文字：活动折扣 / 通道归属（有信息才给）。 */
  private describePricing(model: TraeRemoteModel): string | undefined {
    const parts: string[] = []
    const original = model.originalCreditsRate
    if (original !== undefined && model.creditsRate !== undefined && original > model.creditsRate) {
      const ends = model.discountEndsAtSec === undefined
        ? ''
        : `（至 ${new Date(model.discountEndsAtSec * 1000).toISOString().slice(0, 10)}）`
      parts.push(`限时折扣：原价 ×${original} → 现价 ×${model.creditsRate}${ends}`)
    }
    if (model.function !== undefined && model.function.length > 0) {
      parts.push(`通道 ${model.function}`)
    }
    return parts.length === 0 ? undefined : parts.join(' · ')
  }

  /**
   * 拉远端目录（带缓存）。
   *
   * 缓存的意义不只是省一次往返：`getModelMetaList` 会被核心层在列模型 /
   * 解析模型 / 探测时反复调用，每次都打一次上游会让首屏明显变慢，
   * 而且容易被上游当成异常流量。
   */
  private async loadCatalog(record: AccountRecord, ctx: AdapterContext): Promise<TraeRemoteModel[]> {
    const cached = ctx.cache.get<TraeRemoteModel[]>(catalogCacheKey(record.id))
    if (Array.isArray(cached)) return cached

    const credential = await this.ensureFreshCredential(record, ctx)
    if (credential === undefined) return []

    const result = await this.authenticatedHttp(
      record,
      ctx,
      `${TRAE_AGENT_HOST}${TRAE_BATCH_MODELS_PATH}`,
      {
        method: 'POST',
        body: JSON.stringify(buildTraeBatchModelsBody()),
        timeoutMs: TRAE_REQUEST_TIMEOUT_MS,
      },
      (latest) => traeSOLOHeaders(latest, false),
    )
    if (!result.ok) {
      ctx.log.warn(
        `TRAE 模型目录拉取失败（HTTP ${result.status}），本账号本次退回兜底目录`,
        result.message ?? '',
      )
      return []
    }
    const models = parseTraeBatchModelList(result.body)
    if (models.length === 0) {
      ctx.log.warn('TRAE 模型目录解析结果为空（响应里没有白名单通道的条目？）')
      return []
    }
    ctx.cache.set(catalogCacheKey(record.id), models, CATALOG_TTL_MS)
    ctx.log.debug(`TRAE 模型目录已缓存：${models.length} 条`, `account=${record.id}`)
    return models
  }

  /** 兜底目录（远端整体失败时用；不带倍率信息）。 */
  private fallbackModelMeta(record: AccountRecord): ModelMeta[] {
    void record
    return TRAE_FALLBACK_MODELS
      .filter((model) => model.isHidden !== true)
      .map((model) => ({
        id: model.id,
        name: model.name,
        agentId: this.id,
        agentName: this.name,
        contextWindow: model.contextWindow,
        maxTokens: TRAE_FALLBACK_MAX_OUTPUT_TOKENS,
        updatedAt: Date.now(),
      }))
  }

  // ───────────────────── 签到 ─────────────────────

  /**
   * 每日签到。
   *
   * ## 流程（两步，不能省）
   *
   * 1. **查状态** —— 上游的 `claim` 对「今天已签到」是**幂等**的（重复领取同样
   *    返回成功），所以只看 claim 的成功响应**无法区分**「刚领到」与「早就领过」。
   *    先查状态才能如实告诉用户是哪种。
   * 2. **领取** → 成功后**再查一次状态**拿实际所得积分数。
   *
   * ## ⚠️ 为什么领取后要补查状态
   *
   * `claim` 的响应**不含积分数**：参考实现实测它的完整响应就是
   * `{"code":0,"message":"success"}`。早期实现读 `body.credits` 因此恒为 0，
   * 界面显示「领取成功 +0 积分」（用户报障），而 IDE 里明明写着 150。
   * 真实数值只在 **status 端点**的 `credits` 字段里。
   *
   * ## 9074 是「可重试」，不是失败
   *
   * 业务码 9074（「签到人数过多」）的限流范围是 **device_id 而非账号**
   * （参考实现实测：换个新派生的 id 立刻能签成功）。所以命中时：
   *
   * - 把签到设备轮换代次 +1（下次用一个全新的设备号）；
   * - 回报 `retryable: true`，让调度器稍后再来，而不是判死到明天。
   */
  override async checkIn(record: AccountRecord, ctx: AdapterContext): Promise<CheckInResult> {
    const credential = await this.ensureFreshCredential(record, ctx)
    if (credential === undefined) {
      return {
        ok: false,
        supported: true,
        message: '没有 access token，请先粘贴 Trae 的登录 token',
        kind: 'auth',
        at: ctx.now(),
      }
    }
    // ⚠️ uid 是签到设备身份的**派生输入**（`traeCheckinHeaders` 用它算
    // X-Device-Id / X-Market-User-Id）。缺了它派生出的是一套「空账号」身份，
    // 多账号会撞在一起 —— 那正是「该设备已签到」的成因。这里明确报错，
    // 而不是发一个必然被拒的请求。
    if (credential.uid.length === 0) {
      return {
        ok: false,
        supported: true,
        message:
          '凭证缺少 uid，无法构造签到设备身份 —— 上游 GetUserInfo 也没能补齐，请重新粘贴有效的 access token',
        kind: 'auth',
        at: ctx.now(),
      }
    }

    const generation = readCheckinGeneration(ctx.cache.get(checkinGenCacheKey(record.id)))

    // ① 查状态
    const status = await this.queryCheckinStatus(record, credential, generation, ctx)
    if (!status.ok) {
      return {
        ok: false,
        supported: true,
        message: status.message,
        kind: status.kind,
        at: ctx.now(),
      }
    }
    if (status.value.todayCheckedIn) {
      // 如实说「今天已签到」，而不是报一次虚假的领取成功 +0。
      return {
        ok: true,
        supported: true,
        credits: 0,
        message: `今天已经签到过了（本日签到可得 ${status.value.dailyCredit} 积分，已领取）`,
        at: ctx.now(),
      }
    }
    if (!status.value.active) {
      // `enable: false` = 该账号没有签到活动。**这不是故障**。
      return {
        ok: false,
        supported: true,
        message: '该账号在 Trae 侧没有开启签到活动（不是故障）',
        at: ctx.now(),
      }
    }

    // ② 领取
    const claim = await this.claimCheckin(record, credential, generation, ctx)
    if (!claim.ok) {
      if (isTraeCheckinBusy(claim.code)) {
        // ⚠️ 9074：设备级限流 → 轮换代次 + 报可重试（见函数注释）。
        // ⚠️ 轮换的**唯一生效点**是 `traeCheckinHeaders(..., generation)`：
        // 代次参与设备号派生，所以下一次请求带的是一个全新的设备身份。
        const next = generation + 1
        ctx.cache.set(checkinGenCacheKey(record.id), checkinGenerationPayload(next))
        ctx.log.info(
          `TRAE 签到命中 9074（签到人数过多），签到设备号已轮换到第 ${next} 代`,
          `account=${record.id}`,
        )
        return {
          ok: false,
          supported: true,
          message: `${claim.message}（已轮换签到设备号，稍后会自动再试）`,
          // ⚠️ 归类 `rate_limit` 而**不是** `unknown`：核心层据此短时降权 + 换号，
          // 正是「这会儿人多」应该得到的处理。报 `unknown` 会退化成普通重试，
          // 而这个账号在同一设备号上短期内不会成功。
          kind: 'rate_limit',
          at: ctx.now(),
        }
      }
      return {
        ok: false,
        supported: true,
        message: claim.message,
        kind: classifyTraeError(claim.status, claim.message),
        at: ctx.now(),
      }
    }

    // ③ 补查状态拿实际所得（claim 响应不含积分数，见函数注释）。
    const after = await this.queryCheckinStatus(record, credential, generation, ctx)
    const credits = after.ok ? after.value.dailyCredit : 0
    return {
      ok: true,
      supported: true,
      credits,
      message: credits > 0
        ? `签到成功，获得 ${credits} 积分`
        : '签到成功（上游未回报本次所得积分数）',
      at: ctx.now(),
    }
  }

  /** 查一次签到状态。 */
  private async queryCheckinStatus(
    record: AccountRecord,
    credential: TraeCredential,
    generation: number,
    ctx: AdapterContext,
  ): Promise<
    | { ok: true; value: ReturnType<typeof parseTraeCheckinStatus> }
    | { ok: false; message: string; kind: ErrorKind; status: number }
  > {
    const result = await this.authenticatedHttp(
      record,
      ctx,
      `${TRAE_UG_HOST}${TRAE_CHECKIN_STATUS_PATH}`,
      {
        method: 'POST',
        body: '{}',
        timeoutMs: TRAE_REQUEST_TIMEOUT_MS,
      },
      // ⚠️ 代次必须传下去：它参与签到设备号派生（见 `deriveDeviceId15`）。
      (latest) => traeCheckinHeaders(latest, latest.uid, generation),
    )
    if (!result.ok) {
      return {
        ok: false,
        message: `签到状态查询失败：${result.message ?? `HTTP ${result.status}`}`,
        kind: classifyTraeError(result.status, result.text),
        status: result.status,
      }
    }
    const body = typeof result.body === 'object' && result.body !== null
      ? (result.body as Record<string, unknown>)
      : undefined
    if (body === undefined) {
      return { ok: false, message: '签到状态响应不是对象', kind: 'unknown', status: result.status }
    }
    const code = readTraeClaimCode(body)
    if (code !== 0) {
      const classification = classifyTraeCheckinError(result.status, code)
      return {
        ok: false,
        message: `签到状态查询失败（code=${code}，${classification.type}）`,
        kind: classifyTraeError(result.status, JSON.stringify(body)),
        status: result.status,
      }
    }
    return { ok: true, value: parseTraeCheckinStatus(body) }
  }

  /** 执行一次签到领取。 */
  private async claimCheckin(
    record: AccountRecord,
    credential: TraeCredential,
    generation: number,
    ctx: AdapterContext,
  ): Promise<
    | { ok: true; code: number; status: number }
    | { ok: false; code: number; status: number; message: string }
  > {
    // ⚠️ body 必须是 `{}` —— 参考实现明确记录：不是 `{"req_source":2}`。
    const result = await this.authenticatedHttp(
      record,
      ctx,
      `${TRAE_UG_HOST}${TRAE_CHECKIN_CLAIM_PATH}`,
      {
        method: 'POST',
        body: '{}',
        timeoutMs: TRAE_REQUEST_TIMEOUT_MS,
      },
      // ⚠️ 代次必须传下去：9074 轮换后，**领取**这一步要用的才是新设备号。
      (latest) => traeCheckinHeaders(latest, latest.uid, generation),
    )
    // ⚠️ **HTTP 非 2xx 也要读业务码**：上游可能用 200 之外的码下发业务错误，
    // 而 9074 这类「可重试」的判定依赖业务码，只看 `result.ok` 会把它当普通失败。
    const body = typeof result.body === 'object' && result.body !== null
      ? (result.body as Record<string, unknown>)
      : undefined
    const code = body === undefined ? -1 : readTraeClaimCode(body)
    const message = body === undefined
      ? (result.message ?? `HTTP ${result.status}`)
      : (typeof body.message === 'string' && body.message !== ''
          ? body.message
          : typeof body.msg === 'string' && body.msg !== ''
            ? body.msg
            : `签到失败（code=${code}）`)
    if (!result.ok) {
      return { ok: false, code: code === 0 ? -1 : code, status: result.status, message }
    }
    if (code !== 0) {
      return { ok: false, code, status: result.status, message }
    }
    return { ok: true, code, status: result.status }
  }

  // ───────────────────── 额度 ─────────────────────

  /**
   * 积分余额。
   *
   * ⚠️ 余额是**多个包之和**（`∑(credits_limit - credits_amount)`），不是单一数字：
   * 上游会同时下发「每月登录赠送」「签到奖励」「免费」等多个额度包，
   * 各自有自己的到期时间。每个包都进 `extra.packages` 供 UI 展开。
   */
  override async getQuota(record: AccountRecord, ctx: AdapterContext): Promise<QuotaSnapshot> {
    const fetchedAt = ctx.now()
    const credential = await this.ensureFreshCredential(record, ctx)
    if (credential === undefined) {
      return {
        accountId: record.id,
        unit: 'credits',
        fetchedAt,
        error: '没有 access token，请先粘贴 Trae 的登录 token',
      }
    }
    const result = await this.authenticatedHttp(
      record,
      ctx,
      `${TRAE_UG_HOST}${TRAE_ENT_USAGE_PATH}`,
      {
        method: 'POST',
        // ⚠️ 余额端点的 body **必须**带 `require_usage: true`——参考实现记录，
        // 少了它上游不下发 `usage`（已用），于是每个包的剩余都会算成满额。
        body: JSON.stringify({ require_usage: true, req_source: 2 }),
        timeoutMs: TRAE_REQUEST_TIMEOUT_MS,
      },
      // 余额端点与签到同族（同样的客户端头与设备身份）。
      (latest) => traeCheckinHeaders(latest, latest.uid),
    )
    if (!result.ok) {
      return {
        accountId: record.id,
        unit: 'credits',
        fetchedAt,
        error: `${result.message ?? `HTTP ${result.status}`}`,
      }
    }
    const body = typeof result.body === 'object' && result.body !== null
      ? (result.body as Record<string, unknown>)
      : undefined
    if (body === undefined) {
      return { accountId: record.id, unit: 'credits', fetchedAt, error: '余额响应不是对象' }
    }
    const balance = parseTraeCreditBalance(body)
    if (balance === undefined) {
      return {
        accountId: record.id,
        unit: 'credits',
        fetchedAt,
        error: '上游没有下发任何积分包（该账号可能还没有额度）',
      }
    }
    const total = balance.packages.reduce((sum, pkg) => sum + pkg.total, 0)
    const used = balance.packages.reduce((sum, pkg) => sum + pkg.used, 0)
    return {
      accountId: record.id,
      unit: 'credits',
      remaining: balance.total,
      total,
      used,
      fetchedAt,
      extra: { packages: balance.packages },
    }
  }

  // ───────────────────── 对话 ─────────────────────

  /**
   * 流式对话：OpenAI 载荷 → SOLO 载荷 → 自定义 SSE → 归一化事件。
   *
   * ## ⚠️ 关于「流式正文被冲掉」那条硬规则
   *
   * 我们插件曾有一个真实缺陷：DSH 宿主的 `block-end` 是**覆盖式赋值**，
   * 传空串会把之前所有 `text-delta` 丢掉（症状：「流式有字，一调工具 / 一收尾就变空」）。
   *
   * 本适配器的防线是：**自己攒完整正文**。`TraeSseConverter` 持有
   * `text` / `reasoning` 两份独立缓冲，工具调用另有一套累加状态，
   * 三者互不冲掉（详见 `src/vendor/trae/trae-sse.ts` 的模块注释）。
   * 这里逐事件把增量透出去，收尾时不再依赖任何「增量拼接的语义边界」。
   */
  override async *requestChatStream(
    payload: ChatRequest,
    record: AccountRecord,
    ctx: AdapterContext,
    signal: AbortSignal,
  ): AsyncIterable<StreamEvent> {
    const credential = await this.ensureFreshCredential(record, ctx, undefined, signal)
    if (credential === undefined) {
      yield {
        type: 'error',
        failure: {
          kind: 'auth',
          message: '没有 access token，请先粘贴 Trae 的登录 token',
          at: ctx.now(),
        },
      }
      return
    }

    // 解析目标模型：目录里的原始 id + 它所属的通道。
    // ⚠️ 模型**只在列出它的通道里可调用**，发错通道会得到流内 4001。
    const catalog = await this.loadCatalog(record, ctx)
    const target = resolveTraeModelTarget(payload.model, catalog, TRAE_FUNCTION)

    // CN 账号优先走 agent-v3（新网关 `create_agent_task`，请求体加密）；
    // 国际账号 / 企业账号仍走旧的 `llm_utils_chat`。
    const isCn = traeIsCnCredential(credential)
    let response: Response

    if (isCn && credential.uid !== '') {
      const identity = this.agentV3IdentityOf(record, ctx, credential)
      const result = await runTraeAgentV3Chat(
        payload as unknown as Record<string, unknown>,
        { accessToken: credential.access_token, userId: credential.uid },
        identity,
        signal,
        { fetchImpl: ctx.fetch ?? fetch },
      )
      if (!result.ok) {
        // 鉴权类失败：真实被拒时刷新一次再试（只重试一次）。
        // ⚠️ 403 且没有业务码时参考实现归类为 client；但 Trae 网关过去也用 403 表示
        // 过期/被吊销的登录态，所以这里对 403 也尝试刷新一次（刷新失败/重试仍失败就原样报错）。
        const retriable = result.kind === 'auth' || (result.status === 403 && result.kind === 'bad_request')
        if (retriable && this.canRefreshCredentials(record)) {
          const refreshed = await this.ensureFreshCredential(record, ctx, credential.access_token, signal)
          if (refreshed !== undefined && refreshed.access_token !== credential.access_token && refreshed.uid !== '') {
            const retryIdentity = this.agentV3IdentityOf(record, ctx, refreshed)
            const retry = await runTraeAgentV3Chat(
              payload as unknown as Record<string, unknown>,
              { accessToken: refreshed.access_token, userId: refreshed.uid },
              retryIdentity,
              signal,
              { fetchImpl: ctx.fetch ?? fetch },
            )
            if (retry.ok) {
              response = translateTraeAgentV3Response(retry.response, retry.allowedNames)
              yield* this.streamTraeResponse(response, record, ctx, signal)
              return
            }
            ctx.log.warn(`TRAE agent-v3 刷新后重试仍失败（${retry.kind}）`, `account=${record.id}`)
          }
        }
        yield {
          type: 'error',
          failure: {
            kind: result.kind,
            message: result.message.slice(0, 300),
            ...(result.status > 0 ? { status: result.status } : {}),
            at: ctx.now(),
          },
        }
        return
      }
      // 翻译层把 agent-v3 事件转成旧命名事件流；流内错误已映射为数字业务码，
      // 未识别的错误由 `streamTraeResponse` 按 kind 兜底归类。
      response = translateTraeAgentV3Response(result.response, result.allowedNames)
    } else {
      const openaiBody = buildOpenAiBody(payload as unknown as Record<string, unknown>)
      const soloBody = transformToSOLOBody(openaiBody, target.configName, target.channel)
      const bodyText = JSON.stringify(soloBody)
      try {
        response = await this.authenticatedFetch(
          record,
          ctx,
          `${TRAE_AGENT_HOST}${TRAE_CHAT_PATH}`,
          { method: 'POST', body: bodyText, signal },
          (latest) => traeSOLOHeaders(latest, true),
        )
      } catch (error) {
        yield {
          type: 'error',
          failure: {
            kind: 'network',
            message: `连接 Trae 上游失败：${error instanceof Error ? error.message : String(error)}`,
            at: ctx.now(),
          },
        }
        return
      }
      if (!response.ok) {
        let text = ''
        try {
          text = await response.text()
        } catch {
          // 读不到原文也没关系，状态码本身已经能分类。
        }
        yield {
          type: 'error',
          failure: {
            kind: classifyTraeError(response.status, text),
            message: text.slice(0, 300) || `HTTP ${response.status}`,
            at: ctx.now(),
          },
        }
        return
      }
    }

    yield* this.streamTraeResponse(response, record, ctx, signal)
  }

  /**
   * 把一个已经成功的 Trae SSE 响应读成归一化事件。
   * 新旧两条上游路径（agent-v3 翻译后的流 / 旧的 `llm_utils_chat` 流）共用这段。
   */
  private async *streamTraeResponse(
    response: Response,
    record: AccountRecord,
    ctx: AdapterContext,
    signal: AbortSignal,
  ): AsyncIterable<StreamEvent> {
    if (response.body === null) {
      yield {
        type: 'error',
        failure: { kind: 'server', message: 'Trae 响应没有 body（不是流式响应？）', at: ctx.now() },
      }
      return
    }

    if (response.body === null) {
      yield {
        type: 'error',
        failure: { kind: 'server', message: 'Trae 响应没有 body（不是流式响应？）', at: ctx.now() },
      }
      return
    }

    const converter = new TraeSseConverter()
    const decoder = new TextDecoder('utf-8')
    const reader = response.body.getReader()
    let buffer = ''
    /** 流内错误（`event:error`）：延后到流收尾时如实报出。 */
    let streamFailure: { kind: ErrorKind; message: string } | undefined
    try {
      for (;;) {
        if (signal.aborted) {
          yield { type: 'finish', reason: 'aborted' }
          return
        }
        const { done, value } = await reader.read()
        if (done) break
        // ⚠️ `{stream: true}`：跨 chunk 的 UTF-8 残字节必须由解码器持有，
        // 否则一个中文字被 TCP 切开就会变成乱码（正文里出现「�」）。
        buffer += decoder.decode(value, { stream: true })
        let newline = buffer.indexOf('\n')
        while (newline !== -1) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          for (const event of converter.feedLine(line)) {
            if (event.type === 'error') {
              // 不立即中断：先把这个事件透出去，流收尾时再统一收口。
              streamFailure = { kind: event.failure.kind, message: event.failure.message }
              yield event
              continue
            }
            yield event
          }
          newline = buffer.indexOf('\n')
        }
        if (converter.isEnded) break
      }
      // 冲洗解码器与最后一条没有尾随换行的事件。
      buffer += decoder.decode()
      for (const event of converter.finish()) {
        if (event.type === 'error') {
          streamFailure = { kind: event.failure.kind, message: event.failure.message }
          yield event
          continue
        }
        yield event
      }
    } catch (error) {
      yield {
        type: 'error',
        failure: {
          kind: 'network',
          message: `读取 Trae 流失败：${error instanceof Error ? error.message : String(error)}`,
          at: ctx.now(),
        },
      }
      return
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // 释放失败无所谓。
      }
    }

    if (streamFailure !== undefined) {
      ctx.log.warn(`TRAE 流内错误：${streamFailure.message}`, `account=${record.id}`)
      return
    }

    // ⚠️ **一个上游事件都没收到** = 上游静默结束事件流。这是**可重试的瞬时故障**，
    // 不是「模型决定不说话」。如实报错，而不是给用户一个「回复为空」的死胡同。
    if (!converter.sawUpstreamEvent) {
      yield {
        type: 'error',
        failure: {
          kind: 'network',
          message: 'Trae 上游没有下发任何事件就结束了流（可重试）',
          at: ctx.now(),
        },
      }
      return
    }

    if (converter.isEnded && converter.finishReason === undefined) {
      // `done` 没带 finish_reason：不再补发 finish（`finish()` 已经补过 `stop`）。
    }
  }

  // ───────────────────── 错误分类 ─────────────────────

  /**
   * TRAE 的错误分类。
   *
   * ⚠️ 覆盖默认分类器的**唯一理由**是 TRAE 用**业务码**表达额度 / 限流
   * （`1005` Plan 权益不足 / `4008` 积分耗尽 / `4011` 频率超限），
   * 而这些码在 HTTP 200 的响应体里也会出现 —— 通用分类器按状态码走会漏掉它们。
   */
  override detectError(status: number, body: unknown, headers: Headers): ErrorKind {
    const text = typeof body === 'string' ? body : safeStringify(body)
    const kind = classifyTraeError(status, text)
    if (kind !== 'none') return kind
    // 兜底交给通用分类器（它还会看响应头）。
    return super.detectError(status, body, headers)
  }
}

/** JSON.stringify 的不会抛的版本。 */
function safeStringify(value: unknown): string {
  if (value === undefined || value === null) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * 续期日志里**绝不打印 token**（硬规则：任何日志不许出现完整凭证）。
 * 账号身份由调用方的 `account=${record.id}` 承担，这里不需要额外标识。
 */

/** 默认输出上限（导出给测试与文档引用）。 */
export const TRAE_MAX_OUTPUT_TOKENS_LIMIT = TRAE_DEFAULT_MAX_COMPLETION_TOKENS

/** 需要换号的流内错误码（导出给测试引用）。 */
export { isRotatableTraeStreamError }
