/**
 * dsh-go 原生面板：Free Token 在手机 App 里的四个页面。
 *
 * | 面板 id | 位置 | 能做什么 |
 * |---|---|---|
 * | `free-token` | 全部功能 / 对话详情 → 插件 / 插件详情 | 总览：账号数、进选择器模型、今日请求、平台表、刷新 / 签到 |
 * | `ft-accounts` | 同上 | 账号：添加（Token / Cookie）、测试、启用 / 停用、删除 |
 * | `ft-login` | 同上 | 登录：设备码 / 外链登录、打开登录页、轮询、取消 |
 * | `ft-models` | 同上 | 模型：按平台拉取目录、勾选进选择器的模型、保存 |
 *
 * 为什么要这些页面：DSH Go 1.0.14 的原生设置页不列第三方插件的「设置」行
 * （插件清单和 plugin-config 桥都显示 `configurable: true`，是 App 侧门禁），
 * 手机用户需要一个不打开网页版也能完成账号 / 登录 / 模型配置的入口。
 *
 * 所有页面都只在装了 dsh-go 桥接的主机上注册（`ctx.inject(['dshGo'])`）；
 * 桌面版 DSH 没有这个服务，回调不会执行，插件其余功能完全不受影响。
 */

                                                   
import { parseSelectedModels } from '../config.js'

/** 面板 id（必须与 package.json 的 dshGo.contributes.panels 一致）。 */
export const DSH_GO_PANEL_ID = 'free-token'
export const DSH_GO_LOGIN_PANEL_ID = 'ft-login'
export const DSH_GO_MODELS_PANEL_ID = 'ft-models'

/** `ctx.dshGo` 的最小形状（只声明本文件用到的部分）。 */
                                    
        
               
                 
                                                                              
                                                                                                              
                                                                                                        
      
         
                                             
 

/** 能提供 `ctx.inject` 的最小上下文。 */
                                   
                                                                                             
 

/** 宿主能力：保存「勾选哪些模型」到插件配置（只有能拿到 configEditor 的主机才有）。 */
                                    
                                                                                                              
                                                                
 

                       
             
                
                   
                   
                             
           
                             
                         
                 
                       
          
 

                     
                 
              
                       
                   
                   
                                                 
                          
                              
 

                     
                   
                      
                                                                             
 

                                                   
                                                                                                                                                        

const MAX_ACCOUNT_ROWS = 8

function isEnglish(locale                    )          {
  return String(locale ?? '').toLowerCase().startsWith('en')
}

/** 读字符串：兼容宿主把 volatile 字段做成引用对象（`{ get() }`）的情况。 */
function textOf(value         , fallback = '')         {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (value !== null && typeof value === 'object' && typeof (value                     ).get === 'function') {
    try {
      return textOf((value                          ).get(), fallback)
    } catch {
      return fallback
    }
  }
  return fallback
}

function visibleAgents(runtime                )              {
  const state = runtime.snapshotState()             
  return (state.agents ?? []).filter((agent) => agent.visible !== false)
}

function agentOptions(runtime                )                {
  return visibleAgents(runtime).filter(agent => agent.implemented !== false).map((agent) => ({
    label: agent.capabilities?.accountFree === true ? `${agent.name}（免账号）` : agent.name,
    value: agent.agentId,
  }))
}

function findAgent(runtime                , agentId        )                        {
  return visibleAgents(runtime).find((agent) => agent.agentId === agentId)
}

function accountRows(runtime                , locale         )        {
  const zh = !isEnglish(locale)
  const rows        = []
  for (const agent of visibleAgents(runtime)) {
    for (const account of agent.accounts ?? []) {
      if (rows.length >= MAX_ACCOUNT_ROWS) break
      const quota = account.quota
      const quotaText = quota
        ? quota.unlimited === true
          ? zh
            ? '额度不限'
            : 'Unlimited'
          : quota.remaining !== null && quota.remaining !== undefined
            ? `${quota.remaining}${quota.unit && quota.unit !== 'unknown' ? ` ${quota.unit}` : ''}`
            : zh
              ? '未拉取额度'
              : 'No quota yet'
        : zh
          ? '未拉取额度'
          : 'No quota yet'
      const healthy = account.health?.state === 'ok' || account.health?.state === undefined
      rows.push({
        title: account.label || account.id || 'account',
        subtitle: `${agent.name} · ${quotaText}${account.enabled === false ? (zh ? ' · 已停用' : ' · off') : ''}`,
        trailing: healthy ? (zh ? '正常' : 'OK') : zh ? '降权' : 'Degraded',
        tone: healthy ? 'good' : 'warn',
        icon: 'user',
      })
    }
  }
  return rows
}

