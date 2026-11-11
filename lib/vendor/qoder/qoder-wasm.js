/**
 * Qoder 内嵌 WASM（`qoder_auth_wasm`）的 wasm-bindgen 桥。
 *
 * ## 为什么需要它
 *
 * Qoder 客户端的**真实**推理不走公开的 OpenAI 兼容端点，而是走
 * **加密端点**：
 *
 * ```
 * POST {host}/algo/api/v2/service/pro/sse/agent_chat_generation
 *      ?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1
 * body: <由本 WASM 加密>
 * ```
 *
 * 服务端认的是**模型目录里的 key**（`qfmodel` / `dmodel` / …），
 * 而公开端点只认一小撮通用名 —— 这就是「拿不到 Qwen3.8 系列」的根因。
 *
 * 本模块把客户端内嵌的 WASM（`src/qoder-auth-wasm.wasm`，298 KB，
 * 随插件分发）按 wasm-bindgen 约定接起来，用它**生成加密请求体**，
 * 从而走客户端的同一条链路。
 *
 * ## ⚠️ 不是「破解密码学」
 *
 * WASM 同时导出了成对的编解码函数（`decrypt_server_response` /
 * `model_cache_decrypt` / `profileencryptor_*`）。我们**直接调用它**，
 * 不逆向其算法 —— 等同「用客户端自己的钥匙开自己的锁」。
 *
 * ## 三个实测踩过的坑（改动时务必保留）
 *
 * 1. **两个 `getRandomValues` import 的签名方向相反**：
 *    `_d49329ff89a07af1` 写 **wasm 内存**、`_c44a50d8cfdaebeb` 调 **JS 对象**。
 *    写反会得到 Rust panic `unreachable`。
 * 2. **返回值布局有两套**：字符串类为 `ptr/len/valIdx/isErr`，
 *    而 `qodercontext_new` / `prepareInferRequest` 为 `ptr/errIdx/isErr`。
 *    混用会得到 `null pointer passed to rust`。
 * 3. **`requestresult_url(栈指针, ptr)` 参数顺序与直觉相反**（栈指针在前）。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { createHash } from 'node:crypto'

/**
 * 由 payload 内容派生一个**确定性**的 UUID 形状会话 id（兜底用）。
 *
 * ## 为什么兜底不能用随机数
 *
 * 早先 `session_id: crypto.randomUUID()` 是**无条件**的，于是「同一段对话每说一句
 * 换一个新会话」—— 用户报障的那条爬虫指纹。
 *
 * 改成「调用方传 `sessionId`，缺了才随机」之后有个隐患：**任何忘记传的调用方
 * 都会静默退回随机**，缺陷原样复发，而且这次没有任何报警。
 * （实测就撞上了：`probe-payload.mjs` 不传 `sessionId`，于是它仍然报 CHANGED。）
 *
 * 所以兜底也做成**确定性的**：拿 payload 自己算摘要。
 * 宁可「两个不同对话撞同一个 id」（无害：只是个分组键），
 * 也不要「同一段对话每轮换 id」（那就是被判爬虫的特征）。
 */
