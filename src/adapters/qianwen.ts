/**
 * 千问办公（QwenWork CN / International）适配器。
 *
 * ## 这个平台是什么
 *
 * 阿里「千问办公」桌面客户端（`QwenWorkCN.exe`，Electron）本身不做推理：它把
 * opencode / qwen-code 两个内置引擎的请求转给自家 **MaaS 网关**，协议是标准
 * OpenAI Chat / Anthropic Messages。所以这对我们来说是一类「标准协议 + 私有凭证」
 * 的平台 —— 难点全在凭证，不在协议。
 *
 * ## 真机实测（2026-11-21，本机 2.1.0 / build 2.1.0-26111906）
 *
 * | 步骤 | 请求 | 结果 |
 * |---|---|---|
 * | 换 key | `POST {apiOrigin}/api/desktop-sessions`，body `{}`，只带 `Authorization: Bearer <JWT>` | **201**，返回 `access_token` / `base_url` / `ttl_ms`(7,200,000) |
 * | 不带鉴权 | 同上 | **401** `Request denied by JWT Auth check. JWT is missing.` |
 * | 对话 | `POST {base_url}/v1/chat/completions` `qwen3.7-plus` | **200**，OpenAI 结构，含 `reasoning_content` |
 * | 流式 | 同上 `stream:true` | **200** `text/event-stream`，reasoning/content 分开下发，末帧 `usage` |
 * | 工具 | `tools` + `tool_choice:required` | **200**，`finish_reason=tool_calls` |
 * | Anthropic | `POST {base_url}/v1/messages` | **200**，含 `thinking` 块 |
 * | 目录 | `GET {base_url}/v1/models` | **404**（没有模型目录接口，只能内置表） |
 * | 模型 | `qwen3.7-plus` / `qwen3.8-max` / `glm-5.2` / `qwen3.5-omni-plus` | **200** |
 * | 模型 | `gpt-5.5` / `gpt-5.6-sol` / `qwen3.6-plus` / `qwen3-max` | **400** `invalid_request`（套餐不含 / 非本产品目录） |
 * | 欢迎礼 | `POST https://qwenwork.cn/api/marketing/eligibility/ensure` `{campaign_id}` | **200** `{eligibility:"eligible",has_personal_account:true}` |
 *
 * ## 国际版（QwenWork International）真机实测（2026-11-22，本机 2.0.0 / build 2.0.0-26111901）
 *
 * 国际版是同一个 QwenWork 产品的 global 分支：Electron 壳、`%APPDATA%\QwenWork`、
 * `auth-v2.dat` 的 `v10` 信封与 DPAPI 解封方式完全一致；差别只在域名、OAuth client、
 * 版本头和模型目录。所以这里做成同一份适配器代码 + 两份 profile，而不是复制一千行。
 *
 * | 步骤 | 请求 | 结果 |
 * |---|---|---|
 * | 换 key | `POST https://gateway.qwenwork.ai/api/desktop-sessions` `{}` + JWT | **201** `access_token` / `base_url=https://api1.qwenwork.ai` / `ttl_ms=7,200,000` |
 * | 模型目录 | `GET https://gateway.qwenwork.ai/api/desktop/chat-modes` + JWT | **200** `schema_version:2`，11 条 catalog（`glm-5.3` 重复一次，按客户端规则保留首条） |
 * | 对话 | `POST {base_url}/v1/chat/completions` `qwen3.8-flash` 等 | **200**，OpenAI 结构，含 `reasoning_content` |
 * | 流式 | 同上 `stream:true` | **200** `text/event-stream`，reasoning/content 分开，末帧 `usage` |
 * | 工具 | `tools` + `tool_choice:auto` | **200** `finish_reason=tool_calls` |
 * | Anthropic 目录项 | `qwen4-max` / `minimax-m3.1-flash` | 目录标 `anthropic/messages`，但 `/v1/chat/completions` 同样 **200**，统一走 Chat 更简单 |
 * | 余额 | `GET https://qwenwork.ai/user/v2/quota` | **200** `{code:"ok",data:{remaining,exceeded}}` |
 *
 * 运行时模型目录优先实时拉 `GET {apiOrigin}/api/desktop/chat-modes`，缓存 6 小时；
 * 接口失败 / 超时 / 空目录才回退本文件的静态快照，避免一次网络抖动清空选择器。
 *
 * 国际版 catalog 的 `reasoning_effort` 并非全档通用：`gpt-6.1-sol` 拒绝
 * `none` / `minimal`，`minimax-m3.1-flash` 拒绝 `none`；其余模型七档全 200。
 * 这些差异写进模型表的 `efforts`，核心层会按声明翻译，不会把非法档位发上去。
 *
 * ## 凭证从哪来（关键设计）
 *
 * 客户端把登录态放在 `%APPDATA%\QwenWorkCN\auth-v2.dat`，格式是 Chromium 的
 * `v10` 封装：**AES-256-GCM**，密钥在 `Local State` 的 `os_crypt.encrypted_key`
 * 里、外面再包一层 **DPAPI（当前用户）**。所以：
 *
 *   1. 用 PowerShell 调 `ProtectedData::Unprotect` 取 AES key（Node 拿不到 DPAPI）；
 *   2. 在 Node 里解 `v10` 信封 → `{ token(JWT), refreshToken, endpoints, user }`。
 *
 * 这套解密**只在 Windows 上**做（客户端只有 Windows 版）；其它平台走手填 token。
 * 好处是用户不用复制任何东西：只要千问办公登录着，插件就能用；用户在客户端里
 * 重新登录后，插件下次读文件自动跟上。
 *
 * ⚠️ **绝不落盘明文 token 到日志**：本文件只打印账号 email 与过期时间。
 *
 * ## 2 小时 key 的缓存
 *
 * mint 出来的 `access_token` 只有 2 小时。缓存放 `ctx.facts`（跨重启保留），
 * 提前 5 分钟重签；`base_url` 也一起缓存 —— 它由服务端下发，可能换机。
 */

import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { mergeHeaders } from '../core/http.js'
import type { LoginPollResult, LoginStartResult } from '../core/login.js'
import { iterateSse } from '../core/sse.js'
import { BaseAdapter } from './base.js'
import { QwenAuthError, QwenSessionRefresh } from './qwen-session.js'
import { missingCredentialReason, permissionReason, probeFailedReason, unsupportedReason } from './messages.js'
import type {
  AccountCredentials,
  AccountRecord,
  AdapterContext,
  ChatRequest,
  CredentialValidationResult,
  ErrorKind,
  ModelCatalogOptions,
  ModelMeta,
  QuotaSnapshot,
  StreamEvent,
  TaskRecord,
  TaskResult,
} from '../core/types.js'

const execFileAsync = promisify(execFile)

const AUTH_FILE = 'auth-v2.dat'
const LOCAL_STATE_FILE = 'Local State'

/** 换取 MaaS key 的接口。 */
const MINT_PATH = '/api/desktop-sessions'

/** 模型条目（内置目录）。 */
export interface QwenWorkModel {
  id: string
  name: string
  reasoning: boolean
  vl: boolean
  /**
   * 真机实测确认接受图片，但上游目录的 `is_vl` 可能标 false。
   * 目前只有 `deepseek-flash` 命中：国际版目录写 `is_vl:false`，
   * 实测同一请求带 `image_url` 返回 200 且 `usage.image_tokens > 0`。
   */
  vlVerified?: boolean
  /** 目录倍率；实时目录没给时留空（UI 显示未知倍率），不猜成 ×1。 */
  multiplier?: number
  contextWindow?: number
  description?: string
  /** 上游实际接受的 `reasoning_effort` 值；不填 = 沿用默认七档；空数组 = 不声明档位。 */
  efforts?: readonly string[]
}

/**
 * 一个 QwenWork 发行版的全部差异点。
 *
 * 代码是同一份：国内版与国际版的 Electron 壳、`auth-v2.dat` 加密、设备流、
 * `/api/desktop-sessions` 换 key、OpenAI Chat 协议都相同。差异只在下面这些常量，
 * 所以用 profile 注入，避免复制一千行后两边各自漂移。
 */
