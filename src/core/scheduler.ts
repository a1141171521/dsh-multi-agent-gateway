/**
 * 定时任务管理器。
 *
 * 一个 tick 循环（默认 15 秒粒度）驱动全部定时工作：
 *   - 每日签到（每个账号一条 job）
 *   - 额度定时拉取（每个账号一条 job）
 *   - 活动任务（每个账号一条 job）
 *   - 模型/倍率缓存刷新（每个 Agent 一条 job）
 *   - 降权账号的自动恢复检测（每个 Agent 一条 job）
 *
 * 为什么用「轮询 + 到期判定」而不是 `setTimeout` 链：
 *   1. DSH 可能会被休眠/挂起，`setTimeout` 的墙钟时间会撒谎，轮询看的是**真实时间**；
 *   2. 一条 job 抛错不会带崩其它 job；
 *   3. 「上次执行时间」持久化在 `state.json`，**间隔任务（`every:<秒>`）重启不会漏**；
 *      cron 任务靠 `catchUpMs` 补跑（见 `isDue`）—— 没有补跑窗口时，cron 那一分钟
 *      进程不在就永久漏掉（2026-11-14 的真实事故，见 docs/KNOWN-ISSUES.md #0ab）；
 *   4. 启动时按 `startupDelaySec` 错峰，避免所有账号在同一秒打上游（风控）。
 *
 * 时间表达式支持三种（够用且不会写错）：
 *   - 5 段 cron：`分 时 日 月 周`（例如 `30 8 * * *` = 每天 08:30）
 *   - 6 段 cron：`秒 分 时 日 月 周`（例如 `0 30 8 * * *`）
 *   - 间隔：`every:1800`（秒）
 */

import type { Logger } from './types.js'
import { UTC8_OFFSET_MS } from './time.js'

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

function utc8DayStart(at: number): number {
  return Math.floor((at + UTC8_OFFSET_MS) / DAY_MS) * DAY_MS - UTC8_OFFSET_MS
}

/** cron 字段的允许范围（索引对应 `[分, 时, 日, 月, 周]`）。 */
const RANGES: Array<[number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
]

/** 解析后的 cron：每段是一个「允许值集合」；`null` 表示 `*`（全通配）。 */
type CronField = Set<number> | null

export interface ParsedCron {
  kind: 'cron'
  fields: [CronField, CronField, CronField, CronField, CronField]
  /** 原文（UI 显示）。 */
  source: string
}

export interface ParsedInterval {
  kind: 'interval'
  seconds: number
  source: string
}

export interface ParsedDailyUtc8 {
  kind: 'daily-utc8'
  minuteOfDay: number
  source: string
}

export type ParsedSchedule = ParsedCron | ParsedInterval | ParsedDailyUtc8

/** 解析一段 cron 字段。 */
function parseField(text: string, range: [number, number], label: string): CronField {
  if (text === '*' || text === '?') return null
  const values = new Set<number>()
  for (const part of text.split(',')) {
    const piece = part.trim()
    if (piece === '') continue
    const [base, stepText] = piece.split('/')
    const step = stepText === undefined ? 1 : Number(stepText)
    if (!Number.isInteger(step) || step <= 0) throw new Error(`${label} 的步长不合法：${piece}`)
    let from: number
    let to: number
    if (base === '*' || base === '' || base === undefined) {
      from = range[0]
      to = range[1]
    } else if (base.includes('-')) {
      const [a, b] = base.split('-')
      from = Number(a)
      to = Number(b)
    } else {
      from = Number(base)
      to = from
    }
    if (!Number.isInteger(from) || !Number.isInteger(to)) throw new Error(`${label} 的取值不合法：${piece}`)
    if (from < range[0] || to > range[1] || from > to) {
      throw new Error(`${label} 超出范围（${range[0]}-${range[1]}）：${piece}`)
    }
    for (let value = from; value <= to; value += step) values.add(value)
  }
  if (values.size === 0) throw new Error(`${label} 解析后为空：${text}`)
  return values
}

/**
 * 解析时间表达式。认不出来就抛错（**不静默失败**）——
 * 一个写错的时间表达式意味着「永远不会跑」，那是用户绝对看不见的坑。
 */
