/**
 * 灵犀适配器：协议层与路由层的行为钉死。
 *
 * 这个文件替换了原先那份「fail-closed 占位」的测试。旧版钉的是
 * 「什么都不做」，现在协议已实测打通（见 `src/adapters/lingxi.ts` 文件头），
 * 要钉的变成三件事：
 *
 *   1. 纯函数（切分、倍率解析、模型映射、prompt 拼装）逐字不变；
 *   2. 凭证/错误/取消的分类正确，且**不臆造**上游没给的信息；
 *   3. 运行期的账号门与模型目录仍然照常工作（不再被 `implemented=false` 拦掉）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  LINGXI_DEFAULT_MODEL,
  LingxiAdapter,
  collectCurrentTurnAttachments,
  collectLingxiAttachments,
  countImageBlocks,
  describeStagedImages,
  messageText,
  normalizeLingxiEffort,
  parseLingxiMultiplier,
  resolveLingxiModelName,
  splitLingxiText,
  stageAttachmentFiles,
  toLingxiModelMeta,
  toLingxiPrompt,
} from '../../lib/adapters/lingxi.js'
import { cookiesToHeader, findChromium } from '../../lib/core/browser-login.js'

/**
 * 假浏览器：记录 dispose 次数，并按脚本回 cookie jar。
 *
 * 用它替换 `openBrowserSession`，测试就能覆盖扫码全流程而**不启动任何进程**。
 * 这一点很重要 —— 第一版没做注入，跑测试时真的弹出过 Chrome 窗口。
 */
function fakeBrowser(jars = []) {
  const state = { disposed: 0, calls: 0, urls: [], jars }
  const factory = async (options) => {
    state.urls.push(options.url)
    return {
      async cookies() {
        const next = state.jars[Math.min(state.calls, state.jars.length - 1)]
        state.calls += 1
        if (next instanceof Error) throw next
        return next ?? []
      },
      dispose() {
        state.disposed += 1
      },
    }
  }
  return { state, factory }
}

const WPS_SID_COOKIE = {
  name: 'wps_sid',
  value: 'V02S_fixture',
  domain: '.lingxi.wps.cn',
  path: '/',
  expires: 0,
  secure: true,
  httpOnly: true,
}

const record = {
  id: 'lingxi:fixture',
  agentId: 'lingxi',
  label: 'Fixture',
  credentials: { cookie: 'wps_sid=V02S_fixture; csrf=fixture' },
  enabled: true,
}

function context(overrides = {}) {
  const logs = []
  const facts = new Map()
  const logger = {
    debug: (...args) => logs.push(['debug', ...args]),
    info: (...args) => logs.push(['info', ...args]),
    warn: (...args) => logs.push(['warn', ...args]),
    error: (...args) => logs.push(['error', ...args]),
    child: () => logger,
  }
  return {
    logs,
    facts,
    value: {
      now: () => 1000,
      config: {},
      log: logger,
      http: async () => {
        throw new Error('unexpected http')
      },
      cache: { get: () => undefined, set: () => {} },
      facts: { get: (key) => facts.get(key), set: (key, value) => facts.set(key, value) },
      ...overrides,
    },
  }
}

async function collect(events) {
  const result = []
  for await (const event of events) result.push(event)
  return result
}

// ───────────────────────── 纯函数 ─────────────────────────

test('Lingxi: multiplier parsing never invents a free tier', () => {
  // 上游用全角波浪号表「约」，空串表「未标注」—— 两种都必须是 undefined，
  // 归成 0 会让界面显示「免费」，那是谎报。
  assert.equal(parseLingxiMultiplier('～0.12x'), 0.12)
  assert.equal(parseLingxiMultiplier('0.40x'), 0.4)
  assert.equal(parseLingxiMultiplier('≈1x'), 1)
  assert.equal(parseLingxiMultiplier(''), undefined)
  assert.equal(parseLingxiMultiplier(undefined), undefined)
  assert.equal(parseLingxiMultiplier('n/a'), undefined)
  assert.equal(parseLingxiMultiplier('-1x'), undefined)
})

