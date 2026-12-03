/**
 * 腾讯云 **OrcaTerm（Global 桌面客户端）** —— 把它的 AI 助手模型接到 DSH。
 *
 * ## 它是什么
 *
 * `OrcaTerm Global 1.6.7` 是 Tauri + WebView2 客户端（`E:\OrcaTerm Global\OrcaTermGlobal.exe`，
 * 前端在 `tauri.localhost`，HTTP 全走 Rust 侧 `plugin:http`）。界面里的「OrcaTerm Agent」
 * 背后是**腾讯云 LightAI 智能体网关**：`https://lightai.tencentcloud.com/assistant/*`。
 * 模型 id 形如 `TokenHub/kimi-k3` —— 客户端只负责把 `TokenHub/<model>` 发给网关。
 *
 * ## 实测协议（2026-11-27，全部真机抓包 + 直连复现）
 *
 * ```
 * POST {LIGHTAI}/assistant/conversation          建会话（返回 id）
 *      body: {id, title:"新对话", ts, customTitle:"", aiTitle:"", tags:["orcaterm"]}
 * POST {LIGHTAI}/assistant/chat?name=orcaterm&mode=0&csrfCode=&sseresume=true
 *      headers: authorization: Bearer <ot_session JWT>, cookie: ot_session=<同一个 JWT>,
 *               x-product: orcaterm, x-seqid: <uuid>
 *      body: {conversationId:"cid-<id>-orcaterm", user:{id, setting:{model, modelDesc, …}},
 *             input:{type:"start", input:"<ACP 信封 JSON>", id:<uuid>, emphasisPrompt:"", files:[]},
 *             stream:true}
 *      → text/event-stream，帧形如
 *        data: {"id":"…","content":"…","reasoningContent":"…","reasoning":true|false,"type":"ai","code":0}
 *        data: [DONE]
 * ```
 *
 * 几个**反直觉**的点，都是踩过的：
 *
 *   1. **`input.input` 不是用户原话**，而是一层 ACP 信封（JSON 字符串）：
 *      `{"_format":"acp-prompt","version":1,"prompt":[{"type":"text","text":"<用户原话>"}]}`。
 *      直接塞纯文本 → 上游判定「消息内容为空」，模型会反问你「你想做什么」。
 *   2. **`content` 不是正文，是模型的 JSON 动作**：
 *      `{"action":"completion","thinking":"…","taskCompletion":"<真正的回答>"}`；
 *      提问时是 `{"action":"ask","question":"…","options":[…]}`；
 *      要动工具时是 `{"action":"review","tool":{…}}`。正文要**解析后再取**。
 *   3. **模型列表不在任何接口里**：`orcaterm.ai/cgi/api?action=DescribeAIModelList`
 *      对我们的账号返回空数组，客户端里的 9 个模型是随包内置的。这里按界面抄表。
 *   4. **`TokenHub/hy4` 在界面里有、上游没加载**（`[ERROR]: [LLM_ERROR]: LLM(TokenHub/hy4)
 *      is not loaded.`），所以目录里标了「上游未加载」，选中会立刻报错而不是静默空转。
 *   5. **没有 usage / 额度回执**：SSE 只有正文与思维链，`hunyuan_ai` 那条 1000/月配额
 *      与 AI 无关（打了十几轮仍是 0）。所以额度这一项如实报「未开放」。
 *
 * ## 能力边界（如实写在这里，UI 也这么显示）
 *
 *   - ✅ 流式正文 + 思维链（`reasoningContent`）
 *   - ✅ 思考档位 `low` / `high` / `max`（实测有效：max 的思维链明显更长）
 *   - ❌ **DSH 的工具**：上游有自己的工具环，但工具目录是它服务端的白名单，
 *     第三方注册不进去。2026-11-27 线上实测：
 *
 *       | 试法 | 结果 |
 *       |---|---|
 *       | 4 种 schema（OpenAI / Anthropic / 裸 / DSH 真实 `pwsh`+`read`）× mode 0/1/2 × `orcaterm`/`lighthouse` | 全部被无视，模型回「没有工具」 |
 *       | `{type:'system',name:'dsh_pwsh'}`（自造名） | 「当前没有名为 dsh_pwsh 的可用工具」 |
 *       | `{type:'ui',name:'dsh_pwsh'}` + `uiServers` 声明 | 同上：UI 工具也不吃外部定义 |
 *       | `{type:'system',name:'hyaide_agent_executor'}` | ✅ 模型真的发 `action:"review"`，调 `orcaterm_list_connections` / `run_sandbox_task` |
 *
 *     `setting.tools` 里放的是**名字引用**（`{type,name,mcpServer?}`），schema 在它服务端，
 *     名字命中注册表才生效。完整工具环是：模型 → `review` → 客户端回
 *     `input.type:'review'` + `reviewAction:'approve'` + `historyMessages` → 服务端执行 →
 *     结果以 `{content:[{type:'text',text}],isError}` 回流 → 模型继续。
 *     这条环本插件走通过（approve 后确实收到了工具结果），卡在**执行**那步：同一枚
 *     能聊天的 JWT 到工具链就不认 —— `orcaterm_list_connections` 报
 *     `[ORCATERM_AUTH_EXPIRED] VERIFY_USER_FAILED`，`run_sandbox_task` 报
 *     `{"Code":"VERIFY_USER_FAILED","Message":"JWT_INVALID_OR_EXPIRED"}`。
 *     所以插件里这个平台只能**对话**，做不了 DSH 那种带工具的 Agent 循环。
 *   - ℹ️ 客户端那套「本地 CLI 接入」（`claude`/`codex`/`cursor`/`kimi`/`opencode`/`codebuddy`
 *     的 `--version` 探测 + 往各自配置里写 hook）跟模型工具无关：工具跑在 CLI 进程里，
 *     OrcaTerm 只负责把事件画成面板、替用户点批准。
 *   - ❌ 签到 / 活动任务：客户端里没有这类入口。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { BaseAdapter } from './base.js'
import { SseDecoder } from '../core/sse.js'
                                                                         
             
                     
                
                 
              
              
            
            
                
              
                         

/** 客户端数据目录（roaming）。 */
const APP_DIR = 'com.orcaterm-desktop-global.app'
/** 登录态文件：`{oauth_access_token, oauth_expires_at, userId, auth_identity, …}`。 */
const AUTH_FILE = 'data.bin'