export function parseSchedule(expression: string): ParsedSchedule {
  const text = expression.trim()
  if (text === '') throw new Error('时间表达式为空')
  const interval = /^every:(\d+)$/.exec(text)
  if (interval !== null) {
    const seconds = Number(interval[1])
    if (!Number.isFinite(seconds) || seconds < 30) throw new Error(`间隔至少 30 秒：${text}`)
    return { kind: 'interval', seconds, source: text }
  }
  const daily = /^daily-utc8:(\d{2}):(\d{2})$/.exec(text)
  if (daily !== null) {
    const hour = Number(daily[1])
    const minute = Number(daily[2])
    if (hour > 23 || minute > 59) throw new Error(`北京时间不合法：${text}`)
    return { kind: 'daily-utc8', minuteOfDay: hour * 60 + minute, source: text }
  }
  const parts = text.split(/\s+/)
  if (parts.length !== 5 && parts.length !== 6) {
    throw new Error(`时间表达式要 5 段（分 时 日 月 周）、6 段（秒 分 时 日 月 周）或 every:<秒>：${text}`)
  }
  const [minute, hour, day, month, weekday] = parts.length === 6 ? parts.slice(1) : parts
  return {
    kind: 'cron',
    source: text,
    fields: [
      parseField(minute, RANGES[0], '分钟'),
      parseField(hour, RANGES[1], '小时'),
      parseField(day, RANGES[2], '日'),
      parseField(month, RANGES[3], '月'),
      parseField(weekday, RANGES[4], '星期'),
    ],
  }
}

/** 某个时间戳是否命中（分钟粒度 + 秒粒度的近似：命中即认为「这一分钟内该跑」）。 */
export function matches(schedule: ParsedSchedule, at: Date): boolean {
  if (schedule.kind === 'interval') return true
  const timestamp = at.getTime()
  if (schedule.kind === 'daily-utc8') {
    return Math.floor((timestamp - utc8DayStart(timestamp)) / MINUTE_MS) === schedule.minuteOfDay
  }
  const probes: Array<[CronField, number]> = [
    [schedule.fields[0], at.getMinutes()],
    [schedule.fields[1], at.getHours()],
    [schedule.fields[2], at.getDate()],
    [schedule.fields[3], at.getMonth() + 1],
    [schedule.fields[4], at.getDay()],
  ]
  for (const [field, value] of probes) {
    if (field === null) continue
    if (!field.has(value)) return false
  }
  return true
}

/**
 * 从 `at` 往前找**最近一次命中** cron 的时刻（分钟粒度）。
 *
 * ## 为什么必须有它（2026-11-14 真实事故）
 *
 * 原来的 `isDue` 只问「**现在这一分钟**命中吗」。对 `every:<秒>` 没问题（看的是
 * 距上次多久），但对 cron 是致命的：**只要那一分钟进程不在，这一天就永远不会补**。
 *
 * 事故现场：Qoder 的签到用 `30 10 * * *`（活动 10:00 刷新）。10-14 那天 10:30 前后
 * 用户正好在装插件、DSH 被重启，10:30 那一分钟没有任何 tick，于是三个 Qoder 账号
 * **当天全部没签到**，而 UI 上看不出任何异常（任务日志里连一条记录都没有）。
 *
 * 这和 `runtime.ts` 里「DSH 重启不会把当天该签到的漏掉」的承诺正好相反 ——
 * 那句承诺只对间隔任务成立。
 *
 * @param schedule - 已解析的 cron。
 * @param at - 现在（毫秒）。
 * @param lookbackMs - 最多往前找多久（防止几条 job 把 tick 拖慢）。
 * @returns 最近一次命中的时刻；窗口内没有则 `undefined`。
 */
export function previousMatch(schedule: ParsedCron, at: number, lookbackMs: number): number | undefined {
  const minute = 60_000
  const current = Math.floor(at / minute) * minute
  // 硬上限 7 天：再久就没有「补一次」的意义了（下个周期自然会来）。
  const limit = current - Math.min(Math.max(lookbackMs, minute), 7 * 24 * 60 * minute)
  for (let probe = current; probe >= limit; probe -= minute) {
    if (matches(schedule, new Date(probe))) return probe
  }
  return undefined
}

/**
 * 判定「这条 job 现在该不该跑」。
 *
 * cron 的语义是「**这一分钟**该跑」，而 tick 是 15 秒粒度，所以必须按
 * **分钟桶**去重：落在同一分钟里的后续 tick 都不能再跑一次。
 *
 * `catchUpMs > 0` 时额外开启**停机补跑**：如果「最近一次该跑的时刻」比
 * `lastRun` 还新，说明那一次被停机/重启错过了 —— 现在补一次。
 * 只补**一次**（不是每个错过的周期都补），这正是「日常签到漏一天」的解药。
 *
 * @param firstRunAt - 「从没跑过」时的首次执行时刻（启动 + 错峰）。缺省表示立刻可跑。
 * @param catchUpMs - 补跑窗口（毫秒）。0 = 不补跑（旧行为）。
 * @param startupProbe - 每日 UTC+8 任务在本次启动错峰结束后额外执行一次。
 */