test('Lingxi: text splitting is lossless and respects punctuation', () => {
  const sample = '第一句。第二句！第三句？第四句；第五句，第六句 end.'
  for (const size of [1, 3, 8, 48, 10_000]) {
    const chunks = splitLingxiText(sample, size)
    // 拼回去必须与原文完全一致 —— 切分只做呈现，不许改动字符。
    assert.equal(chunks.join(''), sample, `size=${size}`)
    if (size > 0) {
      for (const chunk of chunks) assert.ok(chunk.length <= Math.max(size, 1), `size=${size}`)
    }
  }
  assert.deepEqual(splitLingxiText(''), [])
  assert.deepEqual(splitLingxiText('short'), ['short'])
})

test('Lingxi: model meta keeps unknown fields unknown', () => {
  const full = toLingxiModelMeta(
    {
      key: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      multiplier: '～0.12x',
      support_multimodal: true,
      max_context_tokens: 1_048_576,
      max_new_tokens: 393_216,
      reasoning_efforts: ['low', 'high', 'max'],
      intro: 'native multimodal',
    },
    'WPS Lingxi',
  )
  assert.deepEqual(full, {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    agentId: 'lingxi',
    agentName: 'WPS Lingxi',
    multiplier: 0.12,
    multiplierSource: 'lingxi:plans.multiplier',
    description: 'native multimodal',
    contextWindow: 1_048_576,
    maxTokens: 393_216,
    inputModalities: ['text', 'image'],
    reasoning: true,
    reasoningEfforts: ['low', 'high', 'max'],
  })

  // 字段缺失一律留 undefined，不猜数字。
  const sparse = toLingxiModelMeta({ key: 'bare' }, 'WPS Lingxi')
  assert.equal(sparse.multiplier, undefined)
  assert.equal(sparse.contextWindow, undefined)
  assert.equal(sparse.maxTokens, undefined)
  assert.equal(sparse.reasoning, false)
  assert.equal(sparse.reasoningEfforts, undefined)
  assert.deepEqual(sparse.inputModalities, ['text'])

  // 没有 key 就不是一个模型。
  assert.equal(toLingxiModelMeta({ name: 'no key' }, 'WPS Lingxi'), undefined)
})

test('Lingxi: prompt keeps roles readable and marks image blocks with a placeholder', () => {
  // 历史轮的图不会再被落盘（见 collectCurrentTurnAttachments），所以这里
  // 必须留占位；静默丢掉会让模型以为那条消息本来就没图。
  const messages = [
    { role: 'system', content: 'be terse' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'user', content: [{ type: 'text', text: 'look at this' }, { type: 'image', attachment: { attachmentId: 'x' } }] },
  ]
  assert.equal(
    toLingxiPrompt(messages),
    '[系统指令]\nbe terse\n\nhello\n\n[助手]\nhi\n\nlook at this\n[1 image in this message]',
  )
  assert.equal(countImageBlocks(messages), 1)
  assert.equal(messageText({ role: 'user', content: null }), '')
})

test('灵犀：只把最后一轮用户消息的图片算作本轮附件', async () => {
  /**
   * 2026-12-17 用户实测反馈：发过一次图之后，**每一轮**都把那张图重新带过去，
   * 模型每次都去 view_image 一遍。
   *
   * 根因是 `collectLingxiAttachments(payload.messages)` 扫了全部历史。DSH 每轮
   * 都送完整历史，于是历史里的 image_url 被反复当成「本轮附件」。
   *
   * 这条钉住：历史里的图不再进入本轮附件集合。
   */
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const history = [
    { role: 'user', content: [{ type: 'text', text: 'old' }, { type: 'image_url', image_url: { url: png } }] },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'new question, no image this time' },
  ]
  assert.equal((await collectCurrentTurnAttachments(history)).length, 0, 'history images are not this turn attachments')

  const withImage = [
    ...history.slice(0, 2),
    { role: 'user', content: [{ type: 'image_url', image_url: { url: png } }, { type: 'text', text: 'this one' }] },
  ]
  assert.equal((await collectCurrentTurnAttachments(withImage)).length, 1, 'the newest user message images are kept')
})

