# WPS 灵犀兼容性与证据边界

2026-12-16，Free Token 0.3.19 工作区。**灵犀原生推理已接入：文本对话在本机实测跑通，模型目录 14 条读到倍率与上下文长度。** 工具调用与图像输入仍是明确的「不支持」，不做静默丢弃。

| 验证对象 | 已确认（实测） | 仍未确认 |
| --- | --- | --- |
| 会话建立 | `POST /api/aioffice/v1/cowork/sessions` body `{"session_type":"cowork_mobile_assistant"}` → `{data:{session_id}}`，HTTP 200。 | 其它 `session_type` 的第三方可用性（见下）。 |
| 推理通道 | `wss://lingxi.wps.cn/api/aioffice/v1/cowork/sessions/{sid}/dispatch/completions/ws` 握手 101；纯 Node 进程（`node:tls` + 手写 RFC 6455 帧）可独立建链，**不需要 Electron、不需要 `ws` 依赖**。 | 上游是否会按 IP / 频率额外限流。 |
| 鉴权 | 只需请求头：`Cookie`（含 `wps_sid`）、`Origin: https://lingxi.wps.cn`、`x-cc-agent-version: v0`、桌面 UA。CDP `Network.webSocketWillSendHandshakeRequest` 抓到完整头原文。 | `wps_sid` 的有效期与续期路径（客户端无第三方可用的 refresh 端点）。 |
| 请求帧 | `{event:"user.input", session_id, data:{agent_input:{text, expect_model?}, headers:{client_type:"lingxi_claw", open_position:"copilot_chat", client_ingress:"desktop"}}}` | `files` / `file_ids` / `refs` 的形状（图片与引用文档）。 |
| 回帧序列 | `component.start/end(c_status)` → `user.input` → `run.start` → `component.start/end(c_ui_text)` → `run.end`（含 `credit_consumed`、`agent_time`）→ 服务端主动 close。 | 上游是否还有其它事件类型（如工具、引用、思维链）。 |
| 正文字形 | **`component.end` 的 `full_content.text` 一次性给全文**，实测没有 `component.content` 增量帧。 | 长回答下是否会出现分片 `c_ui_text`（本次样本 2–4 秒给完）。 |
| 模型目录 | `GET /api/aioffice/v1/sessions/plans` 返回 2 plan / 14 model，字段形状见下文；`multiplier` 是形如 `"～0.12x"` 的字符串。 | 第三方能否长期以个人智点调用全部 14 个模型。 |
| 工具调用 | 无。插件侧**明确拒绝**带 `tools` 的请求，报 `unsupported`。 | 灵犀是否有可被第三方使用的工具通道。 |
| 图像输入 | 目录里 `deepseek-v4.1-flash` 等声明 `support_multimodal: true`，但 wire 形状未验证；插件侧**明确拒绝**带图请求，报 `unsupported`。 | `link_id` / `file_ids` 到后端 `image_url` 的映射。 |
| 签到 / 领奖 / 额度 | 无。`checkIn` / `tasks` / `quota` 三项能力如实报 `false`。 | 第三方是否有可用的 claim 接口。 |

## 关键发现：只有一种会话类型能 attach

建会话接口对 `cowork_client` / `cowork_web` / `chat` / `plugin` / `cowork_mobile_assistant` 都返回 200 和合法 `session_id`，但**只有 `cowork_mobile_assistant` 的 WS 能建链**：其余四种一律在握手后立刻收到

```
{"event":"error","data":{"result":"InvalidArgument","v7code":400000007,
 "msg":"服务异常，请稍后重试或联系客服（40001）","hint":"参数错误"}}
```

所以适配器**自建** `cowork_mobile_assistant` 会话，不复用桌面端正在用的会话。会话 id 按账号缓存在 `ctx.facts`（跨重启存活），attach 失败时清缓存重建一次。

## DSH 侧当前状态

`src/adapters/lingxi.ts` 是**真实实现**：`implemented = true`，`models` / `chat` 为 `true`，`reasoning` / `quota` / `tasks` / `checkIn` 为 `false`。默认 `enabled` / `visible` / `exposeModels` 与其它已上线平台一致（跟随 `DEFAULT_VISIBLE_AGENTS`）。

### 登录：插件自己开浏览器扫码，不需要粘贴任何东西

账号页的「扫码登录」走 `beginLogin` / `pollLogin` 两段式，和别的平台同一个接口。

```
① beginLogin()
   GET account.wps.cn/p/oauth/url?utype=wechat&keeponline=1&cb=<灵犀回跳>&action=login&from=lingxi
    → { url: "https://open.weixin.qq.com/connect/qrconnect?appid=wxcdceb65c0a4926f5
               &redirect_uri=...account.wps.cn/permit/afterLogin.html?utype=wechat
                             &cb=<灵犀回跳>&from=lingxi&state_key=<服务端签发>
               &scope=snsapi_login&state=" }
② 插件用一次性 profile 拉起 Chrome/Edge（--remote-debugging-port=0），把上面那个地址开在新窗口
③ pollLogin() 反复调 CDP 的 Storage.getCookies 读那个浏览器的 cookie jar
④ 读到 wps_sid → 先用模型目录接口验一次 → 通过才建号
```