const LIGHTAI_ORIGIN = 'https://lightai.tencentcloud.com'
const CONVERSATION_PATH = '/assistant/conversation'
const CHAT_PATH = '/assistant/chat'
const ASSISTANT_NAME = 'orcaterm'
const ASSISTANT_MODE = '0'

/** 客户端自己带的头，少一个都可能被风控。 */
const CLIENT_HEADERS                         = {
  'x-product': ASSISTANT_NAME,
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
}

/** 客户端的思考档位（选中器里是 Low / High / Max）。 */
const REASONING_EFFORTS = ['low', 'high', 'max']

                         
                    
            
               
              
                       
                 
                           
                 
               
 

/**
 * 客户端模型选择器里的 9 项（逐项实测于 2026-11-27）。
 * `hy4` 界面有、上游报 `is not loaded`，保留但标注，选中会给出明确错误。
 */
export const ORCATERM_MODELS                  = [
  { id: 'TokenHub/hy4', name: 'Hy4', vision: true, loaded: false, note: '上游未加载：网关返回 LLM(TokenHub/hy4) is not loaded' },
  { id: 'TokenHub/hy3', name: 'Hy3', vision: true, loaded: true },
  { id: 'TokenHub/kimi-k3', name: 'Kimi-K3', vision: true, loaded: true },
  { id: 'TokenHub/glm-5.3-flash', name: 'GLM-5.3-Flash', vision: true, loaded: true },
  { id: 'TokenHub/glm-5.3', name: 'GLM-5.3', vision: true, loaded: true },
  { id: 'TokenHub/glm-5.2', name: 'GLM-5.2', vision: true, loaded: true },
  { id: 'TokenHub/deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', vision: true, loaded: true },
  { id: 'TokenHub/deepseek-v4-flash', name: 'DeepSeek-V4-Flash', vision: true, loaded: true },
  { id: 'TokenHub/deepseek-v4-pro', name: 'Deepseek-V4-Pro', vision: true, loaded: true },
]

                        
               
                    
                 
                  
                   
 

