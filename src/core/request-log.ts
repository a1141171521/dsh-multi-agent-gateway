/**
 * **逐请求采样**：把每一次对话调用记成一行，供「日志」页与「总览」的 KPI 使用。
 *
 * ## 为什么要记
 *
 * 出问题时用户能给的只有一句「刚才报错了」。没有逐请求记录，就只能靠猜：
 * 是哪个平台、哪个模型、哪个账号、耗时多少、首字等了多久、上游原话是什么。
 *
 * ## 记什么（以及刻意不记什么）
 *
 * 记：时间、平台、模型、账号、结果、耗时、首字、速度、token 细分、倍率、失败原因。
 * **不记**：请求体、响应体、任何凭证。日志是给排查用的，不是抓包。
 *
 * ## 速度怎么算
 *
 * `tps = 输出 token / 解码耗时`，而解码耗时 = 总耗时 − 首字延迟。
 * 拿总耗时当分母会把首字延迟算进速度里，长提示的请求会被严重低估；
 * 窗口过短（< 50ms）时不给结论（`undefined`），否则一个 1ms 的窗口能算出
 * 几万 tok/s，把整页的均值带飞。
 */

import { JsonlLog, readJsonSafe, writeJsonAtomic } from './store.js'
import type { ErrorKind, Logger } from './types.js'

/** 一条请求记录。字段全部是可选的「不知道就不写」，不拿 0 冒充未知。 */
export interface RequestLogEntry {
  /** 记录时间（毫秒）。 */
  ts: number
  /** 平台 id（`opencode` / `workbuddy` …）。 */
  agentId: string
  /** 平台展示名。 */
  agentName: string
  /** 模型 id（**上游的目录 key**，如 `qfmodel`）。 */
  model: string
  /**
   * 模型的**展示名**（如 `Qwen3.8-Flash`）—— 与 DSH 选择器里显示的一致。
   *
   * ⚠️ 为什么必须单独存一个：目录 key（`qfmodel`）和选择器里的名字
   * （`Qwen3.8-Flash`）**完全是两套词汇**，用户报障过「日志里的模型名
   * 全部都是 qfmodel，并不是真实选中的模型名称」—— 其实记的是**对的**，
   * 只是那不是他在界面上看到的那个名字，两者对不上就等于「看不懂」。
   * 取不到时留空，界面退回显示 id（绝不编一个名字出来）。
   */
  modelName?: string
  /**
   * 用的哪个账号；**没有任何账号参与**时写 `null`。
   *
   * ⚠️ 这里的 `null` 有两种来源，必须分得清（2026-10-27 修）：
   *
   *   1. **免账号通道**（OpenCode 那类）—— 本来就不需要账号，`null` 是常态；
   *   2. **请求在选号阶段就失败了** —— 一个候选都没有，根本没轮到某个账号。
   *
   * 旧实现还有第三种，而且是最常见的一种：**失败时一律写成 `null`**。
   * 成因是 `adapter.ts` 只在**成功之后**才把 `outcome.accountId` 赋给
   * `accountId`，而失败分支在赋值**之前**就 `settle(false)` 了 ——
   * 于是「429 触发了限流，是哪个号」这个用户最想知道的信息，恰恰在失败时全丢。
   * 现在失败时从 `outcome.attempts` 的**最后一次尝试**里取，见 `adapter.ts` 的 `settle`。
   */
  accountId: string | null
  /** 是否成功。 */
  ok: boolean
  /** 总耗时（毫秒）。 */
  durationMs: number
  /** 首字延迟（毫秒）。没出字就是 undefined。 */
  ttftMs?: number
  /** 解码速度（token/秒）。样本不足时为 undefined。 */
  tps?: number
  inputTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  /**
   * 前缀缓存命中的输入 token。
   *
   * 为什么要记：国内版曾经因为少发三个会话头，**每轮都按全新会话全量计费**，
   * 而日志里连这个字段都没有 —— 用户只能凭感觉说「最近好贵」，查不出来。
   * 现在跟 `inputTokens` 一起落盘，命中率 = `cacheReadTokens / inputTokens`。
   */
  cacheReadTokens?: number
  /** 写入前缀缓存的 token（首轮冷启动时才有）。 */
  cacheWriteTokens?: number
  /**
   * `inputTokens` 的口径。
   *
   * `'uncached'` = **不含**缓存命中（DSH 的 `uncachedInputTokens` 契约，0.3.8 起）。
   * 老记录没有这个字段 —— 那时候 `inputTokens` 是**完整 prompt**（含 cacheRead），
   * 算命中率的分母是 `inputTokens`；新记录的分母必须是 `inputTokens + cacheReadTokens`。
   * 不区分的话，历史数据会集体「腰斩」（issue #8）。
   */
  inputSemantics?: 'uncached'
  /** 该模型的倍率（0 = 免费）。 */
  multiplier?: number
  free?: boolean
  /**
   * 失败分类（`ErrorKind`）。**只有失败时才有**。
   *
   * 为什么要单独记一个 `kind`，而不靠界面去解析 `error` 字符串：界面上要做的
   * 是「鉴权失效 / 触发限流 / 触发风控 / 额度耗尽」四种**完全不同**的处置
   * （重新登录 / 等一会儿 / 换号 / 换号或充值），用正则猜上游原话迟早会猜错，
   * 而 `kind` 在宿主侧是**已经分好的类**（`outcome.failure.kind`），现成的。
   *
   * 记录口径与 `ERROR_LABELS` 一致；界面侧用 `client.js` 的 `FAILURE_TEXT`
   * 翻成一句话（两份必须一起改，`test/client.test.mjs` 有覆盖用例）。
   */
  errorKind?: ErrorKind
  /** 失败原因（上游原话，截断到 300 字）。 */
  error?: string
}