test('灵犀：prompt 超预算时保留系统指令与最近的消息，不是直接发上去', () => {
  // 实测（2026-12-16）：prompt 到 ~8 MB 时上游「正常收尾但零帧正文」。
  // 所以拼装阶段就要卡住规模，且必须保留 system（丢了模型行为就变）。
  const big = `OLDEST-MARKER ${'x'.repeat(100_000)}`
  const middle = `DROPPED-MARKER ${'y'.repeat(100_000)}`
  const messages = [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: big },
    { role: 'user', content: middle },
    { role: 'user', content: 'NEWEST' },
  ]
  const prompt = toLingxiPrompt(messages, 20_000)
  assert.equal(prompt.length <= 20_100, true, 'prompt must respect the budget')
  assert.equal(prompt.includes('SYS'), true, 'system instructions are never dropped')
  assert.equal(prompt.includes('NEWEST'), true, 'the newest message survives')
  assert.equal(prompt.includes('DROPPED-MARKER'), false, 'older messages give way to the budget')
  assert.equal(prompt.includes('earlier messages omitted'), true)
})

test('灵犀：未知模型名与未知推理档位都不下发，避免换回一个空回答', () => {
  // 实测：上游对不认识的 expect_model / reasoning_effort 不报错，
  // 而是受理后零帧正文 —— 比报错更难查，所以入口先归一到已知集合。
  assert.equal(resolveLingxiModelName('deepseek-v4.1-flash-1214'), 'deepseek-v4.1-flash-1214')
  assert.equal(resolveLingxiModelName('deepseek-v4.1-flash'), 'deepseek-v4.1-flash')
  assert.equal(resolveLingxiModelName('some-unknown-model'), LINGXI_DEFAULT_MODEL)
  assert.equal(resolveLingxiModelName(''), LINGXI_DEFAULT_MODEL)

  assert.equal(normalizeLingxiEffort('high'), 'high')
  assert.equal(normalizeLingxiEffort('XHIGH'), 'xhigh')
  // 这两个实测都是 433ms 空收尾。
  assert.equal(normalizeLingxiEffort('ultra'), '')
  assert.equal(normalizeLingxiEffort('EXTREME'), '')
  assert.equal(normalizeLingxiEffort(''), '')
})

// ───────────────────────── 能力与凭证 ─────────────────────────

test('Lingxi: capabilities are now real, and claim/task stay off', () => {
  const adapter = new LingxiAdapter()
  assert.equal(adapter.implemented, true)
  assert.equal(adapter.capabilities.models, true)
  assert.equal(adapter.capabilities.chat, true)
  // 签到/任务/额度都已在真机跑通（2026-12-16：签到 +100、任务 +1000、余额 1100）。
  assert.equal(adapter.capabilities.checkIn, true)
  assert.equal(adapter.capabilities.tasks, true)
  assert.equal(adapter.capabilities.quota, true)
  // app-server 会推 `c_reasoning` 增量 —— 走 JSON-RPC 通道后思维链是真的。
  assert.equal(adapter.capabilities.reasoning, true)
  assert.equal(adapter.canRefreshCredentials(record), false)
  assert.equal((adapter.capabilities.notes?.chat ?? '').length > 0, true)
})

test('灵犀：beginLogin 签发出真实的微信扫码地址', async () => {
  // 端点与参数都是实测的（见 src/adapters/lingxi.ts 的注释表）。
  // 这里钉死三件事：打到哪个地址、参数里 cb 指向灵犀、把 url 原样交出去。
  const { state: browser, factory } = fakeBrowser()
  const adapter = new LingxiAdapter(factory)
  const { value } = context()
  let seen = ''
  value.http = async (url) => {
    seen = url
    return {
      ok: true,
      status: 200,
      kind: 'none',
      headers: new Headers(),
      text: '',
      body: {
        result: 'ok',
        url: 'https://open.weixin.qq.com/connect/qrconnect?appid=x&state_key=ABC123',
      },
    }
  }
  const started = await adapter.beginLogin(value)
  assert.ok(seen.startsWith('https://account.wps.cn/p/oauth/url?'), seen)
  assert.match(seen, /utype=wechat/)
  // cb 必须是灵犀自己的页面，否则微信会拒 redirect_uri。
  assert.match(decodeURIComponent(seen), /cb=https:\/\/lingxi\.wps\.cn\/_desktop\/lingxi\/index\.html/)
  assert.equal(started.authUrl, 'https://open.weixin.qq.com/connect/qrconnect?appid=x&state_key=ABC123')
  assert.equal(started.expiresInSec, 300)
  assert.equal(started.state.stateKey, 'ABC123')
  // 关键：插件自己打开了那个地址，不是让用户点。
  assert.deepEqual(browser.urls, [started.authUrl])
  assert.ok(typeof started.state.sessionId === 'string' && started.state.sessionId !== '')
})

