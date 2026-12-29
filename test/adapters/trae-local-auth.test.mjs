/**
 * Trae 本机登录态 / 自动续期 / 适配器登录的回归测试。
 *
 * 全程离线：不访问任何真实上游、不读取真实账号目录（临时目录 + 注入的替身）。
 * 参考实现 `dsh-connect-trae` 的协议事实：存储密文头 / 盐、v3 ExchangeToken
 * 的 DeviceProof 签名原文、旧契约回退、16 位数字签到设备号。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createHash, generateKeyPairSync, randomBytes, verify as cryptoVerify } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  TRAE_AUTH_STORAGE_KEY,
  ICUBE_DC_PREFIX,
  decryptTraeStorageValue,
  parseTraeAuthValue,
  parseTraeStorageDocument,
  parseTraeCliToken,
  traeStorageCandidates,
  canonicalDeviceCenterEntry,
  deviceKeyPairOf,
  readTraeIdentity,
  readTraeLocalAuth,
  normalizeTraeCredentials,
  numericCheckinDeviceIdOf,
  checkinDeviceIdOf,
  identityHeaders,
} from '../../lib/vendor/trae/trae-local-auth.js'
import {
  TRAE_EXCHANGE_TOKEN_PATH,
  TRAE_LEGACY_EXCHANGE_TOKEN_PATH,
  TRAE_DESKTOP_CLIENT_ID,
  TRAE_SOLO_CLIENT_ID,
  traeDeviceProofMessage,
  signTraeDeviceProof,
  buildTraeLegacyRefreshBody,
  parseTraeRefreshOutcome,
  traeRefreshErrorCode,
  traeRefreshHostOf,
  refreshTraeCredential,
} from '../../lib/vendor/trae/trae-refresh.js'
import { TraeAdapter } from '../../lib/adapters/trae.js'
import {
  buildTraeOAuthUrl,
  parseTraeOAuthCallbackDetailed,
  startTraeOAuthFlow,
  traeOAuthTraceId,
  TRAE_OAUTH_CLIENT_ID,
} from '../../lib/vendor/trae/trae-oauth.js'

// ───────────────────────── 测试脚手架 ─────────────────────────

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC_LOCAL_AUTH = readFileSync(join(HERE, '..', '..', 'src', 'vendor', 'trae', 'trae-local-auth.ts'), 'utf8')

const silent = {
  debug() {}, info() {}, warn() {}, error() {},
  child() { return silent },
}

function memoryCache() {
  const store = new Map()
  return {
    get(key) { return store.get(key)?.value },
    set(key, value) { store.set(key, { value }) },
    delete(key) { store.delete(key) },
    keys() { return [...store.keys()] },
  }
}

const NOW = 1_760_000_000_000

function makeCtx({ route, fetchImpl } = {}) {
  const calls = []
  const ctx = {
    calls,
    config: {
      id: 'trae',
      name: 'Trae',
      upstream: {},
      credits: { unit: 'credits', baselineUsdPerMTok: 1, round: 2 },
      requestTimeoutMs: 30_000,
    },
    log: silent,
    cache: memoryCache(),
    now: () => NOW,
    async http(url, init) {
      calls.push({ url, init })
      if (route === undefined) {
        return { ok: false, status: 500, kind: 'server', headers: new Headers(), body: undefined, text: '' }
      }
      return route(url, init)
    },
  }
  if (fetchImpl !== undefined) ctx.fetch = fetchImpl
  return ctx
}

function account(credentials = { token: 'FAKE.TOKEN.X', uid: '1234567890' }, id = 'trae:a1') {
  return {
    id,
    agentId: 'trae',
    label: 'a1',
    credentials,
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  }
}

function ok(body) {
  return { ok: true, status: 200, kind: 'none', headers: new Headers(), body, text: '' }
}

function fail(status, text = '', kind = 'none') {
  return { ok: false, status, kind, headers: new Headers(), body: undefined, text, message: text || `HTTP ${status}` }
}

/** 生成一对真实 RSA 密钥（PEM），用于 DeviceProof 签名验证。 */
function rsaKeyPair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
}

/** 从源码里取出四组盐（生产不导出它们，只用于在测试里复现加密做往返验证）。 */
function saltOf(name) {
  const m = SRC_LOCAL_AUTH.match(new RegExp(`const ${name} = Uint8Array\\.from\\(\\[([\\s\\S]*?)\\]\\)`))
  assert.ok(m, `源码里找不到 ${name}`)
  // 数组尾部的逗号 split 后有一个空串，要先滤掉（否则 Number('') === 0 会多出一个字节）。
  const values = m[1].split(',').map((s) => s.trim()).filter((s) => s !== '').map(Number)
  assert.equal(values.length, 64, `${name} 应为 64 字节`)
  return Uint8Array.from(values)
}

function xorBytes(a, b) {
  return Buffer.from(a.map((value, index) => value ^ (b[index] ?? 0)))
}

/** 按参考格式构造一份 `iCubeAuthInfo://icube.cloudide` 密文（[6 头][32 random][AES-128-CBC]）。 */
function encryptTraeValue(plaintext, { privateType = false } = {}) {
  const header = privateType ? Buffer.from([18, 57, 32, 32, 2, 3]) : Buffer.from([116, 99, 5, 16, 0, 0])
  const salt = privateType ? xorBytes(saltOf('SALT_C'), saltOf('SALT_D')) : xorBytes(saltOf('SALT_A'), saltOf('SALT_B'))
  const random = randomBytes(32)
  const first = createHash('sha512').update(random).digest()
  const derived = createHash('sha512').update(Buffer.concat([first, salt])).digest()
  const cipher = createCipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32))
  const data = Buffer.from(plaintext, 'utf8')
  const digest = createHash('sha512').update(data).digest()
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([digest, data])), cipher.final()])
  return Buffer.concat([header, random, encrypted]).toString('base64')
}

/** 只按算法加密（可控制是否预置 sha512 摘要头），用于验证解密端的长度/完整性校验分支。 */
function encryptTraeRaw(plaintext, { prependDigest }) {
  const header = Buffer.from([116, 99, 5, 16, 0, 0])
  const salt = xorBytes(saltOf('SALT_A'), saltOf('SALT_B'))
  const random = randomBytes(32)
  const first = createHash('sha512').update(random).digest()
  const derived = createHash('sha512').update(Buffer.concat([first, salt])).digest()
  const cipher = createCipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32))
  const data = Buffer.from(plaintext, 'utf8')
  const body = prependDigest ? Buffer.concat([createHash('sha512').update(data).digest(), data]) : data
  const encrypted = Buffer.concat([cipher.update(body), cipher.final()])
  return Buffer.concat([header, random, encrypted]).toString('base64')
}

