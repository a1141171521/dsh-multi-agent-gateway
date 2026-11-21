# 打包规则（发布包 / 网盘包）

> 一句话：**一个 tgz + 三份说明文件，平铺在一个以版本号命名的目录里，再压成一个"根目录平铺"的 zip。**
>
> 这份文档是**规则**，不是回忆录。每条规则后面都写了「为什么」，因为下面一半的条目
> 都是踩过一次才定下来的。

## 0. 产物长什么样

```
E:\AIProject\DeepSeekPlugin\
├─ dsh-multi-agent-gateway-0.3.15\          ← 暂存目录（与版本号同名）
│   ├─ dsh-multi-agent-gateway-0.3.15.tgz   ← 插件包本体（npm pack 产物）
│   ├─ 安装说明.md
│   ├─ AI安装提示词.txt
│   └─ SHA256SUMS.txt
└─ dsh-multi-agent-gateway-0.3.15.zip       ← 上面 4 个文件的 zip（约 1.3 MB）
```

**两条硬规定**：

| 规定 | 为什么 |
|---|---|
| zip 里**必须在根目录平铺**（条目名是 `./安装说明.md`，不是 `./xxx-0.3.15/安装说明.md`） | 与 0.3.9 起的发布形态一致。多一层文件夹时，用户解压后拿到的是`一个文件夹`，双击进去才看到 tgz，「AI 安装」那步的路径提示就全错了 |
| zip 里只有这 4 个文件，**不含任何安装脚本 / exe / node_modules** | 网盘分发包会被杀软和用户双重怀疑；脚本越少越好，安装走 DSH 自己的插件安装 |

## 1. 打版前门禁（6 条，一条都不能跳）

```powershell
cd E:\AIProject\DeepSeekPlugin\dsh-multi-agent-gateway

npm run build      # ① TypeScript → lib/（含 client.js 拷贝）
npm run check      # ② 可擦除性检查（stripTypeScriptTypes 能过）
npm test           # ③ 宿主测试全绿 + 客户端契约 + 冒烟（数字以当次输出为准）
npm run scan       # ④ 脱敏扫描：不得出现真机标识 / 凭证 / 余额
git status --short # ⑤ 工作树状态要能解释（见第 3 节的 lib 噪音）
git log --oneline -1
```

判据与**假失败**：

| 命令 | 真失败的样子 | 假失败（别被骗） |
|---|---|---|
| `npm run build` | 报 `stripTypeScriptTypes` 语法错误 / 找不到文件 | 结尾那段 `ExperimentalWarning` 是 stderr，PowerShell 会标红，但 exit code 是 0 |
| `npm test` | 出现 `not ok`，或 `# fail` 非 0 | 同上，`ExperimentalWarning` 刷屏不代表失败 |
| `npm run scan` | 报「发现 N 处真机标识」 | 通过时打印「✓ 脱敏扫描通过」 |
| `npm pack` | 产物名不对 / 目录里没有 tgz | **`npm notice` 写 stderr，PowerShell 报 exit 1**，但 tgz 已生成 —— 看文件，不看退出码 |

## 2. 版本号：四处必须一致

```powershell
node -e "const p=require('./package.json'),l=require('./package-lock.json'),g=require('./plugin.json');console.log(p.version,l.version,l.packages[''].version,g.version)"
```

必须输出**四个相同**的版本号。四处分别在哪：

| 位置 | 谁在读 |
|---|---|
| `package.json` → `version` | npm 产物名、`pluginVersion()` 的 UA |
| `package-lock.json` → 根 `version` | `npm ci` 的一致性校验 |
| `package-lock.json` → `packages[""].version` | 同上（漏这一个 `npm ci` 会报错） |
| `plugin.json` → `version` | DSH 插件市场 / 设置页显示的版本 |

版本号同时会**进入包内文档**：`安装说明.md` 里出现 5 次（版本行、文件清单、示例路径、命令行示例、`certutil` 校验行），`AI安装提示词.txt` 里出现 2 次（占位说明 + 示例路径）。这两份文件由打包脚本按当前版本号替换生成，**不要手改**。

## 3. `lib/` 是提交物，必须与 `src/` 同步

宿主跑的是 `lib/*.js`（`plugin.json` 的 `main`），不是 `src/*.ts`。
所以**改完 `src` 不重新 build，装上去就是旧行为** —— 这是本项目最容易犯的错。

判据：

```powershell
npm run build
git status --short lib
```