test('灵犀：上游回空 url 时 beginLogin 明确报错，不返回假地址', async () => {
  // 上游关掉微信登录时「ok 但 url 为空」—— 这时候连浏览器都不该拉起来。
  const { state: browser, factory } = fakeBrowser()
  const adapter = new LingxiAdapter(factory)
  const { value } = context()
  value.http = async () => ({
    ok: true,
    status: 200,
    kind: 'none',
    headers: new Headers(),
    text: '',
    body: { result: 'ok', url: '' },
  })
  await assert.rejects(adapter.beginLogin(value), /did not return a sign-in address/)
  // 没有地址就不该开窗口 —— 否则用户会看到一个打不开的空白页。
  assert.deepEqual(browser.urls, [])
})

test('灵犀：扫码成功后 pollLogin 读回 cookie 并验一次模型目录', async () => {
  // 主路径：第一次问还是 pending（没扫），第二次 jar 里出现 wps_sid → ready。
  const { state: browser, factory } = fakeBrowser([[], [WPS_SID_COOKIE]])
  const adapter = new LingxiAdapter(factory)
  const { value } = context()
  let planCalls = 0
  value.http = async (url) => {
    if (url.startsWith('https://account.wps.cn/p/oauth/url')) {
      return {
        ok: true, status: 200, kind: 'none', headers: new Headers(), text: '',
        body: { result: 'ok', url: 'https://open.weixin.qq.com/connect/qrconnect?appid=x&state_key=K1' },
      }
    }
    planCalls += 1
    return {
      ok: true, status: 200, kind: 'none', headers: new Headers(), text: '',
      body: { data: { models: [{ key: 'm-a' }, { key: 'm-b' }] } },
    }
  }

  const started = await adapter.beginLogin(value)
  const first = await adapter.pollLogin(started.state, value)
  assert.equal(first.status, 'pending')

  const second = await adapter.pollLogin(started.state, value)
  assert.equal(second.status, 'ready')
  assert.match(second.credentials.cookie, /wps_sid=V02S_fixture/)
  assert.match(second.message, /2 model/)
  // 「扫到 cookie」之后必须先验一次目录，否则会把坏 cookie 落成账号。
  assert.equal(planCalls, 1)
  // 拿到之后浏览器就该关掉，临时 profile 不能留在磁盘上。
  assert.equal(browser.disposed, 1)
})

test('灵犀：cookie 有了但目录验不过时回 failed，并把上游原话交出去', async () => {
  const { state: browser, factory } = fakeBrowser([[WPS_SID_COOKIE]])
  const adapter = new LingxiAdapter(factory)
  const { value } = context()
  value.http = async (url) => {
    if (url.startsWith('https://account.wps.cn/p/oauth/url')) {
      return {
        ok: true, status: 200, kind: 'none', headers: new Headers(), text: '',
        body: { result: 'ok', url: 'https://open.weixin.qq.com/connect/qrconnect?appid=x&state_key=K1' },
      }
    }
    return {
      ok: false, status: 401, kind: 'auth', headers: new Headers(), text: '', body: null,
      message: 'denied',
    }
  }
  const started = await adapter.beginLogin(value)
  const poll = await adapter.pollLogin(started.state, value)
  assert.equal(poll.status, 'failed')
  assert.match(poll.message, /paste a fresh one/i)
  // 失败同样要关浏览器，不能因为失败就把窗口留在那儿。
  assert.equal(browser.disposed, 1)
})

