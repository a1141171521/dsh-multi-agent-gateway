# scripts/publish-npm.ps1
# 用法: 在项目根目录执行  powershell -ExecutionPolicy Bypass -File scripts\publish-npm.ps1
# 需要代理时加参数: powershell -ExecutionPolicy Bypass -File scripts\publish-npm.ps1 -Proxy "http://127.0.0.1:7890"

param(
    [string]$Proxy = "",
    [string]$Registry = "https://registry.npmjs.org"
)

$ErrorActionPreference = "Stop"
$PKG_DIR = $PSScriptRoot | Split-Path -Parent
Set-Location $PKG_DIR

function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function OK($m)   { Write-Host "    [OK] $m" -ForegroundColor Green }
function Fail($m) { Write-Host "    [FAIL] $m" -ForegroundColor Red; exit 1 }

# 读取包信息
$pkg = Get-Content "package.json" -Raw | ConvertFrom-Json
Step "包: $($pkg.name) v$($pkg.version)"
if ($pkg.private) { Fail "private=true 无法发布" }

# 配置代理
if ($Proxy) {
    Step "设置代理: $Proxy"
    npm config set proxy $Proxy
    npm config set https-proxy $Proxy
    OK "代理已配置"
}

# 检查登录
Step "检查 npm 登录..."
$who = npm whoami --registry $Registry 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Host "    未登录，开始交互登录（浏览器会弹出）..." -ForegroundColor Yellow
    npm login --registry $Registry
    if ($LASTEXITCODE -ne 0) { Fail "登录失败" }
    $who = npm whoami --registry $Registry 2>&1
}
OK "已登录: $who"

# 干跑
Step "验证打包内容..."
$packOut = npm pack --dry-run --ignore-scripts 2>&1
if ($LASTEXITCODE -ne 0) { Fail "npm pack 失败`n$packOut" }
$packOut | Select-String "npm notice"
OK "打包内容确认"

# 发布
Step "发布中..."
$pubOut = npm publish --access public --registry $Registry --ignore-scripts 2>&1
if ($LASTEXITCODE -ne 0) { Fail "发布失败`n$pubOut" }
$pubOut | Select-Object -Last 5
OK "发布成功: $($pkg.name)@$($pkg.version)"

# 验证
Start-Sleep 3
Step "验证..."
$ver = npm view "$($pkg.name)@$($pkg.version)" version --registry $Registry 2>&1
if ($LASTEXITCODE -eq 0) {
    OK "registry 已收录: v$ver"
} else {
    Write-Host "    registry 同步中（约30秒），稍后查看:" -ForegroundColor Yellow
    Write-Host "    https://www.npmjs.com/package/$($pkg.name)" -ForegroundColor White
}

# 清理代理
if ($Proxy) {
    npm config delete proxy
    npm config delete https-proxy
    OK "代理已清除"
}

Write-Host "`n发布完成！用户安装命令:" -ForegroundColor Green
Write-Host "  dsh plugin --profile desktop add $($pkg.name)" -ForegroundColor White