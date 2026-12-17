/**
 * 灵犀官方 app-server 的 JSON-RPC over stdio 客户端。
 *
 * ## 为什么是这条通道
 *
 * 灵犀桌面端（Electron）**自己不直连模型网关**：它 spawn 一个 Go 进程
 * `app_server_link/service/lingxi.exe -stdin`，用换行分隔的 JSON-RPC 2.0
 * 驱动它。鉴权（`X-Kso-AccessToken` / `X-Client-Type: lingxi_claw` 等网关
 * 身份头）由那个进程内部换取，外部只需要给它一个已登录的 `wps_sid`。
 *
 * 直接打 `https://ai-gateway.wps.cn/api/v3/chat/completions` 会 403
 * `Forbidden.Forbidden.AuthorizationFailure` —— cookie 不够，缺的就是
 * 这层由 app-server 代签的身份。所以这里走它的原生通道。
 *
 * ## 握手（逐字对照客户端 out/main/index.js）
 *
 * ```
 * request  initialize {protocol_version, client_info, capabilities, device_id, device_name}
 * notify   initialized
 * request  account/login/start {auth_mode:"wps_sid", wps_sid}
 * request  session/start {client_type, session_type, workspace_dir}
 * request  session/subscribe {session_id}          → {subscription_id}
 * request  run/start {session_id, agent_input, model:{provider,model_name}}
 * ```
 *
 * ## 事件（`session/subscription/event` 通知的 params）
 *
 * ```
 * run.start / component.start / component.content / component.end / run.end
 * ```
 * `component.content` 带 `delta` —— **这是真增量**，不是拼出来的。
 */

import { spawn,                                     } from 'node:child_process'

/** 协议版本，取自客户端常量。服务端会回显并校验。 */
export const LINGXI_PROTOCOL_VERSION = '2026-08-13'

/** 客户端身份。服务端按它选网关身份，必须与官方一致。 */
const CLIENT_NAME = 'wps-lingxi-desktop'

/** 会话类型。`cowork_client` 是桌面端主对话用的那种。 */
export const LINGXI_SESSION_TYPE = 'cowork_client'

/** 一轮对话的硬上限。上游单轮可能很长，给足预算。 */
const DEFAULT_RUN_TIMEOUT_MS = 300_000

/** 握手/建会话这类控制面调用的上限。 */
const CONTROL_TIMEOUT_MS = 60_000

/** 单行 JSON-RPC 报文的上限，防止异常上游把内存打满。 */
const MAX_LINE_BYTES = 32 * 1024 * 1024

                                  
          
           
                
                  
             
            
                 
               
             
                 
             

                                               
                                               
                            
                            
                 
                                                 
                 
 

                      
                  
                             
                 
                  
                  
                                                                             
 

                
                                   
                                         
                       
 

                                         
                            
                 
                                 
                 
                        
             
                                           
                  
                                         
                     
                     
                  
                
                     
              
                       
                                  
                                                  
 

/** 一轮里我们关心的事件。 */
                            
                                   
                                        
                                                     
                                                                 
                                                                  

/**
 * `agent_input.files[]` 的一项。
 *
 * 字段名从 `lingxi.exe` 的 Go 类型里读出来的（`json:"..."` 标签）：
 * `name` / `file_name` / `file_id` / `file_source` / `storage_path`。
 * 官方客户端走「先上传拿 file_id」，但协议同时留了 `storage_path`，
 * 让独立进程可以直接引用本地文件 —— 具体哪一种被接受由实测决定。
 */
                                  
              
                   
                  
                      
                       
 

/**
 * 上游错误里能判定的几种，映射到 DSH 的 failure kind。
 *
 * 判定顺序重要：先看 v7code（最精确），再看 result 名，最后才看消息文本。
 */