test('灵犀：cancelLogin 会关掉那个浏览器', async () => {
  const { state: browser, factory } = fakeBrowser()
  const adapter = new LingxiAdapter(factory)
  const { value } = context()
  value.http = async () => ({
    ok: true, status: 200, kind: 'none', headers: new Headers(), text: '',
    body: { result: 'ok', url: 'https://open.weixin.qq.com/connect/qrconnect?appid=x&state_key=K1' },
  })
  const started = await adapter.beginLogin(value)
  await adapter.cancelLogin(started.state)
  assert.equal(browser.disposed, 1)
  // 取消之后再问就是会话已没了，而不是又开一个窗口。
  const after = await adapter.pollLogin(started.state, value)
  assert.equal(after.status, 'failed')
  assert.equal(browser.disposed, 1)
})

test('灵犀：读 cookie 时通道断了要报失败并清理，不能卡在 pending', async () => {
  const { state: browser, factory } = fakeBrowser([[], new Error('cdp_socket_closed')])
  const adapter = new LingxiAdapter(factory)
  const { value } = context()
  value.http = async () => ({
    ok: true, status: 200, kind: 'none', headers: new Headers(), text: '',
    body: { result: 'ok', url: 'https://open.weixin.qq.com/connect/qrconnect?appid=x&state_key=K1' },
  })
  const started = await adapter.beginLogin(value)
  assert.equal((await adapter.pollLogin(started.state, value)).status, 'pending')
  const broken = await adapter.pollLogin(started.state, value)
  assert.equal(broken.status, 'failed')
  assert.match(broken.message, /cdp_socket_closed/)
  assert.equal(browser.disposed, 1)
})

test('灵犀：pollLogin 在没有浏览器会话时如实报失败，不假装 pending', async () => {
  // 撤销的方案是「永远回 pending」—— 那会让用户等 5 分钟等来一句超时。
  // 现在扫码走的是插件自己拉起的浏览器，会话丢了就是丢了，必须当场说清楚。
  const adapter = new LingxiAdapter()
  const { value } = context()
  const poll = await adapter.pollLogin({ sessionId: 'lx-gone', issuedAt: 1000 }, value)
  assert.equal(poll.status, 'failed')
  assert.match(poll.message, /browser|start over/i)
})

test('灵犀：pollLogin 会清理过期会话', async () => {
  const adapter = new LingxiAdapter()
  const { value } = context()
  // 会话 id 存在但没有对应浏览器（模拟已被清掉），仍应报失败而非崩溃。
  const poll = await adapter.pollLogin({}, value)
  assert.equal(poll.status, 'failed')
})

test('灵犀：浏览器 cookie 只带走灵犀/WPS 相关域，别家的一律不带上', () => {
  // CDP 的 Storage.getCookies 会给**整个 jar**，包括百度统计之类。
  // 把整串原样发给灵犀既没必要也没礼貌，所以按域过滤。
  const jar = [
    { name: 'wps_sid', value: 'V02S_a', domain: '.lingxi.wps.cn', path: '/', expires: 0, secure: true, httpOnly: true },
    { name: 'csrf', value: 'c1', domain: '.kdocs.cn', path: '/', expires: 0, secure: true, httpOnly: false },
    { name: 'wpsua', value: 'u1', domain: 'account.wps.cn', path: '/', expires: 0, secure: true, httpOnly: false },
    { name: 'HMACCOUNT', value: 'baidu', domain: '.hm.baidu.com', path: '/', expires: 0, secure: false, httpOnly: false },
    { name: 'evil', value: 'x', domain: 'notwps.cn', path: '/', expires: 0, secure: false, httpOnly: false },
  ]
  const header = cookiesToHeader(jar, ['lingxi.wps.cn', 'wps.cn', 'kdocs.cn'])
  assert.match(header, /wps_sid=V02S_a/)
  assert.match(header, /csrf=c1/)
  // account.wps.cn 是 wps.cn 的子域，应当带上。
  assert.match(header, /wpsua=u1/)
  // 统计域和「长得像 wps 的别家域」都必须被剔掉。
  assert.doesNotMatch(header, /HMACCOUNT/)
  assert.doesNotMatch(header, /evil/)
})

test('灵犀：findChromium 在本机找得到浏览器，找不到时返回 undefined', () => {
  // 这条不是断言「一定装了 Chrome」—— CI 上可能真没有。它钉的是契约：
  // 返回值要么是可执行文件路径，要么是 undefined，绝不抛错。
  const found = findChromium()
  assert.ok(found === undefined || typeof found === 'string')
})

