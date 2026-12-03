# 使用文档

打开方式：**设置 → 插件 → Free Token**（重启 DSH 之后才会出现）。

页面分四块：**顶部状态条 → 全局配置 → Agent 标签页 → 流水与日志**。

---

## 1. 添加 OpenCode 账号

> **先说结论：想用免费模型，一个字段都不用填。**
>
> OpenCode 的免费模型**不要 API key、也不要登录** —— 但要**按客户端形状发请求**。
> 插件在「账号没填 key」时会自动补齐这份形状（会话头 + `read` 工具 + 强制流式），
> 所以你要做的只是：**标签填一个，凭证全留空，点添加**。

### 方式一：什么都不填（免费模型，推荐）

1. OpenCode 标签页 → 「新增账号」→ **只填标签**（例如「免费」）；
2. token / cookie / 额外请求头**全部留空** → 点「添加」；
3. 点这一行的「测活」，应当返回
   「上游接受匿名免费层请求（用 xxx 探的，session=ses_…）」；
4. 回对话框，模型选择器里选 `OpenCode · xxx (免费)` 就能聊。

这就是「匿名免费层」。原理与实测报文见
[`OPENCODE-API.md`](OPENCODE-API.md) §1.5–1.6（过门的三件事：
`stream:true` + 一个叫 `read` 的工具 + 规范的 `x-opencode-session`）。

> ⚠️ **只对免费模型有效。** 付费模型在匿名通道上会直接
> `401 Missing API key` —— 要用付费模型就得走下面两种方式。
>
> ⚠️ 上游可能再改门禁。被拒时错误信息会把那三件事列出来，不会让你瞎试；
> 真变了就换方式二/三。

### 方式二：登录 OpenCode 账号（要付费模型、或免费层被改了）

1. 账号卡片 → 点 **「登录 OpenCode 账号（设备码）」**；
2. 页面显示设备码（形如 `SNDF-LJTG`）与链接；
3. 点「打开授权页」，**在你自己的浏览器里**输码、授权；
   - 授权页显示「**opencode-cli** 申请访问你的 OpenCode 账号」——
     那是官方 CLI 用的同一个 OAuth 客户端；
4. 插件每 5 秒查一次，授权完成后**自动把账号加进来**（标签 = 你登录的邮箱）；
5. 完成。**全程没有创建过任何 API key。**

登录态会自动续期（access token 快过期时用 refresh token 换新的，并加密落盘）。

### 方式三：Console API key