function derivedSessionId(ask               )         {
  const seed = JSON.stringify([
    ask.modelKey,
    ask.userText,
    ask.history === undefined ? null : ask.history.slice(0, 1),
  ])
  const digest = createHash('sha256').update(`qoder-session-fallback\u0000${seed}`).digest()
  const hex = digest.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** WASM 文件的绝对路径（位于 lib/，与编译产物的相对位置固定）。 */
const WASM_PATH = resolve(dirname(fileURLToPath(import.meta.url)), 'qoder-auth-wasm.wasm')

/**
 * 最小 `WebAssembly` 类型声明。
 *
 * tsconfig 的 `lib` 只有 `ES2023`（不含 DOM），而 WebAssembly 命名空间
 * 定义在 DOM lib 里。为不引入整个 DOM（会与 `@types/node` 的 fetch 等
 * 全局类型冲突），这里只声明本模块用到的部分。
 */
                      
                                      
 
/** 本模块只用 `.buffer`（用于建立 TypedArray 视图）。 */
                      
                     
 
                            
                                              
                                                                                               
                                               
 

/** 客户端版本与产品标识（与 `QODER` 产品配置保持一致）。 */
const COSY_VERSION = '1.1.49'

/**
 * wasm-bindgen 生成的 import 对象名。WASM 里 embed 了这个模块路径，
 * 名字必须完全一致，否则 `instantiate` 会因缺 import 而失败。
 */
const IMPORT_MODULE = './qoder_auth_wasm_bg.js'

/** `generate_runtime_auth_fields` 的产物：服务端用于识别身份的加密字段。 */
                                         
                           
             
 

/** 构造 WASM 上下文所需的用户信息。 */
                                    
             
                            
                         
                                      
                            
 

/** 客户端元数据（写入 `QoderContext`）。 */
                                      
                     
                          
                       
               
 

/** `prepareInferRequest` 的产物。 */
                                    
             
                                 
              
 

/**
 * assistant 消息携带的一次工具调用（**OpenAI 风格**）。
 *
 * 形态取自客户端 `t2c()`：它把内部 `tool_use` 块转成
 * `{id, type:'function', index, function:{name, arguments}}` 后挂到
 * 消息的 `tool_calls` 上。
 *
 * ⚠️ **不要**用 Anthropic 风格的 `tool_use` / `input` —— 那是客户端给
 * Anthropic BYOK 走的另一条分支（`input_schema` / `tool_use_id`），
 * 加密端点 `agent_chat_generation` 不吃那套。
 */
                                     
            
                  
                                        
                
                                               
 

/**
 * 加密推理请求里，单条待发送消息。
 *
 * - `content` 通常是**字符串**（客户端 `udn(r, '')`；工具调用消息的正文是 `''`）。
 * - ⚠️ **带图片的消息 `content` 是多模态数组**（`{type:'image_url',…}`）。
 *   客户端 `eQc()` / `bJc()` 就是这么把它放进 `messages[]` 的 ——
 *   图片**不走** `chat_context.imageUrls`（官方 `Hyc()` 把那个字段恒置 `null`）。
 *   早期实现把 content 压成纯文本，导致图片在下游全部消失（真实缺陷，用户报障）。
 * - `tool_calls` 只出现在 assistant 上。
 * - `tool_call_id` 只出现在 `role: 'tool'` 上（客户端 `A2c()` 的 `tool_result` 分支）。
 *
 * ⚠️ 这三者缺一不可：只发工具结果而不发对应的 assistant `tool_calls`，
 * 会让模型看不到自己调用过什么 —— 表现为反复重调同一工具或凭空编造结果。
 */
                                    
              
                                                          
                                            
                       
 

/**
 * 下发给模型的工具定义（**OpenAI 风格**）。
 *
 * 客户端 `$Hc(A)` 的产物：`{type:'function', function:{name, description?, parameters?}}`，
 * 写入请求体**顶层** `tools`（源码：`tools: o?.tools ?? []`）。
 * `description` / `parameters` 缺省时该键**不出现**。
 */
                                 
                  
             
                
                        
                                        
   
 

/** 构造加密推理请求的入参。 */
                                
                            

                                                 
                  
                                                   
                  
                  
                     
                                                   
                       
                                                
                                        
                
                    
                            
                          
                                      
                 
                           
                
                   
                        
     
                                                             
    
                                                 
                                                
     
                      
                                    
                 
                                                                     
                         
     
                    
    
                                                                         
                                                                
                                  
     
                      
     
                             
    
                                                               
                                                   
                                       
    
                                        
                                   
    
                                                                       
                                  
     
                                    
     
                                
    
                                           
                                                        
                                                                        
                                                  
    
                                                     
                                        
                                                 
                                    
     
                    
     
                    
    
                                                 
                                                              
                                              
     
                   
     
                           
    
                                        
                                                     
                                          
                                                  
    
                                  
     
                                   
 

/**
 * 构造加密端点 `agent_chat_generation` 的**明文请求体**。
 *
 * 抽成纯函数有两个理由：
 * 1. **可测**：加密端点的请求体经 WASM 加密后本地不可解（朴素 `JSON.parse`
 *    会抛），把 payload 构造独立出来才能直接断言 `tools` / `messages`；
 * 2. **单一来源**：`prepareInfer` 只负责「拿它去加密」，不再内联一份结构。
 *
 * ⚠️ 结构逐项复刻官方 `G4A()`，改动前请先读
 * `docs/qoder-encryption-notes.md` 的 §3 与 §6：
 * `chat_context` 不能传空对象、`business` 缺失会被路由到故障节点。
 *
 * @param ask - 上层适配器给出的请求参数。
 * @param requestId - 请求 id（默认随机；测试可固定以求确定性）。
 */
export function buildQoderInferPayload(
  ask               ,
  requestId         = crypto.randomUUID(),
)                          {
  const isReasoning = ask.isReasoning ?? false
  const text = ask.userText

  const parameters                          = {}
  if (ask.maxTokens !== undefined) parameters.max_tokens = ask.maxTokens
  if (ask.reasoningEffort !== undefined) {
    parameters.reasoning_effort = ask.reasoningEffort
    parameters.enable_thinking = ask.reasoningEffort !== 'none'
  }
  if (ask.contextWindow !== undefined) parameters.context_length = ask.contextWindow

  const messages                      = []
  for (const m of ask.history ?? []) {
    // 逐字段搬运而非整体展开：只保留协议认识的三个键，避免把调用方的
    // 内部字段（如 DSH 的 `id` / `source`）原样发给上游。
    messages.push({
      role: m.role,
      content: m.content,
      ...(m.tool_calls === undefined ? {} : { tool_calls: m.tool_calls }),
      ...(m.tool_call_id === undefined ? {} : { tool_call_id: m.tool_call_id }),
    })
  }
  if (messages.length === 0) messages.push({ role: 'user', content: text })

  return {
    request_id: requestId,
    request_set_id: requestId,
    chat_record_id: requestId,
    // 会话内**稳定**（官方语义：调用方传入、整段会话复用）。
    // ⚠️ 兜底也是**确定性**的 —— 不能用 `crypto.randomUUID()`，
    // 见 `derivedSessionId()` 的注释（随机兜底 = 缺陷静默复发）。
    session_id: ask.sessionId ?? derivedSessionId(ask),
    stream: true,
    chat_task: 'FREE_INPUT',
    chat_context: {
      text,
      features: [],
      extra: {
        context: [],
        modelConfig: { key: ask.modelKey, is_reasoning: isReasoning },
        originalContent: text,
      },
      chatPrompt: '',
      imageUrls: null,
    },
    // 官方默认 `false`（源码 `isReply: A = !1`）。首轮该是 false；
    // 上层按历史里有没有 assistant/tool 消息来给真值。
    is_reply: ask.isReply ?? false,
    is_retry: false,
    source: 1,
    version: '3',
    agent_id: 'agent_common',
    task_id: 'common',
    session_type: ask.sessionType ?? 'qodercli',
    aliyun_user_type: '',
    model_config: {
      key: ask.modelKey,
      // 官方 `Uyc()` 的 model_config 有 **10 个字段**，此处逐项对齐
      // （早期只传 6 个）。
      display_name: ask.displayName ?? '',
      model: '',
      format: ask.format ?? 'openai',
      is_vl: ask.isVl ?? true,
      is_reasoning: isReasoning,
      api_key: '',
      url: '',
      source: ask.source ?? 'system',
      max_input_tokens: ask.maxInputTokens ?? ask.contextWindow ?? 200_000,
    },
    custom_model: null,
    system: ask.systemText ? [{ type: 'text', text: ask.systemText }] : [],
    messages,
    // ⚠️ **必须把调用方的工具定义真的发出去**：它是**顶层** `tools`
    // （客户端源码 `tools: o?.tools ?? []`）。早期硬编码 `[]` 让模型拿不到
    // 任何函数 schema，只能用正文里的 XML 文本臆造工具调用 ——
    // 用户报障「qwen3.8-flash 执行任务出现任务调用 xml 泄露任务终止」。
    // 无工具时是**空数组**而非缺字段（与客户端一致）。
    tools: ask.tools ?? [],
    parameters,
    // `business` 决定服务端路由（`sec_scan` → 安全池，其余 → 默认池）。
    ...(ask.business === undefined ? {} : { business: ask.business }),
  }
}

/**
 * WASM 实例的 glue 状态。
 *
 * 这些变量名沿用 wasm-bindgen 生成的约定，便于与官方产物对照。
 */
                
                
                                                        
                          
                        
                      
                    
                                                  
                                                 
                                       
                          
                          
                                        
                                        
                                        
                              
                                                         
                              
                                                          
 

/** 已实例化的 glue（每个进程一份，WASM 实例无状态可复用）。 */
let gluePromise                       = null

/** 建立（或复用）WASM glue。 */
async function getGlue()                {
  gluePromise ??= createGlue()
  return gluePromise
}

/** 真正实例化 WASM 并接好 import。 */
async function createGlue()                {
  const bytes = readFileSync(WASM_PATH)
  const module = await WebAssembly.compile(bytes)

  let exports                                                = {}
  let cachedHeap                    = null
  let cachedView                  = null

  const decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true })
  const encoder = new TextEncoder()

  const heap = ()             => {
    if (cachedHeap === null || cachedHeap.byteLength === 0) {
      cachedHeap = new Uint8Array((exports.memory                         ).buffer)
    }
    return cachedHeap
  }
  const view = ()           => {
    if (cachedView === null || cachedView.buffer !== (exports.memory                         ).buffer) {
      cachedView = new DataView((exports.memory                         ).buffer)
    }
    return cachedView
  }
  const readString = (ptr        , len        )         =>
    decoder.decode(heap().subarray(ptr >>> 0, (ptr >>> 0) + len))

  /** 对象堆（与官方 `wW` 一致：1024 个 undefined，再 push 四个哨兵）。 */
  const objects            = new Array(1024).fill(undefined)
  objects.push(undefined, null, true, false)
  let firstFree = objects.length
  const heapObject = (index        )          => objects[index]
  const pushObject = (value         )         => {
    if (firstFree === objects.length) objects.push(objects.length + 1)
    const index = firstFree
    firstFree = objects[index]          
    objects[index] = value
    return index
  }
  const takeObject = (index        )          => {
    const value = heapObject(index)
    // 索引 < 1028 是哨兵（undefined/null/true/false），不可回收
    if (index >= 1028) {
      objects[index] = firstFree
      firstFree = index
    }
    return value
  }

  let lastLength = 0
  const writeString = (text        )         => {
    const encoded = encoder.encode(text)
    const ptr = exports.__wbindgen_export2 (encoded.length, 1) >>> 0
    heap().subarray(ptr, ptr + encoded.length).set(encoded)
    lastLength = encoded.length
    return ptr
  }

  const callString = (invoke                         )         => {
    let ptr = 0
    let len = 0
    const stack = exports.__wbindgen_add_to_stack_pointer (-16)
    try {
      invoke(stack)
      const v = view()
      ptr = v.getInt32(stack + 0, true)
      len = v.getInt32(stack + 4, true)
      const isError = v.getInt32(stack + 12, true)
      if (isError) throw takeObject(v.getInt32(stack + 8, true))
      return readString(ptr, len)
    } finally {
      exports.__wbindgen_add_to_stack_pointer (16)
      if (ptr) exports.__wbindgen_export4 (ptr, len, 1)
    }
  }

  const callPointer = (invoke                         )         => {
    const stack = exports.__wbindgen_add_to_stack_pointer (-16)
    try {
      invoke(stack)
      const v = view()
      const ptr = v.getInt32(stack + 0, true)
      const isError = v.getInt32(stack + 8, true)
      if (isError) throw takeObject(v.getInt32(stack + 4, true))
      return ptr
    } finally {
      exports.__wbindgen_add_to_stack_pointer (16)
    }
  }

  /** wasm-bindgen 的「调用 JS 函数并捕获异常」包装。 */
  const guard = (fn                             , args          )       => {
    try {
      fn(...args)
    } catch (error) {
      exports.__wbindgen_export (pushObject(error))
    }
  }

  const imports = {
    __wbindgen_object_drop_ref: (a        ) => takeObject(a),
    __wbindgen_object_clone_ref: (a        ) => pushObject(heapObject(a)),
    __wbindgen_cast_0000000000000001: (a        , e        ) =>
      pushObject(heap().subarray(a >>> 0, (a >>> 0) + e)),
    __wbindgen_cast_0000000000000002: (a        , e        ) => pushObject(readString(a, e)),
    __wbg_set_08463b1df38a7e29: (a        , e        , t        ) =>
      pushObject((heapObject(a)              ).set(heapObject(e)              , heapObject(t)          )),
    // ⚠️ 这两个签名**方向相反**：一个写 wasm 内存，一个调 JS 对象。
    // 写反会得到 Rust panic `unreachable`。
    __wbg_getRandomValues_d49329ff89a07af1: (...a          ) =>
      guard((x        , y        ) => {
        globalThis.crypto.getRandomValues(heap().subarray(x >>> 0, (x >>> 0) + y))
      }, a),
    __wbg_getRandomValues_c44a50d8cfdaebeb: (...a          ) =>
      guard((x        , y        ) => {
        ;(heapObject(x)                                             ).getRandomValues(heapObject(y))
      }, a),
    __wbg_crypto_38df2bab126b63dc: (a        ) =>
      pushObject((heapObject(a)                       ).crypto),
    __wbg_process_44c7a14e11e9f69e: (a        ) =>
      pushObject((heapObject(a)                        ).process),
    __wbg_versions_276b2795b1c6a219: (a        ) =>
      pushObject((heapObject(a)                         ).versions),
    __wbg_node_84ea875411254db1: (a        ) => pushObject((heapObject(a)                     ).node),
    __wbg_require_b4edbdcf3e2a1ef0: (...a          ) => guard(() => pushObject(module), a),
    __wbg_msCrypto_bd5a034af96bcba6: (a        ) =>
      pushObject((heapObject(a)                         ).msCrypto),
    __wbg_randomFillSync_6c25eac9869eb53c: (...a          ) =>
      guard((x        , y        ) => {
        ;(heapObject(x)                                            ).randomFillSync(takeObject(y))
      }, a),
    __wbg_call_d578befcc3145dee: (...a          ) =>
      guard((fn        , self        , arg        ) => {
        const target = heapObject(fn)                                                               
        pushObject(target.call(heapObject(self), heapObject(arg)))
      }, a),
    __wbg_new_with_length_9cedd08484b73942: (a        ) => pushObject(new Uint8Array(a >>> 0)),
    __wbg_length_0c32cb8543c8e4c8: (a        ) => (heapObject(a)                      ).length,
    __wbg_prototypesetcall_3e05eb9545565046: (a        , e        , t        ) => {
      Uint8Array.prototype.set.call(heap().subarray(a >>> 0, (a >>> 0) + e), heapObject(t)              )
    },
    __wbg_subarray_0f98d3fb634508ad: (a        , e        , t        ) =>
      pushObject((heapObject(a)              ).subarray(e >>> 0, t >>> 0)),
    __wbg_new_99cabae501c0a8a0: () => pushObject(new Map()),
    __wbg_now_88621c9c9a4f3ffc: () => Date.now(),
    __wbg_static_accessor_GLOBAL_THIS_a1248013d790bf5f: () => pushObject(globalThis),
    __wbg_static_accessor_GLOBAL_f2e0f995a21329ff: () => pushObject(globalThis),
    __wbg_static_accessor_SELF_24f78b6d23f286ea: () =>
      (globalThis                      ).self === undefined ? 0 : pushObject((globalThis                      ).self),
    __wbg_static_accessor_WINDOW_59fd959c540fe405: () =>
      (globalThis                        ).window === undefined ? 0 : pushObject((globalThis                        ).window),
    __wbg___wbindgen_throw_81fc77679af83bc6: (p        , l        ) => {
      throw new Error(readString(p, l))
    },
    __wbg_Error_2e59b1b37a9a34c3: (p        , l        ) => pushObject(new Error(readString(p, l))),
    __wbg___wbindgen_is_object_40c5a80572e8f9d3: (id        ) => {
      const v = heapObject(id)
      return typeof v === 'object' && v !== null
    },
    __wbg___wbindgen_is_string_b29b5c5a8065ba1a: (id        ) => typeof heapObject(id) === 'string',
    __wbg___wbindgen_is_function_49868bde5eb1e745: (id        ) => typeof heapObject(id) === 'function',
    __wbg___wbindgen_is_undefined_c0cca72b82b86f4d: (id        ) => heapObject(id) === undefined,
  }

  const instance = await WebAssembly.instantiate(module, { [IMPORT_MODULE]: imports })
  exports = instance.exports                                                            

  return {
    exports,
    heap,
    view,
    readString,
    writeString,
    lastLength: () => lastLength,
    heapObject,
    pushObject,
    takeObject,
    callString,
    callPointer,
  }
}