function appDataDir()         {
  return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), APP_DIR)
}

/**
 * 读本机客户端的登录态。
 *
 * `data.bin` 是明文 JSON（不是 Chromium 的 v10 密文，也没有 DPAPI 包裹）——
 * 这一点是实测确认的，和千问办公那种加密库完全不同，所以这里不需要 powershell 解 DPAPI。
 */
function readAppAuth()               {
  const file = path.join(appDataDir(), AUTH_FILE)
  if (!fs.existsSync(file)) {
    throw new Error(`没找到 OrcaTerm 登录态（${file}）：先打开 OrcaTerm Global 客户端登录一次`)
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))     
                                
                              
                    
                           
   
  const token = typeof raw.oauth_access_token === 'string' ? raw.oauth_access_token.trim() : ''
  if (token === '') throw new Error('OrcaTerm 登录态里没有 token（客户端可能未登录）')
  const expiresAt = typeof raw.oauth_expires_at === 'number' && Number.isFinite(raw.oauth_expires_at) ? raw.oauth_expires_at : undefined
  const userId = typeof raw.userId === 'string' ? raw.userId : typeof raw.userId === 'number' ? String(raw.userId) : undefined
  const identity = (raw.auth_identity ?? {})                                                                                       
  const nickName = typeof identity.nickName === 'string' ? identity.nickName : undefined
  return {
    token,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(userId !== undefined ? { userId } : {}),
    ...(nickName !== undefined ? { nickName, account: nickName } : {}),
  }
}

/** 把 ACP 信封包起来 —— 直接塞纯文本上游会当成空消息。 */
function acpPrompt(text        )         {
  return JSON.stringify({ _format: 'acp-prompt', version: 1, prompt: [{ type: 'text', text }] })
}

/** 消息内容永远是字符串（多模态数组拍平成文本，图片走不了这条通道）。 */
function textOf(content                        )         {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && typeof (part                      ).text === 'string') return String((part                      ).text)
        return ''
      })
      .join('')
  }
  return ''
}

/**
 * 把整段对话拍成一条 prompt。
 *
 * 只在**新会话**时用：上游的会话是有状态的（同 conversationId 能记住上一轮），
 * 所以能复用会话时只发最后一句话；只有接不上会话才把历史塞进来。
 */
function flattenMessages(messages               )         {
  const lines           = []
  for (const message of messages) {
    const text = textOf(message.content).trim()
    if (text === '') continue
    if (message.role === 'system' || message.role === 'developer') lines.push(`【系统设定】\n${text}`)
    else if (message.role === 'user') lines.push(`【用户】\n${text}`)
    else if (message.role === 'assistant') lines.push(`【助手】\n${text}`)
    else if (message.role === 'tool') lines.push(`【工具结果】\n${text}`)
  }
  return lines.join('\n\n')
}

/** 整段消息的指纹（不去尾）。 */
function messagesHash(messages               )         {
  const head = messages.map((m) => `${m.role}:${textOf(m.content)}`)
  return crypto.createHash('sha1').update(head.join('\u0000')).digest('hex').slice(0, 20)
}