export interface QwenWorkProfile {
  id: string
  name: string
  doc: string
  credentialHint: string
  /** Electron userData 目录名（`%APPDATA%\<appDir>`）。 */
  appDir: string
  /** 授权域（登录与换 key 都在这个域）。 */
  authBase: string
  /** 登录态里没写 `apiOrigin` 时的兜底。 */
  defaultApiOrigin: string
  /** Web 身份域（余额等；gateway 域只有设备流与 mint）。 */
  webOrigin: string
  clientId: string
  redirectUri: string
  clientHeaders: Record<string, string>
  /** 模型目录接口路径；不填 = 只用静态表。 */
  catalogPath?: string
  models: readonly QwenWorkModel[]
  /** mint 没返回 `base_url` 时的兜底。 */
  defaultMaasBaseUrl: string
  /** 欢迎礼所在 Web 域；没有活动就留空。 */
  marketingOrigin?: string
  defaultCampaignId?: string
  tasks: boolean
  /** 余额单位：国内版是积分，国际版是美元。 */
  quotaUnit: 'credits' | 'usd'
  notes?: Record<string, string>
}

/**
 * 国内版内置模型表。
 *
 * ⚠️ 上游**没有** `/v1/models`（实测 404），所以这份表是唯一的目录来源；
 * 表里的每一条都在本机真机打过 200。表外的模型（`gpt-5.5` / `qwen3-max` 等）
 * 会返回 **400 invalid_request** —— 不是参数错，是「本套餐没有这个模型」，
 * 所以别把它们放进表里给用户选。
 */