export function isDue(
  schedule: ParsedSchedule,
  lastRun: number,
  at: number,
  firstRunAt?: number,
  catchUpMs = 0,
  startupProbe = false,
): boolean {
  if (schedule.kind === 'daily-utc8') {
    const dueAt = utc8DayStart(at) + schedule.minuteOfDay * MINUTE_MS
    if (startupProbe && (firstRunAt === undefined || at >= firstRunAt)) return true
    // 只补今天的时段，晚上启动也不会掉回昨天的计划。
    return at >= dueAt && lastRun < dueAt && (firstRunAt === undefined || at >= firstRunAt)
  }
  if (firstRunAt !== undefined && at < firstRunAt) return false
  if (lastRun === 0) return firstRunAt === undefined ? true : at >= firstRunAt
  if (schedule.kind === 'interval') {
    return at - lastRun >= schedule.seconds * 1000
  }
  if (lastRun !== 0 && Math.floor(at / MINUTE_MS) === Math.floor(lastRun / MINUTE_MS)) return false
  if (matches(schedule, new Date(at))) return true
  if (catchUpMs <= 0) return false
  const previous = previousMatch(schedule, at, catchUpMs)
  return previous !== undefined && previous > lastRun
}

/** 一条 job 的定义。 */
export interface JobDefinition {
  /** 稳定 key：`<agentId>:<kind>:<accountId>`。 */
  key: string
  /** 人话标题（UI / 日志）。 */
  title: string
  /** 时间表达式。 */
  schedule: string
  /** 账号 id（账号级 job 才有）。 */
  accountId?: string
  /** 真正的执行体。返回一句人话结论（进日志）。 */
  run(signal: AbortSignal, at: number): Promise<string>
  /** 未到期的补跑暂时覆盖原计划。 */
  retryAt?(at: number): number | undefined
  /** 需要在中断后补跑的任务，结束时才存上次执行时间。 */
  persistOnCompletion?: boolean
  /** 启动后首次执行的延迟（毫秒），用于错峰。 */
  firstRunDelayMs?: number
  /**
   * 停机补跑窗口（毫秒）。`undefined` = 用调度器的默认值（12 小时），`0` = 不补。
   *
   * 只对 cron 生效：间隔任务本来就按「距上次多久」判，不需要补。
   */
  catchUpMs?: number
  /** 启动错峰结束后当天先检查一次；每日业务成功由上层幂等标识短路。 */
  startupProbe?: boolean
  /** 出错时是否把详细错误记进日志（默认 true）。 */
  verboseErrors?: boolean
}

/** 一条 job 的运行记录。 */
export interface JobStatus {
  key: string
  title: string
  schedule: string
  accountId?: string
  lastRun: number
  lastResult?: string
  lastError?: string
  runs: number
  failures: number
  /** 连续失败达到上限后暂停。 */
  paused: boolean
  pausedReason?: string
}

export interface SchedulerOptions {
  /** tick 粒度（毫秒）。 */
  tickMs?: number
  /** 连续失败多少次暂停该 job。 */
  maxFailures?: number
  /** 失败后的冷却（毫秒）—— 暂停到期后自动恢复。 */
  cooldownMs?: number
  /**
   * cron 任务的默认补跑窗口（毫秒）。默认 12 小时。
   *
   * 为什么默认开：cron 任务（尤其「每天 10:30 签到」）只要那一分钟进程不在就永久漏掉，
   * 而 12 小时窗口足够覆盖「白天重启一次」这种最常见的情况。
   */
  defaultCatchUpMs?: number
  logger: Logger
  /** 读上次执行时间。 */
  getLastRun(key: string): number
  /** 写上次执行时间。 */
  setLastRun(key: string, at: number): void
  now?(): number
}

/**
 * 定时任务管理器。
 *
 * 生命周期：`start()` → 内部 tick → `stop()`。`stop()` 会 abort 所有在跑的 job。
 */
export class Scheduler {
  private readonly jobs = new Map<string, JobDefinition>()
  private readonly status = new Map<string, JobStatus>()
  private readonly parsed = new Map<string, ParsedSchedule>()
  private readonly inFlight = new Set<string>()
  private readonly options: SchedulerOptions
  private readonly tickMs: number
  private readonly maxFailures: number
  private readonly cooldownMs: number
  private readonly log: Logger
  private readonly now: () => number
  private readonly defaultCatchUpMs: number
  private timer: NodeJS.Timeout | null = null
  private controller: AbortController | null = null
  private running = false
  private startedAt = 0

  constructor(options: SchedulerOptions) {
    this.options = options
    this.tickMs = Math.max(1000, options.tickMs ?? 15000)
    this.maxFailures = Math.max(1, options.maxFailures ?? 5)
    this.cooldownMs = Math.max(60_000, options.cooldownMs ?? 10 * 60_000)
    this.defaultCatchUpMs = Math.max(0, options.defaultCatchUpMs ?? 12 * 60 * 60_000)
    this.log = options.logger
    this.now = options.now ?? Date.now
  }