export function classifyLingxiFailure(error   
                 
                 
                  
 )                       {
  const code = error.v7code
  const result = (error.result ?? '').trim()
  const message = (error.message ?? '').trim()

  if (result === 'CreditInsufficient' || code === 40337) return 'quota'
  if (result === 'UserUnauthorized' || result === 'UserIdentityNotVerified') return 'auth'
  if (result === 'SessionNotExisted' || result === 'NotFound') return 'not_found'
  if (result === 'PermissionDenied') return 'bad_request'
  if (result === 'InvalidArgument') return 'bad_request'
  if (result === 'RateLimited' || code === 429) return 'rate_limit'
  if (result === 'RiskControl' || result === 'TriggerAbuse') return 'risk_control'
  if (result === 'SessionIsRunning') return 'bad_request'

  if (/\b(?:401|403)\b/.test(message)) return 'auth'
  if (/\b429\b/.test(message)) return 'rate_limit'
  if (code !== undefined && code >= 500_000_000) return 'server'
  if (code !== undefined && code >= 400_000_000) return 'bad_request'
  return 'unknown'
}

function makeError(input   
                 
                             
                 
                 
 )                 {
  const error = new Error(input.message)                  
  error.kind = input.kind ?? classifyLingxiFailure(input)
  if (input.v7code !== undefined) error.v7code = input.v7code
  if (input.result !== undefined) error.result = input.result
  return error
}

/** 把 JSON-RPC 错误对象翻译成带 kind 的错误。 */
function toRpcError(input                                                                     )                 {
  const data = input.data ?? {}
  const v7code = typeof data.v7code === 'number' ? data.v7code : undefined
  const result = typeof data.result === 'string' ? data.result : undefined
  const hint = typeof data.hint === 'string' ? data.hint : ''
  const detail = typeof data.msg === 'string' ? data.msg : ''
  const message = [input.message ?? '', detail, hint].filter((each) => each !== '').join(' — ')
  return makeError({
    message: message === '' ? 'Lingxi app-server rejected the request.' : message,
    v7code,
    result,
  })
}

/**
 * 一个 app-server 进程 + 一条 JSON-RPC 连接。
 *
 * 生命周期比单轮对话长：握手、登录、建会话都是贵的操作，复用同一个进程
 * 才能让「同一会话多轮」保持上下文。`dispose()` 负责关干净。
 */
export class LingxiAppServer {
                   options                        
                   child                                
                   pending = new Map                 ()
                   eventHandlers = new Set                                 ()
                   log                                            
          nextId = 1
          buffer = ''
          closed = false
          exitReason = ''
          subscriptionId = ''
          started = false

