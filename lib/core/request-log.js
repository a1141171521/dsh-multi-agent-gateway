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
                                                   

/** 一条请求记录。字段全部是可选的「不知道就不写」，不拿 0 冒充未知。 */
                                  
                  
            
                                           
                 
               
                   
                                          
               
     
                                                     
    
                                            
                                               
                                              
                                     
                                 
     
                    
     
                                  
    
                                             
    
                                                       
                                               
    
                                           
                                                         
                                                     
                                            
                                                                       
     
                          
              
             
                 
                    
                                  
                 
                                        
              
                      
                       
                          
     
                     
    
                                           
                                         
                                                                  
     
                          
                                 
                           
     
                       
    
                                                                       
                                                                
                                                                      
                                 
     
                             
                        
                     
                
     
                                   
    
                                                 
                                              
                                              
                                                          
    
                                                              
                                                 
     
                       
                              
                
 

/**
 * **全量聚合统计**。
 *
 * 为什么不直接从 `entries` 算总览：`entries` 是最近 `maxEntries` 条的环形缓冲，
 * 满了以后旧记录会被丢掉。用它算「总调用次数」会在 2000 次封顶，用户看到
 * 的数字从此不再增长。统计必须单独持久化，和用于「日志页」的明细缓冲分开。
 *
 * 统计只保留数字与模型/平台维度，不保留请求体、响应体或凭证。
 */
                             
                 
               
               
                
                     
                      
                 
                   
                
                  
 

                             
                 
                   
               
                
                                   
                  
 

                        
            
               
            
                
                     
                      
                         
                                     
                          
                           
                              
                 
                   
                
                  
                                            
                  
               
                                            
                                            
 

/** 汇总视图（总览页的 KPI 与汇总表）。 */
                                 
               
                        
               
            
                
                     
                      
                         
                                                
                          
                           
                              
                           
                          
                           
                       
                  
                   
                 
                 
                  
                       
                        
                         
                      
    
                                                                                                       
                          
                              
 

/** 解码速度的下限：窗口短于此就不给结论。 */
const MIN_DECODE_MS = 50

/** 算一个请求的速度；样本不足返回 undefined。 */
export function computeTps(input   
                    
                 
                       
 )                     {
  const { durationMs, ttftMs, outputTokens } = input
  if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens) || outputTokens <= 0) return undefined
  if (typeof ttftMs !== 'number' || !Number.isFinite(ttftMs) || ttftMs < 0) return undefined
  const decodeMs = durationMs - ttftMs
  if (!Number.isFinite(decodeMs) || decodeMs < MIN_DECODE_MS) return undefined
  return Math.round((outputTokens / (decodeMs / 1000)) * 10) / 10
}

/** 本地日期键（用于「今天」）。 */
function dayKey(ts        )         {
  const date = new Date(ts)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

/** 平均值：由累加和与样本数算，避免长期统计要保留所有样本。 */
function meanOf(sum        , count        )                {
  if (count <= 0) return null
  return Math.round((sum / count) * 10) / 10
}

/** 空统计。`todayKey` 传当前本地日期，保证「今天」从 0 开始。 */
function emptyStats(todayKey        )               {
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
function applyStatsEntry(stats              , entry                 , countToday         )       {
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
                   file          
                   statsPath        
                   maxEntries        
                   log                    
  /** 新的在前。 */
          entries                    = []
  /** 与 entries 分离的全量统计；跨重启保留。 */
          stats              

  constructor(path        , options                                        = {}) {
    this.maxEntries = Math.max(50, Math.floor(options.maxEntries ?? 2000))
    this.log = options.log
    this.statsPath = `${path}.stats.json`
    // 磁盘上限比内存略大，滚动时不至于把内存里还在显示的记录也删掉。
    this.file = new JsonlLog(path, Math.floor(this.maxEntries * 1.5), options.log)
    this.stats = emptyStats(dayKey(Date.now()))
    this.load()
  }

  /** 从磁盘恢复最近若干条明细；统计文件缺失时用明细做一次性回填。 */
          load()       {
    const rows = this.file.tail(this.maxEntries)                     
    this.entries = rows
      .filter((row) => row !== null && typeof row === 'object' && typeof (row                   ).ts === 'number')
      .reverse()
    if (this.entries.length > 0) this.log?.debug(`请求日志已载入 ${this.entries.length} 条`)

    const saved = readJsonSafe                     (this.statsPath, null, this.log)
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
    const diskRows = this.file.tail(Math.floor(this.maxEntries * 1.5))                     
    for (const entry of diskRows) {
      if (entry === null || typeof entry !== 'object' || typeof entry.ts !== 'number') continue
      applyStatsEntry(this.stats, entry, dayKey(entry.ts) === this.stats.todayKey)
    }
    if (this.stats.total > 0) this.persistStats()
  }

  /** 写统计文件；失败只记日志，不能让一次请求因为统计落盘失败而失败。 */
          persistStats()       {
    try {
      writeJsonAtomic(this.statsPath, this.stats)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log?.warn(`请求统计写入失败：${this.statsPath}`, message)
    }
  }

  /** 记一条。返回落库后的记录（补齐 ts）。 */
  record(input                                               )                  {
    const entry                  = {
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
  list(options                                      = {})                                                {
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 20)))
    const offset = Math.max(0, Math.floor(options.offset ?? 0))
    return { total: this.entries.length, entries: this.entries.slice(offset, offset + limit) }
  }

  /** 清空（内存 + 明细磁盘 + 全量统计）。 */
  clear()       {
    this.entries = []
    this.file.clear()
    this.stats = emptyStats(dayKey(Date.now()))
    this.persistStats()
  }

  /** 汇总。总数/成功失败/token 与模型/平台维度来自全量统计；`last` 来自明细。 */
  summary(now = Date.now())                 {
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


//# sourceURL=src/core/request-log.ts