test('Lingxi: missing cookie fails closed before any network call', async () => {
  const adapter = new LingxiAdapter()
  const { value, logs } = context()
  let calls = 0
  value.http = async () => {
    calls += 1
    throw new Error('unexpected request')
  }
  const bare = { ...record, credentials: {} }
  const check = await adapter.validateCredentials(bare, value)
  assert.equal(check.ok, false)
  assert.equal(check.kind, 'auth')
  assert.deepEqual(await adapter.getModelMetaList(bare, value), [])
  const events = await collect(adapter.requestChatStream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, bare, value, new AbortController().signal))
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'error')
  assert.equal(events[0].failure.kind, 'auth')
  assert.equal(calls, 0)
  assert.deepEqual(logs, [])
})

test('Lingxi: session cookie is derived from token when cookie is absent', async () => {
  const adapter = new LingxiAdapter()
  const { value } = context()
  let seen = ''
  value.http = async (_url, init) => {
    seen = String(init?.headers?.cookie ?? '')
    return { ok: true, status: 200, kind: 'none', headers: new Headers(), body: { data: { models: [] } }, text: '' }
  }
  const tokenOnly = { ...record, credentials: { token: 'V02S_token_only' } }
  await adapter.getModelMetaList(tokenOnly, value)
  assert.equal(seen, 'wps_sid=V02S_token_only')
})

test('Lingxi: 401 and 403 are auth, and the message tells the user what to do', async () => {
  const adapter = new LingxiAdapter()
  for (const status of [401, 403]) {
    const { value } = context()
    value.http = async () => ({
      ok: false, status, kind: 'auth', headers: new Headers(), body: null, text: '', message: 'denied',
    })
    const check = await adapter.validateCredentials(record, value)
    assert.equal(check.ok, false)
    assert.equal(check.kind, 'auth')
    assert.match(check.message ?? '', /paste a fresh one/i)
    assert.deepEqual(await adapter.getModelMetaList(record, value), [])
  }
})

// ───────────────────────── 对话路径 ─────────────────────────

test('灵犀：图片落盘成绝对路径，提示词里点明 view_image', async () => {
  /**
   * 这条钉的是 2026-12-16 的实测结论（真机跑通过）：
   *
   * `agent_input.files[]` 与 `refs[]` 两条路都送不到模型眼前 —— 四种 `files[]`
   * 组合 + 三种 `refs` 路径形状，上游全部受理、run 正常结束、模型一律回
   * 「没收到图片」。唯一有效的是 app-server 自带的 `view_image` 工具。
   *
   * 所以适配器拿到 `image_url` 后要做两件事：
   *   1. 把图片落到会话工作区里（沙箱只看得见那里）；
   *   2. 把绝对路径写进提示词，并点名 `view_image`。
   *
   * 这里只验纯函数契约；「模型真的看见了」由 `scripts/` 下的真机探针证。
   */
  const dir = mkdtempSync(join(tmpdir(), 'lingxi-stage-'))
  try {
    const png = Buffer.from('89504e470d0a1a0a', 'hex')
    const images = await collectLingxiAttachments([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'see' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
        ],
      },
    ])
    assert.equal(images.length, 1)

    const paths = stageAttachmentFiles(images, dir)
    assert.equal(paths.length, 1)
    assert.equal(isAbsolute(paths[0]), true)
    assert.equal(existsSync(paths[0]), true)
    // 必须落在工作区内：沙箱只认 workspace_dir。
    assert.equal(paths[0].startsWith(dir), true)

    const hint = describeStagedImages(paths)
    assert.match(hint, /view_image/)
    assert.equal(hint.includes(paths[0]), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Lingxi: 带了 tools 也照常对话，绝不整轮拒绝', async () => {
  /**
   * 这条钉的是一个**真机事故**（2026-12-16 20:16 那个会话）：
   *
   * DSH 的 `request/header.tools` 是每一轮都带的 —— 用户只说「你好」也带着
   * 几十个工具定义。旧实现看到 tools 就 yield `unsupported` 然后 return，
   * 结果是灵犀模型**一个字都答不出来**，每轮都死在
   * 「上游没有工具调用接口」。测试当时还把这个行为写成了「正确」。
   *
   * 现在的契约：tools 被**忽略**，请求照常走到 WS；模型回普通文字。
   */
  const adapter = new LingxiAdapter()
  const { value } = context()
  // 走不到网络就该停在更早的分支；这里让它真的跑到「要发 WS」那一步之前的
  // prompt 拼装，用假 socket 层不好替，所以只断言**不再返回 unsupported**。
  value.http = async () => ({
    ok: true, status: 200, kind: 'none', headers: new Headers(), text: '',
    body: { data: { session_id: 's-fixture' } },
  })
  const events = await collect(
    adapter.requestChatStream(
      {
        model: 'm',
        messages: [{ role: 'user', content: '你好' }],
        tools: [{ type: 'function', function: { name: 'x', parameters: {} } }],
      },
      record,
      value,
      new AbortController().signal,
    ),
  )
  // 关键断言：没有一条 unsupported。其余失败（网络/建链）可以出现，
  // 因为这一条测的是「不要因为 tools 就拒绝」，不是「一定能连上上游」。
  for (const event of events) {
    if (event.type === 'error') assert.notEqual(event.failure.kind, 'unsupported')
  }
})

