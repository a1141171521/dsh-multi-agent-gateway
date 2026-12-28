import { createDecipheriv, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { cpus, homedir, hostname, release, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { jwtExpiresAtMs } from './trae-identity.js'

/** `storage.json` 里放凭据 JSON 的键。 */
export const TRAE_AUTH_STORAGE_KEY = 'iCubeAuthInfo://icube.cloudide'
/** 设备中心条目前缀：`iCubeAuthInfo://icube-dc:<numeric>`。 */
export const ICUBE_DC_PREFIX = 'iCubeAuthInfo://icube-dc:'
const CLI_TOKEN_FILENAME = 'trae-jwt-token'

/** 四个 edition 的标识（CN 桌面 / 国际桌面 / SOLO CN / SOLO 国际）。 */
export type TraeEdition = 'cn' | 'sg' | 'solo' | 'solo-sg'

const APP_NAMES: Record<TraeEdition, string> = {
  cn: 'Trae CN',
  sg: 'Trae',
  solo: 'TRAE SOLO CN',
  'solo-sg': 'TRAE SOLO',
}

const WINDOWS_APP_NAMES: Record<TraeEdition, readonly string[]> = {
  cn: ['Trae CN', 'trae-cn'],
  sg: ['Trae'],
  solo: ['TRAE SOLO CN', 'trae-solo-cn'],
  'solo-sg': ['TRAE SOLO'],
}

const LINUX_APP_NAMES: Record<TraeEdition, readonly string[]> = {
  cn: ['trae-cn', 'Trae CN', 'trae', 'Trae'],
  sg: ['trae', 'Trae'],
  solo: ['trae-solo-cn', 'TRAE SOLO CN'],
  'solo-sg': ['trae-solo', 'TRAE SOLO'],
}

const EDITIONS: readonly TraeEdition[] = ['cn', 'sg', 'solo', 'solo-sg']
const SALT_A = Uint8Array.from([
  82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251,
  124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203,
  84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78,
  8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37,
])

const SALT_B = Uint8Array.from([
  31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95,
  96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239,
  160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97,
  23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125,
])

const SALT_C = Uint8Array.from([
  191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176,
  135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156,
  51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6,
  18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209,
])

const SALT_D = Uint8Array.from([
  246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145,
  50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106,
  175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154,
  86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170,
])
// ── 存储密文解密 ──

function xor(a: Uint8Array, b: Uint8Array): Buffer {
  return Buffer.from(a.map((value, index) => value ^ (b[index] ?? 0)))
}

function encryptionType(header: Buffer): 'aes' | 'aes-private' {
  if (header.equals(Buffer.from([116, 99, 5, 16, 0, 0]))) return 'aes'
  if (header.equals(Buffer.from([18, 57, 32, 32, 2, 3]))) return 'aes-private'
  throw new Error('unsupported Trae auth encryption header')
}

/**
 * 解出 `storage.json` 里 `iCubeAuthInfo://icube.cloudide` 的值。
 *
 * 格式：`[6 字节头][32 字节 random][AES-128-CBC 密文]`；
 * 密钥/IV = `sha512(sha512(random) || salt)` 的前 32 字节（前 16 密钥、后 16 IV）；
 * 明文 = `sha512(plaintext) || plaintext`，先校验前 64 字节的摘要再返回正文。
 */
export function decryptTraeStorageValue(encoded: string): string {
  const buffer = Buffer.from(encoded, 'base64')
  if (buffer.length <= 102) throw new Error('Trae auth ciphertext is too short')
  const type = encryptionType(buffer.subarray(0, 6))
  const random = buffer.subarray(6, 38)
  const encrypted = buffer.subarray(38)
  const salt = type === 'aes-private' ? xor(SALT_C, SALT_D) : xor(SALT_A, SALT_B)
  const first = createHash('sha512').update(random).digest()
  const derived = createHash('sha512').update(Buffer.concat([first, salt])).digest()
  const decipher = createDecipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32))
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()])
  if (decrypted.length < 64) throw new Error('Trae auth plaintext is too short')
  const expected = decrypted.subarray(0, 64)
  const plaintext = decrypted.subarray(64)
  const actual = createHash('sha512').update(plaintext).digest()
  if (!expected.equals(actual)) throw new Error('Trae auth integrity check failed')
  return plaintext.toString('utf8')
}