  /** 注册（或替换）一条 job。时间表达式不合法会抛错。 */
  register(job: JobDefinition): void {
    const schedule = parseSchedule(job.schedule)
    this.jobs.set(job.key, job)
    this.parsed.set(job.key, schedule)
    const previous = this.status.get(job.key)
    this.status.set(job.key, {
      key: job.key,
      title: job.title,
      schedule: job.schedule,
      ...(job.accountId === undefined ? {} : { accountId: job.accountId }),
      lastRun: previous?.lastRun ?? this.options.getLastRun(job.key),
      runs: previous?.runs ?? 0,
      failures: previous?.failures ?? 0,
      paused: previous?.paused ?? false,
      ...(previous?.lastResult === undefined ? {} : { lastResult: previous.lastResult }),
      ...(previous?.lastError === undefined ? {} : { lastError: previous.lastError }),
      ...(previous?.pausedReason === undefined ? {} : { pausedReason: previous.pausedReason }),
    })
  }

  /** 清掉全部 job（重新生成计划前调用）。 */
  clear(): void {
    this.jobs.clear()
    this.parsed.clear()
  }

  /** 当前全部 job 状态（UI 数据源）。 */
  snapshot(): JobStatus[] {
    return [...this.status.values()]
      .filter((status) => this.jobs.has(status.key))
      .sort((left, right) => left.key.localeCompare(right.key))
  }

  /** 有没有注册 job。 */
  get size(): number {
    return this.jobs.size
  }

  /** 启动 tick。重复调用无副作用。 */
  start(): void {
    if (this.running) return
    this.running = true
    this.startedAt = this.now()
    this.controller = new AbortController()
    const tick = (): void => {
      void this.runOnce()
    }
    this.timer = setInterval(tick, this.tickMs)
    this.timer.unref?.()
    // 立刻跑一次（启动错峰由 job 自己的 firstRunDelayMs 控制）。
    tick()
    this.log.info(`定时调度器已启动：${this.jobs.size} 条 job，tick=${this.tickMs}ms`)
  }

  /** 停止。 */
  stop(): void {
    if (!this.running) return
    this.running = false
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.controller?.abort()
    this.controller = null
    this.log.info('定时调度器已停止')
  }

  /** 跑一轮（测试可直接调用，不用等 tick）。 */
  async runOnce(): Promise<Array<{ key: string; ok: boolean; message: string }>> {
    const results: Array<{ key: string; ok: boolean; message: string }> = []
    const signal = this.controller?.signal ?? new AbortController().signal
    for (const [key, job] of this.jobs) {
      if (signal.aborted) break
      if (this.inFlight.has(key)) continue
      const at = this.now()
      const schedule = this.parsed.get(key)
      if (schedule === undefined) continue
      const status = this.status.get(key)
      if (status === undefined) continue
      // 暂停恢复：冷却期过了就放行（并保留「上次暂停过」的痕迹）。
      if (status.paused) {
        if (at - status.lastRun < this.cooldownMs) continue
        status.paused = false
        status.failures = 0
        status.lastResult = '失败计数已清零，自动恢复执行'
        this.log.info(`定时任务自动恢复：${job.title}`, key)
      }
      const firstDelay = job.firstRunDelayMs ?? 0
      const firstRunAt = this.startedAt + firstDelay
      const catchUpMs = job.catchUpMs ?? this.defaultCatchUpMs
      const retryAt = job.retryAt?.(at)
      const startupProbe = job.startupProbe === true && this.startedAt > 0 && status.lastRun < this.startedAt
      if (retryAt !== undefined
        ? at < retryAt || at < firstRunAt
        : !isDue(schedule, status.lastRun, at, firstRunAt, catchUpMs, startupProbe)) continue

      const runSignal = this.controller?.signal ?? new AbortController().signal
      this.inFlight.add(key)
      status.lastRun = at
      status.runs += 1
      try {
        if (job.persistOnCompletion !== true) this.options.setLastRun(key, at)
        const message = await job.run(runSignal, at)
        status.lastResult = message
        status.failures = 0
        delete status.lastError
        results.push({ key, ok: true, message })
        this.log.debug(`定时任务完成：${job.title}`, message)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        status.failures += 1
        status.lastError = message
        results.push({ key, ok: false, message })
        if (job.verboseErrors !== false) {
          this.log.error(`定时任务失败：${job.title}`, message)
        }
        if (status.failures >= this.maxFailures) {
          status.paused = true
          status.pausedReason = `连续失败 ${status.failures} 次，暂停 ${Math.round(this.cooldownMs / 60000)} 分钟`
          this.log.error(`定时任务已暂停：${job.title}`, status.pausedReason)
        }
      } finally {
        this.inFlight.delete(key)
        if (job.persistOnCompletion === true && !runSignal.aborted) this.options.setLastRun(key, at)
      }
    }
    return results
  }
}
