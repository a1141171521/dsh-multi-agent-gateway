# 中转故障规则记录

## 2026-12-17 · 深色主题下勾选框「选中后变成白方块」：`brand-primary` 是反相 token，前景却写死白色

**症状**：DSH 切到深色主题后，本插件设置页里的复选框勾上就**看不出勾**——整个框变成一个纯白方块，界面上没有任何「已选中」的视觉反馈。用户只能靠再点一次来猜当前状态。浅色主题下完全正常。

**根因**：`--dsw-alias-brand-primary` 在 DSH 里是**反相** token，不是品牌蓝：

| 主题 | `--dsw-alias-brand-primary` | 实际色值 |
|---|---|---|
| 浅色 | `bluish-1000` | `#0f1115`（近黑） |
| 深色 | `bluish-50` | `#f9fafb`（近白） |

`.mag-check:checked` 用 `brand-primary` 当背景（浅色深底、深色白底），而勾本身写死 `border:2px solid #fff`。浅色下是「深底白勾」，正好；深色下变成「白底白勾」，实测对比度 **1.05:1**（WCAG 对图形元素的下限是 3:1），等于看不见。

同一根因还命中 `.mag-btn-primary`（主按钮 `color:#fff` → 深色下白底白字）。用户只报了复选框，因为主按钮在深色下整块糊成白色更不容易被注意到。

**为什么之前没发现**：本地预览（`scripts/preview.mjs`）的 `PALETTE` 把 token 值写成了**猜的近似值**，注释还写着「宿主真实值取不到」——它把 `brand-primary` 猜成品牌蓝 `#1668dc` / `#4c8dff`。于是预览里永远是「蓝底白勾」，两种主题都好看；真机因为 `brand-primary` 是中性反相色才露馅。**预览是唯一能看见样式的地方，它恰好把缺陷盖住了。**

**修法**：前景改用跟着主题一起反相的 `--dsw-alias-label-primary-foreground`（浅色白、深色 `#0f1115`），与 DSH 自己的 `Checkbox.module.css` 一致（背景 `button-primary-fill` + 勾 `label-primary-foreground`）。顺带三处：

- `.mag-btn-primary` 文字 → `label-primary-foreground`；
- `.mag-switch::after` 滑块 → `--dsw-alias-switch-thumb`（DSH 专为此定义：浅色纯白、深色 `bluish-400`，README 明说「避免纯白在暗色下过亮」）；
- `.mag-step-n` done 态 → `label-on-color`（绿底两主题同值，仅为语义化）。

同时把 `scripts/preview.mjs` 的 `PALETTE` 换成**从 `dsh-client-ui-theme/lib/client.js` 抄出的真值**，并补齐之前漏定义的 3 个 token（`label-primary-foreground` / `label-on-color` / `switch-thumb`）——缺 token 时 CSS 会静默失效，预览又是一处「看着没事」。

**检测**：`node --test test/client.test.mjs`。新增用例做三件事：钉死 `.mag-check:checked::after` 与 `.mag-btn-primary` 的规则体里**不许出现任何十六进制色值**、必须含 `label-primary-foreground`；开关必须用 `switch-thumb`；整份 CSS 剥掉注释后不许有任何写死色值。反向验证过——把勾改回 `#fff` 测试立刻红。

**真机验证**：用真实 token 渲染深浅两套面板截图 + 读 `getComputedStyle(el,'::after')`：修复前深色 `background:#f9fafb` / `border-color:#fff`，修复后 `border-color:#0f1115`；浅色两种写法都是 `#fff`，无回归。

**遗留教训**：**预览里的 token 值必须是真值，不能是近似值。** 近似值不只不帮忙，还会主动掩盖「只在某个主题下成立」的写法——它给了一个虚假的通过信号。取真值的路径：解 `app.asar` → `@deepseek-ai/dsh-client-ui-theme/lib/client.js` 的 light / dark 两块。

## 2026-12-17 · 全平台图片失效：`ImageRequestTarget` 字段在 DSH 0.3.0 改名，图片被静默丢弃

**症状**：DSH 升级到 0.3.0 后，所有经本网关的平台（千问办公两区、WorkBuddy 两区、OpenCode 等）**发给模型的图片全部看不见**。界面上图片好端端挂着、请求也确实发出去了、token 也照常计费，但模型只看到一句纯文字，完全不知道有图。用户与插件侧都没有任何报错——没有红色横幅、没有失败日志、模型也不会说「我看不到图」。

**根因**：DSH v0.2.2-rc.5 把 `ImageRequestTarget.maxBytes` 拆成了两个字段——硬上限 `maxImageBytes` 与软目标 `imageTargetBytes`（升级指南 `v0.2.2-rc.5/pi-image-resize-defaults`）。本插件 `requestImageTarget()` 当时仍只返回旧的 `maxBytes`。宿主的 `validateTarget()` 会对新字段逐个 `checkedInteger()` 校验，拿到 `undefined` 立刻抛：

```
INVALID_ATTACHMENT_REF: Image request maxImageBytes must be a positive integer.
```

而本插件 `src/llm/adapter.ts` 的 `imageResolver` 把它包在 `try/catch` 里，按「单张图读失败就降级成纯文本、不让整轮对话失败」的既有设计**吞掉了这个错误**——只写一条 `deps.log.warn`，UI 上完全不可见。于是错误被消化成了「安静地少发一张图」。

**为什么之前没暴露**：0.2.x 时代 `maxBytes` 是正确的字段名，整条链路通。0.3.0 的破坏性改动只在新版宿主校验时才触发，而插件的 `engines.dsh` 声明是 `>=0.1.5-rc.1`，装载期不做任何字段形状检查（宿主是鸭子类型，`registerAdapter()` 只校验 `providerInfo()`）。所以升级不会拒绝插件，只会让图片静静地消失。

**修法**：`DshImageRequestTarget` 同时给出三个字节字段——`maxImageBytes` / `imageTargetBytes`（新版读）与 `maxBytes`（旧版读，向后兼容）。软目标与硬上限取同值，避免宿主为了压到软目标再降一次分辨率。多给的键宿主不校验，也不进请求缓存指纹（`requestImageVariantId` 只取 width / height / 两个字节字段）。

**检测**：`node --test test/unit.test.mjs`。新增用例直接 import 构建产物，断言三个字段都是正安全整数、`imageTargetBytes <= maxImageBytes`、`maxBytes === maxImageBytes`——把字段名锁死，任何一次重构删掉其一都会红。

**真机验证**：把宿主 0.3.0-rc.3 `dsh-attachment-local` 里原封不动的 `validateTarget()` 抽出来跑本插件的返回值，修复前抛 `INVALID_ATTACHMENT_REF`，修复后三组样本（真实会话截图 1918×1030 / 大图 5 MiB / 小图 800×600）全部通过。

**遗留教训**：`try/catch` 兜底「降级不失败」的地方，必须把降级原因暴露到用户看得见的位置。这次是宿主侧字段改名，下次可能是别的——只写 debug 日志等于把故障藏起来。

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