          constructor(options                        ) {
    this.options = options
    this.log = options.log ?? (() => {})
    this.child = spawn(
      options.exePath,
      [
        '-stdin',
        '-data-dir',
        options.dataDir,
        '-auth-file',
        options.authFile,
        '-client-type', options.clientType ?? 'lingxi_claw',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    )                                  

    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk        ) => this.onData(chunk))
    this.child.stdout.on('close', () => this.onExit('stdout closed'))
    this.child.on('exit', (code, signal) => this.onExit(`exit ${code ?? 'null'}${signal ? `/${signal}` : ''}`))
    // stderr 是 app-server 自己的日志；留一行摘要即可，别把终端刷满。
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk        ) => {
      const first = chunk.split('\n')[0]?.trim()
      if (first !== undefined && first !== '') this.log('Lingxi app-server stderr', first.slice(0, 400))
    })
  }

  /** spawn 进程并发起握手。任一环节失败都会杀掉进程并抛出。 */
  static async open(options                        )                           {
    const server = new LingxiAppServer(options)
    try {
      await server.handshake()
      return server
    } catch (error) {
      await server.dispose()
      throw error
    }
  }

          async handshake()                {
    if (this.started) return
    const init = asRecord(
      await this.request(
        'initialize',
        {
          protocol_version: LINGXI_PROTOCOL_VERSION,
          client_info: { name: CLIENT_NAME, version: '7.3.0' },
          capabilities: {
            bash_approval: false,
            skill_management: true,
            timer_task: true,
            auth_refresh: true,
          },
          device_id: this.options.deviceId,
          device_name: this.options.deviceName ?? 'DSH-HOST',
        },
        20_000,
      ),
    )
    const formats = asStringArray(asRecord(init?.capabilities)?.supported_api_formats)
    this.log('Lingxi app-server ready', `protocol=${asText(init?.protocol_version)} formats=${formats.join(',') || '(none)'}`)

    this.notify('initialized')
    const login = asRecord(
      await this.request('account/login/start', { auth_mode: 'wps_sid', wps_sid: this.options.sid }, CONTROL_TIMEOUT_MS),
    )
    if (login?.logged_in !== true) {
      throw makeError({ message: 'Lingxi app-server did not accept the wps_sid.', kind: 'auth' })
    }
    this.started = true
  }

  // ───────────────────── 传输 ─────────────────────

          onData(chunk        )       {
    this.buffer += chunk
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.buffer = ''
      this.log('Lingxi app-server line exceeded the size cap and was dropped.')
      return
    }
    for (;;) {
      const nl = this.buffer.indexOf('\n')
      if (nl < 0) return
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (line === '') continue
      let message            
      try {
        message = JSON.parse(line)              
      } catch {
        continue
      }
      this.route(message)
    }
  }

          route(message            )       {
    if (message.id !== undefined && message.id !== null) {
      const key = String(message.id)
      const pending = this.pending.get(key)
      if (pending === undefined) return
      this.pending.delete(key)
      clearTimeout(pending.timer)
      if (message.error !== undefined) {
        pending.reject(toRpcError(message.error))
      } else {
        pending.resolve(message.result)
      }
      return
    }
    if (typeof message.method === 'string' && message.method.startsWith('session/subscription')) {
      this.onSubscriptionEvent(message.params)
    }
  }

  /**
   * 订阅事件只做「翻译 + 广播」，不在这里判错。
   *
   * `run/end` 之外的终态（`agent.error` / `run.error`）也会翻译成 `end`，
   * 让调用方只有一个等待点。
   */
          onSubscriptionEvent(params         )       {
    const bag = asRecord(params)
    if (bag === undefined) return
    const rawEvent = asText(bag.event) || asText(bag.type)
    const event = rawEvent.replace(/\./g, '/')
    const data = asRecord(bag.data) ?? {}

    if (event === 'component/content') {
      const type = asText(data.type)
      const delta = asText(data.delta)
      if (delta === '') return
      if (type === 'c_text') this.emit({ type: 'text', delta })
      else if (type === 'c_reasoning') this.emit({ type: 'reasoning', delta })
      return
    }

    if (event === 'token_usage/updated') {
      const usage = asRecord(data.usage)
      if (usage !== undefined) this.emit({ type: 'usage', usage })
      return
    }

    if (event === 'session/subscription/end' || event === 'session/subscription/event_end') {
      // 订阅被服务端关掉。`reason: "not_running"` 最常见 —— 订阅时还没有正在跑的
      // run，服务端直接收摊。这不算失败：正文已经在 `component.end` 之前到齐，
      // 这里只把终止点上移，避免调用方一直等到超时。
      const reason = asText(data.reason)
      if (reason !== '' && reason !== 'not_running') {
        this.emit({ type: 'end', finishReason: `error:network:subscription ended (${reason})` })
      }
      return
    }

    if (event === 'component/end') {
      const type = asText(data.type)
      const full = data.full_content
      if (type === 'c_token_usage') {
        const usage = asRecord(full)
        if (usage !== undefined) this.emit({ type: 'usage', usage })
      } else if (type === 'c_tool_call') {
        const call = asRecord(full) ?? {}
        this.emit({
          type: 'tool_call',
          name: asText(call.name),
          args: asText(call.arguments),
          id: asText(call.id),
        })
      }
      return
    }

    if (event === 'run/end') {
      const reason = asText(data.finish_reason) || asText(data.stop_reason) || 'stop'
      const credit = asNumber(data.credit_consumed)
      this.emit({ type: 'end', finishReason: reason, ...(credit === undefined ? {} : { creditConsumed: credit }) })
      return
    }

    if (event === 'agent/error' || event === 'run/error') {
      const message = asText(data.message) || asText(data.msg) || 'Lingxi run failed.'
      const result = asText(data.result)
      const v7code = asNumber(data.v7code)
      const kind = classifyLingxiFailure({ message, result, v7code })
      this.emit({ type: 'end', finishReason: `error:${kind}:${message}` })
    }
  }

          emit(event                )       {
    for (const handler of this.eventHandlers) {
      try {
        handler(event)
      } catch {
        // 单个消费者出错不能拖垮整条连接。
      }
    }
  }

  /**
   * 进程退出。
   *
   * ⚠️ **这里不再广播 `end` 事件。** 一开始往事件流里塞了一帧
   * `end`（`error:network:...`），后果是：`dispose()` 关掉进程时，那一帧会
   * 打到**所有**还挂着的消费者，而 `run/start` 失败后的收尾也会被它覆盖成
   * 「app-server 退出了」，真正的错误（比如权益不足）反而丢失。
   * 待决请求各自 reject 就够了 —— 调用方本来就按 Promise 判错。
   */
          onExit(reason        )       {
    if (this.closed) return
    this.closed = true
    this.exitReason = reason
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(makeError({ message: `Lingxi app-server exited (${reason}).`, kind: 'network' }))
    }
    this.pending.clear()
  }

          write(payload                         )       {
    if (this.closed) {
      throw makeError({ message: `Lingxi app-server is closed (${this.exitReason}).`, kind: 'network' })
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

          request(method        , params         , timeoutMs        )                   {
    const id = `dsh_${this.nextId++}`
    return new Promise         ((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(makeError({ message: `Lingxi app-server did not answer ${method} within ${timeoutMs}ms.`, kind: 'network' }))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.write({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

          notify(method        , params          )       {
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  // ───────────────────── 会话 ─────────────────────

  /**
   * 建一个会话。
   *
   * 实测（2026-12-16）：只接受 `client_type` / `session_type` / `workspace_dir`。
   * 多传 `env`、`official_skills_dir`、`user_skills_dir`、`target_skills_dir`、
   * `session_start_attempt_id` 中的任何一个都会回 `InvalidArgument` —— 虽然
   * 客户端自己在别处会拼这些字段，但独立进程模式下服务端不收。
   */
  async startSession(workspaceDir        )                  {
    const result = asRecord(
      await this.request(
        'session/start',
        { client_type: this.options.clientType ?? 'lingxi_claw', session_type: LINGXI_SESSION_TYPE, workspace_dir: workspaceDir },
        CONTROL_TIMEOUT_MS,
      ),
    )
    const sessionId = asText(result?.session_id)
    if (sessionId === '') {
      throw makeError({ message: 'Lingxi session/start returned no session_id.', kind: 'server' })
    }
    return sessionId
  }

  /**
   * 订阅会话事件。
   *
   * ⚠️ **必须在 `run/start` 之后调。** 实测（2026-12-16）：
   * 先订阅、再 `run/start` 时，服务端会在订阅那一刻看到「当前没有正在跑的 run」，
   * 立刻回一帧
   *
   * ```
   * session/subscription/end {"reason":"not_running"}
   * ```
   *
   * 然后不再推任何事件 —— 正文其实照常生成（`component.content` 照样在连接上流），
   * 但消费者已经收摊了，表现就是「run_id 拿到了、一帧都没有」。
   *
   * 传了 `runId` 时会把订阅绑到这个 run 上，服务端才不会提前收摊。
   */
  async subscribe(sessionId        , runId         )                  {
    // 每轮都重新订阅 —— 上一轮结束（`run.end` / `stream.end`）后服务端会把旧订阅
    // 收掉，缓存 subscription_id 复用会让第二轮一帧都收不到。
    const params                          = { session_id: sessionId }
    if (runId !== undefined && runId !== '') params.run_id = runId
    const result = asRecord(await this.request('session/subscribe', params, CONTROL_TIMEOUT_MS))
    const id = asText(result?.subscription_id)
    if (id === '') {
      throw makeError({ message: 'Lingxi session/subscribe returned no subscription_id.', kind: 'server' })
    }
    this.subscriptionId = id
    return id
  }

  async unsubscribe()                {
    if (this.subscriptionId === '') return
    const id = this.subscriptionId
    this.subscriptionId = ''
    try {
      await this.request('session/unsubscribe', { subscription_id: id }, 10_000)
    } catch {
      // 连接可能已经断了；退订失败不影响调用方。
    }
  }

  /** 注册事件消费者，返回取消函数。 */
  onEvent(handler                                 )             {
    this.eventHandlers.add(handler)
    return () => this.eventHandlers.delete(handler)
  }

  /**
   * 跑一轮。
   *
   * `model` 必须给 —— 只给 `agent_input` 会被判 `InvalidArgument`。
   * 返回的 `run_id` 用于中断。
   */
  async startRun(input   
                     
                
                                                   
                            
                           
                        
                                                 
                             
   )                  {
    const agentInput                          = {
      text: input.text,
      files: input.files ?? [],
      file_ids: [],
      refs: [],
      expect_model: input.model.model_name,
      permission_mode: input.permissionMode ?? 'default',
      current_mode: input.currentMode ?? 'agent',
      browser_plugin_enabled: false,
    }
    if (input.reasoningEffort !== undefined && input.reasoningEffort !== '') {
      agentInput.reasoning_effort = input.reasoningEffort
    }
    const result = asRecord(
      await this.request(
        'run/start',
        { session_id: input.sessionId, agent_input: agentInput, model: input.model },
        this.options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
      ),
    )
    return asText(result?.run_id)
  }

  /**
   * 调 app-server 里的一个工具。
   *
   * 官方客户端把「上传附件」也做成工具（`upload_attachment`），参数里可以给
   * `file_path`（本地绝对路径），返回体里带 `file_id`。图片要进
   * `agent_input.files[]` 必须先拿到这个 id —— 所以上传只能借这条通道，
   * 不能自己去猜预签名接口。
   *
   * 方法名先试 `tool/call`，不通再试 `tools/call`（协议在两个版本间改过名）。
   */
  async callTool(name        , args                         , timeoutMs = 60_000)                                   {
    const methods = ['tool/call', 'tools/call']
    let lastError         
    for (const method of methods) {
      try {
        const result = asRecord(await this.request(method, { name, arguments: args }, timeoutMs))
        if (result !== undefined) return result
      } catch (error) {
        lastError = error
      }
    }
    throw lastError instanceof Error
      ? lastError
      : makeError({ message: `Lingxi app-server could not call tool ${name}.`, kind: 'server' })
  }

  /** 中断当前运行。失败不抛 —— 调用方通常已在收尾路径上。 */
  async interrupt(sessionId        , runId        )                {
    try {
      await this.request('run/interrupt', { session_id: sessionId, run_id: runId }, 10_000)
    } catch {
      // 已经结束或连接已断；忽略。
    }
  }

  /** 关连接并等进程退出。 */
  async dispose()                {
    if (this.closed) return
    await this.unsubscribe()
    const child = this.child
    const exited = new Promise      ((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // 已经没了。
        }
        resolve()
      }, 3_000)
      if (typeof timer.unref === 'function') timer.unref()
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    try {
      child.stdin.end()
    } catch {
      // 忽略。
    }
    try {
      child.kill()
    } catch {
      // 忽略。
    }
    await exited
    this.closed = true
  }
}

// ───────────────────── 小工具 ─────────────────────

function asRecord(value         )                                      {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value                           ) : undefined
}

function asText(value         )         {
  return typeof value === 'string' ? value : ''
}

function asNumber(value         )                     {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asStringArray(value         )           {
  return Array.isArray(value) ? value.filter((each)                 => typeof each === 'string') : []
}


//# sourceURL=src/adapters/lingxi-rpc.ts