/** 会话键：用「本轮之前的历史」算指纹，同一段历史 → 同一个会话。 */
function historyKey(messages               )         {
  return messagesHash(messages.slice(0, -1))
}

function stripFences(text        )         {
  const trimmed = text.trim()
  const fenced = trimmed.match(/^```(?:json)?\r?\n([\s\S]*?)\r?\n```$/)
  return fenced ? fenced[1].trim() : trimmed
}

                         
                 
                   
                         
                   
                   
                                                                               
 

/**
 * 把模型的 JSON 动作翻成人话。
 *
 * 三种 action 实测都出现过：
 *   - `completion`：正常回答 → 取 `taskCompletion`
 *   - `ask`：模型反问 → 取 `question` + `options`
 *   - `review`：模型要调它自己的工具 → 这里执行不了，如实说明，不假装成功
 */
function actionToText(raw        )                                                            {
  const body = stripFences(raw)
  let payload               
  try {
    payload = JSON.parse(body)                 
  } catch {
    return { text: body, kind: 'raw' }
  }
  const completion = typeof payload.taskCompletion === 'string' ? payload.taskCompletion.trim() : ''
  if (payload.action === 'completion' && completion !== '') return { text: completion, kind: 'answer' }
  if (payload.action === 'ask') {
    const question = typeof payload.question === 'string' ? payload.question.trim() : ''
    const options = Array.isArray(payload.options) ? payload.options.map((item) => String(item)) : []
    const text = options.length > 0 ? `${question}\n\n${options.map((item, index) => `${String(index + 1)}. ${item}`).join('\n')}` : question
    if (text !== '') return { text, kind: 'ask' }
  }
  if (payload.action === 'review' && payload.tool) {
    const name = payload.tool.name ?? '未知工具'
    const args = payload.tool.args === undefined ? '' : ` ${JSON.stringify(payload.tool.args).slice(0, 400)}`
    return { text: `OrcaTerm Agent 想调用它自己的工具 ${name}${args}。这类工具由客户端执行，本插件无法代跑，所以只把意图转给你。`, kind: 'tool' }
  }
  if (completion !== '') return { text: completion, kind: 'answer' }
  const thinking = typeof payload.thinking === 'string' ? payload.thinking.trim() : ''
  if (thinking !== '') return { text: thinking, kind: 'raw' }
  return { text: body, kind: 'raw' }
}

                    
                  
                           
                     
               
               
              
 

export class OrcatermAdapter extends BaseAdapter {
  constructor() {
    super({
      id: 'orcaterm',
      name: 'OrcaTerm',
      doc: 'https://orcaterm.ai',
      credentialHint: '网页登录走本机客户端：装好 OrcaTerm Global 并登录一次，插件直接读它的登录态；也可以手动粘贴 Bearer token',
      implemented: true,
      capabilities: {
        checkIn: false,
        quota: false,
        models: true,
        tasks: false,
        chat: true,
        reasoning: true,
        source: 'probe',
        notes: {
          checkIn: 'OrcaTerm 客户端没有签到入口，上游也没有签到接口。',
          quota: 'OrcaTerm 没有公开 AI 额度接口（cgi 的 hunyuan_ai 配额与 AI 无关，实测多轮对话后仍为 0）。',
          tasks: '客户端里没有活动任务入口。',
          chat: '上游是 Agent 协议：正文包在 {"action":…,"taskCompletion":…} 里，已解析后再转发。',
          tools: '上游工具有自己的白名单：setting.tools 只吃 {type,name} 名字引用，自造名（dsh_pwsh / ui 类型）模型直接回「没有该工具」；命中它注册表的名字（如 hyaide_agent_executor）才会发 review 工具请求，而执行那步要它客户端的登录态（JWT_INVALID_OR_EXPIRED）。所以只能对话。',
        },
      },
    })
  }

  // ───────────────────── 凭证 ─────────────────────

