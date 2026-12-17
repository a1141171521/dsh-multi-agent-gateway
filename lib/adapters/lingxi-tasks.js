/**
 * 灵犀「任务中心 / 签到 / 智点余额」。
 *
 * 端点全部来自客户端渲染层 `desktop-renderer-dist/assets/index-*.js`，
 * 不是猜的：
 *
 * | 用途 | 端点 |
 * |---|---|
 * | 任务列表 | `GET  /api/public/v1/tasks` |
 * | 领取任务 | `POST /api/public/v1/tasks/{task_key}/claim` |
 * | 每日签到 | `POST /api/public/v1/tasks/daily_check_in/claim?date=YYYY-MM-DD` |
 * | 智点余额 | `GET  /api/public/v1/credits/balance` |
 *
 * baseURL 是 `https://lingxi.wps.cn`（客户端 `EF()` 在 kdocs 域下会切到
 * `lingxi.kdocs.cn`，这里只走 wps 域）。所有请求都带 `withCredentials`，
 * 也就是 cookie 鉴权 —— 与对话通道不同，这一套**不需要** app-server 代签。
 *
 * ## 任务状态
 *
 * `incomplete`（还不能领）/ `claimable`（可以领）/ `claimed`（已领）。
 * 只有 `claimable` 能领；`daily_check_in` 的地位特殊：状态是 `incomplete`
 * 时才可以签，签到成功后变 `claimed`。
 */

const TASKS_ORIGIN = 'https://lingxi.wps.cn'
const TASKS_PATH = '/api/public/v1/tasks'
const CREDITS_PATH = '/api/public/v1/credits/balance'

/** 桌面端 UA。服务端按它判客户端形态。 */
const LINGXI_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Lingxi Claw/1.3.65 Chrome/144.0.7559.236 Electron/40.8.2 Safari/537.36'

/** 每日签到在任务表里的固定 key。 */
export const LINGXI_CHECK_IN_KEY = 'daily_check_in'

                                
                  
              
               
                      
                        
                
                 
                                 
 

                                 
                        
                              
 

                                     
             
                 
                 
                              
                   
               
                
                                                                                                               
                  
 

                                
               
               
                   
 

                 
                                               
                                                                                  