const CN_MODELS: readonly QwenWorkModel[] = [
  // 来源：客户端日志 `Chat modes v2 catalog fetched`（2026-11-21 09:19:59，13 个 mode）。
  // `price_factor` 就是客户端界面上显示的倍率（`pro` = 1 为基准），原样上报。
  { id: 'flash', name: '标准', reasoning: true, vl: true, multiplier: 0.1 },
  { id: 'pro', name: '高级', reasoning: true, vl: false, multiplier: 1 },
  { id: 'qwen4-max', name: 'Qwen4-Max', reasoning: true, vl: true, multiplier: 1.6 },
  { id: 'qwen3.8-max-preview', name: 'Qwen3.8-Max', reasoning: true, vl: true, multiplier: 1.8 },
  { id: 'qwen3.8-flash', name: 'Qwen3.8-Flash', reasoning: true, vl: true, multiplier: 0.1 },
  { id: 'ling-3.1-flash', name: 'Ling-3.1-Flash', reasoning: true, vl: false, multiplier: 0.1 },
  { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', reasoning: true, vl: true, multiplier: 0.1 },
  { id: 'deepseek-v4-pro', name: 'Deepseek-V4-Pro', reasoning: true, vl: false, multiplier: 0.2 },
  { id: 'glm-5.3', name: 'GLM-5.3', reasoning: true, vl: false, multiplier: 1.2 },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', reasoning: true, vl: false, multiplier: 0.2 },
  { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', reasoning: true, vl: true, multiplier: 2.4 },
  { id: 'minimax-m3.1-flash', name: 'MiniMax-M3.1-Flash', reasoning: true, vl: true, multiplier: 0.2 },
  { id: 'step-5-preview', name: 'Step-5-Preview', reasoning: true, vl: true, multiplier: 0.7 },
] as const

/**
 * 国际版内置模型表（2026-11-22 从 `GET /api/desktop/chat-modes` 原样抄下）。
 *
 * 目录里 `glm-5.3` 出现两次（先「高级」后「GLM-5.3」）—— 客户端
 * `normalizeModelCatalogPayload` 对重复 key 保留**第一条**并记
 * `duplicate_model_key`，这里也保留首条，保证和官方客户端同口径。
 *
 * `efforts` 是逐模型真打出来的可接受集合：`gpt-6.1-sol` 拒绝 `none`/`minimal`，
 * `minimax-m3.1-flash` 拒绝 `none`，其余七档全 200。不让核心层把非法档位发上去。
 */
export const QIANWEN_INTL_MODELS: readonly QwenWorkModel[] = [
  { id: 'qwen3.8-flash', name: '标准', reasoning: true, vl: true, multiplier: 0.1 },
  { id: 'glm-5.3', name: '高级', reasoning: true, vl: false, multiplier: 1 },
  { id: 'gpt-6.1-sol', name: '旗舰', reasoning: true, vl: true, multiplier: 1, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'qwen4-max', name: 'Qwen4-Max', reasoning: true, vl: true, multiplier: 1.4 },
  { id: 'qwen3.8-max', name: 'Qwen3.8-Max', reasoning: true, vl: true, multiplier: 1.9 },
  { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', reasoning: true, vl: true, vlVerified: true, multiplier: 0.2 },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', reasoning: true, vl: true, multiplier: 0.2 },
  { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', reasoning: true, vl: true, multiplier: 2.6 },
  { id: 'minimax-m3.1-flash', name: 'MiniMax-M3.1-Flash', reasoning: true, vl: true, multiplier: 0.2, efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
] as const

const CN_PROFILE: QwenWorkProfile = {
  id: 'qianwen',
  name: '千问办公',
  doc: 'https://qwenwork.cn',
  credentialHint:
    '留空 = 自动读取本机千问办公登录态（Windows）；也可以手动粘贴 auth-v2.dat 里的 token（JWT，7 天有效）。',
  appDir: 'QwenWorkCN',
  authBase: 'https://gateway.qwenwork.cn',
  defaultApiOrigin: 'https://gateway.qwenwork.cn',
  webOrigin: 'https://qwenwork.cn',
  clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
  redirectUri: 'qwenwork-cn://',
  clientHeaders: {
    'X-QwenWork-Version': '2.1.0',
    'X-QwenWork-Release-Version': '2.1.0-26111906',
    'X-QwenWork-Build': '26111906',
    'X-QwenWork-Platform': 'win32',
    'X-QwenWork-Arch': process.arch,
    'X-QwenWork-Channel': 'stable',
    'X-QwenWork-App-Mode': 'standard',
  },
  catalogPath: '/api/desktop/chat-modes',
  models: CN_MODELS,
  defaultMaasBaseUrl: 'https://maas.xiaoluozi.cn',
  marketingOrigin: 'https://qwenwork.cn',
  defaultCampaignId: 'hd_33f905bd-111b-4ce1-832b-01f1b06b306e',
  tasks: true,
  quotaUnit: 'credits',
  notes: {
    checkIn: '千问办公没有每日签到体系。',
    quota: '只读套餐上限（月请求数 / 月流量），客户端没有实时用量接口。',
    tasks: '可领取「欢迎礼」（需先在客户端完成首个任务）。',
  },
}

/** QwenWork 国际版（global 分支，`%APPDATA%\QwenWork`）。 */
const INTL_PROFILE: QwenWorkProfile = {
  id: 'qianwen-intl',
  name: '千问办公国际版',
  doc: 'https://qwenwork.ai',
  credentialHint:
    '留空 = 自动读取本机 QwenWork 国际版登录态（Windows）；也可以手动粘贴 auth-v2.dat 里的 token（JWT，7 天有效）。',
  appDir: 'QwenWork',
  authBase: 'https://gateway.qwenwork.ai',
  defaultApiOrigin: 'https://gateway.qwenwork.ai',
  webOrigin: 'https://qwenwork.ai',
  clientId: 'cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a',
  redirectUri: 'qwenwork://',
  clientHeaders: {
    'X-QwenWork-Version': '2.0.0',
    'X-QwenWork-Release-Version': '2.0.0-26111901',
    'X-QwenWork-Build': '26111901',
    'X-QwenWork-Platform': 'win32',
    'X-QwenWork-Arch': process.arch,
    'X-QwenWork-Channel': 'stable',
    'X-QwenWork-App-Mode': 'standard',
  },
  catalogPath: '/api/desktop/chat-modes',
  models: QIANWEN_INTL_MODELS,
  defaultMaasBaseUrl: 'https://api1.qwenwork.ai',
  tasks: false,
  quotaUnit: 'usd',
  notes: {
    checkIn: 'QwenWork 没有每日签到体系。',
    quota: '只读套餐余额（美元余额），客户端没有实时用量接口。',
    tasks: '国际版未发现欢迎礼 / 活动任务接口。',
  },
}

/** 目前没有需要 Responses 协议的模型（GPT 槽位已按产品口径移除），保留扩展位。 */
const MODEL_PROTOCOL: ReadonlyMap<string, 'chat' | 'responses'> = new Map()

/** 上游接受的思考档位（真机逐个传过：none/minimal/low/medium/high/xhigh/max 全 200）。 */
const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** key 提前多久重签。 */
const MINT_REFRESH_SKEW_MS = 5 * 60_000

/** 客户端的登录态文件解密结果。 */
interface QwenWorkAuth {
  token: string
  refreshToken?: string
  expiresAt?: number
  account?: string
  apiOrigin: string
  entitlements?: Record<string, unknown>
  loginDeviceId?: string
  oauthClientId?: string
  oauthRedirectUri?: string
  authProtocol?: string
  authSchemaVersion?: number
  source: 'app' | 'manual'
}

/** 缓存的 MaaS key（写进 `ctx.facts`）。 */
interface MintedKey {
  access: string
  baseUrl: string
  expiresAt: number
  credentialFingerprint?: string
}

function appDataDir(profile: QwenWorkProfile): string {
  const appData = process.env.APPDATA
  if (!appData) throw new Error('APPDATA 不存在（不是 Windows？）')
  return path.join(appData, profile.appDir)
}

/**
 * 取 Chromium OSCrypt 的 AES key（DPAPI 解封）。
 *
 * 只能借 PowerShell：Node 没有 DPAPI 绑定，而钥匙只以 DPAPI 密文形式存在。
 * 输出是 32 字节的 base64，不含任何用户数据。
 */
async function readOsCryptKey(localStatePath: string): Promise<Buffer> {
  const script = [
    'Add-Type -AssemblyName System.Security',
    `$state = Get-Content -LiteralPath '${localStatePath.replace(/'/g, "''")}' -Raw -Encoding UTF8 | ConvertFrom-Json`,
    '$enc = [Convert]::FromBase64String($state.os_crypt.encrypted_key)',
    '$key = [System.Security.Cryptography.ProtectedData]::Unprotect($enc[5..($enc.Length-1)], $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($key)',
  ].join('; ')
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeout: 15_000,
    windowsHide: true,
  })
  const key = Buffer.from(stdout.trim(), 'base64')
  if (key.length !== 32) throw new Error(`OSCrypt key 长度异常：${String(key.length)}`)
  return key
}

/** 解 Chromium `v10` 信封（AES-256-GCM：3 字节前缀 + 12 字节 nonce + 密文 + 16 字节 tag）。 */
function decryptV10(blob: Buffer, key: Buffer): string {
  if (blob.subarray(0, 3).toString('ascii') !== 'v10') {
    throw new Error('auth-v2.dat 不是 v10 格式（客户端版本变化？）')
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(3, 15))
  decipher.setAuthTag(blob.subarray(blob.length - 16))
  return Buffer.concat([decipher.update(blob.subarray(15, blob.length - 16)), decipher.final()]).toString('utf8')
}

/**
 * 从本机客户端读登录态。
 *
 * 失败一律抛带人话的 Error（调用方决定是「提示手动粘贴」还是「报错」）：
 * 文件不存在 = 没装/没登录；解密失败 = 客户端换了加密方式。
 */
async function readAppAuth(profile: QwenWorkProfile): Promise<QwenWorkAuth> {
  const dir = appDataDir(profile)
  const authPath = path.join(dir, AUTH_FILE)
  if (!fs.existsSync(authPath)) {
    throw new Error(`没找到${profile.name}登录态（${authPath}）：先打开客户端登录一次，或手动粘贴 token`)
  }
  const key = await readOsCryptKey(path.join(dir, LOCAL_STATE_FILE))
  const raw = decryptV10(fs.readFileSync(authPath), key)
  const parsed = JSON.parse(raw) as {
    token?: string
    refreshToken?: string
    expiresAt?: string
    endpoints?: { apiOrigin?: string; protocol?: string }
    schemaVersion?: number
    user?: { email?: string; pageEntitlements?: Record<string, unknown> }
    loginDeviceId?: string
    oauthClientId?: string
    oauthRedirectUri?: string
  }
  const token = typeof parsed.token === 'string' ? parsed.token.trim() : ''
  if (token === '') throw new Error('登录态里没有 token（客户端可能未登录）')
  const expiresAt = typeof parsed.expiresAt === 'string' ? Date.parse(parsed.expiresAt) : undefined
  return {
    token,
    ...(typeof parsed.refreshToken === 'string' ? { refreshToken: parsed.refreshToken } : {}),
    ...(expiresAt !== undefined && Number.isFinite(expiresAt) ? { expiresAt } : {}),
    ...(typeof parsed.user?.email === 'string' ? { account: parsed.user.email } : {}),
    apiOrigin: typeof parsed.endpoints?.apiOrigin === 'string' ? parsed.endpoints.apiOrigin : profile.defaultApiOrigin,
    ...(parsed.user?.pageEntitlements ? { entitlements: parsed.user.pageEntitlements } : {}),
    ...(typeof parsed.loginDeviceId === 'string' ? { loginDeviceId: parsed.loginDeviceId } : {}),
    ...(typeof parsed.oauthClientId === 'string' ? { oauthClientId: parsed.oauthClientId } : {}),
    ...(typeof parsed.oauthRedirectUri === 'string' ? { oauthRedirectUri: parsed.oauthRedirectUri } : {}),
    ...(typeof parsed.endpoints?.protocol === 'string' ? { authProtocol: parsed.endpoints.protocol } : {}),
    ...(typeof parsed.schemaVersion === 'number' ? { authSchemaVersion: parsed.schemaVersion } : {}),
    source: 'app',
  }
}

/** JWT 里的 `exp`（毫秒）。解析失败返回 `undefined`。 */
function jwtExpiry(token: string): number | undefined {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    const payload = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as { exp?: number }
    return typeof payload.exp === 'number' ? payload.exp * 1000 : undefined
  } catch {
    return undefined
  }
}

/** 生成 PKCE（与客户端同算法：43–128 位 verifier，S256 challenge，base64url 无填充）。 */
function createPkce(): { verifier: string; challenge: string } {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~'
  const length = 43 + Math.floor(Math.random() * 86)
  const bytes = crypto.randomBytes(length)
  let verifier = ''
  for (let index = 0; index < length; index += 1) verifier += alphabet[(bytes[index] ?? 0) % alphabet.length]
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

/** 解 JWT 载荷（只读，不验签：用于拿 email / exp）。 */
function jwtClaims(token: string): { email?: string; username?: string; exp?: number } | undefined {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    return JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as { email?: string; username?: string; exp?: number }
  } catch {
    return undefined
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function firstFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

/** 从 `i18n.display_name` / `i18n.description` 里取中文优先的本地化文本。 */
function localizedField(entry: Record<string, unknown>, field: 'display_name' | 'displayName' | 'description'): string | undefined {
  const i18n = asRecord(entry.i18n)
  if (!i18n) return undefined
  const map = asRecord(i18n[field])
  if (!map) return undefined
  return firstString(map.zh, map['zh-Hans'], map.en, map['zh-Hant'], map['zh-TW'])
}

/**
 * 解析 QwenWork 模型目录。
 *
 * 兼容两种线上形状：
 *   - 国际版 `GET /api/desktop/chat-modes`：`{ schema_version:2, catalog:[...] }`
 *   - 旧版 `GET /api/chat-modes`：`{ qwork:[...] }`
 *
 * 重复 key 保留第一条 —— 与客户端 `normalizeModelCatalogPayload` 的
 * `duplicate_model_key` 行为一致。未知模型不编造思考档位（`efforts: []`），
 * 已知模型沿用静态表里真机验证过的 `efforts`。
 *
 * `is_vl` 不是可信来源：国际版 `deepseek-flash` 标 false，但同账号实测
 * `image_url` 请求 200 且返回 `image_tokens`。这类模型在静态表里标
 * `vlVerified`，目录值不得把它降级成纯文本。
 */
function parseQwenCatalog(body: unknown, known: readonly QwenWorkModel[]): QwenWorkModel[] | undefined {
  const root = asRecord(body)
  if (!root) return undefined
  if (root.success === false || root.error !== undefined && root.error !== null) return undefined
  if (root.code !== undefined && ![0, '0', 'ok', 'OK'].includes(root.code as string | number)) return undefined
  const raw = Array.isArray(root.catalog) ? root.catalog : Array.isArray(root.qwork) ? root.qwork : undefined
  if (!raw || raw.length === 0) return undefined
  const knownById = new Map(known.map((model) => [model.id, model]))
  const seen = new Set<string>()
  const models: QwenWorkModel[] = []
  for (const item of raw) {
    const entry = asRecord(item)
    if (!entry) continue
    const id = firstString(entry.key, entry.id, entry.mode)
    if (id === undefined || seen.has(id)) continue
    if (entry.enable === false || entry.enable === 0) continue
    seen.add(id)
    const base = knownById.get(id)
    const name = localizedField(entry, 'display_name') ?? localizedField(entry, 'displayName') ?? base?.name ?? id
    const description = localizedField(entry, 'description') ?? base?.description
    const reasoning = typeof entry.is_reasoning === 'boolean'
      ? entry.is_reasoning
      : typeof entry.isReasoning === 'boolean'
        ? entry.isReasoning
        : base?.reasoning ?? false
    const vl = base?.vlVerified === true
      ? true
      : typeof entry.is_vl === 'boolean'
        ? entry.is_vl
        : typeof entry.isVl === 'boolean'
          ? entry.isVl
          : base?.vl ?? false
    const multiplier = firstFiniteNumber(entry.price_factor, entry.priceFactor, base?.multiplier)
    const contextWindow = firstFiniteNumber(entry.max_input_tokens, entry.maxInputTokens, base?.contextWindow)
    models.push({
      id,
      name,
      reasoning,
      vl,
      ...(multiplier !== undefined ? { multiplier } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(base !== undefined
        ? (base.efforts !== undefined ? { efforts: base.efforts } : {})
        : { efforts: [] }),
    })
  }
  return models.length > 0 ? models : undefined
}

export class QwenWorkAdapter extends BaseAdapter {
  readonly profile: QwenWorkProfile

  constructor(profile: QwenWorkProfile) {
    super({
      id: profile.id,
      name: profile.name,
      doc: profile.doc,
      credentialHint: profile.credentialHint,
      capabilities: {
        checkIn: false,
        quota: true,
        models: true,
        tasks: profile.tasks,
        chat: true,
        reasoning: true,
        source: 'probe',
        ...(profile.notes !== undefined ? { notes: profile.notes } : {}),
      },
      implemented: true,
    })
    this.profile = profile
    this.sessionRefresh = new QwenSessionRefresh(profile)
  }

  private readonly sessionRefresh: QwenSessionRefresh
  private readonly mintInflight = new Map<string, { token: string; promise: Promise<MintedKey> }>()

  canRefreshCredentials(record: AccountRecord): boolean {
    return this.sessionRefresh.canRefresh(record.credentials)
  }

  /** 进程内缓存：登录态文件读得比较勤，但文件本身带 DPAPI 解封，别每次请求都 spawn。 */
  private authCache: { value: QwenWorkAuth; at: number } | undefined

  /** 上次模型目录来源：`live` 才允许 runtime 覆盖持久缓存。 */
  private modelSource: 'live' | 'fallback' = 'fallback'

  /** 显式凭证优先；本地导入与续期后的凭证只写插件账号库。 */
  override async getCredentials(record: AccountRecord, ctx?: AdapterContext): Promise<AccountCredentials> {
    const credentials = await this.readCredentials(record, ctx)
    return ctx ? this.sessionRefresh.ensure(record, credentials, ctx) : credentials
  }

  private async readCredentials(record: AccountRecord, ctx?: AdapterContext): Promise<AccountCredentials> {
    const manual = typeof record.credentials.token === 'string' ? record.credentials.token.trim() : ''
    if (manual !== '') {
      return {
        ...record.credentials,
        apiOrigin: typeof record.credentials.apiOrigin === 'string' && record.credentials.apiOrigin !== ''
          ? record.credentials.apiOrigin
          : this.profile.defaultApiOrigin,
      }
    }
    if (ctx && this.authCache && Date.now() - this.authCache.at < 60_000) {
      return { ...record.credentials, ...this.toCredentials(this.authCache.value) }
    }
    const auth = await readAppAuth(this.profile)
    this.authCache = { value: auth, at: Date.now() }
    return { ...record.credentials, ...this.toCredentials(auth) }
  }

  private toCredentials(auth: QwenWorkAuth): AccountCredentials {
    return {
      token: auth.token,
      ...(auth.refreshToken !== undefined ? { refreshToken: auth.refreshToken } : {}),
      ...(auth.expiresAt !== undefined ? { expiresAt: auth.expiresAt } : {}),
      ...(auth.account !== undefined ? { account: auth.account } : {}),
      apiOrigin: auth.apiOrigin,
      ...(auth.entitlements !== undefined ? { entitlements: auth.entitlements } : {}),
      ...(auth.oauthClientId !== undefined ? { oauthClientId: auth.oauthClientId } : {}),
      ...(auth.oauthRedirectUri !== undefined ? { oauthRedirectUri: auth.oauthRedirectUri } : {}),
      ...(auth.authProtocol !== undefined ? { authProtocol: auth.authProtocol } : {}),
      ...(auth.authSchemaVersion !== undefined ? { authSchemaVersion: auth.authSchemaVersion } : {}),
      source: auth.source,
    }
  }

  /** 把「有没有 token / 过期没」翻成人话。 */
  private credentialProblem(credentials: AccountCredentials, ctx: AdapterContext): string | undefined {
    const token = typeof credentials.token === 'string' ? credentials.token.trim() : ''
    if (token === '') return missingCredentialReason(this.name, 'token')
    const exp = typeof credentials.expiresAt === 'number' ? credentials.expiresAt : jwtExpiry(token)
    if (exp !== undefined && exp <= ctx.now()) {
      return `登录已过期：打开${this.profile.name}重新登录，或重新粘贴 token。`
    }
    return undefined
  }

  override async validateCredentials(
    record: AccountRecord,
    ctx: AdapterContext,
  ): Promise<CredentialValidationResult> {
    let credentials: AccountCredentials
    try {
      credentials = await this.getCredentials(record, ctx)
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error), kind: this.errorKindOf(error) === 'unknown' ? 'auth' : this.errorKindOf(error) }
    }
    const problem = this.credentialProblem(credentials, ctx)
    if (problem !== undefined) return { ok: false, message: problem, kind: 'auth' }
    try {
      const key = await this.mintKey(credentials, record, ctx, { force: true })
      return { ok: true, scope: 'credentials', message: `Session credentials verified (${new URL(key.baseUrl).host}); model access was not tested.` }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, message, kind: this.errorKindOf(error) }
    }
  }

  // ───────────────────── MaaS key ─────────────────────

  private factsKey(record: AccountRecord): string {
    return `${this.profile.id}:mint:${record.id}`
  }

  /** 凭证摘要隔离同账号的不同登录身份，不持久化原始登录 token 到模型缓存。 */
  private credentialFingerprint(credentials: AccountCredentials): string {
    return crypto.createHash('sha256').update(JSON.stringify([credentials.token, credentials.apiOrigin ?? this.profile.defaultApiOrigin])).digest('hex')
  }

  private async mintKey(
    credentials: AccountCredentials,
    record: AccountRecord,
    ctx: AdapterContext,
    options: { force?: boolean } = {},
  ): Promise<MintedKey> {
    const key = this.factsKey(record)
    const fingerprint = this.credentialFingerprint(credentials)
    const inflight = this.mintInflight.get(key)
    if (inflight?.token === fingerprint) return inflight.promise
    const cached = ctx.facts?.get<MintedKey>(key) ?? ctx.cache.get<MintedKey>(key)
    if (!options.force && cached?.credentialFingerprint === fingerprint && cached.access !== '' && cached.expiresAt - MINT_REFRESH_SKEW_MS > ctx.now()) return cached
    const job = this.issueKey(credentials, record, ctx).finally(() => {
      if (this.mintInflight.get(key)?.promise === job) this.mintInflight.delete(key)
    })
    this.mintInflight.set(key, { token: fingerprint, promise: job })
    return job
  }

  private async issueKey(credentials: AccountCredentials, record: AccountRecord, ctx: AdapterContext): Promise<MintedKey> {
    const apiOrigin = typeof credentials.apiOrigin === 'string' && credentials.apiOrigin !== ''
      ? credentials.apiOrigin : this.profile.defaultApiOrigin
    const result = await this.sessionRefresh.request(record, credentials, ctx, `${apiOrigin.replace(/\/+$/, '')}${MINT_PATH}`, {
      method: 'POST',
      headers: mergeHeaders(this.profile.clientHeaders, { 'content-type': 'application/json', accept: 'application/json' }),
      body: '{}', timeoutMs: 15_000,
    })
    if (!result.ok) throw new MintError(this.describeMintFailure(result.status, result.body, result.text), this.detectError(result.status, result.body, result.headers))
    const body = (result.body ?? {}) as { access_token?: unknown; base_url?: unknown; expires_at_ms?: unknown; ttl_ms?: unknown }
    const access = typeof body.access_token === 'string' ? body.access_token.trim() : ''
    if (access === '') throw new MintError('The model key response has no access_token.', 'server')
    const ttl = typeof body.ttl_ms === 'number' && body.ttl_ms > 0 ? body.ttl_ms : 2 * 60 * 60_000
    const expiresAt = typeof body.expires_at_ms === 'number' && body.expires_at_ms > 0 ? body.expires_at_ms : ctx.now() + ttl
    const baseUrl = typeof body.base_url === 'string' && body.base_url.trim() !== ''
      ? body.base_url.trim().replace(/\/+$/, '') : this.profile.defaultMaasBaseUrl
    const current = typeof record.credentials.token === 'string' && record.credentials.token !== '' ? record.credentials : credentials
    const minted: MintedKey = { access, baseUrl, expiresAt, credentialFingerprint: this.credentialFingerprint(current) }
    ctx.facts?.set(this.factsKey(record), minted)
    ctx.cache.set(this.factsKey(record), minted, ttl)
    return minted
  }

  /** 只失效本请求用过的 key，迟到的 401 不覆盖另一个请求刚签的新 key。 */
  private invalidateKey(record: AccountRecord, key: MintedKey, ctx: AdapterContext): void {
    const id = this.factsKey(record)
    const current = ctx.facts?.get<MintedKey>(id) ?? ctx.cache.get<MintedKey>(id)
    if (current?.access === key.access) {
      ctx.facts?.set(id, undefined)
      ctx.cache.delete(id)
    }
  }

  private describeMintFailure(status: number, body: unknown, text: string): string {
    if (status === 401) return `登录已失效（401）：打开${this.profile.name}重新登录，或重新粘贴 token。`
    if (status === 403) return '被上游拒绝（403）：账号没有这个套餐权限。'
    if (status === 429) return '签发接口限流（429）：稍后再试。'
    const detail = typeof body === 'object' && body !== null && 'message' in body ? String((body as { message?: unknown }).message) : text
    return `签发模型 key 失败（HTTP ${String(status)}）：${detail.slice(0, 200)}`
  }

  private kindFromStatus(status: number): ErrorKind {
    if (status === 401) return 'auth'
    if (status === 403) return 'quota'
    if (status === 404) return 'not_found'
    if (status === 429) return 'rate_limit'
    if (status >= 500) return 'server'
    return 'bad_request'
  }

  private errorKindOf(error: unknown): ErrorKind {
    return error instanceof MintError || error instanceof QwenAuthError ? error.kind : 'unknown'
  }

  // ───────────────────── 对话 ─────────────────────

  /**
   * 模型网关用 x-mm-client-request-source 标记来源，仅在换 key 时带版本头不足以标记模型调用。
   * 来源 / 设备值来自桌面客户端 getDesktopOriginAttributionHeaders（2.3.4）；
   * 同密钥对照请求经 /user/billings 核验：缺来源头 = web，qwenwork_desktop = desktop。
   * request-id 是计费轮次（每次调用独立），trace-id 用于链路关联，均不复用模型 key 的缓存。
   */
  private modelRequestHeaders(access: string): Record<string, string> {
    const deviceType = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : 'unknown'
    return {
      authorization: `Bearer ${access}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'x-mm-client-request-source': 'qwenwork_desktop',
      'x-mm-device-type': deviceType,
      'x-mm-client-request-id': crypto.randomUUID(),
      'x-mm-client-trace-id': crypto.randomBytes(16).toString('hex'),
    }
  }

  private async modelFetch(
    endpoint: string, body: Record<string, unknown>, key: MintedKey, ctx: AdapterContext, signal: AbortSignal,
    session?: { record: AccountRecord; credentials: AccountCredentials },
  ): Promise<Response> {
    const send = ctx.fetch ?? fetch
    for (let attempt = 0; ; attempt += 1) {
      if (signal.aborted) throw new QwenAuthError('Request cancelled.', 'aborted')
      const response = await send(`${key.baseUrl}${endpoint}`, {
        method: 'POST', headers: this.modelRequestHeaders(key.access), body: JSON.stringify(body), signal,
      })
      if (response.status !== 401 || !session || signal.aborted) return response
      // 保留明确风控结论，只有鉴权失败才重新签发。
      const detail = await response.clone().text().catch(() => '')
      if (this.detectError(401, detail, response.headers) !== 'auth') return response
      this.invalidateKey(session.record, key, ctx)
      if (attempt >= 1) return response
      await response.body?.cancel().catch(() => {})
      const credentials = await this.getCredentials(session.record, ctx)
      key = await this.mintKey(credentials, session.record, ctx)
    }
  }

  override async *requestChatStream(
    payload: ChatRequest,
    record: AccountRecord,
    ctx: AdapterContext,
    signal: AbortSignal,
  ): AsyncIterable<StreamEvent> {
    if (signal.aborted) {
      yield { type: 'error', failure: { kind: 'aborted', message: 'Request cancelled.', at: ctx.now() } }
      return
    }
    let credentials: AccountCredentials
    try {
      credentials = await this.getCredentials(record, ctx)
    } catch (error) {
      yield { type: 'error', failure: { kind: this.errorKindOf(error) === 'unknown' ? 'auth' : this.errorKindOf(error), message: error instanceof Error ? error.message : String(error), at: ctx.now() } }
      return
    }
    const problem = this.credentialProblem(credentials, ctx)
    if (problem !== undefined) {
      yield { type: 'error', failure: { kind: 'auth', message: problem, at: ctx.now() } }
      return
    }
    let key: MintedKey
    try {
      key = await this.mintKey(credentials, record, ctx)
    } catch (error) {
      yield {
        type: 'error',
        failure: { kind: this.errorKindOf(error), message: error instanceof Error ? error.message : String(error), at: ctx.now() },
      }
      return
    }

    if ((MODEL_PROTOCOL.get(payload.model) ?? 'chat') === 'responses') {
      yield* this.streamResponses(payload, key, ctx, signal, { record, credentials })
      return
    }

    const body: Record<string, unknown> = { ...payload, model: payload.model, stream: true }
    // 思考档位：核心层已按 `ModelMeta.reasoningEfforts` 翻译成上游 wire 值。
    // 这里再做一次防御：目录里逐模型实测过可接受集合的（国际版 gpt / minimax），
    // 若仍拿到集合外的值就丢弃，绝不让上游 400 打断整轮对话。
    const model = this.profile.models.find((item) => item.id === payload.model)
    const effort = typeof payload.reasoning_effort === 'string' ? payload.reasoning_effort : ''
    if (effort !== '' && (model?.efforts === undefined || model.efforts.includes(effort))) {
      body.reasoning_effort = effort
    } else {
      delete body.reasoning_effort
    }
    for (const field of Object.keys(body)) {
      if (body[field] === undefined) delete body[field]
    }
    ctx.log.debug('Qwen model request.', `model=${payload.model} messages=${payload.messages.length}`)
    let response: Response
    try {
      response = await this.modelFetch('/v1/chat/completions', body, key, ctx, signal, { record, credentials })
    } catch (error) {
      const kind = signal.aborted ? 'aborted' : this.errorKindOf(error)
      yield { type: 'error', failure: { kind: kind === 'unknown' ? 'network' : kind, message: error instanceof Error ? error.message : String(error), at: ctx.now() } }
      return
    }

    if (signal.aborted) {
      yield { type: 'error', failure: { kind: 'aborted', message: 'Request cancelled.', at: ctx.now() } }
      return
    }
    if (!response.ok) {
      let text = ''
      try {
        text = await response.text()
      } catch {
        /* 读不到就当空 */
      }
      const kind = this.detectError(response.status, text, response.headers)
      const message = `Model request failed (HTTP ${String(response.status)}): ${text.slice(0, 200)}`
      yield { type: 'error', failure: { kind, message, status: response.status, at: ctx.now() } }
      return
    }

    yield* iterateSse(response, undefined, signal)
  }

  override detectError(status: number, body: unknown, headers: Headers): ErrorKind {
    const classified = super.detectError(status, body, headers)
    if (status === 401) return classified === 'risk_control' ? classified : 'auth'
    if (status === 403) return classified === 'risk_control' ? classified : 'quota'
    if (status === 404) return 'not_found'
    if (status === 429) return 'rate_limit'
    if (status === 408) return 'network'
    if (status >= 500) return 'server'
    return 'bad_request'
  }

  // ───────────────────── 模型目录 ─────────────────────

  override async getModelMetaList(record: AccountRecord, ctx: AdapterContext, options: ModelCatalogOptions = {}): Promise<ModelMeta[]> {
    this.modelSource = 'fallback'
    let models = this.profile.models
    if (this.profile.catalogPath !== undefined) {
      try {
        const live = await this.readLiveModelCatalog(record, ctx, options)
        if (live !== undefined && live.length > 0) {
          models = live
          this.modelSource = 'live'
        }
      } catch (error) {
        ctx.log.warn(
          `拉取${this.profile.name}模型目录失败，使用静态表`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    return models.map((model) => ({
      id: model.id,
      name: model.name,
      agentId: this.id,
      agentName: this.name,
      ...(model.multiplier !== undefined
        ? { multiplier: model.multiplier, multiplierSource: 'catalog:price_factor' }
        : {}),
      ...(model.description !== undefined ? { description: model.description } : {}),
      contextWindow: model.contextWindow ?? 1_000_000,
      inputModalities: model.vl ? (['text', 'image'] as const) : (['text'] as const),
      reasoning: model.reasoning,
      ...(model.reasoning
        ? { reasoningEfforts: [...(model.efforts ?? REASONING_EFFORTS)] }
        : {}),
      updatedAt: Date.now(),
    }))
  }

  /** runtime 用它判断这次目录能否覆盖落盘缓存；静态兜底不允许覆盖。 */
  modelListSource(): 'live' | 'fallback' {
    return this.modelSource
  }

  /**
   * 从官方 `chat-modes` 目录拉当前账号可见模型。
   *
   * 缓存 6 小时：模型目录不会每分钟变，而定时刷新本来就是 6 小时一次。
   * 拉不到就抛错给 `getModelMetaList`，由调用方回退静态表；
   * **绝不把失败结果写成空目录**，否则一次网络抖动会把选择器清空。
   */
  private async readLiveModelCatalog(record: AccountRecord, ctx: AdapterContext, options: ModelCatalogOptions = {}): Promise<QwenWorkModel[] | undefined> {
    const credentials = await this.getCredentials(record, ctx)
    const cacheKey = `${this.profile.id}:model-catalog:${record.id}:${this.credentialFingerprint(credentials)}`
    const cached = ctx.cache.get<QwenWorkModel[]>(cacheKey)
    if (!options.force && cached !== undefined) return cached
    const token = typeof credentials.token === 'string' ? credentials.token.trim() : ''
    if (token === '') return undefined
    const origin = typeof credentials.apiOrigin === 'string' && credentials.apiOrigin !== ''
      ? credentials.apiOrigin
      : this.profile.defaultApiOrigin
    const result = await this.sessionRefresh.request(record, credentials, ctx, `${origin.replace(/\/+$/, '')}${this.profile.catalogPath ?? ''}`, {
      headers: mergeHeaders(this.profile.clientHeaders, {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
      }),
      timeoutMs: 15_000,
    })
    if (!result.ok) {
      ctx.log.warn(`模型目录接口失败（HTTP ${String(result.status)}），本次使用静态表`)
      return undefined
    }
    const live = parseQwenCatalog(result.body, this.profile.models)
    if (live === undefined) {
      ctx.log.warn('模型目录响应为空或形状不认识，本次使用静态表')
      return undefined
    }
    ctx.cache.set(cacheKey, live, 6 * 3600_000)
    ctx.log.debug(`已实时拉取${this.profile.name}模型目录`, `models=${String(live.length)}`)
    return live
  }

  // ───────────────────── 额度 ─────────────────────

  override async getQuota(record: AccountRecord, ctx: AdapterContext): Promise<QuotaSnapshot> {
    let credentials: AccountCredentials
    try {
      credentials = await this.getCredentials(record, ctx)
    } catch (error) {
      return { accountId: record.id, unit: 'unknown', fetchedAt: ctx.now(), error: error instanceof Error ? error.message : String(error) }
    }
    const entitlements = (credentials.entitlements ?? {}) as Record<string, unknown>
    // 真机实测：国内版 GET https://qwenwork.cn/user/v2/quota、国际版 https://qwenwork.ai/user/v2/quota
    // → {code:"ok", data:{remaining, exceeded}}
    const result = await this.sessionRefresh.request(record, credentials, ctx, `${this.profile.webOrigin}/user/v2/quota`, {
      headers: mergeHeaders(this.profile.clientHeaders, { authorization: `Bearer ${String(credentials.token ?? '')}`, accept: 'application/json' }),
      timeoutMs: 15_000,
    })
    const body = (result.body ?? {}) as { code?: unknown; data?: { remaining?: unknown; total?: unknown; used?: unknown; exceeded?: unknown } }
    const data = body.data ?? {}
    const remaining = typeof data.remaining === 'number' ? data.remaining : undefined
    if (!result.ok || (body.code !== undefined && body.code !== 'ok')) {
      return {
        accountId: record.id,
        unit: this.profile.quotaUnit,
        fetchedAt: ctx.now(),
        error: result.ok
          ? `余额接口返回 code=${String(body.code)}`
          : result.status === 0
            // 传输层失败没有 HTTP 状态码：把底层原因带出来，不然只剩「HTTP 0」无从排查。
            ? `余额接口失败（网络错误）：${result.message ?? '无法连接上游'}`
            : `余额接口失败（HTTP ${String(result.status)}）`,
      }
    }
    return {
      accountId: record.id,
      unit: this.profile.quotaUnit,
      ...(remaining !== undefined ? { remaining } : {}),
      ...(typeof data.total === 'number' ? { total: data.total } : {}),
      ...(typeof data.used === 'number' ? { used: data.used } : {}),
      extra: {
        ...(data.exceeded === true ? { exceeded: true } : {}),
        ...(typeof entitlements.monthTraffic === 'string' ? { monthTraffic: entitlements.monthTraffic } : {}),
        ...(typeof entitlements.pageQuota === 'number' ? { pageQuota: entitlements.pageQuota } : {}),
      },
      fetchedAt: ctx.now(),
    }
  }

  // ───────────────────── 活动任务 / 欢迎礼 ─────────────────────

  private campaignId(ctx: AdapterContext): string {
    const configured = ctx.config.upstream?.campaignId
    if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
    return this.profile.defaultCampaignId ?? ''
  }

  /**
   * 问服务端「这个账号现在能不能领」。
   *
   * 返回值有三种：`eligible` / `ineligible` / `inactive`（活动下线）。
   * 这个接口是**幂等**的：客户端每次启动都会调它，重复调用不会重复发奖。
   */
  private async ensureEligibility(
    credentials: AccountCredentials,
    ctx: AdapterContext,
  ): Promise<{ state: 'eligible' | 'ineligible' | 'inactive'; campaignId: string }> {
    const origin = this.profile.marketingOrigin
    if (origin === undefined) throw new MarketingError(unsupportedReason(this.name, '活动任务'), 'unsupported')
    const campaignId = this.campaignId(ctx)
    const result = await ctx.http(`${origin}/api/marketing/eligibility/ensure`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${String(credentials.token ?? '')}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ campaign_id: campaignId }),
      timeoutMs: 15_000,
    })
    if (!result.ok) {
      if (result.status === 404) return { state: 'inactive', campaignId }
      throw new MarketingError(
        result.status === 401
          ? `登录已失效（401）：打开${this.profile.name}重新登录。`
          : `查询活动资格失败（HTTP ${String(result.status)}）：${result.text.slice(0, 160)}`,
        this.kindFromStatus(result.status),
      )
    }
    const body = (result.body ?? {}) as { eligibility?: unknown; campaign_id?: unknown }
    const state = body.eligibility === 'eligible' ? 'eligible' : 'ineligible'
    return { state, campaignId: typeof body.campaign_id === 'string' ? body.campaign_id : campaignId }
  }

  override async fetchAvailableTasks(record: AccountRecord, ctx: AdapterContext): Promise<TaskRecord[]> {
    if (this.profile.marketingOrigin === undefined) return []
    const credentials = await this.getCredentials(record, ctx)
    const probe = await this.ensureEligibility(credentials, ctx)
    const granted = ctx.facts?.get<{ grantedAt: number }>(`${this.profile.id}:gift:${record.id}`) !== undefined
    if (probe.state === 'inactive') {
      return [
        {
          id: 'welcome-gift:inactive',
          title: '欢迎礼活动已下线',
          description: '上游返回 404：这个活动当前不可用（可能换期了）。',
          kind: 'activity',
        },
      ]
    }
    if (probe.state === 'ineligible') {
      return [
        {
          id: 'first-task',
          title: '完成首个任务',
          description: `先在${this.profile.name}客户端里完成首个任务，完成后这里会出现「领取欢迎礼」。`,
          kind: 'activity',
          params: { campaignId: probe.campaignId },
        },
      ]
    }
    return [
      {
        id: `welcome-gift:${probe.campaignId}`,
        title: granted ? '欢迎礼（已领取）' : '领取欢迎礼',
        description: granted
          ? '本账号的欢迎礼已领过，服务端不会重复发放。'
          : '首个任务已完成，可以领取欢迎礼。',
        kind: 'activity',
        params: { campaignId: probe.campaignId },
      },
    ]
  }

  /**
   * 执行任务。
   *
   * 只有「领欢迎礼」是真动作；「完成首个任务」必须在客户端里做 ——
   * 它不是一次 API 调用能代替的（服务端按客户端的会话/任务记录判定），
   * 所以这里如实返回 `unsupported`，不假装成功。
   */
  override async executeTask(task: TaskRecord, record: AccountRecord, ctx: AdapterContext): Promise<TaskResult> {
    const origin = this.profile.marketingOrigin
    if (origin === undefined) {
      return { taskId: task.id, ok: false, kind: 'unsupported', message: unsupportedReason(this.name, '活动任务'), at: ctx.now() }
    }
    const campaignId = typeof task.params?.campaignId === 'string' ? task.params.campaignId : ''
    if (task.id === 'first-task' || campaignId === '') {
      return {
        taskId: task.id,
        ok: false,
        kind: 'unsupported',
        message: unsupportedReason(this.name, '首个任务'),
        at: ctx.now(),
      }
    }
    const credentials = await this.getCredentials(record, ctx)
    const result = await ctx.http(`${origin}/api/marketing/benefits/claim`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${String(credentials.token ?? '')}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ campaign_id: campaignId }),
      timeoutMs: 20_000,
    })
    if (!result.ok) {
      const kind = this.kindFromStatus(result.status)
      return {
        taskId: task.id,
        ok: false,
        kind,
        message:
          kind === 'auth'
            ? `登录已失效（401）：打开${this.profile.name}重新登录。`
            : `领取失败（HTTP ${String(result.status)}）：${result.text.slice(0, 160)}`,
        retryable: kind === 'rate_limit' || kind === 'server',
        raw: result.body,
        at: ctx.now(),
      }
    }
    const envelope = (result.body ?? {}) as { code?: unknown; data?: unknown; claim_status?: unknown; benefit?: unknown }
    const payload = (envelope.data ?? envelope) as { claim_status?: unknown; benefit?: unknown; campaign_id?: unknown }
    const status = typeof payload.claim_status === 'string' ? payload.claim_status : ''
    const benefit = (payload.benefit ?? {}) as Record<string, unknown>
    const credits = typeof benefit.credits === 'number' ? benefit.credits : typeof benefit.amount === 'number' ? benefit.amount : undefined
    if (status === 'succeeded' || status === 'processing') {
      ctx.facts?.set(`${this.profile.id}:gift:${record.id}`, { grantedAt: ctx.now(), status })
      return {
        taskId: task.id,
        ok: true,
        ...(credits !== undefined ? { credits } : {}),
        message:
          status === 'processing'
            ? '领取已提交，上游处理中（稍后到账）。'
            : `欢迎礼已领取${credits !== undefined ? `：+${String(credits)}` : ''}`,
        raw: result.body,
        at: ctx.now(),
      }
    }
    return {
      taskId: task.id,
      ok: false,
      kind: 'bad_request',
      message: `领取没有成功（claim_status=${status || 'unknown'}）`,
      raw: result.body,
      at: ctx.now(),
    }
  }

  override async checkTaskStatus(taskId: string, record: AccountRecord, ctx: AdapterContext): Promise<TaskResult> {
    const credentials = await this.getCredentials(record, ctx)
    const probe = await this.ensureEligibility(credentials, ctx)
    const gift = ctx.facts?.get<{ grantedAt: number; status?: string }>(`${this.profile.id}:gift:${record.id}`)
    if (taskId.startsWith('welcome-gift')) {
      if (gift !== undefined) {
        return { taskId, ok: true, message: '欢迎礼已领取', at: ctx.now() }
      }
      return {
        taskId,
        ok: false,
        kind: probe.state === 'eligible' ? 'none' : 'unsupported',
        message: probe.state === 'eligible' ? '可以领取（尚未领取）' : '首个任务还没完成，暂不可领',
        at: ctx.now(),
      }
    }
    return {
      taskId,
      ok: probe.state === 'eligible',
      message: probe.state === 'eligible' ? '首个任务已完成' : '还没检测到首个任务完成',
      at: ctx.now(),
    }
  }
  // ───────────────────── 登录（浏览器授权，设备流） ─────────────────────

  /**
   * QwenWork 的「网页登录」就是客户端自己那套 **device flow**：
   *
   *   1. 生成 PKCE（verifier / challenge）+ nonce + machine_id；
   *   2. 打开 `{authBase}/users/sign-in?biz_variant=qoderwork&oauth_callback=<selectAccounts 地址>`；
   *   3. 用户浏览器登录后，客户端轮询 `GET /api/v1/deviceToken/poll?nonce&verifier&challenge_method=S256` 拿 token。
   *
   * 国内版与国际版只差 authBase / client_id / redirect_uri，流程完全一致。
   * 三步都有真机证据（客户端日志 `Device flow started` 一行，带完整 authUrl、
   * client_id 与 machine_id）。所以插件**照做即可**，不需要先装客户端。
   */
  async beginLogin(ctx: AdapterContext): Promise<LoginStartResult> {
    const { verifier, challenge } = createPkce()
    const nonce = crypto.randomUUID()
    const machineId = await this.machineId(ctx)
    const deviceUrl = new URL('/device/selectAccounts', this.profile.authBase)
    deviceUrl.searchParams.set('challenge', challenge)
    deviceUrl.searchParams.set('challenge_method', 'S256')
    deviceUrl.searchParams.set('nonce', nonce)
    deviceUrl.searchParams.set('machine_id', machineId)
    deviceUrl.searchParams.set('client_id', this.profile.clientId)
    deviceUrl.searchParams.set('redirect_uri', this.profile.redirectUri)

    const loginUrl = new URL('/users/sign-in', this.profile.authBase)
    loginUrl.searchParams.set('biz_variant', 'qoderwork')
    loginUrl.searchParams.set('oauth_callback', deviceUrl.toString())

    ctx.log.info(`已生成${this.profile.name}登录链接`, 'client=' + this.profile.clientId.slice(0, 8) + '… machine=' + machineId.slice(-4))
    return {
      authUrl: loginUrl.toString(),
      expiresInSec: 300,
      state: { kind: 'device', nonce, verifier, challenge },
    }
  }

  /** 问一次设备流结果：404 = 用户还没登录完（pending）。 */
  async pollLogin(state: unknown, ctx: AdapterContext): Promise<LoginPollResult> {
    const flow = state as { kind?: string; nonce?: string; verifier?: string; challenge?: string } | null
    if (!flow || flow.kind !== 'device' || typeof flow.nonce !== 'string' || typeof flow.verifier !== 'string' || typeof flow.challenge !== 'string') {
      return { status: 'failed', message: '登录会话状态丢失，请重新点「登录」' }
    }
    const url = new URL('/api/v1/deviceToken/poll', this.profile.authBase)
    url.searchParams.set('nonce', flow.nonce)
    url.searchParams.set('verifier', flow.verifier)
    url.searchParams.set('challenge_method', 'S256')
    const result = await ctx.http(url.toString(), {
      headers: mergeHeaders(this.profile.clientHeaders, { accept: 'application/json', 'x-request-id': crypto.randomUUID() }),
      timeoutMs: 15_000,
    })
    if (result.status === 404) return { status: 'pending', message: '等待在浏览器里完成登录…' }
    if (!result.ok) {
      if (result.status === 401 || result.status === 403) {
        return { status: 'failed', message: '授权被拒绝（HTTP ' + String(result.status) + '）：换一个账号或稍后重试' }
      }
      return { status: 'pending', message: '上游暂时不可用（HTTP ' + String(result.status) + '），继续等待…' }
    }
    const body = (result.body ?? {}) as {
      token?: unknown
      nonce?: unknown
      code_challenge?: unknown
      code_challenge_method?: unknown
      refresh_token?: unknown
      expires_at?: unknown
    }
    const token = typeof body.token === 'string' ? body.token.trim() : ''
    if (token === '') return { status: 'pending', message: '等待在浏览器里完成登录…' }
    if (body.nonce !== flow.nonce || body.code_challenge !== flow.challenge) {
      return { status: 'failed', message: '上游返回的 nonce / challenge 和本次登录不一致（安全校验失败），请重新登录' }
    }
    const claims = jwtClaims(token)
    const expiresAt =
      typeof body.expires_at === 'string' && Number.isFinite(Date.parse(body.expires_at))
        ? Date.parse(body.expires_at)
        : typeof claims?.exp === 'number'
          ? claims.exp * 1000
          : undefined
    const account =
      typeof claims?.email === 'string' ? claims.email : typeof claims?.username === 'string' ? claims.username : undefined
    return {
      status: 'ready',
      message: '登录成功：' + (account ?? `${this.profile.name}账号`),
      ...(account !== undefined ? { label: account, accountKey: account } : {}),
      credentials: {
        token,
        ...(typeof body.refresh_token === 'string' && body.refresh_token !== '' ? { refreshToken: body.refresh_token } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(account !== undefined ? { account } : {}),
        apiOrigin: this.profile.authBase,
        oauthClientId: this.profile.clientId,
        oauthRedirectUri: this.profile.redirectUri,
        authProtocol: 'device-token',
        source: 'browser',
      } as AccountCredentials,
    }
  }

  /** 这台机器的 machine_id：优先用客户端登录态里的，其次自己的 facts，最后随机一个并记住。 */
  private async machineId(ctx: AdapterContext): Promise<string> {
    const key = `${this.profile.id}:machineId`
    const cached = ctx.facts?.get<string>(key)
    try {
      const auth = await readAppAuth(this.profile)
      const id = auth.loginDeviceId
      if (typeof id === 'string' && id !== '') return id
    } catch {
      /* 没装客户端就用下面的兜底 */
    }
    if (typeof cached === 'string' && cached !== '') return cached
    const generated = crypto.randomUUID()
    ctx.facts?.set(key, generated)
    return generated
  }
  /**
   * Responses 协议的流式转发（GPT-5.x 系列只能走 `/v1/responses`，发 chat 会 400）。
   *
   * 两种协议在语义上是一回事（messages / tools / usage），差别只在信封：
   *   - 请求：`messages` → `input` 数组（system 提到 `instructions`，工具结果变成
   *     `function_call_output` 项），`tools` 拍平成 `{type:'function', name, …}`；
   *   - 响应：`response.output_text.delta` → 文本，`response.function_call_arguments.delta`
   *     → 工具参数，`response.completed.usage` → 用量。
   */
  private async *streamResponses(
    payload: ChatRequest,
    key: MintedKey,
    ctx: AdapterContext,
    signal: AbortSignal,
    session?: { record: AccountRecord; credentials: AccountCredentials },
  ): AsyncIterable<StreamEvent> {
    const instructions: string[] = []
    const input: Array<Record<string, unknown>> = []
    for (const message of payload.messages as Array<{ role: string; content?: unknown; tool_call_id?: string }>) {
      const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '')
      if (message.role === 'system' || message.role === 'developer') {
        instructions.push(text)
        continue
      }
      if (message.role === 'tool') {
        input.push({ type: 'function_call_output', call_id: message.tool_call_id ?? '', output: text })
        continue
      }
      input.push({
        type: 'message',
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: [{ type: message.role === 'assistant' ? 'output_text' : 'input_text', text }],
      })
    }
    const tools = Array.isArray(payload.tools)
      ? (payload.tools as Array<{ type?: string; function?: { name?: string; description?: string; parameters?: unknown } }>).map((tool) => ({
          type: 'function',
          name: tool.function?.name ?? '',
          ...(tool.function?.description === undefined ? {} : { description: tool.function.description }),
          parameters: tool.function?.parameters ?? { type: 'object', properties: {} },
        }))
      : undefined
    const body: Record<string, unknown> = {
      model: payload.model,
      input,
      stream: true,
      ...(instructions.length > 0 ? { instructions: instructions.join('\n\n') } : {}),
      ...(tools !== undefined && tools.length > 0 ? { tools } : {}),
      ...(payload.max_tokens !== undefined ? { max_output_tokens: payload.max_tokens } : {}),
      ...(payload.temperature !== undefined ? { temperature: payload.temperature } : {}),
      ...(payload.tool_choice !== undefined ? { tool_choice: payload.tool_choice } : {}),
    }
    let response: Response
    try {
      response = await this.modelFetch('/v1/responses', body, key, ctx, signal, session)
    } catch (error) {
      const kind = signal.aborted ? 'aborted' : this.errorKindOf(error)
      yield { type: 'error', failure: { kind: kind === 'unknown' ? 'network' : kind, message: error instanceof Error ? error.message : String(error), at: ctx.now() } }
      return
    }
    if (!response.ok || response.body === null) {
      const text = await response.text().catch(() => '')
      yield { type: 'error', failure: { kind: this.detectError(response.status, text, response.headers), message: `上游返回 HTTP ${String(response.status)}：${text.slice(0, 200)}`, status: response.status, at: ctx.now() } }
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let toolIndex = -1
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const parts = buffer.split('\n\n')
        buffer = parts.pop() ?? ''
        for (const part of parts) {
          const line = part.trim()
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          if (data === '' || data === '[DONE]') continue
          let event: Record<string, unknown>
          try {
            event = JSON.parse(data) as Record<string, unknown>
          } catch {
            continue
          }
          const type = typeof event.type === 'string' ? event.type : ''
          if (type === 'response.output_text.delta' && typeof event.delta === 'string' && event.delta !== '') {
            yield { type: 'text', text: event.delta }
          } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
            if (typeof event.delta === 'string' && event.delta !== '') yield { type: 'reasoning', text: event.delta }
          } else if (type === 'response.output_item.added') {
            const item = (event.item ?? {}) as { type?: string; id?: string; name?: string; call_id?: string }
            if (item.type === 'function_call') {
              toolIndex += 1
              yield { type: 'tool_call', index: toolIndex, id: item.call_id ?? item.id, name: item.name }
            }
          } else if (type === 'response.function_call_arguments.delta') {
            if (typeof event.delta === 'string' && event.delta !== '') {
              yield { type: 'tool_call', index: Math.max(0, toolIndex), argumentsDelta: event.delta }
            }
          } else if (type === 'response.completed') {
            const usage = ((event.response ?? {}) as { usage?: Record<string, unknown> }).usage
            if (usage) {
              const inputTokens = Number(usage.input_tokens ?? 0)
              const outputTokens = Number(usage.output_tokens ?? 0)
              const details = (usage.output_tokens_details ?? {}) as { reasoning_tokens?: number }
              yield {
                type: 'usage',
                usage: {
                  inputTokens,
                  outputTokens,
                  totalTokens: Number(usage.total_tokens ?? inputTokens + outputTokens),
                  ...(typeof details.reasoning_tokens === 'number' ? { reasoningTokens: details.reasoning_tokens } : {}),
                },
              }
            }
            yield { type: 'finish', reason: 'stop' }
          } else if (type === 'response.failed' || type === 'error') {
            const message = typeof event.message === 'string' ? event.message : JSON.stringify(event).slice(0, 200)
            yield { type: 'error', failure: { kind: 'server', message, at: ctx.now() } }
          }
        }
      }
    } finally {
      reader.releaseLock()
    }
  }

}

/** 国内版适配器（保持原类名/导出，已有测试与调用方不用改）。 */
export class QianwenAdapter extends QwenWorkAdapter {
  constructor() {
    super(CN_PROFILE)
  }
}

/** 国际版适配器（QwenWork global，`%APPDATA%\QwenWork`）。 */
export class QianwenIntlAdapter extends QwenWorkAdapter {
  constructor() {
    super(INTL_PROFILE)
  }
}

/** mint 失败（带分类，供 `detectError` 之外的路径复用）。 */
class MintError extends Error {
  readonly kind: ErrorKind
  constructor(message: string, kind: ErrorKind) {
    super(message)
    this.name = 'MintError'
    this.kind = kind
  }
}

/** 营销接口失败。 */
class MarketingError extends Error {
  readonly kind: ErrorKind
  constructor(message: string, kind: ErrorKind) {
    super(message)
    this.name = 'MarketingError'
    this.kind = kind
  }
}

/** 探测辅助：给 UI 的「测试」按钮用（导出是为了单测直接调）。 */
export async function readQianwenAuthForTest(): Promise<QwenWorkAuth> {
  return readAppAuth(CN_PROFILE)
}

export function qianwenAppPaths(): { dir: string; auth: string; localState: string } {
  const dir = appDataDir(CN_PROFILE)
  return { dir, auth: path.join(dir, AUTH_FILE), localState: path.join(dir, LOCAL_STATE_FILE) }
}

/** 国际版探测辅助（单测 / 排障用）。 */
export async function readQianwenIntlAuthForTest(): Promise<QwenWorkAuth> {
  return readAppAuth(INTL_PROFILE)
}

export function qianwenIntlAppPaths(): { dir: string; auth: string; localState: string } {
  const dir = appDataDir(INTL_PROFILE)
  return { dir, auth: path.join(dir, AUTH_FILE), localState: path.join(dir, LOCAL_STATE_FILE) }
}

export const QIANWEN_CAMPAIGN_ID = CN_PROFILE.defaultCampaignId ?? ''
export const QIANWEN_MODELS = CN_MODELS
export const QIANWEN_INTL_CLIENT_ID = INTL_PROFILE.clientId
export const QIANWEN_HOME = os.homedir()