/** 造一个三段式 JWT（不签名，只用 payload）。 */
function fakeJwt(payload) {
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc(payload)}.sig`
}

// ═══════════════════════ 一、存储解密与解析 ═══════════════════════

test('存储密文：aes 与 aes-private 两种头都能解回明文（自造密文往返）', () => {
  const plaintext = JSON.stringify({ token: 'T1', refreshToken: 'RT1', userId: 'u1' })
  for (const privateType of [false, true]) {
    const encoded = encryptTraeValue(plaintext, { privateType })
    assert.equal(decryptTraeStorageValue(encoded), plaintext)
    assert.deepEqual(parseTraeAuthValue(encoded), { token: 'T1', refreshToken: 'RT1', userId: 'u1' })
  }
  // 明文 JSON（测试/旧格式）直接解析，不走解密。
  assert.deepEqual(parseTraeAuthValue('  {"token":"x"}  '), { token: 'x' })
})

test('存储密文：过短、未知头、被篡改都会明确报错', () => {
  assert.throws(() => decryptTraeStorageValue(Buffer.alloc(60).toString('base64')), /Trae auth ciphertext is too short/)
  assert.throws(() => decryptTraeStorageValue(Buffer.alloc(140).toString('base64')), /unsupported Trae auth encryption header/)

  const encoded = encryptTraeValue(JSON.stringify({ token: 'T' }))
  const raw = Buffer.from(encoded, 'base64')
  raw[raw.length - 1] ^= 0xff // 改坏密文最后一块
  assert.throws(() => decryptTraeStorageValue(raw.toString('base64')))

  // 不预置 sha512 摘要头（内容被改但填充仍合法）：CBC 填充校验过得了，但完整性校验必须拒绝。
  // 注：PKCS7 填充下合法解密的明文至少 1 字节密文块（16B），而外层 `length <= 102` 已挡住更短的密文，
  // 所以「明文不足 64 字节」分支只在极端构造下可达；这里验证真实可达的路径——摘要不匹配。
  const wrongDigest = encryptTraeRaw('x'.repeat(100), { prependDigest: false })
  assert.throws(() => decryptTraeStorageValue(wrongDigest), /Trae auth integrity check failed/)
  // 合法密文但正文被整体换成另一份（摘要与正文对不上）同样被拒。
  const rawTiny = encryptTraeRaw('short', { prependDigest: false })
  assert.throws(() => decryptTraeStorageValue(rawTiny), /Trae auth (ciphertext is too short|integrity check failed)/)
})

test('parseTraeAuthValue / parseTraeStorageDocument：空值与缺失 key 的报错', () => {
  assert.throws(() => parseTraeAuthValue('   '), /Trae auth value is empty/)
  // 非 '{' 开头的值被当成密文（先做 base64/长度校验），不会误当 JSON。
  assert.throws(() => parseTraeAuthValue('[1,2]'), /Trae auth ciphertext is too short/)
  // 以 '{' 开头但不是对象（数组/数字）→ 不会误当密文，直接报 JSON 解析错误。
  assert.throws(() => parseTraeAuthValue('{"a":'), SyntaxError)
  assert.throws(() => parseTraeAuthValue('{not json}'), SyntaxError)
  assert.throws(() => parseTraeStorageDocument('[]'), /Trae storage document must be an object/)
  assert.throws(() => parseTraeStorageDocument('{}'), /Trae storage document has no iCubeAuthInfo:\/\/icube\.cloudide/)
  assert.deepEqual(
    parseTraeStorageDocument(JSON.stringify({ [TRAE_AUTH_STORAGE_KEY]: '{"token":"a"}' })),
    { token: 'a' },
  )
})

test('parseTraeCliToken：裸 JWT / 信封 / 各种坏输入', () => {
  const jwt = fakeJwt({ data: { user_id: 'u-cli' }, exp: 1_800_000_000 })
  assert.deepEqual(parseTraeCliToken(jwt), { accessToken: jwt, userId: 'u-cli', expiresAtMs: 1_800_000_000_000 })
  assert.equal(parseTraeCliToken(JSON.stringify({ token: jwt })).userId, 'u-cli')
  assert.equal(parseTraeCliToken(JSON.stringify({ jwt })).userId, 'u-cli', '信封字段名 jwt 也认')
  // 没有 exp 时不编一个过期时间。
  const noExp = fakeJwt({ data: { user_id: 'u2' } })
  assert.deepEqual(parseTraeCliToken(noExp), { accessToken: noExp, userId: 'u2' })

  assert.throws(() => parseTraeCliToken('  '), /Trae CLI token file is empty/)
  assert.throws(() => parseTraeCliToken('{}'), /Trae CLI token document has no token field/)
  assert.throws(() => parseTraeCliToken('a.b'), /Trae CLI token is not a three-part JWT/)
  assert.throws(() => parseTraeCliToken('a.!!!.c'), /Trae CLI token payload is not decodable JSON/)
  assert.throws(() => parseTraeCliToken(fakeJwt({ data: {} })), /Trae CLI token has no data\.user_id claim/)
})

// ═══════════════════════ 二、候选路径 / 安装身份 / 本机读取 ═══════════════════════

test('候选路径：按平台给出桌面端（优先）与 CLI 位置', () => {
  const win = traeStorageCandidates('win32', 'C:\\Users\\u', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' })
  const desktop = win.filter((c) => c.source === 'desktop')
  assert.ok(desktop.some((c) => c.edition === 'cn' && c.path === join('C:\\Users\\u\\AppData\\Roaming', 'Trae CN', 'User', 'globalStorage', 'storage.json')))
  assert.ok(desktop.some((c) => c.edition === 'solo' && c.path.includes('TRAE SOLO CN')))
  // 桌面端在前、CLI 在后；CLI 只探测 cn / sg。
  const firstCli = win.findIndex((c) => c.source === 'cli')
  assert.ok(firstCli > 0 && win.slice(0, firstCli).every((c) => c.source === 'desktop'))
  assert.ok(win.some((c) => c.source === 'cli' && c.edition === 'cn' && c.path.endsWith(join('.trae-cn', 'trae-jwt-token'))))
  assert.ok(win.some((c) => c.source === 'cli' && c.edition === 'sg' && c.path.endsWith(join('.trae', 'trae-jwt-token'))))

  const mac = traeStorageCandidates('darwin', '/Users/u', {})
  const macCn = mac.find((c) => c.source === 'desktop' && c.edition === 'cn')
  assert.ok(macCn !== undefined, 'macOS 必须列出 CN 桌面端候选')
  assert.equal(macCn.path, join('/Users/u', 'Library', 'Application Support', 'Trae CN', 'User', 'globalStorage', 'storage.json'))
  const linux = traeStorageCandidates('linux', '/home/u', { XDG_CONFIG_HOME: '/home/u/.config' })
  const linuxCn = linux.find((c) => c.source === 'desktop' && c.edition === 'cn')
  assert.ok(linuxCn !== undefined, 'Linux 必须列出 CN 桌面端候选')
  assert.ok(linuxCn.path.startsWith(join('/home/u', '.config')), `Linux 候选应在 XDG_CONFIG_HOME 下：${linuxCn.path}`)
})

test('设备中心条目：优先唯一的纯数字后缀；密钥对从明文/密文里解出', () => {
  const keys = rsaKeyPair()
  const pairJson = JSON.stringify({ privateKeyPEM: keys.privateKey, publicKeyPEM: keys.publicKey })
  // 同时有 aha- 前缀的 ldid 与纯数字 did：选纯数字那个。
  const storage = {
    [`${ICUBE_DC_PREFIX}aha-abc`]: 'not-json',
    [`${ICUBE_DC_PREFIX}1651940971254266`]: encryptTraeValue(pairJson),
  }
  const entry = canonicalDeviceCenterEntry(storage)
  assert.deepEqual(entry, { key: `${ICUBE_DC_PREFIX}1651940971254266`, deviceId: '1651940971254266' })
  // 库会把 PEM 两端空白 trim 掉（`nonEmpty`），签名/验签不受影响。
  assert.deepEqual(deviceKeyPairOf(storage), { privateKeyPEM: keys.privateKey.trim(), publicKeyPEM: keys.publicKey.trim() })

  // 只有一个带后缀的条目时（哪怕不是纯数字）也认它。
  assert.equal(canonicalDeviceCenterEntry({ [`${ICUBE_DC_PREFIX}abc`]: 'x' })?.deviceId, 'abc')
  // 两个非数字条目：无法判断 → undefined；密钥对也拿不到。
  assert.equal(canonicalDeviceCenterEntry({ [`${ICUBE_DC_PREFIX}a`]: 'x', [`${ICUBE_DC_PREFIX}b`]: 'y' }), undefined)
  assert.equal(deviceKeyPairOf(storage, { key: `${ICUBE_DC_PREFIX}missing`, deviceId: 'x' }), undefined)
  // 密钥字段缺失 / 损坏 → undefined（不抛）。
  assert.equal(deviceKeyPairOf({ [`${ICUBE_DC_PREFIX}1`]: '{"privateKeyPEM":"x"}' }), undefined)
  assert.equal(deviceKeyPairOf({ [`${ICUBE_DC_PREFIX}1`]: 'garbage' }), undefined)
})

function makeTraeHome() {
  const home = mkdtempSync(join(tmpdir(), 'trae-local-auth-'))
  const appdata = join(home, 'AppData', 'Roaming')
  const localappdata = join(home, 'AppData', 'Local')
  const env = { APPDATA: appdata, LOCALAPPDATA: localappdata, USERPROFILE: home }
  return { home, appdata, localappdata, env }
}

function writeDesktopStorage({ home, appdata, localappdata }, fields, { appVersion = '3.0.0' } = {}) {
  const dir = join(appdata, 'Trae CN', 'User', 'globalStorage')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'storage.json'), JSON.stringify(fields))
  const productDir = join(localappdata, 'Programs', 'Trae CN', 'resources', 'app')
  mkdirSync(productDir, { recursive: true })
  writeFileSync(join(productDir, 'product.json'), JSON.stringify({ appVersion }))
}

test('readTraeIdentity：机器标识、设备号优先取设备中心条目、可带出密钥对', () => {
  const env = makeTraeHome()
  try {
    const keys = rsaKeyPair()
    writeDesktopStorage(env, {
      'telemetry.machineId': 'm'.repeat(32),
      'telemetry.devDeviceId': 'd'.repeat(32),
      'iCubeLastVersion': '2.3.72447',
      [`${ICUBE_DC_PREFIX}1651940971254266`]: encryptTraeValue(JSON.stringify({ privateKeyPEM: keys.privateKey, publicKeyPEM: keys.publicKey })),
    })
    const candidates = traeStorageCandidates('win32', env.home, env.env).filter((c) => c.edition === 'cn' && c.source === 'desktop')
    const identity = readTraeIdentity(candidates[0], { platform: 'win32', home: env.home, env: env.env })
    assert.equal(identity.machineId, 'm'.repeat(32))
    assert.equal(identity.deviceId, '1651940971254266', '有 icube-dc 条目时用它，而不是 32-hex 遥测号')
    assert.equal(identity.appVersion, '3.0.0')
    assert.equal(identity.buildVersion, '2.3.72447')
    assert.deepEqual(identity.deviceKeyPair, { privateKeyPEM: keys.privateKey.trim(), publicKeyPEM: keys.publicKey.trim() })

    const headers = identityHeaders(identity)
    assert.equal(headers['x-machine-id'], 'm'.repeat(32))
    assert.equal(headers['x-device-id'], '1651940971254266')
    assert.equal(headers['x-device-type'], 'windows')
    assert.equal(headers['x-app-version'], '3.0.0')
    assert.equal(headers['x-ide-version-code'], '2.3.72447')
    assert.equal(headers['x-ide-version-type'], 'stable')

    // 没有 machineId / machineid 文件 → 明确抛错（而不是编一个）。
    writeDesktopStorage(env, { 'telemetry.devDeviceId': 'd'.repeat(32) })
    assert.throws(
      () => readTraeIdentity(candidates[0], { platform: 'win32', home: env.home, env: env.env }),
      /Trae cn has no stable machine identity/,
    )
  } finally {
    rmSync(env.home, { recursive: true, force: true })
  }
})

test('readTraeLocalAuth：从临时 storage.json（密文）读出扁平凭据；缺文件返回 undefined', () => {
  const env = makeTraeHome()
  try {
    const raw = {
      token: 'ACCESS.1',
      refreshToken: 'REFRESH.1',
      refreshExpiredAt: 1_900_000_000_000,
      expiredAt: 1_800_000_000_000,
      userId: '1651940971254266',
      account: { username: 'alice', tenant_id: 42 },
      userRegion: { region: 'CN', _aiRegion: 'CN' },
    }
    writeDesktopStorage(env, {
      'telemetry.machineId': 'm'.repeat(32),
      'telemetry.devDeviceId': 'd'.repeat(32),
      [TRAE_AUTH_STORAGE_KEY]: encryptTraeValue(JSON.stringify(raw)),
    })
    const local = readTraeLocalAuth({ platform: 'win32', home: env.home, env: env.env, editionFilter: ['cn', 'solo'] })
    assert.equal(local.edition, 'cn')
    assert.equal(local.source, 'desktop')
    const creds = local.credentials
    assert.equal(creds.token, 'ACCESS.1')
    assert.equal(creds.refreshToken, 'REFRESH.1')
    assert.equal(creds.expiresAt, 1_800_000_000_000)
    assert.equal(creds.refreshExpiresAt, 1_900_000_000_000)
    assert.equal(creds.uid, '1651940971254266')
    assert.equal(creds.account, 'alice')
    assert.equal(creds.enterprise_id, '42')
    assert.equal(creds.userRegion, 'CN')
    assert.equal(creds.edition, 'cn')
    assert.equal(creds.source, 'local')
    assert.equal(creds.accountKey, '1651940971254266')
    assert.equal(creds.machine_id, 'm'.repeat(32))
    assert.equal(creds.device_id, 'd'.repeat(32))

    // 只要 sg 系 → 找不到（cn 的登录态不会被误读）。
    assert.equal(readTraeLocalAuth({ platform: 'win32', home: env.home, env: env.env, editionFilter: ['sg'] }), undefined)
  } finally {
    rmSync(env.home, { recursive: true, force: true })
  }
  // 全新空目录：返回 undefined，不抛。
  const empty = mkdtempSync(join(tmpdir(), 'trae-empty-'))
  try {
    assert.equal(readTraeLocalAuth({ platform: 'win32', home: empty, env: { APPDATA: join(empty, 'x'), USERPROFILE: empty } }), undefined)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})

test('readTraeLocalAuth：只有 CLI token 时走 CLI 路径（source=cli / local-cli）', () => {
  const home = mkdtempSync(join(tmpdir(), 'trae-cli-'))
  try {
    const cliDir = join(home, '.trae-cn')
    mkdirSync(cliDir, { recursive: true })
    const jwt = fakeJwt({ data: { user_id: 'u-cli' }, exp: 1_800_000_000 })
    writeFileSync(join(cliDir, 'trae-jwt-token'), jwt)
    const local = readTraeLocalAuth({ platform: 'win32', home, env: { USERPROFILE: home }, editionFilter: ['cn'] })
    assert.equal(local.edition, 'cn')
    assert.equal(local.source, 'cli')
    assert.equal(local.credentials.token, jwt)
    assert.equal(local.credentials.uid, 'u-cli')
    assert.equal(local.credentials.expiresAt, 1_800_000_000_000)
    assert.equal(local.credentials.source, 'local-cli')
    assert.equal(local.credentials.edition, 'cn')
    // CLI 身份没有桌面端 machineid：machine_id 是 sha256 的 64 hex，device_id 是派生出来的标识。
    assert.match(local.credentials.machine_id, /^[0-9a-f]{64}$/)
    assert.ok(local.credentials.device_id.length > 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('normalizeTraeCredentials：缺 token 抛错；ISO 过期时间与 host 兜底', () => {
  const identity = { edition: 'cn', machineId: 'm'.repeat(32), deviceId: 'd'.repeat(32), osVersion: 'Windows', platform: 'win32' }
  assert.throws(() => normalizeTraeCredentials({}, 'cn', identity), /Trae local credential has no access token/)
  const out = normalizeTraeCredentials(
    {
      accessToken: 'AT',
      expiredAt: '2027-01-01T00:00:00.000Z',
      refreshToken: 'RT',
      userId: 'u9',
      account: { username: 'bob', saasBootConfig: { apiHost: 'https://host.example' } },
    },
    'solo',
    identity,
  )
  assert.equal(out.token, 'AT')
  assert.equal(out.expiresAt, Date.parse('2027-01-01T00:00:00.000Z'))
  assert.equal(out.host, 'https://host.example')
  assert.equal(out.edition, 'solo')
  assert.equal(out.source, 'local')
})

test('签到设备号：16 位纯数字、确定性、代次与账号都参与派生', () => {
  const base = numericCheckinDeviceIdOf('seed')
  assert.match(base, /^\d{16}$/)
  assert.ok(BigInt(base) >= 10n ** 15n && BigInt(base) < 10n ** 16n)
  assert.equal(numericCheckinDeviceIdOf('seed'), base)

  const a = checkinDeviceIdOf('d'.repeat(32), 'u1')
  assert.match(a, /^\d{16}$/)
  assert.equal(checkinDeviceIdOf('d'.repeat(32), 'u1', 0), a)
  assert.equal(checkinDeviceIdOf('d'.repeat(32), 'u1', -3), a, '负数代次按 0 处理')
  const rotated = checkinDeviceIdOf('d'.repeat(32), 'u1', 1)
  assert.notEqual(rotated, a)
  assert.match(rotated, /^\d{16}$/)
  assert.notEqual(checkinDeviceIdOf('d'.repeat(32), 'u2'), a)
  assert.notEqual(checkinDeviceIdOf('e'.repeat(32), 'u1'), a)
})

// ═══════════════════════ 三、刷新协议（trae-refresh） ═══════════════════════

test('DeviceProof：六段换行原文 + RSA SHA-256 签名可被公钥验证', () => {
  const keys = rsaKeyPair()
  const msg = traeDeviceProofMessage({
    path: TRAE_EXCHANGE_TOKEN_PATH,
    clientId: TRAE_DESKTOP_CLIENT_ID,
    refreshToken: 'RT',
    timestamp: 1_700_000_000,
    nonce: 'abcd',
  })
  assert.equal(msg, ['POST', '/trae/api/v3/oauth/ExchangeToken', 'ono9krqynydwx5', 'RT', '1700000000', 'abcd'].join('\n'))
  assert.equal(msg.split('\n').length, 6, '必须是 6 段换行，而不是空格')

  const proof = signTraeDeviceProof({
    path: TRAE_EXCHANGE_TOKEN_PATH,
    clientId: TRAE_DESKTOP_CLIENT_ID,
    refreshToken: 'RT',
    privateKeyPEM: keys.privateKey,
    timestamp: 1_700_000_000,
    nonce: 'abcd',
  })
  assert.equal(proof.Timestamp, 1_700_000_000)
  assert.equal(proof.Nonce, 'abcd')
  const ok = cryptoVerify('sha256', Buffer.from(msg), keys.publicKey, Buffer.from(proof.Signature, 'base64'))
  assert.equal(ok, true, '签名必须能用公钥验证通过')
  // 篡改 refreshToken 的原文应验签失败。
  const wrong = traeDeviceProofMessage({
    path: TRAE_EXCHANGE_TOKEN_PATH,
    clientId: TRAE_DESKTOP_CLIENT_ID,
    refreshToken: 'RT2',
    timestamp: 1_700_000_000,
    nonce: 'abcd',
  })
  assert.equal(cryptoVerify('sha256', Buffer.from(wrong), keys.publicKey, Buffer.from(proof.Signature, 'base64')), false)
})

test('traeRefreshHostOf / 错误码读取 / 结果解析', () => {
  assert.equal(traeRefreshHostOf({ refreshToken: 'rt', edition: 'cn' }), 'https://api.trae.cn')
  assert.equal(traeRefreshHostOf({ refreshToken: 'rt', edition: 'solo' }), 'https://api.trae.cn')
  assert.equal(traeRefreshHostOf({ refreshToken: 'rt', edition: 'cn', host: ' https://h.example ' }), 'https://h.example')
  assert.throws(() => traeRefreshHostOf({ refreshToken: 'rt', edition: 'sg' }), /Trae refresh host is missing/)
  assert.throws(() => traeRefreshHostOf({ refreshToken: 'rt', edition: 'weird' }), /Trae refresh host is missing/)

  assert.equal(traeRefreshErrorCode({ ResponseMetadata: { Error: { Code: 20103 } } }), '20103')
  assert.equal(traeRefreshErrorCode({ responseMetadata: { error: { code: 'E1' } } }), 'E1')
  assert.equal(traeRefreshErrorCode({}), undefined)
  assert.equal(traeRefreshErrorCode(null), undefined)

  // 正常响应：TokenExpireAt 毫秒；
  const out = parseTraeRefreshOutcome(
    { Result: { Token: 'NEW', TokenExpireAt: 1_900_000_000_000, RefreshToken: 'RT2', RefreshExpireAt: 1_910_000_000_000 } },
    'L',
  )
  assert.deepEqual(out, { accessToken: 'NEW', refreshToken: 'RT2', expiresAtMs: 1_900_000_000_000, refreshExpiresAtMs: 1_910_000_000_000 })
  // 秒级时间戳自动 ×1000；RefreshToken 为空 / RefreshExpireAt 缺失时不带这两个字段。
  const out2 = parseTraeRefreshOutcome({ result: { token: 'NEW2', tokenExpireAt: '1900000000', refreshToken: '' } }, 'L')
  assert.deepEqual(out2, { accessToken: 'NEW2', expiresAtMs: 1_900_000_000_000 })
  // ISO 字符串过期时间也认。
  assert.equal(parseTraeRefreshOutcome({ Result: { Token: 'N3', TokenExpireAt: '2027-01-01T00:00:00.000Z' } }, 'L').expiresAtMs, Date.parse('2027-01-01T00:00:00.000Z'))

  assert.throws(() => parseTraeRefreshOutcome({ Result: {} }, 'L'), /^Error: L returned no token$/)
  assert.throws(
    () => parseTraeRefreshOutcome({ Result: {}, ResponseMetadata: { Error: { Code: 20103 } } }, 'L'),
    /L returned no token \(upstream code 20103\)/,
  )
  assert.throws(() => parseTraeRefreshOutcome({ Result: { Token: 'N' } }, 'L'), /L returned an invalid expiry/)
  assert.throws(() => parseTraeRefreshOutcome('not-json', 'L'), /L returned no token/)
})

test('buildTraeLegacyRefreshBody：旧契约字段（ClientSecret 为 "-"、带 UserID）', () => {
  assert.deepEqual(buildTraeLegacyRefreshBody({ refreshToken: 'RT', userId: 'u1' }, TRAE_DESKTOP_CLIENT_ID), {
    ClientID: 'ono9krqynydwx5',
    ClientSecret: '-',
    RefreshToken: 'RT',
    UserID: 'u1',
  })
})

test('refreshTraeCredential：有设备密钥对 → v3 带 DeviceProof 签名；body 完整可验签', async () => {
  const keys = rsaKeyPair()
  const calls = []
  const http = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, body: { Result: { Token: 'NEW', TokenExpireAt: 1_900_000_000_000, RefreshToken: 'RT2', RefreshExpireAt: 1_910_000_000_000 } } }
  }
  const outcome = await refreshTraeCredential(
    { refreshToken: 'RT1', userId: 'u1', edition: 'cn' },
    {
      http,
      platform: 'win32',
      timestamp: 1_700_000_000,
      nonce: 'nonce-1',
      device: {
        deviceId: '1651940971254266',
        machineId: 'm'.repeat(32),
        deviceName: 'pc',
        appVersion: '3.0.0',
        osVersion: 'Windows 11',
        deviceKeyPair: { privateKeyPEM: keys.privateKey, publicKeyPEM: keys.publicKey },
      },
    },
  )
  assert.equal(outcome.accessToken, 'NEW')
  assert.equal(outcome.refreshToken, 'RT2')
  assert.equal(outcome.expiresAtMs, 1_900_000_000_000)
  assert.equal(calls.length, 1, 'v3 成功就不该再试旧契约')
  assert.equal(calls[0].url, `https://api.trae.cn${TRAE_EXCHANGE_TOKEN_PATH}`)
  assert.equal(calls[0].init.method, 'POST')
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.ClientID, TRAE_DESKTOP_CLIENT_ID)
  assert.equal(body.ClientSecret, '')
  assert.equal(body.RefreshToken, 'RT1')
  assert.equal(body.IDEVersion, '3.0.0')
  assert.equal(body.DeviceInfo.DeviceID, '1651940971254266')
  assert.equal(body.DeviceInfo.MachineID, 'm'.repeat(32))
  assert.equal(body.DeviceInfo.PlatformCode, 'IDE_PC')
  assert.equal(body.DeviceInfo.DeviceType, 'PC')
  assert.equal(body.DeviceInfo.OSInfo, 'windows')
  assert.equal(body.DeviceInfo.OSVersion, 'Windows 11')
  assert.equal(body.DeviceInfo.DevicePublicKey, keys.publicKey)
  // 用公钥按六段原文验证 DeviceProof。
  const msg = traeDeviceProofMessage({
    path: TRAE_EXCHANGE_TOKEN_PATH,
    clientId: TRAE_DESKTOP_CLIENT_ID,
    refreshToken: 'RT1',
    timestamp: body.DeviceProof.Timestamp,
    nonce: body.DeviceProof.Nonce,
  })
  assert.equal(body.DeviceProof.Timestamp, 1_700_000_000)
  assert.equal(body.DeviceProof.Nonce, 'nonce-1')
  assert.equal(cryptoVerify('sha256', Buffer.from(msg), keys.publicKey, Buffer.from(body.DeviceProof.Signature, 'base64')), true)
})

