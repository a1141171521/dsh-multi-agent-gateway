# 千问办公桌面来源归类：证据与实现

验证日期：2026-12-02（UTC+8）。

## 结论

模型请求缺少 `x-mm-client-request-source` 时，本次对照账单返回 `source: "web"`；增加实际桌面客户端使用的 `x-mm-client-request-source: qwenwork_desktop` 后，同一密钥下的请求返回 `source: "desktop"`。

插件现在为模型出站请求统一发送桌面来源、运行平台、独立计费轮次 ID 和链路 ID。适用路径为 Chat Completions，以及保留的 Responses 出站实现。国内版与国际版共用此构造函数；真实消费归类验证针对国内版完成，国际版完成相同出站形状的回归测试。

## 客户端证据

本次实际安装并运行的客户端为 QwenWorkCN **2.3.4 / 2.3.4-26113001**，Electron 38.8.6。

资源包内 `out/main/main.js` 的 SHA-256：

```text
286a5f4d699a23a581b8ac8f3f6fcb08cc6f47fc097b0b5edfbfcced5ea872b3
```

精确锚点（位置按原始 UTF-8 解码后的 JavaScript 字符串计数）：

| 位置 | 观察 |
| --- | --- |
| 行 2790，偏移 5235917 | `DESKTOP_CLIENT_REQUEST_SOURCE="qwenwork_desktop"`；Windows 设备类型为 `windows`，macOS 为 `macos`，Linux 为 `linux` |
| 行 2790，偏移 5236219 | `buildAuthenticatedUpstreamHeaders` 把来源/轮次快照头写入模型请求，并设置模型鉴权与所用引擎的 User-Agent |
| 行 6056，偏移 13094985 | 主会话的 `TRACKING_MM_CLIENT_REQUEST_SOURCE` 引用同一桌面来源常量 |
| 行 6060 | 主会话传输头包含 `x-mm-client-request-id`、`x-mm-client-trace-id`、`x-mm-client-request-source`、`x-mm-device-type` |
| 行 912，偏移 1051937 | 桌面密钥签发请求可带 `session_id`，响应关联单独校验；密钥签发与模型请求来源是两个层次 |

原适配器只在密钥签发/目录等业务请求上发送 `X-QwenWork-*` 版本头，模型请求只发送鉴权、JSON 类型和 SSE 接收头。已有桌面密钥并不足以使缺失来源的模型请求显示为桌面消费。

使用 REA 6.4.0 进行了静态检查。完整 ASAR 超过工具的头部解码预算，精确复制的完整主模块触及分析 worker 堆限制，因此完整模块图只作为部分证据保留。随后将来源构造与签发关联函数提取为带原始范围、摘要和转换说明的静态片段，REA 完成该片段分析（231 个 AST 节点，0 个解析失败）；片段结果不代表全包运行覆盖。归类结论依据实际服务端账单对照。原始安装资源保持原貌，选择性提取文件和脱敏运行回执保存在独立本地分析目录。

## 服务端单变量对照

所有请求使用同一国内账号、同一个新签发的 MaaS 密钥、同一 `pro` 模型、同一短提示词、相同推理参数和输出上限。每次调用使用独立轮次 ID，从用户已登录的浏览器读取 `GET /user/billings?source=all`，按该 ID 对应账单。

| 额外请求头 | HTTP | 账单 source | 消耗积分 |
| --- | --- | --- | --- |
| 独立 `x-mm-client-request-id` | 200 | `web` | 0.0042 |
| 上一组 + `x-mm-client-request-source: qwenwork_desktop` | 200 | `desktop` | 0.0073 |
| 上一组 + `x-mm-device-type: windows` | 200 | `desktop` | 0.0042 |

积分数不同来自模型实际返回的 token 数，本实验验证的是消费来源分类。模型成功返回与账单落盘之间存在异步结算延迟；应等对应轮次入账后判断来源。

## 实现

`QwenWorkAdapter.modelRequestHeaders` 为两种出站协议统一构造：

```text
Authorization: Bearer <minted access token>
Content-Type: application/json
Accept: text/event-stream
x-mm-client-request-source: qwenwork_desktop
x-mm-device-type: windows | macos | linux | unknown
x-mm-client-request-id: <每次调用新 UUID v4>
x-mm-client-trace-id: <每次调用新 32 位十六进制字符串>
```

计费轮次 ID 与缓存密钥的生命周期分开：同一 2 小时密钥被复用时，每次模型调用仍获得独立轮次。轮次不再落入缺少调用方 ID 时的合成日级分组。

这里按网关收到的一次模型请求建立一个轮次；下游代理的多个工具步骤仍是多个模型请求，不承诺映射成桌面 UI 中一项完整业务任务。服务端没有返回标题时，账单详情可显示“桌面端任务”。

本次验证中，增加来源头已经足以改变归类，未据此扩展修改密钥签发、会话生命周期或 User-Agent，也未向请求体加入推测字段。

## 修改后的实际适配器验证

直接运行构建后的适配器，使用本机登录态，完成以下真实请求，并逐条对应服务端账单：

| 调用 | 结果 | 账单 source | 消耗积分 |
| --- | --- | --- | --- |
| SSE 普通回复 | `DESKTOP_OK`，正文分片、finish、usage 完整 | `desktop` | 0.0038 |
| 强制工具调用 | `echo`，参数 `{"word":"DESKTOP_TOOL_OK"}`，finish 为 `tool_calls` | `desktop` | 0.0238 |
| 回传工具结果 | `DESKTOP_TOOL_OK`，正文分片、finish、usage 完整 | `desktop` | 0.0080 |

三项账单均已结算，按轮次 ID 精确匹配，未仅凭模型 HTTP 200 判定归类成功。

回归检查：

- 千问国内/国际适配器：23/23（含新增 4 项出站归类回归）。
- 完整宿主测试：776/776。
- 客户端契约：90/90。
- 冒烟、构建检查、脱敏扫描、Git 差异格式检查通过。
- Responses 当前未有公开目录路由，本次只验证保留实现的出站形状与流事件解析；真实模型/账单验证使用 Chat Completions。

## 生效与历史记录

本机安装的插件目录链接到当前仓库，构建产物已同步。已运行的 DSH 进程持有旧模块时，完全退出并重新启动 DSH 后加载新版。

变更影响之后的新请求；已有 `web` 历史记录保留服务端原分类。积分页可刷新查看新入账的“桌面版”记录。