/**
 * 生成运行时鉴权字段（`encrypt_user_info` / `key`）。
 *
 * 这两个字段是服务端识别用户身份的依据，后续 `QoderContext` 需要它们。
 */
export async function generateRuntimeAuthFields(user                   )                                  {
  const g = await getGlue()
  const payload = JSON.stringify({
    uid: user.uid,
    security_oauth_token: user.securityOauthToken,
    organization_id: user.organizationId ?? '',
    organization_tags: user.organizationTags ?? [],
    data_policy_agreed: user.dataPolicyAgreed ?? false,
  })
  const raw = g.callString((stack) => {
    const a = g.writeString(payload)
    g.exports.generate_runtime_auth_fields (stack, a, g.lastLength())
  })
  return JSON.parse(raw)                          
}

/**
 * 解密 Qoder 的模型目录缓存（`~/.qoder/.models/{uid}/catalog-v6`）。
 *
 * 目录文件是 WASM 加密的 base64 文本，明文是模型目录 JSON —— 里面有
 * **倍率**（`cost_multiplier`）等本插件兜底表尚未收录的字段。
 * WASM 自己导出了 `model_cache_decrypt`，直接调用即可（不是破解）。
 *
 * ⚠️ **`machineId` 是必填的第二参**（官方调用点 `model_cache_decrypt(i, A)`，
 * `A` 即 machineId）。漏传会得到 `AES-GCM decrypt failed: aead::Error` ——
 * 这个报错看起来像「密文损坏」，实际是缺参数。
 * 该值由本插件生成并随凭据持久化（`QoderCredential.machine_id`）。
 *
 * 仅用于离线读取本机缓存做核对/排查；线上模型列表仍走兜底表
 * （目录端点需 WASM 签名，见 `qoder-adapter.ts` 的 `listModels`）。
 */