test('refreshTraeCredential：无密钥对 → 只走旧契约；solo 用 SOLO ClientID；host 去尾斜杠', async () => {
  const calls = []
  const http = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, body: { Result: { Token: 'LEGACY-NEW', TokenExpireAt: 1_900_000_000_000 } } }
  }
  const outcome = await refreshTraeCredential(
    { refreshToken: 'RT', userId: 'u-solo', edition: 'solo', host: 'https://custom.example/' },
    { http, platform: 'darwin', device: { deviceId: '1', machineId: '2' } },
  )
  assert.equal(outcome.accessToken, 'LEGACY-NEW')
  assert.equal(outcome.refreshToken, undefined)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `https://custom.example${TRAE_LEGACY_EXCHANGE_TOKEN_PATH}`)
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.ClientID, TRAE_SOLO_CLIENT_ID)
  assert.equal(body.ClientSecret, '-')
  assert.equal(body.UserID, 'u-solo')
})

test('refreshTraeCredential：v3 失败（HTTP 错 / 200 但无 token）都回退旧契约；全失败汇总报错', async () => {
  const keys = rsaKeyPair()
  const device = { deviceId: '1', machineId: '2', deviceKeyPair: { privateKeyPEM: keys.privateKey, publicKeyPEM: keys.publicKey } }

  const urls = []
  const httpFallback = async (url) => {
    urls.push(url)
    if (url.endsWith(TRAE_EXCHANGE_TOKEN_PATH)) return { ok: false, status: 503, text: 'unavailable' }
    return { ok: true, status: 200, body: { Result: { Token: 'FROM-LEGACY', TokenExpireAt: 1_900_000_000_000 } } }
  }
  const okOutcome = await refreshTraeCredential({ refreshToken: 'RT', userId: 'u', edition: 'cn' }, { http: httpFallback, device, platform: 'win32' })
  assert.equal(okOutcome.accessToken, 'FROM-LEGACY')
  assert.equal(urls.length, 2)
  assert.ok(urls[0].endsWith(TRAE_EXCHANGE_TOKEN_PATH))
  assert.ok(urls[1].endsWith(TRAE_LEGACY_EXCHANGE_TOKEN_PATH))

  // v3 返回 HTTP 200 但 Result 里没有 token（业务错误）→ 同样回退。
  const urls2 = []
  const httpBusinessError = async (url) => {
    urls2.push(url)
    if (url.endsWith(TRAE_EXCHANGE_TOKEN_PATH)) {
      return { ok: true, status: 200, body: { Result: {}, ResponseMetadata: { Error: { Code: 20103 } } } }
    }
    return { ok: true, status: 200, body: { Result: { Token: 'FROM-LEGACY-2', TokenExpireAt: 1_900_000_000_000 } } }
  }
  assert.equal((await refreshTraeCredential({ refreshToken: 'RT', userId: 'u', edition: 'cn' }, { http: httpBusinessError, device, platform: 'win32' })).accessToken, 'FROM-LEGACY-2')
  assert.equal(urls2.length, 2)

  // 全部失败：错误信息带两段尝试原因。
  const httpAllFail = async (url) => (url.endsWith(TRAE_EXCHANGE_TOKEN_PATH)
    ? { ok: false, status: 500, text: '' }
    : { ok: false, status: 502, text: '' })
  await assert.rejects(
    () => refreshTraeCredential({ refreshToken: 'RT', userId: 'u', edition: 'cn' }, { http: httpAllFail, device, platform: 'win32' }),
    (err) => {
      assert.match(err.message, /^Trae token refresh failed — /)
      assert.ok(err.message.includes(TRAE_EXCHANGE_TOKEN_PATH))
      assert.ok(err.message.includes(TRAE_LEGACY_EXCHANGE_TOKEN_PATH))
      return true
    },
  )
})