           async getCredentials(record               , ctx                )                              {
    const stored = record.credentials
    if (typeof stored.token === 'string' && stored.token.trim() !== '') {
      return {
        ...stored,
        token: stored.token.trim(),
        ...(typeof stored.expiresAt === 'number' ? { expiresAt: stored.expiresAt } : {}),
      }
    }
    const cached = ctx.cache.get              ('orcaterm:auth')
    if (cached) return this.credentialsOf(cached)
    const auth = readAppAuth()
    ctx.cache.set('orcaterm:auth', auth, 60_000)
    ctx.log.debug('已读取 OrcaTerm 本机登录态', `user=${auth.userId ?? '?'}`)
    return this.credentialsOf(auth)
  }

  /** `user.id` 是上游必填项，所以 userId 一定要跟着凭证走。 */
          credentialsOf(auth              )                     {
    return {
      token: auth.token,
      ...(auth.expiresAt !== undefined ? { expiresAt: auth.expiresAt } : {}),
      ...(auth.account !== undefined ? { account: auth.account } : {}),
      ...(auth.userId !== undefined ? { userId: auth.userId } : {}),
    }
  }

           async validateCredentials(
    record               ,
    ctx                ,
  )                                                               {
    let credentials                    
    try {
      credentials = await this.getCredentials(record, ctx)
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error), kind: 'auth' }
    }
    const url = new URL('/assistant/conversation/list', LIGHTAI_ORIGIN)
    url.searchParams.set('offset', '0')
    url.searchParams.set('limit', '1')
    url.searchParams.set('orderBy', 'ts')
    url.searchParams.set('order', 'desc')
    const result = await ctx.http(url.toString(), { headers: this.headersOf(credentials), timeoutMs: 15_000 })
    if (result.ok) return { ok: true, message: '登录态可用（已向 LightAI 验证）' }
    if (result.status === 401 || result.status === 403) {
      return { ok: false, message: '登录态已失效：打开 OrcaTerm 客户端重新登录一次（token 只有 2 小时）', kind: 'auth' }
    }
    return { ok: false, message: `上游返回 HTTP ${String(result.status)}：${result.text.slice(0, 160)}`, kind: this.detectError(result.status, result.body, result.headers) }
  }

           headersOf(credentials                    )                         {
    const token = typeof credentials.token === 'string' ? credentials.token : ''
    return {
      ...CLIENT_HEADERS,
      accept: 'application/json',
      // 少了它 fetch 会把 JSON 字符串当 text/plain 发出去，上游直接回 JSON 而不是 SSE。
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      cookie: `ot_session=${token}`,
      'x-seqid': crypto.randomUUID(),
    }
  }

  // ───────────────────── 额度 / 模型 ─────────────────────

           async getQuota(record               , _ctx                )                         {
    return {
      accountId: record.id,
      unit: 'unknown',
      fetchedAt: Date.now(),
      error: 'OrcaTerm 没有公开 AI 额度接口，客户端里也看不到剩余次数',
    }
  }

           async getModelMetaList(_record               , _ctx                )                       {
    return ORCATERM_MODELS.map((model) => ({
      id: model.id,
      name: model.name,
      agentId: this.id,
      agentName: this.name,
      // 客户端这几项都挂「限时免费」角标；倍率按 0 处理，但把来源写清楚。
      multiplier: 0,
      multiplierSource: 'client:限时免费',
      reasoning: true,
      reasoningEfforts: REASONING_EFFORTS,
      defaultReasoningEffort: 'high',
      inputModalities: model.vision ? ['text', 'image'] : ['text'],
      free: true,
      description: model.loaded ? 'OrcaTerm Agent · 限时免费' : (model.note ?? '上游未加载'),
      updatedAt: Date.now(),
    }))
  }

  // ───────────────────── 登录（读本机登录态） ─────────────────────

  async beginLogin(ctx                )                            {
    ctx.log.info('OrcaTerm 登录：读取本机客户端登录态', 'mode=local')
    return {
      mode: 'local',
      authUrl: 'https://orcaterm.ai',
      message: '打开 OrcaTerm Global 客户端，用 Google 账号登录一次；登录完成后点「刷新登录状态」，插件会读取它的本机登录态（token 约 2 小时有效）',
      expiresInSec: 600,
      state: { kind: 'local', startedAt: Date.now() },
    }
  }

  async pollLogin(state         , _ctx                )                           {
    const flow = state                                                
    if (!flow || flow.kind !== 'local') return { status: 'failed', message: '登录会话状态丢失，请重新点「登录」' }
    let auth              
    try {
      auth = readAppAuth()
    } catch (error) {
      return { status: 'pending', message: error instanceof Error ? error.message : String(error) }
    }
    if (auth.expiresAt !== undefined && auth.expiresAt <= Date.now()) {
      return { status: 'pending', message: '本机登录态已过期：在 OrcaTerm 客户端里重新打开一次（它会自动续期）' }
    }
    const label = auth.nickName ?? auth.account ?? `OrcaTerm ${auth.userId ?? ''}`.trim()
    return {
      status: 'ready',
      label,
      ...(auth.userId !== undefined ? { accountKey: auth.userId } : {}),
      credentials: {
        token: auth.token,
        ...(auth.expiresAt !== undefined ? { expiresAt: auth.expiresAt } : {}),
        ...(auth.account !== undefined ? { account: auth.account } : {}),
        ...(auth.userId !== undefined ? { userId: auth.userId } : {}),
        source: 'local',
      },
      message: '已读取 OrcaTerm 本机登录态',
    }
  }

  // ───────────────────── 对话 ─────────────────────

  ;        async *requestChatStream(
    payload             ,
    record               ,
    ctx                ,
    signal             ,
  )                             {
    let credentials                    
    try {
      credentials = await this.getCredentials(record, ctx)
    } catch (error) {
      yield { type: 'error', failure: { kind: 'auth', message: error instanceof Error ? error.message : String(error), at: ctx.now() } }
      return
    }
    const token = typeof credentials.token === 'string' ? credentials.token.trim() : ''
    if (token === '') {
      yield { type: 'error', failure: { kind: 'auth', message: '没有 OrcaTerm token：先登录客户端，或在账号里粘贴 Bearer token', at: ctx.now() } }
      return
    }

    const model = ORCATERM_MODELS.find((item) => item.id === payload.model || item.name === payload.model || item.id.split('/')[1] === payload.model)
    if (!model) {
      yield {
        type: 'error',
        failure: { kind: 'not_found', message: `OrcaTerm 没有这个模型：${payload.model}（可选 ${ORCATERM_MODELS.map((item) => item.id).join(' / ')}）`, at: ctx.now() },
      }
      return
    }
    if (!model.loaded) {
      yield { type: 'error', failure: { kind: 'not_found', message: model.note ?? `${model.name} 上游未加载`, at: ctx.now() } }
      return
    }

    const effort = typeof payload.reasoning_effort === 'string' && REASONING_EFFORTS.includes(payload.reasoning_effort) ? payload.reasoning_effort : 'high'

    // 会话复用：上游按 conversationId 记历史，接得上就只发最后一句。
    const reuseKey = `orcaterm:conv:${historyKey(payload.messages)}`
    const reused = ctx.facts?.get                            (reuseKey)
    let conversationId        
    let promptText        
    if (reused && typeof reused.id === 'string' && typeof reused.at === 'number' && ctx.now() - reused.at < 6 * 60 * 60 * 1000) {
      conversationId = reused.id
      promptText = textOf(payload.messages[payload.messages.length - 1]?.content)
    } else {
      const created = await this.createConversation(token, ctx)
      if (created.error !== undefined) {
        yield { type: 'error', failure: { kind: created.kind, message: created.error, status: created.status, at: ctx.now() } }
        return
      }
      conversationId = created.id
      promptText = payload.messages.length > 1 ? flattenMessages(payload.messages) : textOf(payload.messages[0]?.content)
    }

    const send = ctx.fetch ?? fetch
    const inputId = crypto.randomUUID()
    const url = new URL(CHAT_PATH, LIGHTAI_ORIGIN)
    url.searchParams.set('name', ASSISTANT_NAME)
    url.searchParams.set('mode', ASSISTANT_MODE)
    url.searchParams.set('csrfCode', '')
    url.searchParams.set('sseresume', 'true')
    const body = {
      conversationId,
      user: {
        id: credentials.userId ?? '',
        setting: {
          mcpServers: [],
          uiServers: [],
          tools: [],
          approvedTools: [],
          approvedMCPTools: [],
          enableAutoSubtaskExecution: false,
          env: [],
          model: model.id,
          modelDesc: { kwargs: { thinking: { type: 'enabled' }, reasoning_effort: effort } },
          extra: { orcaterm: {} },
          selectedMCPTools: {},
          selectedUITools: {},
          a2a: {},
          hideToolMessage: true,
          language: '中文（简体）',
          multimodal: true,
          enableThinking: true,
        },
      },
      input: { type: 'start', input: acpPrompt(promptText), id: inputId, emphasisPrompt: '', files: [] },
      stream: true,
    }

    ctx.log.debug(`→ OrcaTerm chat model=${model.id}`, `effort=${effort} messages=${String(payload.messages.length)} reuse=${reused ? 'yes' : 'no'}`)

    let response          
    try {
      response = await send(url.toString(), {
        method: 'POST',
        headers: { ...this.headersOf(credentials), accept: 'text/event-stream', 'x-seqid': inputId },
        body: JSON.stringify(body),
        signal,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      yield { type: 'error', failure: { kind: 'network', message: `连接 OrcaTerm 上游失败：${message}`, at: ctx.now() } }
      return
    }

    if (!response.ok) {
      let text = ''
      try {
        text = await response.text()
      } catch {
        /* 读不到就当空 */
      }
      yield {
        type: 'error',
        failure: {
          kind: this.detectError(response.status, text, response.headers),
          message: this.describeHttpFailure(response.status, text),
          status: response.status,
          at: ctx.now(),
        },
      }
      return
    }

    const decoder = new SseDecoder()
    const reader = response.body?.getReader()
    if (!reader) {
      yield { type: 'error', failure: { kind: 'server', message: 'OrcaTerm 上游没有返回流式响应体', at: ctx.now() } }
      return
    }
    const textDecoder = new TextDecoder()
    let content = ''
    let reasoningChars = 0
    let sawDone = false
    let upstreamError                    

    try {
      while (!sawDone) {
        const { value, done } = await reader.read()
        if (done) break
        const chunk = textDecoder.decode(value, { stream: true })
        for (const data of decoder.push(chunk)) {
          if (data === '[DONE]') {
            sawDone = true
            break
          }
          if (data.startsWith('[ERROR]')) {
            upstreamError = data.replace(/^\[ERROR\]:?\s*/, '').slice(0, 300)
            continue
          }
          let frame          
          try {
            frame = JSON.parse(data)            
          } catch {
            continue
          }
          if (typeof frame.code === 'number' && frame.code !== 0) {
            upstreamError = `上游返回 code=${String(frame.code)}`
            continue
          }
          const reasoning = typeof frame.reasoningContent === 'string' ? frame.reasoningContent : ''
          if (reasoning !== '') {
            reasoningChars += reasoning.length
            yield { type: 'reasoning', text: reasoning }
          }
          if (frame.reasoning === true) continue
          if (typeof frame.content === 'string' && frame.content !== '') content += frame.content
        }
      }
      for (const data of decoder.flush()) {
        if (data === '[DONE]') continue
        if (data.startsWith('[ERROR]')) {
          upstreamError = data.replace(/^\[ERROR\]:?\s*/, '').slice(0, 300)
          continue
        }
        try {
          const frame = JSON.parse(data)            
          if (typeof frame.content === 'string' && frame.reasoning !== true) content += frame.content
        } catch {
          /* 忽略残帧 */
        }
      }
    } catch (error) {
      if (signal.aborted) {
        yield { type: 'finish', reason: 'aborted' }
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      yield { type: 'error', failure: { kind: 'network', message: `OrcaTerm 流中断：${message}`, at: ctx.now() } }
      return
    }

    if (upstreamError !== undefined && content.trim() === '') {
      yield {
        type: 'error',
        failure: {
          kind: /not loaded/i.test(upstreamError) ? 'not_found' : 'server',
          message: `OrcaTerm 上游：${upstreamError}`,
          at: ctx.now(),
        },
      }
      return
    }

    const parsed = actionToText(content)
    if (parsed.text !== '') yield { type: 'text', text: parsed.text }
    ctx.log.debug('← OrcaTerm chat 完成', `kind=${parsed.kind} reasoning=${String(reasoningChars)}ch content=${String(content.length)}ch`)
    if (ctx.facts) {
      // 记的是「这一轮之后的历史指纹」——下一轮的 prefix 正好等于它，才能命中复用。
      const nextKey = `orcaterm:conv:${messagesHash([...payload.messages, { role: 'assistant', content: parsed.text }])}`
      ctx.facts.set(nextKey, { id: conversationId, at: ctx.now() })
    }
    yield { type: 'finish', reason: 'stop' }
  }

  /** 建一个上游会话；失败时把分类与文案一起带回去。 */
          async createConversation(
    token        ,
    ctx                ,
  )                                                                             {
    const id = crypto.randomUUID()
    const send = ctx.fetch ?? fetch
    let response          
    try {
      response = await send(`${LIGHTAI_ORIGIN}${CONVERSATION_PATH}`, {
        method: 'POST',
        headers: this.headersOf({ token }),
        body: JSON.stringify({ id, title: '新对话', ts: Date.now(), customTitle: '', aiTitle: '', tags: [ASSISTANT_NAME] }),
      })
    } catch (error) {
      return { id, error: `建立 OrcaTerm 会话失败：${error instanceof Error ? error.message : String(error)}`, kind: 'network', status: 0 }
    }
    if (!response.ok) {
      let text = ''
      try {
        text = await response.text()
      } catch {
        /* 忽略 */
      }
      return { id, error: this.describeHttpFailure(response.status, text), kind: this.detectError(response.status, text, response.headers), status: response.status }
    }
    // 上游会原样回显我们给的 id；以响应为准（它将来若改成自生成也接得住）。
    let serverId = id
    try {
      const payload = (await response.json())                               
      const echoed = payload?.data?.id
      if (typeof echoed === 'string' && echoed.trim() !== '') serverId = echoed.trim()
    } catch {
      /* 回显解析失败就用本地 id */
    }
    return { id: `cid-${serverId}-${ASSISTANT_NAME}` }
  }

          describeHttpFailure(status        , text        )         {
    if (status === 401) return 'OrcaTerm 登录态已失效（401）：打开客户端重新登录一次（token 只有 2 小时）'
    if (status === 403) return '被上游拒绝（403）：这个账号没有该模型的权限'
    if (status === 429) return '上游限流（429）：稍后再试'
    return `OrcaTerm 上游返回 HTTP ${String(status)}：${text.slice(0, 200)}`
  }

           detectError(status        , _body         , _headers         )            {
    if (status === 401) return 'auth'
    if (status === 403) return 'quota'
    if (status === 404) return 'not_found'
    if (status === 429) return 'rate_limit'
    if (status >= 500) return 'server'
    if (status === 0) return 'network'
    return 'bad_request'
  }
}


//# sourceURL=src/adapters/orcaterm.ts