# 灵犀协议对齐：为什么走 app-server，而不是直连网关

> 2026-12-16 实测。本机 app-server `7.3.0` / commit `4844dff6` / 协议 `2026-08-13`。

## 一句话结论

灵犀桌面端的对话**不是 HTTP，也不是 WebSocket**：Electron 主进程 spawn 一个 Go 进程
`lingxi.exe -stdin`，用换行分隔的 JSON-RPC 2.0 驱动它。网关身份由那个进程自己换取。
适配器现在复刻这条链路。

## 走过的一条弯路（记下来别再走）

一开始试的是直连：

```
POST https://ai-gateway.wps.cn/api/v3/chat/completions
Cookie: csrf=...; wps_sid=...; wpsua=...
```

结果 **403 `Forbidden.AuthorizationFailure`**，且把能想到的头都试过仍不通：

| 试过的头 | 结果 |
|---|---|
| `Cookie`（含 wps_sid / csrf / wpsua） | 403 |
| `X-Kso-AccessToken: <wps_sid>` | 403 |
| `Authorization: Bearer <wps_sid>` | 403 |
| `X-Client-Type: lingxi_claw` | 403 |
| 以上全部叠加 | 403 |

**判定：cookie 是真的，缺的是 app-server 代签的那层身份。** 不是凭证过期，
换 cookie 也没用 —— 这是设计如此。

`/api/v3/models`、`/api/v1/models`、`/api/v3/model/list` 全是 404：网关没有对外
的模型目录接口，目录只从 `lingxi.wps.cn/api/aioffice/v1/sessions/plans` 拿。

## 真正的握手（逐字对照客户端 `out/main/index.js`）

```
request  initialize {
           protocol_version: "2026-08-13",
           client_info: { name: "wps-lingxi-desktop", version: "7.3.0" },
           capabilities: { bash_approval:false, skill_management:true,
                           timer_task:true, auth_refresh:true },
           device_id, device_name
         }
notify   initialized                       ← 必须在 login 之前
request  account/login/start { auth_mode: "wps_sid", wps_sid }
                                           → { logged_in: true }
request  session/start { client_type:"lingxi_claw",
                         session_type:"cowork_client", workspace_dir }
                                           → { session_id }
request  session/subscribe { session_id }  → { subscription_id }
request  run/start { session_id, agent_input, model:{provider,model_name} }
                                           → { run_id }
```

`lingxi.exe` 的启动参数：

```
lingxi.exe -stdin \
           -data-dir  "%APPDATA%\WPS 灵犀\app-server-data" \
           -auth-file <临时文件：{"auth_mode":"wps_sid","wps_sid":{"value":""}}> \
           -client-type lingxi_claw
```

## 三条踩出来的硬约束

### 1. 登录之前调任何业务方法都回 `-32600`

不是「方法不存在」，是统一未登录拦截。一开始把它当参数错误排查，浪费了很多时间。
判据：`initialize` 之后不登录直接 `session/start`／`session/list`，拿到的
`code` 是 `-32600`；登录之后同样的调用变成 `-32602`（真正的参数错）。

### 2. `session/start` 只收三个字段

只接受 `client_type` / `session_type` / `workspace_dir`。

下面这些**多传任何一个**都会换来 `InvalidArgument`：

- `env`（哪怕只放 `{device_id, device_name, connectors}`）
- `official_skills_dir` / `user_skills_dir` / `target_skills_dir`
- `session_start_attempt_id`

客户端自己在别处拼这些字段，但独立进程模式下服务端不收。

### 3. `run/start` 必须带 `model` 对象

只给 `session_id` + `agent_input` → `InvalidArgument`。

模型名只认三档（客户端 `b3` 表）：

| 客户端写法 | 归一后 |
|---|---|
| `pro` / `lingxi/pro` / `plan_pro` / `lingxi_v2` | `pro` |
| `max` / `lingxi/max` / `plan_max` / `lingxi_v2_thinking` | `max` |
| `pro-max` | `pro-max` |

其它任何拼法（包括目录里返回的 `deepseek-v4.1-flash` 这种营销名）都会被拒。
所以 `getModelMetaList` 会先把目录折叠成这三档再上报。

## 流式是真的

`session/subscription/event` 通知的 `params` 形如 `{ event, data }`，
`event` 里的点号等于斜杠（`component.content` ≡ `component/content`）。

| 事件 | 关键字段 |
|---|---|
| `component.content` | `data.type`（`c_text` / `c_reasoning`）+ `data.delta` ← **增量** |
| `component.end` | `data.full_content`（`c_text` 给全文，`c_token_usage` 给用量） |
| `run.end` | `data.credit_consumed`（积分） |
| `agent.error` / `run.error` | 失败终态 |

这与旧的 `lingxi.wps.cn` WebSocket 通道本质不同：那条通道只在 `component.end`
给全文，适配器不得不按标点伪造流。现在不需要了。

## 错误分类

按「先 v7code、再 result 名、最后才看文本」的顺序判，别反过来：

| v7code | result | 归类 |
|---|---|---|
| 40337 | `CreditInsufficient` | `quota`（权益不足，去灵犀客户端看智点明细） |
| — | `UserUnauthorized` / `UserIdentityNotVerified` | `auth` |
| — | `SessionNotExisted` / `NotFound` | `not_found` |
| — | `PermissionDenied` / `InvalidArgument` / `SessionIsRunning` | `bad_request` |
| — | `RateLimited` | `rate_limit` |
| — | `RiskControl` / `TriggerAbuse` | `risk_control` |
| ≥ 500000000 | — | `server` |

**`quota` 必须独立于 `auth`。** DSH 会把 `auth` 硬编码成一个文案
（「API 密钥无效」），复用它等于把「智点不够了」这句原话丢掉，用户只会去反复
重登而不会去充值。

## 一个实现细节：进程退出不要广播事件

`onExit` 里最初往事件流塞了一帧 `end`（`error:network:...`）。后果是
`dispose()` 关进程时那一帧会打到**所有**还挂着的消费者，把真正的错误
（比如权益不足）覆盖成「app-server 退出了」。待决请求各自 reject 就够了。

## 已验证 / 未验证

- 已验证：握手 → 登录 → 建会话 → 订阅 → `run/start` 全部走通，错误正确归类为 `quota`
- 已验证：`toLingxiModelTier` 把目录 key 折到三档
- 未验证：真实正文的增量节奏与工具往返 —— 需要账号有智点，当前 `40337`