这个签发端点**不需要任何已登录状态**，返回的是标准微信开放平台扫码页。

**为什么必须由插件自己开浏览器**：扫码确认后 `code → wps_sid` 的兑换发生在
`afterLogin.html` 的页面 JS 里（该页 78 KB，内含 `/passport/singlesign`）。
纯 Node 侧没有等价的兑换接口 —— 试过 `POST /api/v3/oauth/verify`，它要求
`_ku` + `kso-acct-sdk` 私钥签名的 POP 令牌，返回 `csrfRequire`。

但**只要浏览器开在调试端口上**，`Storage.getCookies` 是**浏览器级**命令，
不受同源限制，整个 jar 都能读回来。这就是它和「让用户自己复制 Cookie」的区别：
同一个凭据，一条是插件拿到，一条是用户手工搬运。

行为约定：

- `beginLogin()` —— 签发地址并**真的把浏览器拉起来**；上游回空 `url` 时明确抛错，
  浏览器起不来（没装 Chrome/Edge、调试端口拿不到）也明确抛错，绝不给一个点不开的链接；
- `pollLogin()` —— 没扫到 `wps_sid` 就 `pending`；扫到了先验模型目录，
  验不过就 `failed` 并交出上游原话；超时或浏览器被关掉就 `failed` / `expired`；
- `cancelLogin()` —— 用户点取消时把浏览器关掉（宿主原先删完会话就不再 poll，
  不在这里收拾就会把进程和临时目录留在机器上）。

**临时 profile 的清理**：`dispose()` 是异步的 —— Windows 上 Chrome 没真正退出前
删不掉那些文件，一发即忘的删除每次都会在 `%TEMP%` 留下约 50 MB。改成「等 exit
事件（最多 3 秒）→ 重试删除 5 次」之后，实测跑完 `dsh-login-*` 目录数为 0。

`canRefreshCredentials()` 为 `false` —— WPS 账号体系没有第三方可用的 refresh 端点。

原先的 `LINGXI_MODEL_ENDPOINT`、`LINGXI_MODEL_ID`、`LINGXI_API_KEY`、`LINGXI_VISION` 已随通用 Chat Completions 原型一起移除，现在仍然不读任何环境变量。

### 两处刻意的「不做假」

1. **没有真流式。** 上游一次性给全文，所以 `splitLingxiText()` 按标点切段依次 yield —— 那是**呈现层的切分**，不是上游的流。首字延迟 = 上游整段生成耗时，这一点写在 `capabilities.notes.chat` 里。
2. **图片与工具拒绝而不是丢弃。** 静默丢图会让用户以为「模型没看懂图」，所以带图/带工具直接回 `unsupported`，并说明原因。

## 从源码复核

在插件仓库根目录运行（本次使用 Node.js 22.22.0）。测试不打网络、不读桌面客户端、不碰真实账号。

```powershell
node --test --test-reporter=spec test/adapters/lingxi.test.mjs
node --test --test-reporter=spec test/client.test.mjs
node scripts/lingxi-task-summary.mjs test/fixtures/lingxi-tasks.json
node scripts/lingxi-task-summary.mjs test/fixtures/lingxi-plans.json
```

第一条覆盖适配器本体，22 项。与登录直接相关的：

