# 中转故障规则记录

## 2026-12-05 · 千问国际版 DeepSeek：目录能力字段与实测不一致

**症状**：千问办公国际版选中 `DeepSeek-V4.1-Flash` 后，DSH 提示「当前模型不支持图片，请切换支持图片的模型」，图片在发送前就被拦下。

**根因**：国际版 `chat-modes` 目录把 `deepseek-flash` 标成 `is_vl:false`，插件原样透传成 `inputModalities:['text']`；但同账号实测 `image_url` 请求返回 200，`usage.prompt_tokens_details.image_tokens=184`，模型实际支持视觉。目录字段与真实能力不一致，代码只信目录。

**修法**：给真机验证过视觉能力的模型加 `vlVerified` 标记；`parseQwenCatalog` 对这类模型不允许被目录的 `is_vl:false` 降级，静态表同步把国际版 `deepseek-flash` 改为 `vl:true`。未验证的模型仍按目录值，不扩大范围；国内版同模型目录本来就是 `is_vl:true`，不受影响。

**检测**：`node --test test/adapters/qianwen-intl.test.mjs`。用 `is_vl:false` 的目录 fixture 断言 DeepSeek 仍声明 `['text','image']`，同时 `glm-5.3` 保持纯文本；真实账号拉目录后同样得到 `['text','image']`。

## 2026-12-03 · 千问两区与小浣熊：刷新语义与验证范围

**症状**：千问保存 refreshToken 却没有登录态刷新；模型 key 401 后继续复用；拉取模型仍显示旧目录；小浣熊 HTTP 200 业务错误误报凭证可用，凭证测活还会清掉模型风控。

**根因**：登录 token 与 MaaS key 生命周期混合；force 没穿透适配器缓存；仅判断 HTTP 状态；凭证验证和模型验证共享一个成功判据。

**修法**：按发行包和历史日志实现设备令牌刷新，轮换意图先持久化、同账号单飞、过期响应不覆盖手动凭证；401 key 至多重签重发一次；目录 force 传到底层；测活明确 credentials/chat 范围，凭证探针保留额度/限流/风控结论。

**检测**：`node --test test/platform-auth-regressions.test.mjs test/model-catalog.test.mjs test/adapters/buddy-auth.test.mjs`。HTTP 200 错误体和空结构不算成功；强制刷新增加上游请求；重启保留轮换结果；取消不触发重发；WorkBuddy 的真实对话探针仍能恢复健康。

**证据边界**：设备刷新路径有国内客户端日志，原生 OAuth 有发行包静态代码；国际版仅合成验证，没有本轮真实轮换响应。详情见 `docs/QIANWEN-RACCOON-AUTH-FIX.md`。

## 2026-12-02 · WorkBuddy 目录与凭证状态混淆

**症状**：目录显示未知倍率，旧目录被内置表覆盖；测试连接显示可用，访问令牌到期后仍失败。

**根因**：目录漏发登录落盘的 UID；HTTP 200 空目录误作 live；固定首号不换；配置接口不鉴权；保存的 refresh token 没有消费路径。自动续期回写还与手工换凭证共用了健康重置入口。

**证据**：两区伪 token 不带 UID 均得到 HTTP 200/code 0 空目录，加伪 UID 后分别返回 25/31 条模型，真实对话却均为 401。两区真实刷新均 HTTP 200 且轮换落盘回读一致；本机国际账号仍在真实对话收到 403/11140。故目录、令牌、推理可用性各自独立。

**规则**：目录来源必须随空结果一起降级；降级结果不得覆盖 live 缓存；目录按健康账号顺序换号；认证验证需要实际受保护的接口响应；旋转式刷新单账号单飞且持久化；凭证更新只清除它能解决的鉴权结论，不宣称额度或风控已经恢复。

**检测**：`node --test test/model-catalog.test.mjs test/adapters/buddy-auth.test.mjs`。伪 token 与空/零用量壳流保持失败或待确认，非空 live 才写缓存，轮换后重启仍取新凭证，额度/风控/限流健康结论不变。