/** 解析一个 `iCubeAuthInfo` 值：明文 JSON 直接解析，否则先解密。 */
export function parseTraeAuthValue(value: string): Record<string, unknown> {
  const trimmed = value.trim()
  if (trimmed === '') throw new Error('Trae auth value is empty')
  const plaintext = trimmed.startsWith('{') ? trimmed : decryptTraeStorageValue(trimmed)
  const parsed: unknown = JSON.parse(plaintext)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Trae auth value must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

/** 解析整个 `storage.json` 文档，返回凭据明文对象。 */
export function parseTraeStorageDocument(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Trae storage document must be an object')
  }
  const value = (parsed as Record<string, unknown>)[TRAE_AUTH_STORAGE_KEY]
  if (typeof value !== 'string') throw new Error(`Trae storage document has no ${TRAE_AUTH_STORAGE_KEY}`)
  return parseTraeAuthValue(value)
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | undefined {
  try {
    // 补齐 base64url → base64 的填充位：Node 的 base64 解码不强制校验长度，但显式补齐与参考实现保持一致
    const padded = segment.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (segment.length % 4)) % 4)
    const decoded = Buffer.from(padded, 'base64').toString('utf8')
    const parsed: unknown = JSON.parse(decoded)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

export interface TraeCliToken {
  accessToken: string
  userId: string
  expiresAtMs?: number
}

/**
 * 解析 Trae CLI 保存的 JWT 文件（`~/.trae-cn/trae-jwt-token`）。
 * 接受裸 JWT 或 `{token|accessToken|jwt}` 信封；userId 取自 payload 的 `data.user_id`。
 */
export function parseTraeCliToken(text: string): TraeCliToken {
  const trimmed = text.trim()
  if (trimmed === '') throw new Error('Trae CLI token file is empty')
  let token = trimmed
  if (trimmed.startsWith('{')) {
    const envelope = JSON.parse(trimmed) as Record<string, unknown>
    const candidate = envelope['token'] ?? envelope['accessToken'] ?? envelope['jwt']
    if (typeof candidate !== 'string' || candidate.trim() === '') throw new Error('Trae CLI token document has no token field')
    token = candidate.trim()
  }
  const segments = token.split('.')
  if (segments.length !== 3 || segments.some((segment) => segment === '')) throw new Error('Trae CLI token is not a three-part JWT')
  const payload = decodeBase64UrlJson(segments[1] ?? '')
  if (payload === undefined) throw new Error('Trae CLI token payload is not decodable JSON')
  const data = typeof payload['data'] === 'object' && payload['data'] !== null && !Array.isArray(payload['data'])
    ? (payload['data'] as Record<string, unknown>)
    : undefined
  const userId = typeof data?.['user_id'] === 'string' ? (data['user_id'] as string) : undefined
  if (userId === undefined || userId === '') throw new Error('Trae CLI token has no data.user_id claim')
  const exp = payload['exp']
  const expiresAtMs = typeof exp === 'number' && Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined
  return { accessToken: token, userId, ...(expiresAtMs === undefined ? {} : { expiresAtMs }) }
}

// ── 候选路径 ──

export interface TraeStorageCandidate {
  edition: TraeEdition
  path: string
  source: 'desktop' | 'cli'
}

function uniqueNonEmpty(values: Array<string | undefined>): string[] {
  const out: string[] = []
  for (const value of values) if (typeof value === 'string' && value !== '' && !out.includes(value)) out.push(value)
  return out
}

/** 某一 edition 在 Windows 上可能的安装/数据目录拼写（身份读取与候选路径共用）。 */
export function traeWindowsAppNames(edition: TraeEdition): readonly string[] {
  return WINDOWS_APP_NAMES[edition]
}

/** 某平台 + 主目录 + 环境变量下，所有可能的 Trae 登录态文件（桌面端在前，CLI 在后）。 */
export function traeStorageCandidates(
  platform: string = process.platform,
  home: string = homedir(),
  env: Record<string, string | undefined> = process.env,
): TraeStorageCandidate[] {
  const result: TraeStorageCandidate[] = []
  for (const edition of EDITIONS) {
    let roots: string[]
    let appNames: readonly string[]
    if (platform === 'darwin') {
      roots = [join(home, 'Library', 'Application Support')]
      appNames = [APP_NAMES[edition]]
    } else if (platform === 'win32') {
      roots = uniqueNonEmpty([env['APPDATA'], join(home, 'AppData', 'Roaming')])
      appNames = WINDOWS_APP_NAMES[edition]
    } else if (platform === 'linux') {
      roots = [env['XDG_CONFIG_HOME'] || join(home, '.config')]
      appNames = LINUX_APP_NAMES[edition]
    } else {
      roots = []
      appNames = [APP_NAMES[edition]]
    }
    for (const root of roots) {
      for (const appName of appNames) {
        result.push({ edition, path: join(root, appName, 'User', 'globalStorage', 'storage.json'), source: 'desktop' })
      }
    }
  }
  // CLI：~/.trae-cn（CN）与 ~/.trae（国际）；只探测，缺失可忽略
  const cliRoots = platform === 'win32' ? uniqueNonEmpty([env['USERPROFILE'], home]) : [home]
  for (const root of cliRoots) {
    for (const name of ['.trae-cn', '.trae']) {
      const edition: TraeEdition = name === '.trae-cn' ? 'cn' : 'sg'
      result.push({ edition, path: join(root, name, CLI_TOKEN_FILENAME), source: 'cli' })
    }
  }
  return result
}

// ── 安装身份（真实设备标识）──

export interface TraeDeviceKeyPair {
  privateKeyPEM: string
  publicKeyPEM: string
}

export interface TraeInstallIdentity {
  edition: TraeEdition
  machineId: string
  deviceId: string
  appVersion?: string
  buildVersion?: string
  deviceBrand?: string
  deviceCpu?: string
  deviceName?: string
  deviceModel?: string
  deviceKeyPair?: TraeDeviceKeyPair
  osVersion: string
  platform: string
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function readOptionalText(path: string): string | undefined {
  try {
    return nonEmpty(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function readJsonFileSync(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

export interface TraeCanonicalDcEntry {
  key: string
  deviceId: string
}

/**
 * 找到本机唯一的设备中心条目 `iCubeAuthInfo://icube-dc:<id>`。
 * 有多个时优先唯一的纯数字后缀（`aha-` 前缀的 ldid 不是上游认的 did）。
 */
export function canonicalDeviceCenterEntry(storage: Record<string, unknown>): TraeCanonicalDcEntry | undefined {
  const entries = Object.keys(storage)
    .filter((key) => key.startsWith(ICUBE_DC_PREFIX))
    .map((key) => ({ key, suffix: key.slice(ICUBE_DC_PREFIX.length) }))
    .filter((entry) => entry.suffix !== '')
  const numeric = entries.filter((entry) => /^\d+$/.test(entry.suffix))
  if (numeric.length === 1) return { key: numeric[0]!.key, deviceId: numeric[0]!.suffix }
  if (entries.length === 1) return { key: entries[0]!.key, deviceId: entries[0]!.suffix }
  return undefined
}

/** 从 `storage.json` 里解出本机设备密钥对（不存在或损坏时返回 undefined）。 */
export function deviceKeyPairOf(storage: Record<string, unknown>, resolved?: TraeCanonicalDcEntry): TraeDeviceKeyPair | undefined {
  const entry = resolved ?? canonicalDeviceCenterEntry(storage)
  if (entry === undefined) return undefined
  const encoded = storage[entry.key]
  if (typeof encoded !== 'string' || encoded.trim() === '') return undefined
  try {
    const plaintext = parseTraeAuthValue(encoded)
    const privateKeyPEM = nonEmpty(plaintext['privateKeyPEM'])
    const publicKeyPEM = nonEmpty(plaintext['publicKeyPEM'])
    return privateKeyPEM === undefined || publicKeyPEM === undefined ? undefined : { privateKeyPEM, publicKeyPEM }
  } catch {
    return undefined
  }
}

function osLabel(platform: string): string {
  return platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : platform
}

function deviceCpuName(): string | undefined {
  const model = cpus()[0]?.model
  return model === undefined ? undefined : nonEmpty(model.split(' ')[0])
}

function deviceUserName(): string | undefined {
  try {
    return nonEmpty(userInfo().username)
  } catch {
    return undefined
  }
}

/** 读一份桌面端 `storage.json`，得到真实的安装身份（只读）。 */
export function readTraeIdentity(
  candidate: TraeStorageCandidate,
  options: { platform?: string; home?: string; env?: Record<string, string | undefined> } = {},
): TraeInstallIdentity {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const storage = JSON.parse(readFileSync(candidate.path, 'utf8')) as Record<string, unknown>
  const appRoot = dirname(dirname(dirname(candidate.path)))
  const machineFile = readOptionalText(join(appRoot, 'machineid'))
  const telemetryMachine = nonEmpty(storage['telemetry.machineId'])
  const devDevice = nonEmpty(storage['telemetry.devDeviceId'])
  const dcEntry = canonicalDeviceCenterEntry(storage)
  const machineId = telemetryMachine ?? machineFile
  if (machineId === undefined) throw new Error(`Trae ${candidate.edition} has no stable machine identity`)
  const deviceId = dcEntry?.deviceId ?? devDevice ?? createHash('sha256').update(machineId).digest('hex').slice(0, 32)
  const buildVersion = nonEmpty(storage['iCubeLastVersion'])
  const appName = APP_NAMES[candidate.edition]
  const productPaths: string[] = []
  if (platform === 'darwin') {
    productPaths.push(join('/Applications', `${appName}.app`, 'Contents', 'Resources', 'app', 'product.json'))
  } else if (platform === 'win32') {
    const localRoots = uniqueNonEmpty([env['LOCALAPPDATA'], join(home, 'AppData', 'Local')])
    for (const root of localRoots) for (const spelling of traeWindowsAppNames(candidate.edition)) productPaths.push(join(root, 'Programs', spelling, 'resources', 'app', 'product.json'))
  }
  let product: Record<string, unknown> = {}
  for (const path of productPaths) {
    const parsed = readJsonFileSync(path)
    if (parsed !== undefined) { product = parsed; break }
  }
  const appVersion = nonEmpty(product['appVersion'])
  const deviceBrand = platform === 'darwin' ? nonEmpty(env['TRAE_DEVICE_BRAND']) : undefined
  const deviceCpu = deviceCpuName()
  const osVersion = `${osLabel(platform)} ${release()}`
  const deviceName = deviceUserName()
  const deviceModel = nonEmpty(env['TRAE_DEVICE_MODEL'])
  const deviceKeyPair = deviceKeyPairOf(storage, dcEntry)
  return {
    edition: candidate.edition,
    machineId,
    deviceId,
    ...(appVersion === undefined ? {} : { appVersion }),
    ...(buildVersion === undefined ? {} : { buildVersion }),
    ...(deviceBrand === undefined ? {} : { deviceBrand }),
    ...(deviceCpu === undefined ? {} : { deviceCpu }),
    ...(deviceName === undefined ? {} : { deviceName }),
    ...(deviceModel === undefined ? {} : { deviceModel }),
    ...(deviceKeyPair === undefined ? {} : { deviceKeyPair }),
    osVersion,
    platform,
  }
}

function isFileMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

const STORAGE_MISSING_PREFIX = 'Trae storage was not found'

/** 读 CLI home 的确定性身份（无桌面端安装时的兜底）。 */
export function readTraeCliIdentity(
  edition: TraeEdition,
  options: { platform?: string; home?: string; env?: Record<string, string | undefined> } = {},
): TraeInstallIdentity {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const cliHome = join(home, edition === 'cn' || edition === 'solo' ? '.trae-cn' : '.trae')
  const argv = readJsonFileSync(join(cliHome, 'argv.json'))
  const version = readJsonFileSync(join(cliHome, 'builtin', 'ide_version.json'))
  const crashReporterId = nonEmpty(argv?.['crash-reporter-id'])
  const host = nonEmpty(env['HOSTNAME']) ?? nonEmpty(hostname()) ?? 'unknown-host'
  const user = nonEmpty(env['USER']) ?? nonEmpty(env['USERNAME']) ?? 'unknown-user'
  const deviceId = crashReporterId ?? createHash('sha256').update(`trae-cli\0${host}\0${user}`).digest('hex').slice(0, 32)
  const machineId = createHash('sha256').update(`trae-cli-machine\0${deviceId}\0${host}`).digest('hex')
  const appVersion = nonEmpty(version?.['version'])
  const deviceCpu = deviceCpuName()
  const osVersion = `${osLabel(platform)} ${release()}`
  return {
    edition,
    machineId,
    deviceId,
    ...(appVersion === undefined ? {} : { appVersion }),
    ...(deviceCpu === undefined ? {} : { deviceCpu }),
    osVersion,
    platform,
  }
}

/** 依次尝试桌面端候选（缺失跳过），全缺时退回 CLI 身份；都失败则抛出最后一个错误。 */
export function resolveTraeIdentity(
  candidates: TraeStorageCandidate[],
  edition: TraeEdition,
  options: { platform?: string; home?: string; env?: Record<string, string | undefined> } = {},
): TraeInstallIdentity {
  let lastError: unknown
  let anyPresent = false
  for (const candidate of candidates) {
    if (candidate.source !== 'desktop') continue
    try {
      return readTraeIdentity(candidate, options)
    } catch (error) {
      lastError = error
      if (!isFileMissing(error)) anyPresent = true
    }
  }
  const tried = candidates.filter((c) => c.source === 'desktop').map((item) => item.path).join(' or ')
  if (!anyPresent) {
    try {
      return readTraeCliIdentity(edition, options)
    } catch {
      throw new Error(`${STORAGE_MISSING_PREFIX} (${tried})`)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Trae identity could not be resolved (${tried})`)
}

// ── 签到设备号的真实形态（16 位纯数字）──

const CHECKIN_DEVICE_ID_MIN = 1000000000000000n
const CHECKIN_DEVICE_ID_RANGE = 9000000000000000n

/**
 * 把任意种子映射成上游接受的 16 位数字设备号（`[10^15, 10^16)`）。
 *
 * 参考实现实测：32-hex 形态恒报 9074，真机 `iCubeAuthInfo://icube-dc:<digits>` 是数字。
 * 哈希只负责稳定与区分；只有编码换成数字形态。
 */
export function numericCheckinDeviceIdOf(seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest()
  const value = digest.readBigUInt64BE(0)
  return (CHECKIN_DEVICE_ID_MIN + (value % CHECKIN_DEVICE_ID_RANGE)).toString()
}

/**
 * 一个账号的签到设备号：由设备标识（本机真实 deviceId，手工粘贴时为按账号派生的 id）
 * + 账号 id 派生（16 位数字）。`generation > 0` 表示命中 9074 后的重试代次；
 * 代次参与种子（与参考实现 `checkinRetryDeviceIdOf` 的 `\0retry\0<attempt>` 结构一致），
 * 保证轮换后真的换成一个全新的数字设备号。
 */
export function checkinDeviceIdOf(baseDeviceId: string, accountKey: string, generation = 0): string {
  const attempt = Number.isFinite(generation) && generation > 0 ? Math.floor(generation) : 0
  const base = `trae-checkin\0${baseDeviceId}\0${accountKey}`
  return numericCheckinDeviceIdOf(attempt > 0 ? `${base}\0retry\0${attempt}` : base)
}

// ── 请求头兼容 ──

// ── 请求头（带本机真实身份时）──

export interface TraeIdentityHeaderOptions {
  appId?: string
  /** `ide`（默认）= IDE 请求用 `ider`；`ug` = 积分/签到用 `ug`。 */
  route?: string
}

/**
 * 把本机安装身份转成 Trae 请求头（小写键）。
 * 对照参考实现 `identity.ts` 的 `identityHeaders`：`x-machine-id` / `x-device-id` /
 * `x-device-type`（`mac` / `windows`）/ 版本与系统信息。
 */
export function identityHeaders(identity: TraeInstallIdentity): Record<string, string> {
  const headers: Record<string, string> = {
    'x-machine-id': identity.machineId,
    'x-device-id': identity.deviceId,
    'x-device-type': identity.platform === 'darwin' ? 'mac' : identity.platform === 'win32' ? 'windows' : identity.platform,
    'x-ide-version-type': 'stable',
  }
  if (identity.deviceBrand !== undefined) headers['x-device-brand'] = identity.deviceBrand
  if (identity.deviceCpu !== undefined) headers['x-device-cpu'] = identity.deviceCpu
  if (identity.osVersion !== '') headers['x-os-version'] = identity.osVersion
  const version = identity.appVersion ?? identity.buildVersion
  if (version !== undefined) {
    headers['x-app-version'] = version
    headers['x-ide-version'] = version
  }
  if (identity.buildVersion !== undefined) {
    headers['x-app-version-code'] = identity.buildVersion
    headers['x-ide-version-code'] = identity.buildVersion
  }
  return headers
}

// ── 本机登录态 → 扁平凭据 ──

/** 本机登录态读出来的统一结果（`Trae` 适配器与登录轮询共用）。 */
export interface TraeLocalAuthState {
  /** 来源 edition（cn / sg / solo / solo-sg）。 */
  edition: TraeEdition
  /** 来源文件（storage.json 或 CLI token）。 */
  source: 'desktop' | 'cli'
  /** 扁平凭据，可直接作为 `AccountCredentials` 持久化。 */
  credentials: Record<string, unknown>
}

function toMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 0xe8d4a51000 ? value : value * 1000
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const asNumber = Number(value)
    if (Number.isFinite(asNumber) && asNumber > 0) return asNumber > 0xe8d4a51000 ? asNumber : asNumber * 1000
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return undefined
}

function regionOfEdition(edition: TraeEdition): 'cn' | 'ai' {
  return edition === 'sg' || edition === 'solo-sg' ? 'ai' : 'cn'
}

/**
 * 把桌面端 `storage.json` 解出的凭据明文转成扁平凭据。
 *
 * 桌面端明文（实测 `iCubeAuthInfo://icube.cloudide` 解码后）字段：
 * `token`（access token）、`refreshToken`、`refreshExpiredAt`、`expiredAt`（可选）、
 * `userId`、`account.username`、`userRegion`（对象 `{region, _aiRegion}` 或字符串）、
 * `host`（可选，新版本已不写）。字段名以参考实现 `normalizeTraeCredential` 为准。
 */
export function normalizeTraeCredentials(
  raw: Record<string, unknown>,
  edition: TraeEdition,
  identity: TraeInstallIdentity,
  options: { nowMs?: number } = {},
): Record<string, unknown> {
  const accessToken = nonEmpty(raw['token']) ?? nonEmpty(raw['accessToken']) ?? ''
  if (accessToken === '') throw new Error('Trae local credential has no access token')
  const refreshToken = nonEmpty(raw['refreshToken']) ?? ''
  const expiresAtMs = toMs(raw['expiredAt'] ?? raw['expiresAt'])
  const refreshExpiresAtMs = toMs(raw['refreshExpiredAt'] ?? raw['refreshExpiresAt'])
  const userId = nonEmpty(raw['userId']) ?? ''
  const account = typeof raw['account'] === 'object' && raw['account'] !== null ? (raw['account'] as Record<string, unknown>) : undefined
  const accountName = nonEmpty(account?.['username'])
  const tenant = account?.['tenant_id']
  const tenantId = typeof tenant === 'string' ? nonEmpty(tenant) : typeof tenant === 'number' ? String(tenant) : undefined
  const userRegionRaw = raw['userRegion']
  const userRegion = typeof userRegionRaw === 'object' && userRegionRaw !== null
    ? nonEmpty((userRegionRaw as Record<string, unknown>)['region'])
    : nonEmpty(userRegionRaw)
  const saas = account?.['saasBootConfig']
  const apiHost = typeof saas === 'object' && saas !== null ? nonEmpty((saas as Record<string, unknown>)['apiHost']) : undefined
  const host = nonEmpty(raw['host']) ?? apiHost
  const expiresAt = expiresAtMs ?? jwtExpiresAtMs(accessToken)
  return {
    token: accessToken,
    ...(refreshToken === '' ? {} : { refreshToken }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAt: refreshExpiresAtMs }),
    uid: userId,
    ...(accountName === undefined ? {} : { account: accountName }),
    ...(tenantId === undefined ? {} : { enterprise_id: tenantId }),
    ...(userRegion === undefined ? {} : { userRegion }),
    ...(host === undefined ? {} : { host }),
    machine_id: identity.machineId,
    device_id: identity.deviceId,
    edition,
    source: 'local',
    accountKey: userId,
  }
}

/**
 * 读取本机 Trae 登录态（只读）。
 *
 * @param editionFilter 限定 edition（例如只认 CN）；省略则按候选顺序取第一个有效者
 * @returns 读到的凭据；没有任何有效登录态时返回 `undefined`（不抛错，供轮询用）
 */
export function readTraeLocalAuth(
  options: {
    platform?: string
    home?: string
    env?: Record<string, string | undefined>
    editionFilter?: readonly TraeEdition[]
    nowMs?: number
  } = {},
): TraeLocalAuthState | undefined {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const candidates = traeStorageCandidates(platform, home, env)
    .filter((candidate) => options.editionFilter === undefined || options.editionFilter.includes(candidate.edition))
  for (const candidate of candidates) {
    if (candidate.source === 'desktop') {
      try {
        const text = readFileSync(candidate.path, 'utf8')
        const raw = parseTraeStorageDocument(text)
        // 身份读取只解同文件；失败说明该安装不完整，跳过
        const identity = readTraeIdentity(candidate, { platform, home, env })
        const credentials = normalizeTraeCredentials(raw, candidate.edition, identity, options)
        if (typeof credentials['token'] === 'string' && credentials['token'] !== '') {
          return { edition: candidate.edition, source: 'desktop', credentials }
        }
      } catch {
        // 该候选缺失/损坏 → 下一个
      }
    } else {
      try {
        const text = readFileSync(candidate.path, 'utf8')
        const cli = parseTraeCliToken(text)
        const identity = readTraeCliIdentity(candidate.edition === 'sg' ? 'sg' : 'cn', { platform, home, env })
        const credentials: Record<string, unknown> = {
          token: cli.accessToken,
          uid: cli.userId,
          ...(cli.expiresAtMs === undefined ? {} : { expiresAt: cli.expiresAtMs }),
          machine_id: identity.machineId,
          device_id: identity.deviceId,
          edition: candidate.edition,
          source: 'local-cli',
          accountKey: cli.userId,
        }
        return { edition: candidate.edition, source: 'cli', credentials }
      } catch {
        // CLI 文件缺失/损坏 → 下一个
      }
    }
  }
  return undefined
}
