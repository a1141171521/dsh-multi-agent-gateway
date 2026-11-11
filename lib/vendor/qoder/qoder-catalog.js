/**
 * Qoder 模型目录（`GET {inferBase}/api/v2/model/list?Encode=1`）的解析。
 *
 * ## 为什么要有这个文件
 *
 * 以前 Qoder 的模型列表是**写死的快照表**（2026-09-21 从客户端 catalog-v6 采集），
 * 官方后来新增的模型（如 `qmodel_latest` = **Qwen4-Max-Preview**）永远进不来。
 * 2026-11-11 定位到客户端真实接口后，改成「**联网拉取 + 兜底表**」：
 *
 *   - 拉到就用远端的（新模型自动出现、倍率/上下文跟着官方走）；
 *   - 拉不到（断网 / 鉴权失效）再退回静态表，绝不因为一次网络抖动把模型列表清空。
 *
 * ## 端点的两个硬约束（实测 2026-11-11）
 *
 * 1. **必须用 WASM 签名**：`QoderContext.prepareRequest(...)` 生成 `Cosy-*` 头；
 *    直接 `Bearer <device token>` 打过去是 **404**（三个 host 都试过）。
 * 2. **路径会被 WASM 加上 `/algo` 前缀**：传 `/api/v2/model/list?Encode=1`，
 *    最终 URL 是 `https://api3.qoder.sh/algo/api/v2/model/list?Encode=1`。
 *
 * ## 字段口径
 *
 * 响应形状：`{ chat: [ { key, display_name, price_factor, is_vl, is_reasoning,
 * thinking_config, context_config, max_input_tokens, is_free, original_price_factor, enable } … ] }`
 *
 * - 上下文窗口取 `context_config` 的**最大档**，不是 `max_input_tokens`
 *   （两者会自相矛盾：CN `dmodel` 的 `max_input_tokens` 是 96000、档位表却有 1M）；
 * - 思考档位取 `thinking_config.enabled.efforts` 的键；`thinking_config.disabled`
 *   存在表示可以「关闭思考」（对应 `supportsDisable`）。
 */

                                                            

/** 档位的规范顺序（目录只给集合，顺序由我们定，避免选择器里忽上忽下）。 */
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max']         

function isObject(value         )                                   {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(source                         , key        )                     {
  const value = source[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function readNumber(source                         , key        )                     {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** `context_config` 里最大的 `token_count`。 */
function largestContextWindow(value         )                     {
  if (!isObject(value)) return undefined
  let largest                    
  for (const tier of Object.values(value)) {
    if (!isObject(tier)) continue
    const count = readNumber(tier, 'token_count')
    if (count === undefined || count <= 0) continue
    if (largest === undefined || count > largest) largest = count
  }
  return largest
}

/** `thinking_config.enabled.efforts` 的键，按规范顺序排。 */
function effortKeys(value         )           {
  if (!isObject(value)) return []
  const present = new Set(Object.keys(value))
  return EFFORT_ORDER.filter((key) => present.has(key))
}

/** 目录里标了 `is_default: true` 的那个档位。 */
function defaultEffortOf(value         )                     {
  if (!isObject(value)) return undefined
  for (const key of EFFORT_ORDER) {
    const item = value[key]
    if (isObject(item) && item.is_default === true) return key
  }
  return undefined
}

/**
 * 解析目录响应。
 *
 * 返回 `undefined` 表示**形状不认识**（调用方退回静态表），而不是「没有模型」——
 * 两者绝不能混：把「解析失败」当成「空目录」会让用户的模型选择器凭空清空。
 */
export function parseQoderCatalog(body         )                                   {
  if (!isObject(body)) return undefined
  const chat = body.chat
  if (!Array.isArray(chat)) return undefined

  const models                       = []
  for (const item of chat) {
    if (!isObject(item)) continue
    // `enable: false` = 该角色/套餐不可用，别摆进选择器。
    if (item.enable === false) continue
    const id = readString(item, 'key')
    if (id === undefined) continue

    const thinking = isObject(item.thinking_config) ? item.thinking_config : undefined
    const enabled = thinking !== undefined && isObject(thinking.enabled) ? thinking.enabled : undefined
    const efforts = effortKeys(enabled?.efforts)
    const defaultEffort = defaultEffortOf(enabled?.efforts)
    const supportsThinking = item.is_reasoning === true || efforts.length > 0 || enabled !== undefined
    const price = readNumber(item, 'price_factor')
    const original = readNumber(item, 'original_price_factor')

    models.push({
      id,
      name: readString(item, 'display_name') ?? id,
      contextWindow: largestContextWindow(item.context_config) ?? readNumber(item, 'max_input_tokens') ?? 200_000,
      ...(item.is_vl === true ? { supportsImage: true } : {}),
      ...(supportsThinking ? { supportsThinking: true } : {}),
      ...(item.is_free === true ? { isFree: true } : {}),
      ...(price === undefined ? {} : { priceFactor: price }),
      ...(price !== undefined && original !== undefined && original > price ? { originalPriceFactor: original } : {}),
      ...(efforts.length === 0 ? {} : { efforts }),
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(thinking !== undefined && isObject(thinking.disabled) ? { supportsDisable: true } : {}),
    })
  }

  return models.length === 0 ? undefined : models
}


//# sourceURL=src/vendor/qoder/qoder-catalog.ts