test('Lingxi: abort is reported as aborted, not as a transport failure', async () => {
  const adapter = new LingxiAdapter()
  const { value } = context()
  let calls = 0
  value.http = async () => {
    calls += 1
    throw new Error('unexpected request')
  }
  const events = await collect(
    adapter.requestChatStream(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
      record,
      value,
      AbortSignal.abort(),
    ),
  )
  assert.deepEqual(events.map((event) => event.failure?.kind), ['aborted'])
  assert.equal(calls, 0)
})

test('Lingxi: an empty prompt is a bad request, not an empty answer', async () => {
  const adapter = new LingxiAdapter()
  const { value } = context()
  const events = await collect(
    adapter.requestChatStream({ model: 'm', messages: [] }, record, value, new AbortController().signal),
  )
  assert.equal(events.length, 1)
  assert.equal(events[0].failure.kind, 'bad_request')
})

/**
 * 2026-12-17 真机缺陷：图片到了灵犀这一层**根本没被读出来**。
 *
 * 从 `~/.dsh/sessions/<工作区>/<会话>` 的 `session.v4.jsonl.zstd` 解出来的真实
 * `user/message` 是 `{type:'image', attachment:{attachmentId,...}}` —— **没有
 * `image_url`**。而灵犀 `LingxiAdapter` 自己 override 了 `requestChatStream`，
 * 不经过 `llm/adapter.ts` 的 `toOpenAiMessages()`（那一层才会把 `attachment`
 * 解成 data URI）。
 *
 * 旧实现只认 `image_url`，于是 `attachment` 被静默跳过：提示词里有占位符、
 * 模型回「图片没传过来」。这条钉住两种形状都要能取到图。
 */
test('灵犀：原始的 image+attachment 块也要能读出字节（真机真实形状）', async () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  /** 记录宿主附件服务被怎么调用，顺带验证 target 是照 `requestImageTarget()` 算的。 */
  const calls = []
  const attachments = {
    async readImageRequest(ref, target) {
      calls.push({ ref, target })
      // 宿主可能改格式（png → jpeg），mediaType 必须以返回值为准。
      return { data: new Uint8Array(png), mediaType: 'image/jpeg' }
    },
  }
  const messages = [
    {
      role: 'user',
      content: [
        {
          type: 'image',
          attachment: {
            attachmentId: 'sha256:aaa',
            mediaType: 'image/png',
            width: 1600,
            height: 1000,
            bytes: png.length,
            name: 'image.png',
          },
        },
        { type: 'text', text: 'what is this' },
      ],
    },
  ]

  const images = await collectLingxiAttachments(messages, { attachments })
  assert.equal(images.length, 1, 'the attachment block must be read, not skipped')
  assert.equal(calls.length, 1, 'the host attachment service is used exactly once')
  // 扩展名跟着**压缩后的** mediaType 走，否则上游按文件名判类型会认错。
  assert.match(images[0].name, /\.jpg$/)
  assert.equal(images[0].mediaType, 'image/jpeg')
  assert.equal(images[0].data.equals(png), true)
  // 尺寸决策复用 llm/adapter.ts，不在这一层另算一套。
  assert.equal(calls[0].target.maxImageBytes > 0, true)
  assert.equal(calls[0].target.imageTargetBytes > 0, true)
})