/**
 * **全量聚合统计**。
 *
 * 为什么不直接从 `entries` 算总览：`entries` 是最近 `maxEntries` 条的环形缓冲，
 * 满了以后旧记录会被丢掉。用它算「总调用次数」会在 2000 次封顶，用户看到
 * 的数字从此不再增长。统计必须单独持久化，和用于「日志页」的明细缓冲分开。
 *
 * 统计只保留数字与模型/平台维度，不保留请求体、响应体或凭证。
 */
interface RequestStatsModel {
  agentId: string
  model: string
  calls: number
  failed: number
  inputTokens: number
  outputTokens: number
  ttftSum: number
  ttftCount: number
  tpsSum: number
  tpsCount: number
}

interface RequestStatsAgent {
  agentId: string
  agentName: string
  calls: number
  failed: number
  /** 这个平台出现过的模型 id；只用来算去重后的模型数。 */
  models: string[]
}

interface RequestStats {
  version: 1
  total: number
  ok: number
  failed: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  /** 今天的 token 数；全部为 0 表示今天还没有记录。 */
  todayInputTokens: number
  todayOutputTokens: number
  todayReasoningTokens: number
  ttftSum: number
  ttftCount: number
  tpsSum: number
  tpsCount: number
  /** 当前统计日（本地日期）与当天调用数。跨天时由 record() 切换。 */
  todayKey: string
  today: number
  byModel: Record<string, RequestStatsModel>
  byAgent: Record<string, RequestStatsAgent>
}

/** 汇总视图（总览页的 KPI 与汇总表）。 */
export interface RequestSummary {
  total: number
  /** 今天的请求数（按本地日期切）。 */
  today: number
  ok: number
  failed: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  /** 今天的 token 数（按本地日期切）；总览的「今日输出 token」用这个。 */
  todayInputTokens: number
  todayOutputTokens: number
  todayReasoningTokens: number
  /** 平均首字延迟；没有样本时 null。 */
  avgTtftMs: number | null
  /** 平均解码速度；没有样本时 null。 */
  avgTps: number | null
  byModel: Array<{
    agentId: string
    model: string
    calls: number
    failed: number
    inputTokens: number
    outputTokens: number
    ttftMs: number | null
    tps: number | null
  }>
  byAgent: Array<{ agentId: string; agentName: string; calls: number; failed: number; models: number }>
  /** 最近一条（总览的「最近一回合」）。 */
  last: RequestLogEntry | null
}