test('refreshTraeCredential：缺 refreshToken / 未知 edition 直接报错', async () => {
  const http = async () => ({ ok: true, status: 200, body: {} })
  await assert.rejects(() => refreshTraeCredential({ refreshToken: '', edition: 'cn' }, { http }), /Trae refresh token is missing/)
  await assert.rejects(() => refreshTraeCredential({ refreshToken: 'RT', edition: 'nope' }, { http }), /Trae nope refresh contract is not verified/)
})

// ═══════════════════════ 四、适配器：网页授权登录（beginLogin / pollLogin） ═══════════════════════

/** 构造一个可控的假授权会话（不监听端口）。 */
function fakeFlow(overrides = {}) {
  let outcome = { status: 'pending' }
  const flow = {
    machineId: 'a'.repeat(32),
    deviceId: 'b'.repeat(32),
    port: 18080,
    callbackUrl: 'http://127.0.0.1:18080/authorize',
    authUrl: 'https://www.trae.cn/authorization?login_version=1&auth_from=solo',
    closed: false,
    cancelled: false,
    getOutcome: () => outcome,
    close() { flow.closed = true },
    cancel(message) { outcome = { status: 'failed', message: message ?? 'cancelled' }; flow.cancelled = true },
    waitForCallback: async () => { throw new Error('not used') },
    settle(next) { outcome = next },
    ...overrides,
  }
  return flow
}