test('灵犀：宿主服务取不到时要回落到磁盘，两者都没有才报错', async () => {
  /**
   * 这条测试原先断言「没有 attachments 就抛 `attachment service is unavailable`」。
   *
   * 2026-12-17 改：那个口径**太脆**。宿主服务名/注入时机一变，图片就整条断掉，
   * 而失败表现与「上游不支持图片」完全一样 —— 用户只看到模型回「没收到图」，
   * 排查会被引向错误方向。
   *
   * 现在多一层磁盘兜底：附件字节本来就躺在
   * `<dshHome>/attachments/v1/objects/<aa>/<sha256>`，`attachmentId` 直接就是摘要。
   * 所以判据改成：**宿主服务和磁盘都拿不到**才报错。
   */
  const emptyHome = mkdtempSync(join(tmpdir(), 'lingxi-noatt-'))
  const messages = [
    {
      role: 'user',
      content: [{ type: 'image', attachment: { attachmentId: 'sha256:bbb', width: 10, height: 10, bytes: 4 } }],
    },
  ]
  try {
    // 宿主服务缺失 + 磁盘上也没有 → 有图就必须抛，不能返回空数组让模型「没收到图」。
    await assert.rejects(
      () => collectLingxiAttachments(messages, { requireAllImages: true, dshHome: emptyHome }),
      /could not be read/,
    )
    // 不要求全量时退化成「跳过」，由调用方决定怎么提示。
    assert.equal((await collectLingxiAttachments(messages, { dshHome: emptyHome })).length, 0)
  } finally {
    rmSync(emptyHome, { recursive: true, force: true })
  }
})

test('灵犀：宿主服务取不到时从附件对象库直接读原图', async () => {
  // 真机形状：attachmentId 是 `sha256:<hex>`，对象库按前两位分目录存放原图。
  const home = mkdtempSync(join(tmpdir(), 'lingxi-disk-'))
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const hex = createHash('sha256').update(png).digest('hex')
  const dir = join(home, 'attachments', 'v1', 'objects', hex.slice(0, 2))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, hex), png)
  try {
    const images = await collectLingxiAttachments(
      [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              attachment: { attachmentId: `sha256:${hex}`, mediaType: 'image/png', width: 8, height: 8, bytes: png.length },
            },
          ],
        },
      ],
      // 刻意不给 attachments：模拟宿主服务取不到。
      { requireAllImages: true, dshHome: home },
    )
    assert.equal(images.length, 1, '宿主服务缺失时必须从磁盘读到图')
    assert.equal(images[0].data.equals(png), true, '读出来的必须是原图字节')
    assert.equal(images[0].mediaType, 'image/png')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('灵犀：同一个 attachmentId 在一个请求里只读一次', async () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  let calls = 0
  const attachments = {
    async readImageRequest() {
      calls += 1
      return { data: new Uint8Array(png), mediaType: 'image/png' }
    },
  }
  const block = { type: 'image', attachment: { attachmentId: 'sha256:dup', width: 8, height: 8, bytes: 8 } }
  // 历史轮 + 本轮各带一次（DSH 每轮都送完整历史）。
  const messages = [
    { role: 'user', content: [block] },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: [block, { type: 'text', text: 'again' }] },
  ]
  const images = await collectLingxiAttachments(messages, { attachments })
  assert.equal(images.length, 1, 'the same attachment appears once')
  assert.equal(calls, 1, 'the bytes are read once per request')
})

test('灵犀：offloaded 的图片块不发出去', async () => {
  let calls = 0
  const attachments = {
    async readImageRequest() {
      calls += 1
      return { data: new Uint8Array([1]), mediaType: 'image/png' }
    },
  }
  const messages = [
    {
      role: 'user',
      content: [{ type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:off', width: 1, height: 1, bytes: 1 } }],
    },
  ]
  assert.equal((await collectLingxiAttachments(messages, { attachments })).length, 0)
  assert.equal(calls, 0, 'an offloaded image is already placeholder text; do not read it')
})