1. **倍率解析不臆造免费档** —— `"～0.12x"` → `0.12`，`""` / `"n/a"` / 负数 → `undefined`（不是 `0`）。
2. **切分无损** —— 五种 `chunkSize` 下 `chunks.join('')` 与原文字符级相等。
3. **模型映射不猜数** —— 缺字段留 `undefined`；没有 `key` 的条目返回 `undefined` 而不是造一个 id。
4. **prompt 拼装** —— 系统/助手/工具角色带标签，图片块被计数后剔除。
5. **能力如实** —— `chat`/`models` 为 `true`，`checkIn`/`tasks`/`quota`/`reasoning` 为 `false`。
6. **`beginLogin` 打对端点并真的开窗口** —— 请求以 `account.wps.cn/p/oauth/url?` 开头、带 `utype=wechat`、`cb` 指向灵犀页面（否则微信拒 `redirect_uri`）；签发出的 `authUrl` 必须被原样交给浏览器；`state` 里必须有 `sessionId` 与 `stateKey`。
7. **上游回空 `url` 时明确抛错，且不拉浏览器** —— 不返回假地址，避免界面上出现一个点不开的链接。
8. **扫码成功时 `pollLogin` 读回 cookie** —— 第一次没扫到回 `pending`，jar 里出现 `wps_sid` 后回 `ready`，`credentials.cookie` 带上整串。
9. **建号前先验模型目录** —— 读到 cookie 后必须真打一次 `sessions/plans`；验不过回 `failed` 并交出上游原话，不先建一个坏账号。
10. **拿到凭据 / 失败 / 取消 / 超时都关浏览器** —— 四种收尾都断言 `dispose()` 恰好被调用一次。
11. **通道断了不卡在 `pending`** —— CDP 抛错时回 `failed` 并把错误原文带出去。
12. **cookie 按域过滤** —— 只带 `lingxi.wps.cn` / `wps.cn` / `kdocs.cn`；百度统计和「长得像 wps 的别家域」必须剔掉。
13. **`findChromium` 契约** —— 返回值要么是可执行文件路径，要么是 `undefined`，绝不抛错。
14. **缺凭证在任何网络调用之前就失败**（注入的 `http` 零调用）。
15. **`token` 会派生成 `wps_sid=` cookie**。
16. **401/403 归 auth**，且文案告诉用户「换一条新 Cookie」。
17. **带图请求被拒绝**，消息里带张数。
18. **带 `tools` 被拒绝**，用统一的「工具调用」措辞。
19. **取消归 `aborted`**，不伪装成传输故障。
20. **空 prompt 是 `bad_request`**，不是空回答。

这些测试**不启动任何进程**：`LingxiAdapter` 的构造函数接受一个 `openBrowser` 参数，
测试传假实现进去。第一版没做这个注入，跑测试时真的弹出过 Chrome 窗口 —— 那次改动
就是为了把它钉住。

第二条覆盖界面：灵犀卡只有「扫码登录」，`lx-add` / `lx-cookie-edit` / `lx-label-edit`
**一个都不许出现**；有账号后能真的测活/刷额度；旧环境变量字符串与 `lingxi-pending`
占位态都不再出现。

## 目录解析工具

`lingxi-tasks.json` 使用按历史观察重建的四条记录。预期结果为可领取 2 项、未完成 2 项、签到 `incomplete`，累计领取值为 `null`。该值表示缺少金额，不代表当前余额为零。纯离线统计。

统计工具读取一条 `name: "tasks"` 摘要，或含唯一一条此类摘要的数组。摘要需含成功标志 `httpStatus: 200`、`result: "ok"`、`v7code: 0`，以及 `taskCount` 和 `tasks: [{key, status}]`。可选 `total_claimed_credits` 只表示快照报告的累计值。重复键、数量不符或失败快照会使命令非零退出。

`lingxi-plans.json` 解析模型目录快照，只输出**能力字段**：`key` / `name` / `multiplier` / `inputModalities` / `supportsImage` / `maxContextTokens` / `maxInputTokens` / `maxNewTokens` / `reasoningEfforts`，外加 `imageModels` 汇总。缺失的数值一律输出 `null`，不猜测；负数、非数字、重复 key、数量不符、非法 `reasoningEfforts` 都使命令非零退出。

该夹具是**按已核实字段重建的三条样本，不是完整 14 个模型**。它证明的是解析与校验行为。

## 仍未闭环的部分

要让下面三件事可用，还需要可复现的证据，不能靠推断：

- **图像输入**：`link_id` / `file_ids` 到后端 `image_url` 的映射没有抓到过真实请求。
- **工具往返**：灵犀的 Agent 循环由服务端驱动，第三方能否插入自己的工具没有证据。
- **签到 / 领奖 / 积分到账**：只读端点存在，写入与幂等性未验证。

登录这边只剩两个**环境前提**，不是协议缺口：

- **本机要有 Chrome 或 Edge。** 两者 Windows 默认都在，`findChromium()`
  按 Chrome → Chrome(x86) → Edge(x86) → Edge 的顺序找；一个都没有时
  `beginLogin` 明确报 `chromium_not_found`，不会静默失败。
- **登录流程需要一个能弹窗口的桌面会话。** 插件跑在 DSH 宿主进程里，
  拉起的是本机浏览器；无头/服务化部署下这条路不可用，此时只能用已经
  登录好的凭证。

[灵犀专业版文档](https://lingxi.wps.cn/official/docs) 说明的是在灵犀内使用用户自己的外部模型（方向相反）。WPS 365 的[智能问答](https://open.wps.cn/documents/app-integration-dev/wps365/server/aidocs/search-gpt) 面向文档库，[数字员工聊天组件](https://open.wps.cn/documents/app-integration-dev/guide/open-components/agentspace-chat-websdk) 用于嵌入业务系统。这三份资料都没有把灵犀内置模型描述成对第三方开放的推理接口 —— 当前可用性来自**本机实测**，不是文档承诺，上游改协议就会失效。
