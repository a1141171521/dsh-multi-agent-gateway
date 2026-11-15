/**
 * 待实现 Agent 的骨架声明。
 *
 * 每个条目都是**一个 Object 字面量**：加一个新 Agent 只在这里加一项，
 * 再去 `adapters/index.ts` 的数组里带上它 —— 核心调度代码零改动。
 *
 * ⚠️ **Trae 已从本表移除**（2026-10-19）：它升级成了真实现，见 `adapters/trae.ts`。
 * 留着会和真实现重复注册，而重复注册的症状是「同一个 agentId 在注册表里被覆盖」——
 * 哪个赢取决于顺序，极难排查。
 * `qoder` / `qoder-cn` 于 2026-11-15 按产品决定永久隐藏，连骨架也不再保留。
 *
 * 下方注释里的上游形态是公开可查的常识性描述（留作实现时的起点），
 * **没有**写任何私有/逆向得到的东西；真正实现时应当以官方文档为准。
 */

import { createSkeleton,                   } from './skeleton.js'
                                            

/** WorkBuddy（国内版）。 */
const WORKBUDDY               = {
  id: 'workbuddy',
  name: 'WorkBuddy',
  doc: 'https://www.workbuddy.ai/',
  upstream: 'WorkBuddy 国内站，自有 REST 接口；有按日发放的额度/积分，常见签到式领取。',
  credentialHint: '登录后的 bearer token 或 cookie。',
  known: { checkIn: true, quota: true, models: true, chat: true },
}

/** WorkBuddy 国际版（与国内版分开的账号体系）。 */
const WORKBUDDY_INTL               = {
  id: 'workbuddy-intl',
  name: 'WorkBuddy International',
  doc: 'https://www.workbuddy.ai/',
  upstream: 'WorkBuddy 国际站，账号与国内站不通用；接口为自有 REST + SSE。',
  credentialHint: '国际站登录后的 bearer token 或 cookie。',
  known: { quota: true, models: true, chat: true, reasoning: true },
}

/** 全部骨架。 */
export function builtinSkeletons()                {
  return [WORKBUDDY, WORKBUDDY_INTL].map((spec) => createSkeleton(spec))
}

/** 供测试断言「两个骨架都在」。 */
export const SKELETON_IDS = [WORKBUDDY.id, WORKBUDDY_INTL.id]         


//# sourceURL=src/adapters/skeletons.ts