// ───────────────────────────── 总览面板 ─────────────────────────────

/** 面板数据（同时是视图里 `data.*` 绑定的来源）。 */
                                     
                  
                         
                
               
                     
                                    
                        
                
                                      
                          
                    
 

/** 读运行期快照 → 总览面板数据。纯函数，方便单测。 */
export function buildFreeTokenPanelData(runtime                , locale         )                     {
  const zh = !isEnglish(locale)
  const state = runtime.snapshotState()             
  const summary = runtime.requestSummary()
  const agents = (state.agents ?? []).filter((agent) => agent.visible !== false)
  const accounts = state.totals?.accounts ?? 0
  const enabledAccounts = state.totals?.enabledAccounts ?? 0
  const models = agents.reduce((total, agent) => total + (agent.exposedCount ?? 0), 0)

  const platformRows             = []
  for (const agent of agents) {
    const list = agent.accounts ?? []
    const free = agent.capabilities?.accountFree === true
    const status = !agent.enabled
      ? zh
        ? '已关闭'
        : 'Off'
      : list.length > 0 || free
        ? zh
          ? '可用'
          : 'Ready'
        : zh
          ? '未配置'
          : 'Not set'
    platformRows.push([
      agent.name,
      free ? (zh ? '免账号' : 'No account') : zh ? '账号' : 'Account',
      String(list.length),
      String(agent.exposedCount ?? 0),
      status,
    ])
  }

  const failed = summary.failed ?? Math.max(0, (summary.total ?? 0) - (summary.ok ?? 0))
  const total = summary.total ?? 0
  const failRate = total > 0 ? failed / total : 0
  return {
    accounts,
    enabledAccounts,
    models,
    today: summary.today ?? 0,
    failCaption: zh ? `失败 ${failed}` : `${failed} failed`,
    todayTone: failRate >= 0.5 ? 'bad' : failRate >= 0.2 ? 'warn' : 'good',
    accountCaption: zh ? `${enabledAccounts} 个已启用` : `${enabledAccounts} enabled`,
    notice:
      accounts === 0
        ? zh
          ? '还没有账号：到「账号」页添加，或到「登录」页走浏览器登录。'
          : 'No accounts yet. Add one on the Accounts page, or sign in on the Login page.'
        : zh
          ? `共 ${accounts} 个账号，${enabledAccounts} 个已启用。`
          : `${accounts} accounts, ${enabledAccounts} enabled.`,
    noticeTone: accounts === 0 ? 'warn' : 'good',
    platformRows,
    accountRows: accountRows(runtime, locale),
  }
}