export async function decryptModelCatalog(encrypted        , machineId        )                   {
  const g = await getGlue()
  const raw = g.callString((stack) => {
    const a = g.writeString(encrypted)
    const aLen = g.lastLength()
    const b = g.writeString(machineId)
    const bLen = g.lastLength()
    g.exports.model_cache_decrypt (stack, a, aLen, b, bLen)
  })
  return JSON.parse(raw)
}

/**
 * Qoder 加密推理客户端。
 *
 * 持有 WASM 上下文（`QoderContext`）与运行时鉴权字段，用于反复生成
 * 加密推理请求。实例**不是**线程安全的；一个账号一个实例即可。
 */
export class QoderEncryptedInfer {
  /**
   * ⚠️ 这里原本是 TypeScript **参数属性**（`private readonly g: Glue`），
   * 那是**不可擦除**语法 —— 本插件用 `stripTypeScriptTypes` 剥类型构建，
   * 会直接报 `TypeScript parameter property is not supported in strip-only mode`。
   * 改成显式字段 + 赋值，语义完全一致。
   */
                   g      
                   context        
                   metadata                     
  /** 加密端点所在 host（`agent_chat_generation`）。 */
                   host        

          constructor(g      , context        , metadata                     , host        ) {
    this.g = g
    this.context = context
    this.metadata = metadata
    this.host = host
  }