function oauthRoute(extra = {}) {
  return (url, init) => {
    if (url.endsWith('/cloudide/api/v3/trae/oauth/ExchangeToken')) {
      return ok({ Result: { Token: 'AT1', RefreshToken: 'RT2', TokenExpireAt: 1_900_000_000_000, RefreshExpireAt: 1_910_000_000_000 } })
    }
    if (url.endsWith('/cloudide/api/v3/trae/GetUserInfo')) {
      return ok({ Result: { UserID: 'u-1', ScreenName: 'alice', NonPlainTextMobile: '130******00' } })
    }
    return extra(url, init) ?? fail(404, 'unexpected url')
  }
}

test('适配器：beginLogin 返回网页授权链接与 oauth 状态，不用 local 模式', async () => {
  const flows = [fakeFlow(), fakeFlow({ authUrl: 'https://www.trae.cn/authorization?second=1' })]
  const seen = []
  const adapter = new TraeAdapter({
    oauthFlowStarter: async (options) => { seen.push(options); return flows.shift() },
  })
  const ctx = makeCtx()
  const started = await adapter.beginLogin(ctx)
  assert.equal(started.mode, undefined, '不带 mode：客户端才会按普通链接打开 authUrl')
  assert.equal(started.state.kind, 'oauth')
  assert.equal(started.expiresInSec, 600)
  assert.match(started.authUrl, /^https:\/\/www\.trae\.cn\/authorization\?/)
  assert.deepEqual(seen[0], { preferredPort: 18080 })
  assert.equal(started.message, undefined)

  // 再次发起：上一次未完成的回调会话被取消，避免遗留监听。
  const again = await adapter.beginLogin(ctx)
  assert.match(again.authUrl, /second=1/)
})

test('适配器：beginLogin 启动回调服务失败时给出可读错误', async () => {
  const adapter = new TraeAdapter({ oauthFlowStarter: async () => { throw new Error('端口被占用') } })
  await assert.rejects(() => adapter.beginLogin(makeCtx()), /无法发起 Trae 网页授权登录：端口被占用/)
})

test('适配器：pollLogin 状态异常 / 会话超时 → failed', async () => {
  const adapter = new TraeAdapter({ oauthFlowStarter: async () => fakeFlow() })
  const ctx = makeCtx()
  assert.equal((await adapter.pollLogin({ kind: 'other' }, ctx)).status, 'failed')
  assert.equal((await adapter.pollLogin(undefined, ctx)).status, 'failed')
  // 宿主判定过期后不会再调；这里再兜一层（startedAt 早于 10 分钟 + 30 秒）。
  const stale = await adapter.pollLogin({ kind: 'oauth', startedAt: Date.now() - 11 * 60_000, flow: fakeFlow() }, ctx)
  assert.equal(stale.status, 'failed')
  assert.match(stale.message, /超时/)
})

test('适配器：pollLogin 等待中 → pending；回调失败 → failed', async () => {
  const flow = fakeFlow()
  const adapter = new TraeAdapter({ oauthFlowStarter: async () => flow })
  const ctx = makeCtx()
  const state = (await adapter.beginLogin(ctx)).state

  const pending = await adapter.pollLogin(state, ctx)
  assert.equal(pending.status, 'pending')
  assert.match(pending.message, /等待浏览器完成 Trae 授权/)

  flow.settle({ status: 'failed', message: '回调未携带 refreshToken / userJwt.Token / code' })
  const failed = await adapter.pollLogin(state, ctx)
  assert.equal(failed.status, 'failed')
  assert.match(failed.message, /TRAE 登录失败：回调未携带/)
})

test('适配器：pollLogin 回调成功 → ExchangeToken 换新 + GetUserInfo 补 uid → ready（source=browser）', async () => {
  const flow = fakeFlow()
  const adapter = new TraeAdapter({ oauthFlowStarter: async () => flow })
  const ctx = makeCtx({ route: oauthRoute() })
  const state = (await adapter.beginLogin(ctx)).state
  flow.settle({ status: 'ready', info: { refreshToken: 'RT1', accessToken: '', uid: '', nickname: '', enterpriseId: '' } })

  const ready = await adapter.pollLogin(state, ctx)
  assert.equal(ready.status, 'ready')
  assert.equal(ready.accountKey, 'u-1')
  assert.equal(ready.label, 'alice')
  assert.equal(ready.credentials.token, 'AT1')
  assert.equal(ready.credentials.refreshToken, 'RT2')
  assert.equal(ready.credentials.uid, 'u-1')
  assert.equal(ready.credentials.machine_id, 'a'.repeat(32))
  assert.equal(ready.credentials.device_id, 'b'.repeat(32))
  assert.equal(ready.credentials.source, 'browser')
  assert.equal(ready.credentials.host, 'https://api.trae.com.cn')
  assert.equal(ready.credentials.edition, 'cn')
  assert.equal(ready.credentials.userRegion, 'CN')
  assert.equal(ready.credentials.expiresAt, 1_900_000_000_000)
  assert.equal(ready.credentials.refreshExpiresAt, 1_910_000_000_000)
  assert.ok(!ready.message.includes('AT1'), 'token 不应出现在可展示的 message 里')
  assert.equal(ready.label, 'alice')

  // 交换令牌用的是旧契约（与官方客户端一致）：ClientID = SOLO client、ClientSecret = '-'。
  const exchangeCall = ctx.calls.find((call) => call.url.endsWith('/cloudide/api/v3/trae/oauth/ExchangeToken'))
  assert.ok(exchangeCall !== undefined)
  const exchangeBody = JSON.parse(exchangeCall.init.body)
  assert.equal(exchangeBody.ClientID, 'en1oxy7wnw8j9n')
  assert.equal(exchangeBody.ClientSecret, '-')
  assert.equal(exchangeBody.RefreshToken, 'RT1')
  const userInfoCall = ctx.calls.find((call) => call.url.endsWith('/cloudide/api/v3/trae/GetUserInfo'))
  assert.ok(userInfoCall !== undefined)
  assert.equal(userInfoCall.init.headers['X-Cloudide-Token'], 'AT1')
})

