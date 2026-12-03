# 千问两区与小浣熊：目录、续期和测活修复

日期：2026-12-03（Asia/Shanghai）  
基线：`0953af0`；工作区版本 `0.3.19`。

## 修复内容

| 问题 | 修复后行为 | 回归 |
| --- | --- | --- |
| 千问保存 refreshToken 却没有续期流程 | 请求前检查到期时间，提前五分钟轮换；期限未知时，业务 API 真正返回 401 后至多刷新并重发一次；UI 按实际支持的凭证协议展示能力 | 两区网关选择、轮换落盘与重启回读、并发单飞、失败冷却、协议能力声明 |
| 千问模型 key 收到 401 后继续使用 | 失效当前被拒的 key，合并同账号签发，至多重发一次模型请求；第二次 401 同样失效 key；明确风控不触发重签 | 首次 401 恢复、持续 401 上限、冷启动并发、取消后不重发、手工换凭证后不复用旧 key |
| 小浣熊 HTTP 200 业务失败仍测活成功 | 同时检查 HTTP、业务码及 available_points；余额 0 是有效数据；错误体和空结构保持失败或待确认 | code 200003/200001、空 data、无 code、正常零余额 |
| 小浣熊额度查询丢失业务错误原因 | HTTP 200 的非零业务码保留上游错误说明；剩余额度保持未知 | HTTP 200 鉴权业务错误 |
| 强制拉取模型被内层缓存挡住 | 共享接口传递 force；千问两区和小浣熊跳过内层目录缓存；普通读取继续使用缓存 | 三平台首读、缓存读取、强制刷新增加 HTTP 请求并取得新目录 |
| 千问显式业务失败目录被当成 live | 解析 code/success/error，明确失败返回 fallback；空/全禁用目录继续沿用降级规则 | 非空目录同时带失败业务码 |
| 凭证探针清掉模型侧限制 | 结果明确标记 credentials/chat 范围；凭证探针只清鉴权问题；额度、限流、风控结论保留；手动与定时恢复采用同一判据 | 三平台三类健康保护、auth 恢复、手动恢复、chat 范围允许恢复 |
| 刷新意图回写误清鉴权失败 | 意图/失败标记保持健康；实际得到新访问凭证时再解除鉴权失败，兼容 WorkBuddy 先改内存再回写的顺序 | 千问刷新中检查 + 既有 WorkBuddy 回写回归 |

千问两区共用 `QwenWorkAdapter`，域名、客户端版本和 OAuth 参数仍由各自 profile 指定。登录 token 与短期 MaaS key 分开管理，两个缓存均依据实际凭证隔离。

## 登录刷新协议依据

### 设备令牌

客户端历史日志记录了国内版请求：

```http
POST https://gateway.qwenwork.cn/api/v1/deviceToken/refresh
Content-Type: application/json
User-Agent: qoderwork/<client-version>

{"refresh_token":"<REDACTED>"}
```

它没有 Authorization 或 PKCE。出厂代码在原 OAuth client/redirect 同时存在时追加 client_id/redirect_uri；插件设备流登录会保留这两个字段。

响应按出厂代码读取 device_token/token、refresh_token、expires_at/expires_in。响应缺少完整轮换数据时保留刷新意图并要求重新登录，避免重复消费可能已被服务端轮换的旧 refresh token。

国内客户端证据来自历史日志与发行包静态分析；REA Evidence：`ev_b0262f769dd6689e65bff798e60809030e7e58ec5159f0ded8bde609a0784c45`。

国际版使用其自身 gateway profile 的相同设备流路径，已做合成回归；本轮没有国际版真实刷新响应，仍需实际登录会话验证上游兼容性。

### 国内原生 OAuth

仅在明确标记 native-oauth-iam-business 且原 client ID 匹配时，按国内发行包的静态实现发送表单：

```http
POST https://qwenwork.cn/auth/oauth/token
Content-Type: application/x-www-form-urlencoded

grant_type=refresh_token&client_id=qwenwork-desktop-app&refresh_token=<REDACTED>
```

该分支有出厂代码与合成测试证据，本轮没有真实响应。未知协议、缺少原 client ID 的原生会话及需要身份参数的旧 schemaVersion 2 会话保持 autoRefresh=false，不猜测身份参数或刷新端点。

## 轮换与并发保护

- 同账号、同凭证共用一次续期；不同凭证分开处理。
- 发送前将刷新意图写入插件加密账号文件。成功后落盘访问 token、轮换 refresh token 和到期时间。
- 网络结果不确定、响应轮换字段不完整时，重启仍保留意图，要求重新登录；不会重放旧 refresh token。
- 明确鉴权失效保留重新登录标记；明确 5xx 等失败保留旧凭证并遵守五秒冷却。
- 网络往返期间用户手工换凭证时，迟到响应作废。
- 不覆盖官方客户端登录文件；只更新插件自己的账号库。
- 目录请求不借机清除对话健康结论；凭证验证消息明确说明没有测试模型权限。

## 校验

本轮新增 `test/platform-auth-regressions.test.mjs`，使用合成账号、内存 HTTP/SSE 与独立临时数据目录，无真实上游调用。

```powershell
node scripts/build.mjs
npm test
npm run scan
node scripts/build.mjs --check
```

- 宿主：908/908（较修复前新增 60 项）。
- 客户端：90/90。
- 冒烟：通过。
- 首轮针对性测试捕获 WorkBuddy 内存回写顺序兼容问题，已修正并由全量回归验证。
- 构建与 `--check`：通过；源码与生成产物逐文件比对一致（忽略 LF/CRLF）。
- 脱敏扫描：通过，未发现真机标识、凭证或余额。
- 新增/修改代码行语言检查：0 项命中；新增文件均为 UTF-8 无 BOM。
- 标准 `git diff --check` 仍提示 Node 类型擦除在生成 JS 中保留的占位空格；源码与文档无此问题，保留生成器原样以确保产物同步。忽略该生成空白规则后的补丁检查通过。

## 仍需真实上游证据的事项

- 国际版真实 token 轮换响应与自然过期表现。
- 小浣熊企业组织头的真实规则与组织码来源；本轮不根据个人号结果推断企业号。
- 当前静态模型快照是否有模型撤回；本轮没有逐模型消耗真实账号额度。
- 小浣熊上游是否实际会返回 HTTP 200 + 鉴权业务错误；本轮已修复该处理分支，真实触发频率未测。

本次保留已有 OrcaTerm 隐藏改动，没有创建 Git 提交或执行推送。宿主加载的是 lib，完整重启 DSH 后才运行新实现。