1. 到 [opencode.ai/console](https://opencode.ai/console) → **Keys** → 新建 API Key。
   - 想查**额度**（预算/已用）就建 **Service Account** 并选 **All** 权限；
   - 只用来对话 / 拉模型，**Inference only** 就够。
2. 回到插件页 → 「新增账号」→ 填标签 + 粘贴 `oc_sk_…` → 点「添加」。

### 方式四：走中转 / 反代

1. 把 **「对话 base url」** 改成你中转的地址（还有 **「业务 API base url」**）；
2. 凭证按中转要求填（不要求就留空）；
3. 点「测活」确认。

> **免 key 的模型目录**：`/inference/v1/models` 不带凭证就能读，
> 所以模型选择器里的分组与倍率**一个账号都不加也能显示**，只是发不出请求。

> 同一个 Agent 下可以加 **N 个账号**，凭证各自独立保存。免费层账号（空凭证）
> 与付费 key 账号可以并存，会作为独立账号参与路由。

账号列表每行的开关：

| 开关 | 含义 |
|---|---|
| **对话** | 参与对话请求的路由（关掉 = 保留但不用它发请求） |
| **签到** | 参与每日自动签到（账号级覆盖 Agent 级） |
| **任务** | 参与活动任务（账号级覆盖 Agent 级） |

每行的按钮：

| 按钮 | 作用 |
|---|---|
| **测活** | 真实打一次上游，验证凭证还有效 |
| **重置健康** | 把降权 / 失败计数清零，让它立刻重新参与路由 |
| **恢复** | 解除该账号的**活动任务暂停** |
| **删除** | 删掉账号（连带清掉它的额度与健康缓存） |

**凭证永远不会回到浏览器**：接口返回的账号对象里，token/cookie 都已被脱敏成
`oc_s***cd**.

---

## 2. 看积分 / 额度

三种入口：

1. **定时拉取**：Agent 标签页里打开「定时拉取额度」，默认每 30 分钟一次；
   结果落在「额度」列，并写进 `state.json`。
2. **手动刷新**：点「刷新额度」，立刻拉一次。
3. **问模型**：对话里说「看看我各个号的额度」——模型会调 `multiagent_quota` 工具。

额度的三种状态：

| 显示 | 含义 |
|---|---|
| `12.34 美元` / `500 积分` | 拉到真实数值 |
| `不限` | 上游说这个账号没有限额 |
| `未知` + 一句原因 | **没拉到**。原因是人话，例如「这个 key 没有 All 权限」 |

**不会用 0 冒充未知额度**：`未知` 就写 `未知`，并在下面写清原因。

---

## 3. 配置自动签到

签到与活动任务是**两套完全独立的模块**。

1. Agent 标签页 → 勾选 **「自动签到（基础每日任务）」**；
2. 国内版 WorkBuddy 保持默认值 `every:86400` 即可：插件会在**每次启动后按账号错峰先检查当天签到**，并以**北京时间 09:15**作为固定后备时刻；需要改时间时，可以填写如 `30 8 * * *`（本机时间 08:30）的自定义 cron。其他平台按各自的默认时间执行。
3. 点「保存配置」；
4. 想立刻试一次：「立即签到」按钮（会忽略「今天已签过」）。

行为细节：

- **当天启动检查**：每次启动后按账号错峰检查一次；若上游确认今天已签，写入 UTC+8 业务日幂等标识，后续启动、09:15 计划和补试都不会再次领取。
- **当天补跑**：国内版错过默认时间时，DSH 当天恢复运行后会补跑；启动检查或定时检查未成功时，默认约 30 分钟后再试一次，若上游给出更长的限流等待则按上游等待时间执行；已经过去的业务日不会补签。
- **幂等**：只有上游确认今天已签才记账；自动签到当天已确认后不会再发领取请求。
- **国际版**不使用国内签到接口。其[限时每日活跃奖励](https://www.workbuddy.ai/docs/zh/workbuddy/Subscription#限时每日活跃奖励说明)按官方客户端中的有效对话或任务计算，通常次日自动发放；积分余额仍可正常查询。
- 每个账号错峰执行（启动后 60 秒起，账号间再错开 5 秒），避免同一秒打上游。WorkBuddy 保持默认 `every:86400` 时启用启动检查；改成自定义 cron 后只按自定义计划执行。

---

## 4. 配置活动任务

**WorkBuddy：**国内版已接入成长中心任务的列表、接单和领奖：未接单任务会发送 `task_codes` 数组接单，已完成任务会按 `task_code` 路径领取奖励，并以服务端实际到账积分记账。旅行礼物、补登、连登兑换和盲盒等其它活动仍不在此入口。国际版的每日活跃奖励由官方自动结算。两版积分余额都可以刷新查看。

以下设置只适用于已接入活动任务的平台。

1. Agent 标签页 → 勾选 **「自动活动任务」**（默认**关**）；
2. 填三个参数：
   - **轮询间隔（分钟）**：建议 ≥ 30；
   - **并发上限**：默认 1（串行）。多账号时**不要**贪高，容易触发上游风控；
   - **连续失败暂停阈值**：默认 3。达到后**只暂停这一个账号**并写告警日志。
3. 填上游接口路径（只有上游真的有这些接口时才填）：
   - `签到接口路径`、`额度接口路径`、`任务列表路径`、
   - `领取奖励路径`（用 `{taskId}` 占位）、`任务状态路径`（可空）。
4. 点「保存配置」。

手动动作：

| 按钮 | 作用 |
|---|---|
| **列任务** | 只为看一眼当前可做的任务（不执行） |
| **跑一轮任务** | 立刻按配置跑一轮（并发受 `并发上限` 限制） |
| **刷新** | 重新拉页面数据 |

任务流水（页面下方「任务执行流水」）逐条记录：

```
2026/10/16 09:12:33 [opencode/主号] 每日签到 → 成功 (+5)
2026/10/16 10:00:01 [opencode/主号] 完成每日任务 → 成功 (+10)
2026/10/16 10:00:02 [opencode/副号] 观看视频 → 失败 kind=rate_limit HTTP 429
```

---

## 5. 账号路由策略

顶部的 **「账号路由策略」** 下拉：

| 策略 | 什么时候用 |
|---|---|
| **quota-first（优先额度高）** | 默认。同 Agent 下有的号快没额度了 —— 先把请求压在还有额度的号上 |
| **round-robin（轮询）** | 几个号完全对等、只想把压力摊开 |

三件事**自动**发生（不用你管）：

1. **换号**：请求遇到 401 / 429 / 额度耗尽 → 自动切到同 Agent 下另一个可用账号重试；
2. **降权**：连续失败到阈值 → 该账号被临时降权（默认鉴权失败 10 分钟、
   额度耗尽 30 分钟、限流取 `Retry-After` 与 300 秒的较大者）；
3. **自动恢复**：降权到期后，调度器会周期性做一次轻量探测（默认 10 分钟一轮），
   探活成功就立刻解除降权。

「多账号路由」这一切换过程会写日志：

```
[router] 账号 opencode:主号 失败（auth）expired —— 尝试切换下一个账号
[router] 「opencode」第 2 次尝试成功 account=opencode:副号 用时=412ms
```

**不该换号的情况**（换了也一样错，所以直接返回）：

- `bad_request`（模型名写错、参数不合法）→ 直接报给用户，不浪费其它账号的额度。

---

## 6. 模型与倍率

Agent 标签页 →「模型与倍率」→ 点 **「列出模型」**：

| 模型 | 倍率 | 上下文 | 选择器里显示成 |
|---|---|---|---|
| DeepSeek V4.1 Flash Free | 免费 | 200000 | `OpenCode · DeepSeek V4.1 Flash Free (免费)` |
| MiniMax M3 | ×1 | 200000 | `OpenCode · MiniMax M3 (×1)` |
| Claude Opus 5 | ×20.83 | 200000 | `OpenCode · Claude Opus 5 (×20.83)` |

倍率口径与自定义见 [`MODELS.md`](MODELS.md)。

- 想让模型名不带 `OpenCode · ` 前缀 → 关掉「模型名带 Agent 前缀」；
- 不想让这个 Agent 的模型出现在对话框下拉里 → 关掉「上报模型到 DSH 选择器」；
- 倍率显示 `未知倍率` = 价格源没拉到（不影响使用，只是看不出贵度）。

### 只把我要的模型放进下拉（默认就不是「全部」）

上游有 **85 个模型**，全进下拉的话免费那几个会被淹没。所以这里是**勾选式**的：

1. 「模型与倍率」→ 点 **「列出模型」**（会把全量拉下来，带搜索框）；
2. 上面三个按钮选一种：

   | 按钮 | 效果 |
   |---|---|
   | **只报免费模型**（默认） | 只把免费的那几个放进下拉 —— 免费层就是这么用的 |
   | **只报我勾选的** | 只放你打了勾的；**勾选会自动切到这个模式** |
   | **全部上报** | 85 个全进去（找起来费劲，一般不用） |

3. 勾完点 **「保存」**。「进下拉」那一栏显示的是**当前实际上报的**，保存后才会变。

> 勾选列表里的倍率就是它在选择器里的标记：`(免费)` / `(×2)` / `(未知倍率)`。
> 判据是**价格**，不是名字 —— 名字带 `free` 但取不到价格的模型会显示成「未知倍率」，
> 不会被「只报免费」选中。

**选了免费层不覆盖的模型会怎样**：上游回 401，插件现在会明确告诉你
「这个模型不在匿名免费层里，换一个免费模型或填真 key」——
而不是像以前那样显示成「API 密钥无效」（那会让人以为账号坏了）。

---

## 7. 用模型（对话）

在对话框底部的模型选择器里：

```
OpenCode          ← 分组标题（= Agent 名）
  OpenCode · DeepSeek V4.1 Flash Free (免费)
  OpenCode · MiniMax M3 (×1)
  ...
WorkBuddy
  WorkBuddy · ...
```

选一个就能聊。思维链（`reasoning_content`）会原样透传到 DSH 的「思考过程」里。

用反代平台时，记得在 Agent 的「上游地址 → 对话 base url」填成反代地址。

---

## 8. 用工具（让模型替你操作）

五个工具，模型可以直接调用：

| 工具 | 做什么 |
|---|---|
| `multiagent_accounts` | 列出 / 新增 / 修改 / 删除 / 测活账号 |
| `multiagent_quota` | 查看 / 刷新额度 |
| `multiagent_checkin` | 立即签到 |
| `multiagent_tasks` | 列任务 / 跑一轮 / 看流水 / 解除暂停 |
| `multiagent_routing` | 看路由状态 / 重置健康 / 立刻跑恢复检测 |

例子：「帮我给 OpenCode 加一个账号，标签叫备用，token 是 …」
「把 opencode 里那个连续失败的号重置一下」。

---

## 9. 存储位置

页面最下方「存储位置」会列出四份文件的实际路径。默认在
`<DSH_HOME>/multi-agent-gateway/`，含义见 [README](../README.md#数据落在哪)。

---

## 10. 常见现象速查

| 现象 | 含义 / 处理 |
|---|---|
| 账号行显示「降权中（2 次失败）」 | 该号最近连续失败，正在降权。点「重置健康」可立刻恢复 |
| 额度列一直「未知」 | 看括号里的原因。最常见是 key 没有 `All` 权限 |
| 「立即签到」返回「上游没有这个接口（这不是故障）」 | opencode.ai 官方 Console 确实没有签到。用反代平台时填 `签到接口路径` |
| 任务流水里同一个任务反复失败 | 达到阈值后该账号的自动任务会自动暂停，并写一条告警日志 |
| 模型下拉里分组在，但模型列表空 | 上游模型目录不可达 → 点「列出模型」看真实报错 |
| 保存配置总失败 | 界面会列出「改过哪些路径」。只有声明了 `volatile` 的字段可写 |

## 11. 千问办公（零配置 + 欢迎礼）

有两种登录方式，任选一种：

**方式一：网页登录（推荐，和客户端同一套）**

1. 千问办公 标签页 → 点「登录」；
2. 弹框里会给出 `https://gateway.qwenwork.cn/users/sign-in?...` 授权链接，浏览器里完成登录；
3. 插件每 5 秒问一次 `/api/v1/deviceToken/poll`，成功后自动添加账号。

**方式二：本机登录态导入（不用打开浏览器）**

1. 客户端登录着 → 「新增账号」→ **只填标签**，凭证留空 → 点「添加」；
2. 插件会去读 `%APPDATA%\QwenWorkCN\auth-v2.dat`（Chromium `v10` 封装，
   用 `Local State` 里的 DPAPI 钥匙解），解开后拿 JWT 去换 2 小时的模型 key；
3. 点「测活」应返回「已连接（模型服务 api9.qwenwork.cn，key 有效期至 …）」；
4. 对话直接用，模型目录会优先实时拉 `GET /api/desktop/chat-modes`（6 小时缓存），
   失败才回退下面这张内置表；**13 条内置模型与客户端目录一一对应**（倍率就是目录里的 `price_factor`）：

   | 模型 id | 显示名 | 倍率 | 视觉 |
   |---|---|---|---|
   | `flash` | 标准 | ×0.1 | ✓ |
   | `pro` | 高级 | ×1 | |
   | `qwen4-max` | Qwen4-Max | ×1.6 | ✓ |
   | `qwen3.8-max-preview` | Qwen3.8-Max | ×1.8 | ✓ |
   | `qwen3.8-flash` | Qwen3.8-Flash | ×0.1 | ✓ |
   | `ling-3.1-flash` | Ling-3.1-Flash | ×0.1 | |
   | `deepseek-flash` | DeepSeek-V4.1-Flash | ×0.1 | ✓ |
   | `deepseek-v4-pro` | Deepseek-V4-Pro | ×0.2 | |
   | `glm-5.3` | GLM-5.3 | ×1.2 | |
   | `glm-5.3-flash` | GLM-5.3-Flash | ×0.2 | |
   | `kimi-k3.1-pro` | Kimi-K3.1-Pro | ×2.4 | ✓ |
   | `minimax-m3.1-flash` | MiniMax-M3.1-Flash | ×0.2 | ✓ |
   | `step-5-preview` | Step-5-Preview | ×0.7 | ✓ |

   思考档位可调：`none` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`（真机 7 档全 200，档位越高思维链越长）。

**换机器 / 没装客户端**：手动粘贴 token —— 打开 `auth-v2.dat` 需要解密，所以更简单
的办法是在装了客户端的那台机器上跑；或者把 token（JWT，7 天有效）复制过来填进
「token」框。token 过期后重新在客户端登录一次即可。

### 欢迎礼怎么领

千问办公的活动任务是「首个任务 → 欢迎礼」：

1. **首个任务必须在客户端里做**（服务端按客户端的会话/任务记录判定，
   插件不能替你点，所以任务列表里会显示「完成首个任务」并如实说明）；
2. 做完回到插件 → 活动任务卡片应变成「领取欢迎礼」；
3. 点执行 → 调 `POST https://qwenwork.cn/api/marketing/benefits/claim`，
   成功后按服务端返回的 `claim_status` 记账（`succeeded` 才算领到）。

额度页读的是**真实积分余额**：`GET https://qwenwork.cn/user/v2/quota` → `data.remaining`（单位积分）。
套餐上限（10 万次/月、5GB/月、5 个页面）在「额度详情」里作为附带信息显示。

## 12. 千问办公国际版（QwenWork global）

国际版与国内版可以同时装、同时登录，插件里是两个独立分组：`千问办公` 和
`千问办公国际版`；账号、额度、模型互不混用。

**登录方式（任选一种）**

1. **零配置（推荐）**：本机打开 QwenWork 国际版并登录 → 插件「千问办公国际版」
   标签页 → 「新增账号」→ 只填标签、凭证留空 → 点「添加」。插件会读
   `%APPDATA%\QwenWork\auth-v2.dat`（同样是 Chromium `v10` + DPAPI），拿 JWT 去
   `https://gateway.qwenwork.ai/api/desktop-sessions` 换 2 小时的模型 key。
2. **网页登录**：点「登录」，按弹框里的 `https://gateway.qwenwork.ai/users/sign-in?...`
   完成浏览器授权；插件轮询 `/api/v1/deviceToken/poll` 后自动加账号。
3. **手动 token**：把 `auth-v2.dat` 解出来的 JWT（7 天有效）粘进「token」框。

**模型目录（优先实时拉取，6 小时缓存）**

插件在模型页刷新 / 每 6 小时的目录任务里会请求
`GET https://gateway.qwenwork.ai/api/desktop/chat-modes`，拿到当前账号可见的
全部模型；接口失败、超时或返回空目录时回退到下面这份内置表（2026-11-22 快照，9 个）：



| 模型 id | 显示名 | 倍率 | 视觉 |
|---|---|---|---|
| `qwen3.8-flash` | 标准 | ×0.1 | ✓ |
| `glm-5.3` | 高级 | ×1 | |
| `gpt-6.1-sol` | 旗舰 | ×1 | ✓ |
| `qwen4-max` | Qwen4-Max | ×1.4 | ✓ |
| `qwen3.8-max` | Qwen3.8-Max | ×1.9 | ✓ |
| `deepseek-flash` | DeepSeek-V4.1-Flash | ×0.2 | |
| `glm-5.3-flash` | GLM-5.3-Flash | ×0.2 | ✓ |
| `kimi-k3.1-pro` | Kimi-K3.1-Pro | ×2.6 | ✓ |
| `minimax-m3.1-flash` | MiniMax-M3.1-Flash | ×0.2 | ✓ |

> 官方目录里 `glm-5.3` 出现两次（「高级」和「GLM-5.3」）；客户端对重复 key
> 保留第一条，插件也照做，所以列表里只有一个 `glm-5.3`（显示「高级」）。

**思考档位**：`qwen3.8-flash` / `glm-5.3` / `qwen4-max` / `qwen3.8-max` /
`deepseek-flash` / `glm-5.3-flash` / `kimi-k3.1-pro` 七档全可传；
`gpt-6.1-sol` 只接受 `low` 及以上，`minimax-m3.1-flash` 只接受 `minimal` 及以上，
插件会按模型声明过滤，不会把 `none` 发成 400。

**额度**：`GET https://qwenwork.ai/user/v2/quota` → `data.remaining`（美元余额）。
国际版**没有**欢迎礼 / 活动任务接口，任务页为空是正常的，不是故障。

## 12. OrcaTerm（已隐藏；零配置读本机登录态，只能对话）

> **2026-11-27 已隐藏**：它的工具目录是服务端白名单，DSH 的工具注册不进去，插件侧只能对话，
> 对 Agent 循环没有用处。适配器与单测保留；恢复方法 = 把 `orcaterm` 从 `RETIRED_AGENTS` 拿掉，
> 并加回 `AGENT_ORDER` / `AgentSchema` / `plugin.json` 三处。以下内容作为调研记录保留。

OrcaTerm Global 桌面客户端（Tauri + WebView2）里的「OrcaTerm Agent」走腾讯云
LightAI 智能体网关，模型 id 形如 `TokenHub/kimi-k3`。插件直接复用它，**不需要注册 API key**。

**配置方式：本机登录态（唯一方式）**

1. 装好 OrcaTerm Global 并登录（Google 账号）；
2. 插件里 OrcaTerm 标签页 → 点「登录」→ 提示「读取本机登录态」；
3. 点「刷新登录状态」，插件读 `%APPDATA%\com.orcaterm-desktop-global.app\data.bin`
   （明文 JSON，字段 `oauth_access_token` / `oauth_expires_at` / `userId`）；
4. 点「测活」应返回「登录态可用（已向 LightAI 验证）」。

**模型（9 个，与客户端选择器同表）**

| 模型 id | 显示名 | 思考档位 | 备注 |
|---|---|---|---|
| `TokenHub/hy4` | Hy4 | low / high / max | **上游未加载**，选中会直接报错 |
| `TokenHub/hy3` | Hy3 | low / high / max | 限时免费 |
| `TokenHub/kimi-k3` | Kimi-K3 | low / high / max | 限时免费，默认档位 high |
| `TokenHub/glm-5.3-flash` | GLM-5.3-Flash | low / high / max | 限时免费 |
| `TokenHub/glm-5.3` | GLM-5.3 | low / high / max | 限时免费 |
| `TokenHub/glm-5.2` | GLM-5.2 | low / high / max | 限时免费 |
| `TokenHub/deepseek-v4.1-flash` | DeepSeek-V4.1-Flash | low / high / max | 限时免费 |
| `TokenHub/deepseek-v4-flash` | DeepSeek-V4-Flash | low / high / max | 限时免费 |
| `TokenHub/deepseek-v4-pro` | Deepseek-V4-Pro | low / high / max | 限时免费 |

**能做什么 / 不能做什么（如实）**

- ✅ 流式正文 + 思维链：上游 SSE 的 `reasoningContent` 原样转成思维链，
  正文从模型的 JSON 动作 `{"action":"completion","taskCompletion":"…"}` 里取出。
- ✅ 多轮：同一个 `conversationId` 上游会记历史，插件按「历史指纹」复用会话，
  只发最后一句话；接不上才新建会话并把历史压进一条 prompt。
- ❌ **换成我们自己的工具**：`setting.tools` 里的每一项是**按名字的引用**
  （`{type:"system"|"mcp"|"ui", name, mcpServer?}`），工具 Schema 全在它服务端注册表里
  （客户端常量里能看到的系统工具只有 `cloud_ai_assistant_search`、`hyaide_agent_executor`、
  `internal_fallback`、`internal_call_a2a`、`internal_memory_query`、`internal_memory_save`、
  `internal_load_skill`、`internal_load_skill_file`）。所以：

  | 试法（2026-11-27 线上实测） | 结果 |
  |---|---|
  | OpenAI / Anthropic / 裸 schema / DSH 真实 `pwsh`+`read` 的 schema（× mode 0/1/2 × `orcaterm`/`lighthouse`） | 全部被无视，模型回「没有工具」 |
  | 自造名 `{type:"system",name:"dsh_pwsh"}` | 「当前没有名为 dsh_pwsh 的可用工具」 |
  | 自造名 `{type:"ui",name:"dsh_pwsh"}` + `uiServers` 声明 | 同上，UI 工具也不吃外部定义 |
  | 它注册表里的名字 `{type:"system",name:"hyaide_agent_executor"}` | ✅ 模型真的发 `action:"review"`，调 `orcaterm_list_connections` / `run_sandbox_task` |

- ⚠️ **它自己的工具环是通的，但我们只走通一半**：协议是「模型 → `action:"review"`+`tool` →
  客户端回 `input.type:"review"` + `reviewAction:"approve"` + `historyMessages` → 服务端执行 →
  结果以 `{content:[{type:"text",text}],isError}` 回到流里 → 模型继续」。这条环实测能驱动
  （approve 后确实收到工具结果，模型也据此给出诚实的完成语），但**执行那步要它客户端的登录态**：
  `orcaterm_list_connections` 返回 `[ORCATERM_AUTH_EXPIRED] … VERIFY_USER_FAILED`，
  `run_sandbox_task` 返回 `{"Code":"VERIFY_USER_FAILED","Message":"JWT_INVALID_OR_EXPIRED"}`。
  chat 用得上的同一枚 JWT，到工具链就不认。所以插件侧**仍是纯对话**。
- ❌ 额度 / 签到 / 活动任务：客户端没有这些入口，cgi 的 `hunyuan_ai` 配额与 AI 无关
  （连着打了十几轮仍是 0），所以额度项如实报「未开放」。

**为什么客户端还在检测本机 CLI（跟模型工具不是一回事）**

客户端另有一套「本地 Agent CLI 接入」，跟云端模型的工具目录无关：

- 六个 provider：`claude` / `codebuddy` / `codex` / `opencode` / `kimi` / `cursor`，
  逐个跑 `<cli> --version`（cursor 试 `cursor-agent --version` 和 `agent --version`）判断装没装；
- 装了就把 hook 写进各自的配置：`~/.claude/settings.json`、`~/.codebuddy/settings.json`、
  `~/.codex/hooks.json`、`~/.kimi*/config.toml`、`~/.cursor/hooks.json`、
  `~/.config/opencode/plugins/orcaterm.js`；
- hook 入口是 `~/.orcaterm/agent-hooks/current/orca_agent_hook.js`，事件编码成 **OSC 777**
  写回终端，权限请求走本地 IPC 等你点批准，`claude_statusline.js` 负责状态栏。

也就是说：**工具调用发生在 CLI 进程里**（它自己的模型、自己的 key、自己的工具执行），
OrcaTerm 只是把事件画成面板、替你点批准。本机实测：`claude --version` = 2.1.296，
`~/.claude/settings.json` 里确实装好了 `UserPromptSubmit` / `PermissionRequest` / `Stop` /
`StopFailure` 四个 hook 和 `statusLine`。

> 顺带发现一个**它自己的 bug**：写进配置的路径是乱码
> `C:\Users\<乱码用户名>\.orcaterm\…`（中文用户名被按 UTF-8→GBK 转错），所以这台机器上
> 这些 hook 其实跑不起来，Agent 面板不会收到事件。

**token 有效期**：`oauth_expires_at` 约 2 小时。过期后插件会提示「打开 OrcaTerm 客户端重新登录一次」
——客户端每次启动会自动续期，插件不持有 refresh token（它被加密存在客户端里）。