  /** 创建客户端（会调 WASM 构造 `QoderContext`）。 */
  static async create(options   
                           
                                         
                     
                                 
       
                     
      
                                                             
                                     
       
                
                                         
                          
   )                               {
    const g = await getGlue()
    const fields = await generateRuntimeAuthFields(options.user)
    const version = options.clientVersion ?? COSY_VERSION

    const userInfoJson = JSON.stringify({
      uid: options.user.uid,
      encrypt_user_info: fields.encrypt_user_info,
      key: fields.key,
      organization_id: options.user.organizationId ?? '',
      organization_tags: options.user.organizationTags ?? [],
      data_policy_agreed: options.user.dataPolicyAgreed ?? false,
    })

    const context = g.callPointer((stack) => {
      const machine = g.writeString(options.machineId); const machineLen = g.lastLength()
      const ver = g.writeString(version); const verLen = g.lastLength()
      const info = g.writeString(userInfoJson); const infoLen = g.lastLength()
      const meta = g.writeString(JSON.stringify(options.metadata)); const metaLen = g.lastLength()
      // 参数顺序：(sp, machineId, len, version, len, userInfo, len, clientMeta, len)
      g.exports.qodercontext_new (stack, machine, machineLen, ver, verLen, info, infoLen, meta, metaLen)
    })

    return new QoderEncryptedInfer(g, context, options.metadata, options.host)
  }