test('适配器：pollLogin 换令牌失败 → failed，日志不含凭据原文', async () => {
  const flow = fakeFlow()
  const adapter = new TraeAdapter({ oauthFlowStarter: async () => flow })
  const ctx = makeCtx({
    route: (url) => {
      if (url.includes('ExchangeToken')) return fail(401, '{"message":"refresh token expired"}')
      return ok({ Result: { UserID: 'u-1' } })
    },
  })
  const state = (await adapter.beginLogin(ctx)).state
  flow.settle({ status: 'ready', info: { refreshToken: 'SECRET-RT-1', accessToken: '', uid: 'u-1', nickname: 'alice', enterpriseId: '' } })
  const out = await adapter.pollLogin(state, ctx)
  assert.equal(out.status, 'failed')
  assert.match(out.message, /TRAE 登录失败：/)
  assert.ok(!out.message.includes('SECRET-RT-1'))
})

test('适配器：pollLogin 返回的 uid 为空 → failed', async () => {
  const flow = fakeFlow()
  const adapter = new TraeAdapter({ oauthFlowStarter: async () => flow })
  const ctx = makeCtx({
    route: (url) => {
      if (url.includes('ExchangeToken')) return ok({ Result: { Token: 'AT1', RefreshToken: 'RT2', TokenExpireAt: 1_900_000_000_000 } })
      return ok({ Result: {} })
    },
  })
  const state = (await adapter.beginLogin(ctx)).state
  flow.settle({ status: 'ready', info: { refreshToken: 'RT1', accessToken: '', uid: '', nickname: '', enterpriseId: '' } })
  const out = await adapter.pollLogin(state, ctx)
  assert.equal(out.status, 'failed')
  assert.match(out.message, /未能确定.*uid/)
})

// ═══════════════════════ 四之二、trae-oauth 纯函数与本机回调 ═══════════════════════

test('trae-oauth：授权 URL 含 17 个参数（auth_callback_url / client_id / login_trace_id 等）', () => {
  const machineId = 'm'.repeat(32)
  const deviceId = 'd'.repeat(32)
  const url = buildTraeOAuthUrl({ machineId, deviceId, callbackUrl: 'http://127.0.0.1:18080/authorize' })
  const parsed = new URL(url)
  assert.equal(parsed.origin + parsed.pathname, 'https://www.trae.cn/authorization')
  const q = parsed.searchParams
  assert.equal(q.get('login_version'), '1')
  assert.equal(q.get('auth_from'), 'solo')
  assert.equal(q.get('login_channel'), 'native_ide')
  assert.equal(q.get('auth_type'), 'local')
  assert.equal(q.get('client_id'), TRAE_OAUTH_CLIENT_ID)
  assert.equal(q.get('redirect'), '0')
  assert.equal(q.get('auth_callback_url'), 'http://127.0.0.1:18080/authorize')
  assert.equal(q.get('machine_id'), machineId)
  assert.equal(q.get('device_id'), deviceId)
  assert.equal(q.get('x_device_id'), deviceId)
  assert.equal(q.get('x_machine_id'), machineId)
  assert.equal(q.get('x_device_brand'), 'PC')
  assert.equal(q.get('x_device_type'), 'PC')
  assert.equal(q.get('x_os_version'), '1.0')
  assert.equal(q.get('x_app_version'), '0.1.52')
  assert.equal(q.get('x_app_type'), 'stable')
  assert.equal(q.get('login_trace_id'), traeOAuthTraceId(machineId, deviceId))
  assert.equal(q.get('login_trace_id').length, 16)
  assert.equal(q.get('plugin_version').length > 0, true)
  assert.equal([...q.keys()].length, 18)
})

test('trae-oauth：解析回调——query.refreshToken / userJwt.RefreshToken / userJwt.Token / 错误形态', () => {
  const userInfo = encodeURIComponent(JSON.stringify({ UserID: 'u-9', ScreenName: '张三', TenantID: 't-1' }))
  const a = parseTraeOAuthCallbackDetailed(`/authorize?refreshToken=RT-Q&userInfo=${userInfo}`)
  assert.equal(a.ok, true)
  assert.equal(a.info.refreshToken, 'RT-Q')
  assert.equal(a.info.accessToken, '')
  assert.equal(a.info.uid, 'u-9')
  assert.equal(a.info.nickname, '张三')
  assert.equal(a.info.enterpriseId, 't-1')

  const userJwt = encodeURIComponent(JSON.stringify({ Token: 'AT-J', RefreshToken: 'RT-J' }))
  const b = parseTraeOAuthCallbackDetailed(`/authorize?userJwt=${userJwt}`)
  assert.equal(b.ok, true)
  assert.equal(b.info.refreshToken, 'RT-J')
  assert.equal(b.info.accessToken, '')

  const userJwtOnly = encodeURIComponent(JSON.stringify({ Token: 'AT-ONLY' }))
  const c = parseTraeOAuthCallbackDetailed(`/authorize?userJwt=${userJwtOnly}`)
  assert.equal(c.ok, true)
  assert.equal(c.info.accessToken, 'AT-ONLY')
  assert.equal(c.info.refreshToken, '')

  const pkce = parseTraeOAuthCallbackDetailed('/authorize?code=abc&authCodeInfo=' + encodeURIComponent(JSON.stringify({ code: 'abc' })))
  assert.equal(pkce.ok, false)
  assert.equal(pkce.authCodeFlow, true)
  assert.match(pkce.reason, /PKCE/)

  const empty = parseTraeOAuthCallbackDetailed('/authorize?foo=bar')
  assert.equal(empty.ok, false)
  assert.equal(empty.authCodeFlow, false)
  assert.match(empty.reason, /未携带/)
})

test('trae-oauth：本机回调服务器收到合法回调后落定 ready 并关闭', async () => {
  const flow = await startTraeOAuthFlow({ preferredPort: 0, timeoutMs: 5_000 })
  try {
    assert.equal(flow.callbackUrl, `http://127.0.0.1:${flow.port}/authorize`)
    assert.equal(flow.getOutcome().status, 'pending')
    assert.equal(new URL(flow.authUrl).searchParams.get('auth_callback_url'), flow.callbackUrl)
    const resp = await fetch(`${flow.callbackUrl}?refreshToken=RT-LIVE&userInfo=${encodeURIComponent(JSON.stringify({ UserID: 'u-live', ScreenName: 'live' }))}`)
    assert.equal(resp.status, 200)
    await resp.text()
    const outcome = flow.getOutcome()
    assert.equal(outcome.status, 'ready')
    assert.equal(outcome.info.refreshToken, 'RT-LIVE')
    const again = await flow.waitForCallback()
    assert.equal(again.uid, 'u-live')
  } finally {
    flow.close()
  }
})

test('trae-oauth：本机回调服务器的非法回调 / 404 / 方法不对', async () => {
  const flow = await startTraeOAuthFlow({ preferredPort: 0, timeoutMs: 5_000 })
  try {
    const notFound = await fetch(`http://127.0.0.1:${flow.port}/other`)
    assert.equal(notFound.status, 404)
    await notFound.text()
    const post = await fetch(flow.callbackUrl, { method: 'POST' })
    assert.equal(post.status, 405)
    await post.text()
    const bad = await fetch(`${flow.callbackUrl}?foo=bar`)
    assert.equal(bad.status, 400)
    await bad.text()
    const outcome = flow.getOutcome()
    assert.equal(outcome.status, 'failed')
    assert.match(outcome.message, /未携带/)
  } finally {
    flow.close()
  }
})

// ═══════════════════════ 五、适配器：自动续期 ═══════════════════════

function refreshSuccessBody({ token = 'NEW.B', expiresAt = NOW + 7_200_000, refreshToken = 'RT2', refreshExpiresAt = NOW + 90 * 86_400_000 } = {}) {
  return {
    Result: {
      Token: token,
      TokenExpireAt: expiresAt,
      RefreshToken: refreshToken,
      RefreshExpireAt: refreshExpiresAt,
    },
  }
}

function quotaBody() {
  return {
    user_entitlement_pack_list: [
      { entitlement_base_info: { display_desc: '每月登录赠送', quota: { credits_limit: 500 } }, usage: { credits_amount: 120 } },
    ],
  }
}

function signedDevice(keys) {
  return {
    deviceId: '1651940971254266',
    machineId: 'm'.repeat(32),
    appVersion: '3.0.0',
    osVersion: 'Windows 11',
    deviceKeyPair: { privateKeyPEM: keys.privateKey, publicKeyPEM: keys.publicKey },
  }
}

test('适配器：canRefreshCredentials 需要 token 与 refreshToken 同时存在', () => {
  const adapter = new TraeAdapter()
  assert.equal(adapter.canRefreshCredentials(account({ token: 't', refreshToken: 'r' })), true)
  assert.equal(adapter.canRefreshCredentials(account({ token: 't' })), false)
  assert.equal(adapter.canRefreshCredentials(account({ refreshToken: 'r' })), false)
  assert.equal(adapter.canRefreshCredentials(account({})), false)
})