async function call(
  cookie        ,
  path        ,
  init                                      = {},
  http         ,
)                      {
  const method = init.method ?? 'GET'
  if (http !== undefined) {
    // 宿主注入了 http 实现时优先用它（便于测试与统一超时/日志）。
    const result = await http(`${TASKS_ORIGIN}${path}`, {
      method,
      headers: {
        cookie,
        accept: 'application/json',
        origin: TASKS_ORIGIN,
        referer: `${TASKS_ORIGIN}/`,
        'user-agent': LINGXI_UA,
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      timeoutMs: 30_000,
    })
    if (!result.ok) {
      return {
        ok: false,
        status: result.status,
        message: result.message ?? `HTTP ${result.status}`,
        body: isRecord(result.body) ? result.body : undefined,
      }
    }
    return { ok: true, body: isRecord(result.body) ? result.body : {} }
  }

  const response = await fetch(`${TASKS_ORIGIN}${path}`, {
    method,
    headers: {
      cookie,
      accept: 'application/json',
      origin: TASKS_ORIGIN,
      referer: `${TASKS_ORIGIN}/`,
      'user-agent': LINGXI_UA,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  const text = await response.text()
  let body                          = {}
  try {
    body = isRecord(JSON.parse(text)) ? (JSON.parse(text)                           ) : {}
  } catch {
    body = {}
  }
  if (!response.ok) {
    return { ok: false, status: response.status, message: `HTTP ${response.status}`, body }
  }
  return { ok: true, body }
}

/** 宿主 http 的形状（与 `AdapterContext.http` 对齐的最小集）。 */
               
              
            
                  
                                   
                 
                     
    
                                                                               

function isRecord(value         )                                   {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 上游响应外壳：`{ data, result, v7code, msg?, hint? }`。
 *
 * `v7code === 0` 且 `result === 'ok'` 才算成功 —— 只看 HTTP 200 不够，
 * 业务失败也是 200。
 *
 * 也接受**已解包**的 `data` 本体（`{tasks:[...]}`）：测试 fixture 与将来
 * 若把 `call` 换成别家实现时都会是这种形状，多认一种不吃亏。
 */
function unwrap(result            )                                                                                           {
  if (!result.ok) {
    const failure                                =
      result.status === 401 || result.status === 403 ? 'auth' : result.status === 429 ? 'rate_limit' : 'network'
    return { ok: false, outcome: { ok: false, taskKey: '', failure, message: result.message, raw: result.body } }
  }
  const body = result.body

  // 已解包：没有 result/v7code 外壳，但自带任务或余额字段。
  if (!('v7code' in body) && !('result' in body)) {
    return { ok: true, data: body }
  }

  const v7code = typeof body.v7code === 'number' ? body.v7code : undefined
  const status = typeof body.result === 'string' ? body.result : ''
  const data = isRecord(body.data) ? body.data : undefined
  if (v7code === 0 && status === 'ok' && data !== undefined) return { ok: true, data }
  // 有外壳但 data 不是对象（或缺失），而本层就带任务字段：直接在 body 上取。
  if (v7code === 0 && status === 'ok' && (Array.isArray(body.tasks) || 'total_balance' in body)) {
    return { ok: true, data: body }
  }

  const hint = typeof body.hint === 'string' ? body.hint : ''
  const msg = typeof body.msg === 'string' ? body.msg : ''
  const failure                                =
    status === 'CreditInsufficient'
      ? 'quota'
      : status === 'UserUnauthorized'
        ? 'auth'
        : status === 'RiskControl' || status === 'TriggerAbuse'
          ? 'risk_control'
          : status === 'RateLimited'
            ? 'rate_limit'
            : status === 'InvalidArgument'
              ? 'bad_request'
              : v7code !== undefined && v7code >= 500_000_000
                ? 'server'
                : 'unknown'
  return {
    ok: false,
    outcome: {
      ok: false,
      taskKey: '',
      failure,
      message: [msg, hint, status].filter((each) => each !== '').join(' - '),
      raw: body,
    },
  }
}

/** 读任务列表。 */
export async function fetchLingxiTasks(cookie        , http         )                                               {
  const result = await call(cookie, TASKS_PATH, {}, http)
  const parsed = unwrap(result)
  if (!parsed.ok) return parsed.outcome
  const rows = parsed.data.tasks
  if (!Array.isArray(rows)) {
    return { ok: false, taskKey: '', failure: 'unknown', message: 'Lingxi tasks payload carried no task list.' }
  }
  const tasks                  = []
  for (const row of rows) {
    if (!isRecord(row)) continue
    const key = typeof row.task_key === 'string' ? row.task_key : ''
    if (key === '') continue
    tasks.push({
      task_key: key,
      type: typeof row.type === 'string' ? row.type : '',
      title: typeof row.title === 'string' ? row.title : key,
      description: typeof row.description === 'string' ? row.description : undefined,
      reward_amount: typeof row.reward_amount === 'number' ? row.reward_amount : undefined,
      status: typeof row.status === 'string' ? row.status : '',
      action: typeof row.action === 'string' ? row.action : undefined,
      extra: isRecord(row.extra) ? row.extra : undefined,
    })
  }
  const total = typeof parsed.data.total_claimed_credits === 'number' ? parsed.data.total_claimed_credits : undefined
  return { tasks, ...(total === undefined ? {} : { totalClaimedCredits: total }) }
}

/**
 * 领一个任务。
 *
 * 签到那个 key 要额外带 `date`：客户端 `doSignIn` 就是这么传的，
 * 不带会被判 `InvalidArgument`。
 */
export async function claimLingxiTask(
  cookie        ,
  taskKey        ,
  options                    = {},
  http         ,
)                              {
  const query = options.date === undefined ? '' : `?date=${encodeURIComponent(options.date)}`
  const result = await call(cookie, `${TASKS_PATH}/${encodeURIComponent(taskKey)}/claim${query}`, { method: 'POST' }, http)
  const parsed = unwrap(result)
  if (!parsed.ok) return { ...parsed.outcome, taskKey }
  return {
    ok: true,
    taskKey,
    reward: typeof parsed.data.reward_amount === 'number' ? parsed.data.reward_amount : undefined,
    totalClaimedCredits:
      typeof parsed.data.total_claimed_credits === 'number' ? parsed.data.total_claimed_credits : undefined,
    raw: parsed.data,
  }
}

/** 读智点余额。 */
export async function fetchLingxiBalance(cookie        , http         )                                              {
  const result = await call(cookie, CREDITS_PATH, {}, http)
  const parsed = unwrap(result)
  if (!parsed.ok) return parsed.outcome
  const total = typeof parsed.data.total_balance === 'number' ? parsed.data.total_balance : 0
  const bonus = typeof parsed.data.total_bonus === 'number' ? parsed.data.total_bonus : 0
  const purchased = typeof parsed.data.total_purchased === 'number' ? parsed.data.total_purchased : 0
  return { total, bonus, purchased }
}

/**
 * 按本地日期算 `YYYY-MM-DD`。
 *
 * 上游按**服务端所在时区**判「今天」，客户端用的是浏览器本地日期
 * （`Yj(new Date())`）。这里跟随客户端，用本地日期。
 */
export function localDateString(now       = new Date())         {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * 一轮「自动做任务」。
 *
 * 顺序：先签（有连签奖励，越早越不亏），再领一次性任务。
 * 每个任务之间留 `gapMs` —— 连打太快容易被判风控。
 *
 * **只领 `claimable` 的**。`incomplete` 的那些（例如「体验一次群聊」）
 * 需要用户真的去用客户端某个功能才会变可领，脚本替不了。
 */
export async function runLingxiTaskRound(
  cookie        ,
  options                                                               = {},
)                                                                                               {
  const gapMs = options.gapMs ?? 800
  const date = options.date ?? localDateString(options.now)
  const outcomes                       = []

  const list = await fetchLingxiTasks(cookie, options.http)
  if ('ok' in list) {
    // 列表读不到就没什么可领的，直说。
    return { outcomes: [{ ...list, taskKey: '*', message: list.message ?? 'Task list unavailable.' }] }
  }

  const daily = list.tasks.find((task) => task.task_key === LINGXI_CHECK_IN_KEY)
  const claimable = list.tasks.filter((task) => task.status === 'claimable' && task.task_key !== LINGXI_CHECK_IN_KEY)

  if (daily !== undefined && daily.status !== 'claimed') {
    outcomes.push(await claimLingxiTask(cookie, LINGXI_CHECK_IN_KEY, { date }, options.http))
    if (gapMs > 0) await sleep(gapMs)
  }

  for (const task of claimable) {
    outcomes.push(await claimLingxiTask(cookie, task.task_key, {}, options.http))
    if (gapMs > 0) await sleep(gapMs)
  }

  const balance = await fetchLingxiBalance(cookie, options.http)
  return {
    outcomes,
    tasks: list,
    ...('ok' in balance ? {} : { balance }),
  }
}

function sleep(ms        )                {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

/** 判断一天里是不是已经跑过一轮（给调度用）。 */
export function isTaskRoundDue(lastRunDate                    , now       = new Date())          {
  return lastRunDate !== localDateString(now)
}

//# sourceURL=src/adapters/lingxi-tasks.ts