  /**
   * 构造加密推理请求（url / headers / body）。
   *
   * ⚠️ 返回的 `headers` **必须原样透传**：其中的 `Authorization` 是
   * WASM 生成的 `Bearer COSY.<载荷>.<签名>`。用普通 `Bearer <token>`
   * 覆盖会导致 `403 Signature invalid`。
   */
  prepareInfer(ask               )                    {
    const g = this.g
    const payload = buildQoderInferPayload(ask)

    const result = g.callPointer((stack) => {
      const host = g.writeString(this.host); const hostLen = g.lastLength()
      const body = g.writeString(JSON.stringify(payload)); const bodyLen = g.lastLength()
      const key = g.writeString(ask.modelKey); const keyLen = g.lastLength()
      const source = g.writeString(ask.source ?? 'system'); const sourceLen = g.lastLength()
      g.exports.qodercontext_prepareInferRequest (
        stack, this.context, host, hostLen, body, bodyLen, key, keyLen, source, sourceLen,
      )
    })

    const headerMap = g.takeObject(g.exports.requestresult_headers (result))
    const headers                         = {}
    if (headerMap instanceof Map) {
      for (const [k, v] of headerMap) headers[String(k)] = String(v)
    }

    const readResultString = (invoke                                      )         => {
      let out = ''
      const v = g.view()
      const stack = g.exports.__wbindgen_add_to_stack_pointer (-16)
      try {
        invoke(stack, result)
        const ptr = v.getInt32(stack + 0, true)
        const len = v.getInt32(stack + 4, true)
        out = ptr ? g.readString(ptr, len) : ''
      } finally {
        g.exports.__wbindgen_add_to_stack_pointer (16)
      }
      return out
    }

    return {
      // ⚠️ 参数顺序：(栈指针, ptr) —— 与直觉相反
      url: readResultString((stack, ptr) => g.exports.requestresult_url (stack, ptr)),
      headers,
      body: readResultString((stack, ptr) => g.exports.requestresult_body (stack, ptr)),
    }
  }