/** 解码速度的下限：窗口短于此就不给结论。 */
const MIN_DECODE_MS = 50

/** 算一个请求的速度；样本不足返回 undefined。 */
export function computeTps(input: {
  durationMs: number
  ttftMs?: number
  outputTokens?: number
}): number | undefined {
  const { durationMs, ttftMs, outputTokens } = input
  if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens) || outputTokens <= 0) return undefined
  if (typeof ttftMs !== 'number' || !Number.isFinite(ttftMs) || ttftMs < 0) return undefined
  const decodeMs = durationMs - ttftMs
  if (!Number.isFinite(decodeMs) || decodeMs < MIN_DECODE_MS) return undefined
  return Math.round((outputTokens / (decodeMs / 1000)) * 10) / 10
}

/** 本地日期键（用于「今天」）。 */
function dayKey(ts: number): string {
  const date = new Date(ts)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

/** 平均值：由累加和与样本数算，避免长期统计要保留所有样本。 */
function meanOf(sum: number, count: number): number | null {
  if (count <= 0) return null
  return Math.round((sum / count) * 10) / 10
}

/** 空统计。`todayKey` 传当前本地日期，保证「今天」从 0 开始。 */
function emptyStats(todayKey: string): RequestStats {
  return {
    version: 1,
    total: 0,
    ok: 0,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    todayInputTokens: 0,
    todayOutputTokens: 0,
    todayReasoningTokens: 0,
    ttftSum: 0,
    ttftCount: 0,
    tpsSum: 0,
    tpsCount: 0,
    todayKey,
    today: 0,
    byModel: {},
    byAgent: {},
  }
}

/**
 * 把一条明细并入全量统计。
 *
 * `countToday` 由调用方判断：只有记录时间落在「当前统计日」才加今天的数；
 * 补录昨天/更早的记录不能污染今天的 KPI。
 */
function applyStatsEntry(stats: RequestStats, entry: RequestLogEntry, countToday: boolean): void {
  stats.total += 1
  if (entry.ok) stats.ok += 1
  else stats.failed += 1
  stats.inputTokens += entry.inputTokens ?? 0
  stats.outputTokens += entry.outputTokens ?? 0
  stats.reasoningTokens += entry.reasoningTokens ?? 0
  if (countToday) {
    stats.todayInputTokens += entry.inputTokens ?? 0
    stats.todayOutputTokens += entry.outputTokens ?? 0
    stats.todayReasoningTokens += entry.reasoningTokens ?? 0
  }
  if (typeof entry.ttftMs === 'number' && Number.isFinite(entry.ttftMs)) {
    stats.ttftSum += entry.ttftMs
    stats.ttftCount += 1
  }
  if (typeof entry.tps === 'number' && Number.isFinite(entry.tps)) {
    stats.tpsSum += entry.tps
    stats.tpsCount += 1
  }
  if (countToday) stats.today += 1

  const modelKey = `${entry.agentId}\u0000${entry.model}`
  const model = stats.byModel[modelKey] ?? {
    agentId: entry.agentId,
    model: entry.model,
    calls: 0,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    ttftSum: 0,
    ttftCount: 0,
    tpsSum: 0,
    tpsCount: 0,
  }
  model.calls += 1
  if (!entry.ok) model.failed += 1
  model.inputTokens += entry.inputTokens ?? 0
  model.outputTokens += entry.outputTokens ?? 0
  if (typeof entry.ttftMs === 'number' && Number.isFinite(entry.ttftMs)) {
    model.ttftSum += entry.ttftMs
    model.ttftCount += 1
  }
  if (typeof entry.tps === 'number' && Number.isFinite(entry.tps)) {
    model.tpsSum += entry.tps
    model.tpsCount += 1
  }
  stats.byModel[modelKey] = model

  const agent = stats.byAgent[entry.agentId] ?? {
    agentId: entry.agentId,
    agentName: entry.agentName,
    calls: 0,
    failed: 0,
    models: [],
  }
  agent.agentName = entry.agentName
  agent.calls += 1
  if (!entry.ok) agent.failed += 1
  if (!agent.models.includes(entry.model)) agent.models.push(entry.model)
  stats.byAgent[entry.agentId] = agent
}

/**
 * 请求日志：内存环形缓冲 + JSONL 追加落盘。
 *
 * 内存里保存最近 `maxEntries` 条（新的在前），供「日志」页分页查看；
 * 但**总览统计不读这个缓冲**，而是走独立的 `stats` 聚合文件 —— 否则日志
 * 一滚动，调用次数就会在 2000 封顶。磁盘上的 JSONL 只是明细，统计文件
 * 才是「从安装到现在」的计数来源。
 */
export class RequestLog {
  private readonly file: JsonlLog
  private readonly statsPath: string
  private readonly maxEntries: number
  private readonly log: Logger | undefined
  /** 新的在前。 */
  private entries: RequestLogEntry[] = []
  /** 与 entries 分离的全量统计；跨重启保留。 */
  private stats: RequestStats

  constructor(path: string, options: { maxEntries?: number; log?: Logger } = {}) {
    this.maxEntries = Math.max(50, Math.floor(options.maxEntries ?? 2000))
    this.log = options.log
    this.statsPath = `${path}.stats.json`
    // 磁盘上限比内存略大，滚动时不至于把内存里还在显示的记录也删掉。
    this.file = new JsonlLog(path, Math.floor(this.maxEntries * 1.5), options.log)
    this.stats = emptyStats(dayKey(Date.now()))
    this.load()
  }

  /** 从磁盘恢复最近若干条明细；统计文件缺失时用明细做一次性回填。 */
  private load(): void {
    const rows = this.file.tail(this.maxEntries) as RequestLogEntry[]
    this.entries = rows
      .filter((row) => row !== null && typeof row === 'object' && typeof (row as RequestLogEntry).ts === 'number')
      .reverse()
    if (this.entries.length > 0) this.log?.debug(`请求日志已载入 ${this.entries.length} 条`)

    const saved = readJsonSafe<RequestStats | null>(this.statsPath, null, this.log)
    if (
      saved !== null
      && typeof saved === 'object'
      && saved.version === 1
      && typeof saved.total === 'number'
      && saved.byModel !== null
      && typeof saved.byModel === 'object'
      && saved.byAgent !== null
      && typeof saved.byAgent === 'object'
    ) {
      this.stats = {
        ...saved,
        todayInputTokens: typeof saved.todayInputTokens === 'number' ? saved.todayInputTokens : 0,
        todayOutputTokens: typeof saved.todayOutputTokens === 'number' ? saved.todayOutputTokens : 0,
        todayReasoningTokens: typeof saved.todayReasoningTokens === 'number' ? saved.todayReasoningTokens : 0,
      }
      return
    }

    // 升级前没有 stats 文件：用磁盘上还留着的明细做一次性回填。磁盘上限
    // （maxEntries × 1.5）比内存环形缓冲大，能多救回一部分历史；再早的已经
    // 被滚动删掉，无法凭空恢复，但至少不会从 0 开始。
    this.stats = emptyStats(dayKey(Date.now()))
    const diskRows = this.file.tail(Math.floor(this.maxEntries * 1.5)) as RequestLogEntry[]
    for (const entry of diskRows) {
      if (entry === null || typeof entry !== 'object' || typeof entry.ts !== 'number') continue
      applyStatsEntry(this.stats, entry, dayKey(entry.ts) === this.stats.todayKey)
    }
    if (this.stats.total > 0) this.persistStats()
  }

  /** 写统计文件；失败只记日志，不能让一次请求因为统计落盘失败而失败。 */
  private persistStats(): void {
    try {
      writeJsonAtomic(this.statsPath, this.stats)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log?.warn(`请求统计写入失败：${this.statsPath}`, message)
    }
  }

  /** 记一条。返回落库后的记录（补齐 ts）。 */
  record(input: Omit<RequestLogEntry, 'ts'> & { ts?: number }): RequestLogEntry {
    const entry: RequestLogEntry = {
      ...input,
      ts: typeof input.ts === 'number' ? input.ts : Date.now(),
      durationMs: Math.max(0, Math.round(input.durationMs)),
      ...(input.ttftMs === undefined ? {} : { ttftMs: Math.max(0, Math.round(input.ttftMs)) }),
      // 2000 而不是 300：适配器已经把上游错误压成一行（`describeBuddyErrorBody()`），
      // 300 字正好切在 `displayTips.en` 中间，把结尾的 `requestId=…` 一起切掉 ——
      // 用户从「日志」页复制出来的原文因此是残缺的（issue #1 的附带问题）。
      ...(input.error === undefined ? {} : { error: String(input.error).slice(0, 2000) }),
    }
    this.entries.unshift(entry)
    if (this.entries.length > this.maxEntries) this.entries.length = this.maxEntries
    this.file.append(entry)

    // 全量统计单独累加；先判断日期，跨天时从 0 重新计「今天」。
    const todayKey = dayKey(Date.now())
    if (dayKey(entry.ts) === todayKey) {
      if (this.stats.todayKey !== todayKey) {
        this.stats.todayKey = todayKey
        this.stats.today = 0
      }
      applyStatsEntry(this.stats, entry, true)
    } else {
      applyStatsEntry(this.stats, entry, false)
    }
    this.persistStats()
    return entry
  }

  /** 分页查询（新的在前）。 */
  list(options: { limit?: number; offset?: number } = {}): { total: number; entries: RequestLogEntry[] } {
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 20)))
    const offset = Math.max(0, Math.floor(options.offset ?? 0))
    return { total: this.entries.length, entries: this.entries.slice(offset, offset + limit) }
  }

  /** 清空（内存 + 明细磁盘 + 全量统计）。 */
  clear(): void {
    this.entries = []
    this.file.clear()
    this.stats = emptyStats(dayKey(Date.now()))
    this.persistStats()
  }

  /** 汇总。总数/成功失败/token 与模型/平台维度来自全量统计；`last` 来自明细。 */
  summary(now = Date.now()): RequestSummary {
    const isToday = this.stats.todayKey === dayKey(now)
    const today = isToday ? this.stats.today : 0
    const todayInputTokens = isToday ? this.stats.todayInputTokens : 0
    const todayOutputTokens = isToday ? this.stats.todayOutputTokens : 0
    const todayReasoningTokens = isToday ? this.stats.todayReasoningTokens : 0
    const byModel = Object.values(this.stats.byModel).map((row) => ({
      agentId: row.agentId,
      model: row.model,
      calls: row.calls,
      failed: row.failed,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      ttftMs: meanOf(row.ttftSum, row.ttftCount),
      tps: meanOf(row.tpsSum, row.tpsCount),
    })).sort((left, right) => right.calls - left.calls)
    const byAgent = Object.values(this.stats.byAgent).map((row) => ({
      agentId: row.agentId,
      agentName: row.agentName,
      calls: row.calls,
      failed: row.failed,
      models: row.models.length,
    })).sort((left, right) => right.calls - left.calls)

    return {
      total: this.stats.total,
      today,
      ok: this.stats.ok,
      failed: this.stats.failed,
      inputTokens: this.stats.inputTokens,
      outputTokens: this.stats.outputTokens,
      reasoningTokens: this.stats.reasoningTokens,
      todayInputTokens,
      todayOutputTokens,
      todayReasoningTokens,
      avgTtftMs: meanOf(this.stats.ttftSum, this.stats.ttftCount),
      avgTps: meanOf(this.stats.tpsSum, this.stats.tpsCount),
      byModel,
      byAgent,
      last: this.entries[0] ?? null,
    }
  }
}