/** 总览视图（结构固定，数值走 `data.*` 绑定）。 */
export function buildFreeTokenPanelView(locale         )          {
  const zh = !isEnglish(locale)
  return {
    v: 2,
    type: 'stack',
    title: 'Free Token',
    children: [
      {
        type: 'text',
        text: zh ? '多平台账号、签到与模型额度。' : 'Accounts, check-in and model quota across platforms.',
        tone: 'muted',
      },
      {
        type: 'row',
        children: [
          {
            type: 'metric',
            label: zh ? '账号' : 'Accounts',
            value: { $: 'data.accounts' },
            caption: { $: 'data.accountCaption' },
          },
          {
            type: 'metric',
            label: zh ? '进选择器模型' : 'Exposed models',
            value: { $: 'data.models' },
          },
          {
            type: 'metric',
            label: zh ? '今日请求' : 'Requests today',
            value: { $: 'data.today' },
            tone: { $: 'data.todayTone' },
            caption: { $: 'data.failCaption' },
          },
        ],
      },
      { type: 'callout', text: { $: 'data.notice' }, tone: { $: 'data.noticeTone' } },
      {
        type: 'actions',
        items: [
          { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
          { label: zh ? '立即签到' : 'Check in', action: 'checkin', icon: 'check' },
          { label: zh ? '登录' : 'Login', action: 'openLogin', icon: 'account' },
          { label: zh ? '模型' : 'Models', action: 'openModels', icon: 'model' },
        ],
      },
      {
        type: 'table',
        columns: zh
          ? ['平台', '通道', '账号', '模型', '状态']
          : ['Platform', 'Channel', 'Accounts', 'Models', 'Status'],
        rows: { $: 'data.platformRows' },
      },
      { type: 'text', text: zh ? '账号' : 'Accounts' },
      { type: 'list', items: { $: 'data.accountRows' } },


    ],
  }
}

// ───────────────────────────── 登录面板 ─────────────────────────────

                                 
                             
                    
                                              
                                
 

export function buildLoginPanelData(
  runtime                ,
  login                                                                                                                ,
  locale         ,
)                 {
  const zh = !isEnglish(locale)
  if (login === null) {
    return {
      agentOptions: agentOptions(runtime),
      statusText: zh ? '选择平台后开始登录。设备码平台会显示用户码；外链平台会给出登录链接。' : 'Pick a platform to sign in.',
      statusTone: 'info',
      facts: [],
    }
  }
  const agent = findAgent(runtime, login.agentId)
  const name = agent?.name ?? login.agentId
  const facts                          = [[zh ? '平台' : 'Platform', name]]
  if (login.userCode) facts.push([zh ? '用户码' : 'User code', login.userCode])
  if (login.url) facts.push([zh ? '登录页' : 'Login page', login.url])
  const statusTone = login.status === 'ready' ? 'good' : login.status === 'pending' ? 'info' : login.status === 'failed' || login.status === 'expired' || login.status === 'denied' ? 'bad' : 'warn'
  return {
    agentOptions: agentOptions(runtime),
    statusText: login.message ?? (login.status === 'pending' ? (zh ? '等待你在浏览器里完成登录…' : 'Waiting for you to finish in the browser…') : login.status),
    statusTone,
    facts,
  }
}

export function buildLoginPanelView(locale                    , agents               )          {
  const zh = !isEnglish(locale)
  return {
    v: 2,
    type: 'stack',
    title: zh ? '登录' : 'Login',
    children: [
      {
        type: 'form',
        submit: 'start',
        submitLabel: zh ? '开始登录' : 'Start sign-in',
        children: [
          { type: 'select', label: zh ? '平台' : 'Platform', bind: 'data.form.agent', options: agents, required: true },
          { type: 'textField', label: zh ? '账号标签' : 'Account label', bind: 'data.form.label', placeholder: zh ? '可不填' : 'Optional' },
        ],
      },
      { type: 'callout', text: { $: 'data.statusText' }, tone: { $: 'data.statusTone' } },
      { type: 'keyValue', items: { $: 'data.facts' } },
      {
        type: 'actions',
        items: [
          { label: zh ? '打开登录页' : 'Open page', action: 'open', icon: 'external' },
          { label: zh ? '刷新状态' : 'Refresh', action: 'poll', icon: 'refresh' },
          { label: zh ? '取消' : 'Cancel', action: 'cancel', icon: 'remove' },
        ],
      },
    ],
  }
}

// ───────────────────────────── 模型面板 ─────────────────────────────

                                  
                             
                  
              
                       
 

function modelRowsOf(
  models                                                                          ,
  selected             ,
  locale         ,
)        {
  const zh = !isEnglish(locale)
  return models.slice(0, 40).map((model) => {
    const picked = selected.has(model.id)
    const price =
      model.free === true || model.multiplier === 0
        ? zh
          ? '免费'
          : 'Free'
        : model.multiplier !== undefined
          ? `×${model.multiplier}`
          : zh
            ? '未知倍率'
            : 'Unknown'
    return {
      title: model.name || model.id,
      subtitle: `${model.id} · ${price}`,
      trailing: picked ? (zh ? '已选' : 'Selected') : zh ? '未选' : 'Not selected',
      tone: picked ? 'good' : undefined,
      icon: picked ? 'check' : 'add',
      action: { id: 'toggle', args: { modelId: model.id } },
    }
  })
}

export function buildModelsPanelData(
  runtime                ,
  agentId        ,
  models                                                                                 ,
  selected                 ,
  locale         ,
)                  {
  const zh = !isEnglish(locale)
  const agent = findAgent(runtime, agentId)
  const policy = runtime.agentConfig(agentId).models
  const picked = new Set(selected ?? (textOf(policy.mode) === 'selected' ? parseSelectedModels(textOf(policy.selected)) : []))
  const rows = models === null ? [] : modelRowsOf(models, picked, locale)
  return {
    agentOptions: agentOptions(runtime),
    modelRows: rows,
    hint:
      models === null
        ? zh
          ? `点「拉取模型」加载 ${agent?.name ?? agentId} 的模型目录。`
          : `Tap “Load models” to read ${agent?.name ?? agentId}.`
        : zh
          ? `共 ${models.length} 个模型，已选 ${picked.size} 个；点一行切换，点「保存勾选」生效。`
          : `${models.length} models, ${picked.size} selected; tap a row to toggle, then Save.`,
    selectedCount: picked.size,
  }
}

export function buildModelsPanelView(locale                    , agents               )          {
  const zh = !isEnglish(locale)
  return {
    v: 2,
    type: 'stack',
    title: zh ? '模型' : 'Models',
    children: [
      {
        type: 'select',
        label: zh ? '平台' : 'Platform',
        bind: 'data.form.agent',
        options: agents,
        onChange: 'pickAgent',
      },
      {
        type: 'actions',
        items: [
          { label: zh ? '拉取模型' : 'Load models', action: 'load', icon: 'refresh' },
          { label: zh ? '保存勾选' : 'Save selection', action: 'save', icon: 'save' },
        ],
      },
      { type: 'text', text: { $: 'data.hint' }, tone: 'muted' },
      { type: 'list', items: { $: 'data.modelRows' } },
    ],
  }
}

// ───────────────────────────── 安装 ─────────────────────────────

function effect(error         , fallback        )                    {
  const message = error instanceof Error ? error.message : String(error)
  return { toast: message.length > 40 ? fallback : message }
}

export function installDshGoPanel(
  ctx                  ,
  runtime                ,
  options                    = {},
)          {
  if (typeof ctx.inject !== 'function') return false
  let installed = false
  ctx.inject(['dshGo'], (child) => {
    const service = child.dshGo
    if (service === undefined || typeof service.panel !== 'function') return
    const logger = options.logger

    // 每个面板一个 emit 入口，供动作执行后刷新数据。
    const emits = new Map                    ()
    const register = (id        , definition                                           )       => {
      try {
        service.panel(id, definition)
        installed = true
      } catch (error) {
        logger?.warn?.(`dsh-go 面板 ${id} 注册失败`, error instanceof Error ? error.message : String(error))
      }
    }

    // ── 总览 ──
    register(DSH_GO_PANEL_ID, {
      view: (_scope, caps) => buildFreeTokenPanelView(caps?.locale),
      data: (_scope, emit, caps) => {
        const push = ()       => {
          try {
            emit(buildFreeTokenPanelData(runtime, caps?.locale))
          } catch (error) {
            logger?.warn?.('dsh-go 总览面板数据失败', error instanceof Error ? error.message : String(error))
            emit(null)
          }
        }
        emits.set(DSH_GO_PANEL_ID, push)
        push()
        const timer = setInterval(push, 30_000)
        ;(timer                                     ).unref?.()
        return () => {
          clearInterval(timer)
          if (emits.get(DSH_GO_PANEL_ID) === push) emits.delete(DSH_GO_PANEL_ID)
        }
      },
      actions: {
        refresh: () => {
          emits.get(DSH_GO_PANEL_ID)?.()
          return { toast: '已刷新' }
        },
        checkin: () => ({
          pending: { label: '正在签到', timeoutMs: 60_000 },
          result: async () => {
            try {
              const rows = await runtime.runCheckIn({})
              emits.get(DSH_GO_PANEL_ID)?.()
              const eligible = rows.filter((row) => row.supported)
              if (eligible.length === 0) {
                return { toast: rows[0]?.message ?? '没有可签到的账号' }
              }
              const done = eligible.filter((row) => row.recorded)
              const credits = done.reduce((total, row) => total + row.credits, 0)
              const problem = eligible.find((row) => !row.recorded)
              return { toast: `今日已签到 ${done.length}/${eligible.length}${credits > 0 ? `，本次 +${credits} 积分` : ''}${problem ? `：${problem.message}` : ''}` }
            } catch (error) {
              return effect(error, '签到失败，稍后重试')
            }
          },
        }),
        openLogin: () => ({ open: `panel:${DSH_GO_LOGIN_PANEL_ID}` }),
        openModels: () => ({ open: `panel:${DSH_GO_MODELS_PANEL_ID}` }),
      },
    })

    // ── 登录 ──
    let login   
                     
                     
                       
                  
                    
                      
             = null
    let loginTimer                                        = null
    const stopLoginTimer = ()       => {
      if (loginTimer !== null) clearInterval(loginTimer)
      loginTimer = null
    }
    const pollLogin = async ()                => {
      if (login === null || login.status !== 'pending') return
      try {
        const result = (await runtime.loginPoll(login.loginId))                                         
        if (login === null) return
        login = { ...login, status: result.status ?? 'pending', message: result.message }
        if (login.status !== 'pending') {
          stopLoginTimer()
          emits.get(DSH_GO_LOGIN_PANEL_ID)?.()
        }
      } catch (error) {
        if (login !== null) login = { ...login, status: 'failed', message: error instanceof Error ? error.message : String(error) }
        stopLoginTimer()
        emits.get(DSH_GO_LOGIN_PANEL_ID)?.()
      }
    }
    register(DSH_GO_LOGIN_PANEL_ID, {
      view: (_scope, caps) => buildLoginPanelView(caps?.locale, agentOptions(runtime)),
      data: (_scope, emit, caps) => {
        const push = ()       => {
          try {
            emit(buildLoginPanelData(runtime, login, caps?.locale))
          } catch (error) {
            logger?.warn?.('dsh-go 登录面板数据失败', error instanceof Error ? error.message : String(error))
            emit(null)
          }
        }
        emits.set(DSH_GO_LOGIN_PANEL_ID, push)
        push()
        stopLoginTimer()
        loginTimer = setInterval(() => {
          void pollLogin()
        }, 3000)
        ;(loginTimer                                     ).unref?.()
        return () => {
          stopLoginTimer()
          if (emits.get(DSH_GO_LOGIN_PANEL_ID) === push) emits.delete(DSH_GO_LOGIN_PANEL_ID)
        }
      },
      actions: {
        start: (_scope, event) => {
          const values = ((event.value ?? {})                                        ).values ?? {}
          const agentId = String(values['data.form.agent'] ?? '')
          const label = String(values['data.form.label'] ?? '')
          if (agentId === '') return { toast: '先选平台' }
          return {
            pending: { label: '正在发起登录', timeoutMs: 60_000 },
            result: async () => {
              try {
                const result = (await runtime.loginStart(agentId, label))     
                                  
                                   
                                          
                                  
                                       
                 
                if (typeof result.loginId !== 'string') throw new Error('宿主没有返回登录会话')
                login = {
                  agentId,
                  loginId: result.loginId,
                  userCode: result.userCode,
                  url: result.verificationUrl ?? result.authUrl,
                  status: 'pending',
                  message: '等待你在浏览器里完成登录…',
                }
                emits.get(DSH_GO_LOGIN_PANEL_ID)?.()
                return { toast: '已生成登录码' }
              } catch (error) {
                return effect(error, '发起登录失败')
              }
            },
          }
        },
        open: () => {
          if (login?.url === undefined) return { toast: '还没有登录链接' }
          return { link: login.url }
        },
        poll: () => ({
          pending: { label: '正在查询', timeoutMs: 60_000 },
          result: async () => {
            await pollLogin()
            return { toast: login?.message ?? '已刷新' }
          },
        }),
        cancel: () => {
          if (login !== null) runtime.loginCancel(login.loginId)
          login = null
          stopLoginTimer()
          emits.get(DSH_GO_LOGIN_PANEL_ID)?.()
          return { refresh: true, toast: '已取消' }
        },
      },
    })

    // ── 模型 ──
    let pickedAgent = ''
    let selectedModels                  = null
    const modelsCache = new Map                                                                                  ()
    register(DSH_GO_MODELS_PANEL_ID, {
      view: (_scope, caps) => buildModelsPanelView(caps?.locale, agentOptions(runtime)),
      data: (_scope, emit, caps) => {
        const push = ()       => {
          try {
            const agentId = pickedAgent !== '' ? pickedAgent : agentOptions(runtime)[0]?.value ?? ''
            emit(buildModelsPanelData(runtime, agentId, modelsCache.get(agentId) ?? null, selectedModels, caps?.locale))
          } catch (error) {
            logger?.warn?.('dsh-go 模型面板数据失败', error instanceof Error ? error.message : String(error))
            emit(null)
          }
        }
        emits.set(DSH_GO_MODELS_PANEL_ID, push)
        push()
        return () => {
          if (emits.get(DSH_GO_MODELS_PANEL_ID) === push) emits.delete(DSH_GO_MODELS_PANEL_ID)
        }
      },
      actions: {
        pickAgent: (_scope, event) => {
          const value = (event.value ?? {})                       
          pickedAgent = typeof value.value === 'string' ? value.value : ''
          selectedModels = null
          emits.get(DSH_GO_MODELS_PANEL_ID)?.()
          return undefined
        },
        load: () => {
          const agentId = pickedAgent
          if (agentId === '') return { toast: '先选平台' }
          return {
            pending: { label: '正在拉取模型', timeoutMs: 60_000 },
            result: async () => {
              try {
                const models = (await runtime.modelsOf(agentId, true))           
                            
                              
                                     
                                
                  
                modelsCache.set(agentId, models)
                const policy = runtime.agentConfig(agentId).models
                selectedModels = textOf(policy.mode) === 'selected' ? parseSelectedModels(textOf(policy.selected)) : []
                emits.get(DSH_GO_MODELS_PANEL_ID)?.()
                return { toast: `已拉取 ${models.length} 个模型` }
              } catch (error) {
                return effect(error, '拉取失败')
              }
            },
          }
        },
        toggle: (_scope, event) => {
          const value = (event.value ?? {})                         
          const modelId = typeof value.modelId === 'string' ? value.modelId : ''
          if (modelId === '') return undefined
          const current = new Set(selectedModels ?? [])
          if (current.has(modelId)) current.delete(modelId)
          else current.add(modelId)
          selectedModels = [...current]
          emits.get(DSH_GO_MODELS_PANEL_ID)?.()
          return undefined
        },
        save: () => {
          const agentId = pickedAgent
          if (agentId === '') return { toast: '先选平台' }
          if (options.writeModelPolicy === undefined) return { toast: '当前主机不支持保存模型勾选' }
          const selected = selectedModels ?? []
          return {
            pending: { label: '正在保存', timeoutMs: 60_000 },
            result: async () => {
              let timer                                           
              try {
                const write = options.writeModelPolicy
                if (write === undefined) throw new Error('当前主机不支持保存模型勾选')
                const timeout = new Promise((_, reject) => {
                  timer = setTimeout(() => reject(new Error('保存超时，请重试')), 20_000)
                  ;(timer                                     ).unref?.()
                })
                await Promise.race([write(agentId, 'selected', selected), timeout])
                emits.get(DSH_GO_MODELS_PANEL_ID)?.()
                return { toast: `已保存 ${selected.length} 个模型` }
              } catch (error) {
                return effect(error, '保存失败')
              } finally {
                if (timer !== undefined) clearTimeout(timer)
              }
            },
          }
        },
      },
    })

  })
  return installed
}


//# sourceURL=src/dsh-go/panel.ts