test('适配器：临期（5 分钟内）自动续期——v3 带 DeviceProof，轮换后的 refreshToken / 过期时间落盘', async () => {
  const adapter = new TraeAdapter()
  const keys = rsaKeyPair()
  const patches = []
  const record = account({ token: 'OLD.A', refreshToken: 'RT1', expiresAt: NOW + 60_000, uid: 'u1', edition: 'cn' })
  let usageAuth
  let deviceIdSeen
  const ctx = makeCtx({
    route: (url, init) => {
      if (url === `https://api.trae.cn${TRAE_EXCHANGE_TOKEN_PATH}`) return ok(refreshSuccessBody())
      if (url.includes('/pay/ide_user_ent_usage')) {
        usageAuth = init.headers.Authorization
        deviceIdSeen = init.headers['X-Device-Id']
        return ok(quotaBody())
      }
      throw new Error(`unexpected ${url}`)
    },
  })
  ctx.onCredentialsRefreshed = (accountId, patch) => patches.push({ accountId, patch })
  const ctxAdapter = new TraeAdapter({ refreshDeviceReader: () => signedDevice(keys) })

  const quota = await ctxAdapter.getQuota(record, ctx)
  assert.equal(quota.error, undefined)
  assert.equal(quota.remaining, 380)

  // 先打 v3 刷新，再打余额端点。
  assert.equal(ctx.calls[0].url, `https://api.trae.cn${TRAE_EXCHANGE_TOKEN_PATH}`)
  const refreshBody = JSON.parse(ctx.calls[0].init.body)
  assert.equal(refreshBody.ClientID, TRAE_DESKTOP_CLIENT_ID)
  assert.equal(refreshBody.RefreshToken, 'RT1')
  assert.equal(refreshBody.DeviceInfo.DeviceID, '1651940971254266')
  const msg = traeDeviceProofMessage({
    path: TRAE_EXCHANGE_TOKEN_PATH,
    clientId: TRAE_DESKTOP_CLIENT_ID,
    refreshToken: 'RT1',
    timestamp: refreshBody.DeviceProof.Timestamp,
    nonce: refreshBody.DeviceProof.Nonce,
  })
  assert.equal(cryptoVerify('sha256', Buffer.from(msg), keys.publicKey, Buffer.from(refreshBody.DeviceProof.Signature, 'base64')), true)

  // 余额端点用的是新 token；签到设备号是 16 位纯数字（不是 32-hex / 15 位）。
  assert.equal(usageAuth, 'Cloud-IDE-JWT NEW.B')
  assert.match(deviceIdSeen, /^\d{16}$/)

  // 轮换后的字段写回凭据并通知宿主落盘。
  assert.equal(record.credentials.token, 'NEW.B')
  assert.equal(record.credentials.refreshToken, 'RT2')
  assert.equal(record.credentials.expiresAt, NOW + 7_200_000)
  assert.equal(record.credentials.refreshExpiresAt, NOW + 90 * 86_400_000)
  assert.equal(patches.length, 1)
  assert.equal(patches[0].accountId, 'trae:a1')
  assert.deepEqual(patches[0].patch, {
    token: 'NEW.B',
    refreshToken: 'RT2',
    expiresAt: NOW + 7_200_000,
    refreshExpiresAt: NOW + 90 * 86_400_000,
  })
})

test('适配器：未临期不刷新；没有 refreshToken / refresh token 已过期也不刷新', async () => {
  const scenarios = [
    { name: '未临期（还有 10 分钟）', creds: { token: 'T', refreshToken: 'RT', expiresAt: NOW + 600_000, uid: 'u1' } },
    { name: '没有 refreshToken', creds: { token: 'T', expiresAt: NOW + 1_000, uid: 'u1' } },
    { name: 'refresh token 已过期', creds: { token: 'T', refreshToken: 'RT', expiresAt: NOW + 1_000, refreshExpiresAt: NOW - 1, uid: 'u1' } },
  ]
  for (const { name, creds } of scenarios) {
    let exchangeCalls = 0
    const ctx = makeCtx({
      route: (url) => {
        if (url.includes('/oauth/ExchangeToken')) { exchangeCalls += 1; return ok(refreshSuccessBody()) }
        if (url.includes('/pay/ide_user_ent_usage')) return ok(quotaBody())
        throw new Error(`unexpected ${url}`)
      },
    })
    const adapter = new TraeAdapter({ refreshDeviceReader: () => signedDevice(rsaKeyPair()) })
    const quota = await adapter.getQuota(account(creds), ctx)
    assert.equal(quota.error, undefined, name)
    assert.equal(exchangeCalls, 0, `${name}：不该触发续期`)
  }
})

test('适配器：并发请求共用一次刷新，后续请求拿到同一个新 token', async () => {
  const adapter = new TraeAdapter({ refreshDeviceReader: () => signedDevice(rsaKeyPair()) })
  const record = account({ token: 'OLD.A', refreshToken: 'RT1', expiresAt: NOW + 30_000, uid: 'u1', edition: 'cn' })
  let exchangeCalls = 0
  const usageAuths = []
  const ctx = makeCtx({
    route: async (url, init) => {
      if (url.includes('/oauth/ExchangeToken')) {
        exchangeCalls += 1
        await new Promise((resolve) => setTimeout(resolve, 15)) // 让并发请求有时间进入 inflight
        return ok(refreshSuccessBody())
      }
      if (url.includes('/pay/ide_user_ent_usage')) {
        usageAuths.push(init.headers.Authorization)
        return ok(quotaBody())
      }
      throw new Error(`unexpected ${url}`)
    },
  })

  const [first, second] = await Promise.all([adapter.getQuota(record, ctx), adapter.getQuota(record, ctx)])
  assert.equal(first.error, undefined)
  assert.equal(second.error, undefined)
  assert.equal(exchangeCalls, 1, '同账号并发只刷新一次')
  assert.deepEqual(usageAuths, ['Cloud-IDE-JWT NEW.B', 'Cloud-IDE-JWT NEW.B'])
})

test('适配器：刷新失败后 60 秒冷却（不空耗一次性 refresh token）；冷却过后可再试', async () => {
  const adapter = new TraeAdapter({ refreshDeviceReader: () => signedDevice(rsaKeyPair()) })
  const record = account({ token: 'OLD.A', refreshToken: 'RT1', expiresAt: NOW + 10_000, uid: 'u1', edition: 'cn' })
  let exchangeCalls = 0
  const ctx = makeCtx({
    route: (url) => {
      if (url.includes('/oauth/ExchangeToken')) {
        exchangeCalls += 1
        return fail(503, 'unavailable')
      }
      if (url.includes('/pay/ide_user_ent_usage')) return ok(quotaBody())
      throw new Error(`unexpected ${url}`)
    },
  })
  let fakeNow = NOW
  ctx.now = () => fakeNow

  // 第一次：v3 失败 → 回退旧契约也失败（两次请求）。
  const first = await adapter.getQuota(record, ctx)
  assert.equal(first.error, undefined, '失败后沿用旧 token 继续打余额端点')
  assert.equal(exchangeCalls, 2, 'v3 + legacy 各一次')
  assert.equal(record.credentials.token, 'OLD.A', '刷新失败不改写凭据')

  // 冷却期内再调用：不再打 ExchangeToken（仍是 2 次）。
  await adapter.getQuota(record, ctx)
  assert.equal(exchangeCalls, 2, '60 秒内不重复刷新')

  // 同一时刻的真实鉴权失败路径也走冷却（不重试）。
  fakeNow = NOW + 30_000
  await adapter.getQuota(record, ctx)
  assert.equal(exchangeCalls, 2)

  // 冷却期过后：允许再试一次（同样 v3 + legacy 各一次）。
  fakeNow = NOW + 61_000
  await adapter.getQuota(record, ctx)
  assert.equal(exchangeCalls, 4, '冷却结束后重新尝试')
})

test('适配器：刷新成功时恰好被换号（期间登录态/凭据已变）→ 不覆盖新凭据', async () => {
  const adapter = new TraeAdapter({ refreshDeviceReader: () => signedDevice(rsaKeyPair()) })
  const record = account({ token: 'OLD.A', refreshToken: 'RT1', expiresAt: NOW + 10_000, uid: 'u1', edition: 'cn' })
  const patches = []
  let usageAuth
  const ctx = makeCtx({
    route: (url, init) => {
      if (url.includes('/oauth/ExchangeToken')) {
        // 模拟刷新请求在途时用户重新读了本机登录态（换成了另一个 token / refreshToken）。
        record.credentials.token = 'NEW-LOGIN'
        record.credentials.refreshToken = 'RT-NEW'
        record.credentials.expiresAt = NOW + 7_200_000
        return ok(refreshSuccessBody())
      }
      if (url.includes('/pay/ide_user_ent_usage')) {
        usageAuth = init.headers.Authorization
        return ok(quotaBody())
      }
      throw new Error(`unexpected ${url}`)
    },
  })
  ctx.onCredentialsRefreshed = (accountId, patch) => patches.push({ accountId, patch })

  const quota = await adapter.getQuota(record, ctx)
  assert.equal(quota.error, undefined)
  assert.equal(record.credentials.token, 'NEW-LOGIN', '旧请求的结果不能盖掉新登录态')
  assert.equal(record.credentials.refreshToken, 'RT-NEW')
  assert.equal(patches.length, 0, '被放弃的刷新结果不应落盘')
  assert.equal(usageAuth, 'Cloud-IDE-JWT NEW-LOGIN')
})