- 有**真实内容差异** → 正常，跟着提交；
- 只有若干文件显示 modified、但 `git diff --ignore-all-space -- lib` **为空** →
  是行尾（LF/CRLF）噪音，用 `git checkout -- lib` 复原，不要提交；
- 一条差异都没有 → `lib` 已同步。

## 4. tgz：`npm pack` 的白名单

`package.json` 的 `files` 白名单决定包里有什么：

```jsonc
"files": ["vendor", "lib", "src", "docs", "cordis.patch.yml", "plugin.json", "README.md", "LICENSE",
          "!src/adapters/qoder.ts", "!src/vendor/qoder", "!lib/adapters/qoder.js", "!lib/vendor/qoder"]
```

- `vendor/` 必须带（schemastery / cosmokit 是 vendored 的，本地目录安装不装依赖）；
- `docs/` 必须带（用户装完能在插件目录里查到协议文档）；
- **`node_modules`、`.scratch`、`test/`、`%USERPROFILE%\.dsh\multi-agent-gateway` 一律不进包**；
- `!` 开头是**负向排除**：0.3.14 起公开包隐藏 Qoder 入口，源码留在仓库、不进 tgz。改白名单时正负两侧都要核对，别只看正向列表；
- 包内路径全部以 `package/` 开头（npm 固定行为），解压后就是 `package/` 目录。

参考体积（`npm pack --dry-run --json` 的 `entryCount` / `size`）：

| 版本 | 内容 | 文件数 | tgz 字节 |
|---|---|---|---|
| 0.3.10 | 含 Qoder | 148 | 1,309,645 |
| 0.3.14 | 排除 Qoder（4 条 `!` 规则），对外首个四平台版 | 133 | 912,522 |
| 0.3.15 | WorkBuddy 签到修复版 | 133 | 920,763 |

文件数与上一版差很多时先怀疑白名单被改了，不要直接当成「代码变多了」。

## 5. 三份随包文件的具体要求

### 5.1 `安装说明.md`

- 面向**不懂命令行的人**：先解压到固定目录 → 三种安装方式（AI 装 / 设置页 / 命令行）→ **必须重启**（托盘退出，不是关窗口）；
- 必须写清：数据目录在哪、卸载不会删数据、怎么校验 sha256；
- 结尾一张「常见问题」表（装完看不到界面 / 找不到 pnpm / 版本不兼容 / 没有安装输入框 / 安装卡住）。

### 5.2 `AI安装提示词.txt`

给用户整段复制进 DSH 对话框用，**必须包含这 5 步**（少一步 AI 就会自由发挥）：

1. 先确认文件存在；
2. 用 `plugin_manager` 的 `install_bundle`，`target` 填 tgz 完整路径；
3. 若只接受目录 → 解压后把 `package` 目录路径作为 target；
4. 装完回报：插件名、版本、是否需要重启、有没有要人确认的步骤；
5. 不要改其它设置、不要动已保存的账号数据。

### 5.3 `SHA256SUMS.txt`

- 格式：`<64 位小写 hex><两个空格><文件名>`，一行一个；
- **只列 tgz + 两份文档，不列自己**；
- 顺序固定：`AI安装提示词.txt` → `<包名>-<版本>.tgz` → `安装说明.md`；
- 必须是**最终字节**的哈希（先写完文档、再算哈希、最后才压 zip）。

## 6. zip：条目在根、用 Deflate

```powershell
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($out, 'Create')
foreach ($f in $files) {                     # $files = 4 个文件名（不含目录）
  $entry  = $zip.CreateEntry("./$f", [System.IO.Compression.CompressionLevel]::Optimal)
  $stream = $entry.Open()
  $bytes  = [IO.File]::ReadAllBytes((Join-Path $stage $f))
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Dispose()
}
$zip.Dispose()
```

三条规矩：

1. **条目名带 `./` 前缀**：`./安装说明.md`（这就是"根目录平铺"的写法）；
2. **标准 Deflate**：不要用 7-Zip 的 LZMA / Deflate64 / Zip64 花活 —— Windows 资源管理器与
   `Expand-Archive` 只认 Deflate，否则用户拿到「不支持的压缩方法」；
3. **中文文件名**：用 .NET 的 `ZipArchive` 写，文件名按 UTF-8 存；不要用会按 GBK 写文件名的工具。

## 7. 打包步骤（照抄即可）

```powershell
# 0) 前置：门禁全绿、版本号四处一致、lib 已同步
cd E:\AIProject\DeepSeekPlugin
node .scratch\build-plugin-package.mjs     # 参考实现，见附录 A
```

