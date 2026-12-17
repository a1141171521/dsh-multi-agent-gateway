# 灵犀任务中心 / 签到 / 智点

> 2026-12-16 真机验证通过。端点是**抓客户端渲染层代码**得来的，不是猜的。

## 端点

全部在 `https://lingxi.wps.cn` 下，cookie 鉴权（**不需要** app-server 代签 —— 只有对话才需要）。

| 用途 | 请求 |
|---|---|
| 任务列表 | `GET  /api/public/v1/tasks` |
| 领取任务 | `POST /api/public/v1/tasks/{task_key}/claim` |
| 每日签到 | `POST /api/public/v1/tasks/daily_check_in/claim?date=YYYY-MM-DD` |
| 智点余额 | `GET  /api/public/v1/credits/balance` |

来源：`desktop-renderer-dist/assets/index-*.js` 里的
`const xse="/api/public/v1/tasks"`、`dhe=(e,t)=>vt.post(\`${xse}/${e}/claim\`...)`、
`GMe="/api/public/v1/credits"`。

## 响应外壳

```json
{ "data": { ... }, "result": "ok", "v7code": 0 }
```

**只看 HTTP 200 不够** —— 业务失败也是 200。判据是 `v7code === 0 && result === "ok"`。

失败时 `data` 里会有 `result`（如 `CreditInsufficient`）与 `v7code`（如 `40337`）。

## 任务状态

| 状态 | 含义 |
|---|---|
| `incomplete` | 还不能领。得先真的去用客户端对应功能 |
| `claimable` | 可以领 |
| `claimed` | 已领 |

`incomplete` 的那些（例如「体验一次群聊」`try_group_chat`）**脚本替不了** ——
它要求用户真的去创建或加入一个群聊。所以适配器只上报 `claimable`，
不会把一个点了必然失败的按钮画到界面上。

`daily_check_in` 特殊：它状态是 `incomplete` 时**才是可签**，签完变 `claimed`。

## 签到必须带 date

客户端 `doSignIn` 是这么传的：

```js
e.claimTask(Fwe, { date: Yj(h.value), params: n.value })
```

`Fwe` 就是 `daily_check_in`。**不带 `date` 会被判 `InvalidArgument`** —— 这和
`session/start` 多传字段是同一类坑：客户端做了什么，就得照做。

## 真机结果（2026-12-16）

同一个账号，开始时智点余额 `0`：

```
claim try_expert_mode     -> 200  reward_amount 200  total 200
claim use_lingxi_client   -> 200  reward_amount 800  total 1000
check-in (2026-12-16)     -> 200  reward_amount 100  total 1100
balance                   -> 1100
```

`use_lingxi_client` 那 800 是「安装客户端并发起一次对话」的一次性奖励，
正好是这次接入本身满足的条件。

## 适配器接线

宿主 `core/tasks.ts` 与 `core/scheduler.ts` 本来就有一套完整机制
（幂等去重、失败重试、连续失败暂停、`daily-utc8` 带补跑窗口的调度）。
所以适配器只要把三个方法暴露出来，**不需要自己写调度**：

| 适配器方法 | 作用 |
|---|---|
| `fetchAvailableTasks` | 列出 `claimable` + 今天还没签的 `daily_check_in` |
| `executeTask` | 领一个；`daily_check_in` 自动补 `date` |
| `checkIn` | 单独签到，`coveredToday: true` |
| `getQuota` | `unit: 'credits'`，`remaining = total_balance` |

自带一个 `claimAllTasks()` 是给「立即领取」这种手动动作用的批量入口，
内部按 800ms 间隔串行 —— 客户端自己也是一个一个点，别一口气打十几个。

## 失败分类

| 上游 | 归类 |
|---|---|
| `CreditInsufficient` / `40337` | `quota` |
| `UserUnauthorized` | `auth` |
| `RiskControl` / `TriggerAbuse` | `risk_control` |
| `RateLimited` | `rate_limit` |
| `InvalidArgument` | `bad_request` |
| HTTP 401/403 | `auth` |

**`risk_control` 不能混进 `auth`** —— DSH 会把 `auth` 硬编码成「API 密钥无效」，
用户就会去反复重登，而真正该做的是去完成验证。

## 目前还能拿到什么

除了已经领到的 1100，还剩：

| 任务 | 奖励 | 需要做什么 |
|---|---|---|
| `try_group_chat` | 400 | 真的去创建或加入一个群聊 |

这个是「体验」类任务，接口上没有任何「代做」的入口 —— 它校验的是群聊记录，
不是一次 HTTP 调用。要做就只能真的建一个群。