  /**
   * 构造一个**已签名**的普通请求（GET 等），用于 `/api/v2/model/list` 这类非推理端点。
   *
   * 为什么不能自己拼 Bearer：模型目录端点要 `networkContract=mandatory` 的客户端身份头，
   * 直接用 `Bearer <device token>` 打过去是 **404**（2026-11-11 本机实测，三个 host 都试过）。
   * 官方客户端同样走 `QoderContext.prepareRequest` 签名，这里复用同一套 WASM。
   */
  prepareRequest(
    endpoint        ,
    path        ,
    method = 'GET',
  )                                                   {
    const g = this.g
    const result = g.callPointer((stack) => {
      const host = g.writeString(endpoint); const hostLen = g.lastLength()
      const pathPtr = g.writeString(path); const pathLen = g.lastLength()
      const methodPtr = g.writeString(method); const methodLen = g.lastLength()
      const kind = g.writeString('auth'); const kindLen = g.lastLength()
      // 最后一个是「额外头」，WASM 会按 JSON 解析 —— 必须传 `{}`，传空串会报
      // `Invalid extra headers: EOF while parsing a value`（本机踩过）。
      const empty = g.writeString(''); const emptyLen = g.lastLength()
      const extra = g.writeString('{}'); const extraLen = g.lastLength()
      g.exports.qodercontext_prepareRequest (
        stack, this.context,
        host, hostLen, pathPtr, pathLen, methodPtr, methodLen, kind, kindLen,
        empty, emptyLen, extra, extraLen,
      )
    })

    const headerMap = g.takeObject(g.exports.requestresult_headers (result))
    const headers                         = {}
    if (headerMap instanceof Map) {
      for (const [k, v] of headerMap) headers[String(k)] = String(v)
    }

    let url = ''
    const v = g.view()
    const stack = g.exports.__wbindgen_add_to_stack_pointer (-16)
    try {
      g.exports.requestresult_url (stack, result)
      const ptr = v.getInt32(stack + 0, true)
      const len = v.getInt32(stack + 4, true)
      url = ptr ? g.readString(ptr, len) : ''
    } finally {
      g.exports.__wbindgen_add_to_stack_pointer (16)
    }
    return { url, headers }
  }
}

/** 供测试注入/复位（导出以便单测隔离）。 */
export const __testing = {
  resetGlue()       {
    gluePromise = null
  },
  wasmPath: WASM_PATH,
}


//# sourceURL=src/vendor/qoder/qoder-wasm.ts