test('适配器：余额端点回 401 → 用 refresh token 续期一次并重放（即使 token 未到临期）', async () => {
  const adapter = new TraeAdapter({ refreshDeviceReader: () => signedDevice(rsaKeyPair()) })
  const record = account({ token: 'OLD.A', refreshToken: 'RT1', expiresAt: NOW + 3_600_000, uid: 'u1', edition: 'cn' })
  let exchangeCalls = 0
  const usageAuths = []
  const ctx = makeCtx({
    route: (url, init) => {
      if (url.includes('/oauth/ExchangeToken')) { exchangeCalls += 1; return ok(refreshSuccessBody()) }
      if (url.includes('/pay/ide_user_ent_usage')) {
        usageAuths.push(init.headers.Authorization)
        if (init.headers.Authorization === 'Cloud-IDE-JWT OLD.A') return fail(401, 'unauthorized', 'auth')
        return ok(quotaBody())
      }
      throw new Error(`unexpected ${url}`)
    },
  })

  const quota = await adapter.getQuota(record, ctx)
  assert.equal(quota.error, undefined)
  assert.equal(quota.remaining, 380)
  assert.equal(exchangeCalls, 1)
  assert.deepEqual(usageAuths, ['Cloud-IDE-JWT OLD.A', 'Cloud-IDE-JWT NEW.B'])
  assert.equal(record.credentials.token, 'NEW.B')
})

test('适配器：validateCredentials 在 GetUserInfo 报 auth 时续期一次再验', async () => {
  const adapter = new TraeAdapter({ refreshDeviceReader: () => signedDevice(rsaKeyPair()) })
  const record = account({ token: 'OLD.A', refreshToken: 'RT1', expiresAt: NOW + 3_600_000, uid: 'u1', edition: 'cn' })
  let userInfoCalls = 0
  const ctx = makeCtx({
    route: (url, init) => {
      if (url.includes('/oauth/ExchangeToken')) return ok(refreshSuccessBody())
      if (url.includes('GetUserInfo')) {
        userInfoCalls += 1
        if (init.headers['X-Cloudide-Token'] === 'OLD.A') return fail(401, 'invalid token', 'auth')
        return ok({ Result: { UserID: 'u1', ScreenName: '用户1', NonPlainTextMobile: '130******00' } })
      }
      throw new Error(`unexpected ${url}`)
    },
  })
  const result = await adapter.validateCredentials(record, ctx)
  assert.equal(result.ok, true)
  assert.match(result.message, /凭证可用/)
  assert.equal(userInfoCalls, 2)
  assert.equal(record.credentials.token, 'NEW.B')
})

test('适配器：模型目录第一次回 401 → 续期后重放一次并拿到目录', async () => {
  const adapter = new TraeAdapter({ refreshDeviceReader: () => signedDevice(rsaKeyPair()) })
  const record = account({ token: 'OLD.A', refreshToken: 'RT1', expiresAt: NOW + 3_600_000, uid: 'u1', edition: 'cn' })
  let catalogCalls = 0
  const ctx = makeCtx({
    route: (url, init) => {
      if (url.includes('/oauth/ExchangeToken')) return ok(refreshSuccessBody())
      if (url.includes('batch_get_detail_param')) {
        catalogCalls += 1
        if (init.headers.Authorization === 'Cloud-IDE-JWT OLD.A') return fail(401, 'unauthorized', 'auth')
        return ok({
          function_configs: [{
            function: 'solo_agent',
            config_info_list: [{
              config_name: 'glm-5.2', usage: 'chat_completion', config_switch: true,
              display_config: { display_name: 'GLM-5.2' },
            }],
          }],
        })
      }
      throw new Error(`unexpected ${url}`)
    },
  })
  const models = await adapter.getModelMetaList(record, ctx)
  assert.equal(catalogCalls, 2)
  assert.ok(models.some((m) => m.id === 'glm-5.2'))
})

/** 消费一次对话流，收集事件。 */
async function collectChat(adapter, record, ctx) {
  const events = []
  for await (const event of adapter.requestChatStream(
    { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], stream: true },
    record,
    ctx,
    new AbortController().signal,
  )) events.push(event)
  return events
}

function catalogRoute(url) {
  if (url.includes('batch_get_detail_param')) {
    return ok({
      function_configs: [{
        function: 'solo_agent',
        config_info_list: [{
          config_name: 'glm-5.2', usage: 'chat_completion', config_switch: true,
          display_config: { display_name: 'GLM-5.2' },
        }],
      }],
    })
  }
  return undefined
}

test('适配器：对话流遇到 401 / 403 → 续期一次并用新 token 重放 SSE', async () => {
  for (const status of [401, 403]) {
    const adapter = new TraeAdapter({ refreshDeviceReader: () => signedDevice(rsaKeyPair()) })
    const record = account({ token: 'OLD.A', refreshToken: 'RT1', expiresAt: NOW + 3_600_000, uid: 'u1', edition: 'cn' })
    const sentAuth = []
    let exchangeCalls = 0
    const ctx = makeCtx({
      route: (url, init) => {
        if (url.includes('/oauth/ExchangeToken')) { exchangeCalls += 1; return ok(refreshSuccessBody()) }
        const handled = catalogRoute(url)
        if (handled !== undefined) return handled
        throw new Error(`unexpected ${url} (auth=${String(init?.headers?.Authorization)})`)
      },
      fetchImpl: async (_url, init) => {
        sentAuth.push(init.headers.Authorization)
        if (sentAuth.length === 1) return new Response('denied', { status })
        return new Response(['event:output', 'data:{"response":"ok"}', '', 'event:done', 'data:{"finish_reason":"stop"}', ''].join('\n'), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })
    const events = await collectChat(adapter, record, ctx)
    assert.equal(exchangeCalls, 1, `${status}：续期一次`)
    assert.equal(sentAuth.length, 2, `${status}：重放一次`)
    assert.equal(sentAuth[0], 'Cloud-IDE-JWT OLD.A')
    assert.equal(sentAuth[1], 'Cloud-IDE-JWT NEW.B')
    assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'ok', `${status}：重放后流正常`)
    assert.equal(events.some((e) => e.type === 'error'), false)
  }
})

test('适配器：对话流遇到 401 但没有 refreshToken → 不续期，如实报 auth 错', async () => {
  const adapter = new TraeAdapter({ refreshDeviceReader: () => signedDevice(rsaKeyPair()) })
  const record = account({ token: 'OLD.A', expiresAt: NOW + 3_600_000, uid: 'u1', edition: 'cn' })
  let fetchCalls = 0
  const ctx = makeCtx({
    route: (url) => {
      const handled = catalogRoute(url)
      if (handled !== undefined) return handled
      throw new Error(`unexpected ${url}`)
    },
    fetchImpl: async () => {
      fetchCalls += 1
      return new Response('unauthorized', { status: 401 })
    },
  })
  const events = await collectChat(adapter, record, ctx)
  assert.equal(fetchCalls, 1)
  const error = events.find((e) => e.type === 'error')
  assert.ok(error !== undefined)
  assert.equal(error.failure.kind, 'auth')
  assert.equal(error.failure.status, 401)
})

test('适配器：对话请求在发第一次前就把临期 token 换掉（不浪费一次 401）', async () => {
  const adapter = new TraeAdapter({ refreshDeviceReader: () => signedDevice(rsaKeyPair()) })
  const record = account({ token: 'OLD.A', refreshToken: 'RT1', expiresAt: NOW + 20_000, uid: 'u1', edition: 'cn' })
  let exchangeCalls = 0
  const sentAuth = []
  const ctx = makeCtx({
    route: (url) => {
      if (url.includes('/oauth/ExchangeToken')) { exchangeCalls += 1; return ok(refreshSuccessBody()) }
      const handled = catalogRoute(url)
      if (handled !== undefined) return handled
      throw new Error(`unexpected ${url}`)
    },
    fetchImpl: async (_url, init) => {
      sentAuth.push(init.headers.Authorization)
      return new Response(['event:output', 'data:{"response":"ok"}', '', 'event:done', 'data:{"finish_reason":"stop"}', ''].join('\n'), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const events = await collectChat(adapter, record, ctx)
  assert.equal(exchangeCalls, 1)
  assert.deepEqual(sentAuth, ['Cloud-IDE-JWT NEW.B'])
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'ok')
})