脚本做 6 件事，顺序不能变：

1. 读 `dsh-multi-agent-gateway/package.json` 的 `version`；
2. `npm pack --pack-destination=<scratch>/pack-<版本>`，产物名必须等于 `<包名>-<版本>.tgz`，否则报错退出；
3. 建暂存目录 `dsh-multi-agent-gateway-<版本>/`，把 tgz 拷进去；
4. 生成 `安装说明.md`、`AI安装提示词.txt`（版本号替换）；
5. 算三份文件的 SHA256，写 `SHA256SUMS.txt`；
6. 打 zip（根目录平铺、Deflate），输出到 `E:\AIProject\DeepSeekPlugin\dsh-multi-agent-gateway-<版本>.zip`。

## 8. 打包后自检（6 项，全部要过）

| # | 检查 | 命令 / 判据 |
|---|---|---|
| 1 | tgz 里 `plugin.json` 的版本对 | `tar -xzOf <tgz> package/plugin.json` → `"version"` 与版本号一致 |
| 2 | tgz 内容与 `files` 声明一致 | `npm pack --dry-run --json` 的 `entryCount` 与预期一致；新增产物用 `tar -tzf <tgz> \| findstr 适配器名` 能查到；`!` 排除的路径（如 `qoder`）`tar -tzf <tgz> \| findstr qoder` **无输出** |
| 3 | zip 条目是 4 个、都在根 | `[System.IO.Compression.ZipFile]::OpenRead($zip).Entries \| % FullName` → `./AI安装提示词.txt`、`./<tgz>`、`./SHA256SUMS.txt`、`./安装说明.md` |
| 4 | 解压后逐个算哈希与清单一致 | `Get-FileHash -Algorithm SHA256` 与 `SHA256SUMS.txt` 逐行比对 |
| 5 | zip 能被系统解压 | `Expand-Archive <zip> -DestinationPath <临时目录>` 不报错 |
| 6 | 文档里的版本号没有旧值 | `rg "0\.3\.\d+" 安装说明.md AI安装提示词.txt`（只应出现当前版本） |

## 9. 常见坑

| 坑 | 现象 | 正确做法 |
|---|---|---|
| `npm pack` 被当成失败 | PowerShell 报 exit 1，红字一片 | 看目录里有没有 `<包名>-<版本>.tgz`，有就是成功 |
| zip 多了一层目录 | 解压后是一个文件夹 | 条目名写成 `./文件名`，别用 `CreateFromDirectory` |
| 压缩方法不兼容 | 用户「不支持的压缩方法」 | 只用 Deflate |
| 版本号漏一处 | 设置页显示旧版本 / `npm ci` 失败 | 四处一起改，见第 2 节 |
| 忘了 build | 装上去还是旧行为 | 第 3 节 |
| 文档里还写着上一版号 | 用户按提示找不到文件 | 第 8 节第 6 项 |
| 把数据目录打进去 | 泄露账号密文 | 只在仓库目录跑 `npm pack`，不手工 `Compress-Archive` 整个仓库 |

## 10. 发布之后

1. `git tag -a v<版本> -m "v<版本>：<一句话>"` 并 push（与 tag 形态保持一致）；
2. 网盘上传 zip，正文里给出 `SHA256SUMS.txt` 的前三行；
3. 在 `docs/RELEASE-CHECKLIST.md` 的 §9 补一行：版本 / 日期 / 门禁数字 / 真机负载 / 备注。

---

## 附录 A：参考实现

`E:\AIProject\DeepSeekPlugin\.scratch\build-plugin-package.mjs`（仓库外，不随包发布）。
需要重放时：把它复制到任意位置，改两处常量（仓库路径、上一版包目录），跑 `node` 即可。

## 附录 B：`AI安装提示词.txt` 的规范文本

```
请帮我安装一个 DSH 插件，插件包就在本机这个路径：

<把这一行替换成 dsh-multi-agent-gateway-<版本>.tgz 的完整路径，例如 D:\DSHPlugins\dsh-multi-agent-gateway-<版本>.tgz>

请按下面做：

1. 先确认这个文件存在。
2. 用 plugin_manager，action 用 install_bundle，target 填上面的完整路径。
3. 如果 install_bundle 只接受目录，就把 tgz 解压到同目录，再把解压出来的 package 目录路径作为 target。
4. 装完告诉我：插件名、版本号、是否需要重启、有没有需要我手动确认的步骤。
5. 不要改我的其他设置，不要动我已经保存的账号数据。
```
