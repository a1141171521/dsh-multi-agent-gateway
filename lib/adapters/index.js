/**
 * 内置适配器清单 —— **新增一个 Agent 只需要动这个文件（加一行）**。
 *
 * 顺序 = DSH 模型选择器里的分组顺序（`llm.listProviders()` 按注册顺序返回）。
 */

import { OpenCodeAdapter } from './opencode.js'
import { BuddyAdapter, BUDDY_CN, BUDDY_INTL } from './buddy.js'
import { TraeAdapter } from './trae.js'
import { RaccoonAdapter } from './raccoon.js'
import { QianwenAdapter, QianwenIntlAdapter } from './qianwen.js'
import { OrcatermAdapter } from './orcaterm.js'
import { builtinSkeletons } from './skeletons.js'
                                                    

/** 这一期已经**真实现**的平台（其余仍是骨架）。 */
const IMPLEMENTED_IDS = new Set([
  'opencode',
  'trae',
  'workbuddy',
  'workbuddy-intl',
  'raccoon',
  'qianwen',
  'qianwen-intl',
])

/**
 * 固定顺序 = `src/config.ts` 里 `agents` 的键顺序 = 模型选择器的分组顺序。
 *
 * ⚠️ **不能按「先实现的后写」来拼**：注册顺序一变，对话框里分组的位置就变，
 * 而配置里的键顺序没变 —— 两侧漂移会让「设置页第 2 个平台」和
 * 「选择器第 2 个分组」不是同一个东西。
 *
 * ⚠️ **新平台一律追加到末尾**：插在中间会让所有已有用户的分组位置集体后移，
 * 而他们没有任何办法察觉「我的 OpenCode 怎么跑第 3 去了」。
 */
const AGENT_ORDER = [
  'opencode',
  // ⚠️ `trae` **已下架**（2026-11-02，issue #9）：适配器代码还在（`TraeAdapter` 仍可单独
  // 实例化、单测照跑），但它没实现登录，界面上只会是一个点了必然失败的入口。
  // `RETIRED_AGENTS`（config.ts）是同一件事的另一半，两处要一起改。
  // `qoder` / `qoder-cn` 已于 2026-11-15 按产品决定永久隐藏，不在注册表里。
  'workbuddy',
  'workbuddy-intl',
  'raccoon',
  // 千问办公（2026-11-21 接入）：客户端 MaaS 网关，标准 OpenAI 协议。
  'qianwen',
  // 千问办公国际版（2026-11-22 接入）：同一套客户端代码的 global 分支。
  'qianwen-intl',
  // OrcaTerm 于 2026-11-27 接入当天隐藏（工具目录是服务端白名单，插件侧只能对话）：
  // 适配器类保留、可单独实例化，但不进注册表 —— 与 Trae 同一套处理。
]         

/**
 * 全部内置适配器。
 *
 * 对外只有六个平台（Trae / Qoder / Qoder CN 均已下架，不在注册表里）：
 * OpenCode、WorkBuddy（国内 / 国际）、商汤小浣熊、千问办公（国内 / 国际）。
 *
 * 骨架工厂（`builtinSkeletons()`）仍然保留 —— 它是**新增平台时的起点**
 * （`docs/EXTENDING.md` 有流程），只是当前没有平台停在骨架状态。
 */
export function builtinAdapters()                 {
  const byId = new Map                      ()
  byId.set('opencode', new OpenCodeAdapter())
  byId.set('trae', new TraeAdapter())
  byId.set('workbuddy', new BuddyAdapter(BUDDY_CN))
  byId.set('workbuddy-intl', new BuddyAdapter(BUDDY_INTL))
  byId.set('raccoon', new RaccoonAdapter())
  byId.set('qianwen', new QianwenAdapter())
  byId.set('qianwen-intl', new QianwenIntlAdapter())
  byId.set('orcaterm', new OrcatermAdapter())
  for (const skeleton of builtinSkeletons()) {
    if (!IMPLEMENTED_IDS.has(skeleton.id)) byId.set(skeleton.id, skeleton)
  }
  return AGENT_ORDER.map((id) => byId.get(id)).filter((item)                       => item !== undefined)
}

export { OpenCodeAdapter, builtinSkeletons, BuddyAdapter, BUDDY_CN, BUDDY_INTL }
export { TraeAdapter }
export { RaccoonAdapter }
export { QianwenAdapter, QianwenIntlAdapter }
export { OrcatermAdapter }
export { parseModelsFromConfig, buddyHeaders, buddyChatHeaders, userAgentFor } from './buddy.js'
                                                            
export { BaseAdapter } from './base.js'
export { createSkeleton } from './skeleton.js'
export { SKELETON_IDS } from './skeletons.js'
export {
  OPENCODE_DEFAULTS,
  OPENCODE_OAUTH,
  OPENCODE_FREE_TIER,
  FREE_TIER_READ_TOOL,
  microCentsToUsd,
  multiplierOf,
  prettifyModelId,
  parseTasks,
  extractCredits,
  isFreeTierError,
  describeOpenCodeError,
  FREE_TIER_MESSAGE,
  canonicalSessionId,
  shapeFreeTierRequest,
} from './opencode.js'


//# sourceURL=src/adapters/index.ts