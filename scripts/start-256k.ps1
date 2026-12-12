# Qwen4-35B-A3B Basalt 启动脚本 —— 256K 上下文
#
# 这套参数在 RTX 5070 Ti Laptop (11.94 GiB VRAM) + 31.47 GiB RAM 上实测：
#   · 256K 上下文稳定运行，KV 3.0 GiB（elastic：4096 cells 常驻，其余按需借用专家缓存）
#   · decode 141 / 154 / 145 / 105 tok/s @ 2K / 10K / 30K / 70K context
#   · VRAM 9.81 / 11.94 GiB，RAM 26.38 / 31.47 GiB
#
# 调参经验（都是实测踩出来的，别随手改）：
#   · expertCache 4400 是实测最优（vram_free 964 MiB，SSD 997）；4500 亦可；--ram-reserve-mib 必须 ≤1024
#   · residentBudgetGib 9 → 引擎拒绝（按空闲 RAM 自算，实测 max 8.8）
#   · --spec 对 DFlash2 无效：官方说它一次草拟 7 token，传 5 或 8 都一样
#   · --vram-reserve-mib 384 是安全下限（官方最低 256，默认 700 太保守）
#   · 不要用 --kv-resident：Basalt 对 Qwen4-35B-A3B 不提供该能力
#     （仅 Flash-Next / Qwen3.8-27B），所以 1M 上下文在 12 GB 卡上不可行
#   · 必须用 `serve <PACK>` 子命令；老语法 `--serve --model` 不监听端口

param(
    [string]$BasaltHome = $env:BASALT_HOME,
    [string]$ModelPath  = $env:QWEN4_PACK,
    [int]$Port          = 18080,
    [string]$ListenHost = '127.0.0.1'
)

$ErrorActionPreference = 'Stop'

# ── 路径解析 ─────────────────────────────────────────────────────────
if (-not $BasaltHome) {
    Write-Host "[错误] 未指定引擎目录。" -ForegroundColor Red
    Write-Host "  用法 1: pwsh -File start-256k.ps1 -BasaltHome <引擎目录> -ModelPath <模型文件>" -ForegroundColor Yellow
    Write-Host "  用法 2: 先设置环境变量 BASALT_HOME 和 QWEN4_PACK" -ForegroundColor Yellow
    exit 1
}
if (-not $ModelPath) {
    Write-Host "[错误] 未指定模型文件路径（-ModelPath 或环境变量 QWEN4_PACK）。" -ForegroundColor Red
    exit 1
}

$EXE = Join-Path $BasaltHome 'bin\basalt.exe'
$PY  = Join-Path $BasaltHome 'venv\Scripts\python.exe'

if (-not (Test-Path $EXE)) { throw "找不到 basalt.exe: $EXE" }
if (-not (Test-Path $PY))  { throw "找不到 venv python: $PY（引擎需要 Python 运行时来跑 serve 层）" }
if (-not (Test-Path $ModelPath)) { throw "找不到模型文件: $ModelPath" }

$logDir = Join-Path $PSScriptRoot 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$log = Join-Path $logDir ('basalt-256k-' + (Get-Date -Format 'MMdd-HHmmss') + '.log')

# ── 停掉已有实例 ─────────────────────────────────────────────────────
$existing = Get-Process -Name 'basalt' -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "[启动] 停止已有 basalt 进程: $($existing.Id -join ', ')" -ForegroundColor Yellow
    $existing | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 3
}

# ── 参数 ─────────────────────────────────────────────────────────────
# 按本机 11.94 GiB VRAM + 31.47 GiB RAM 调优。
# 换机器时按下面两条经验重算：
#   expertCache        ≈ (可用显存 MiB - 3500) / 1.69
#   residentBudgetGib  ≈ min(可用RAM GiB - 8, 8.8)
$args = @(
    'serve', $ModelPath,
    '--python', $PY,
    '--host', $ListenHost,
    '--port', "$Port",
    '--kv', 'int8',
    '--max-context', '262144',
    '--ple-io', 'direct',
    '--spec', '8',
    '--drafter', 'dflash2',
    '--max-running', '1',
    '--expert-cache', '4400',
    '--resident-experts',
    '--resident-budget-gib', '8',
    '--ram-reserve-mib', '1024',
    '--vram-reserve-mib', '384',
    '--vision', 'dynamic'
)

Write-Host "[启动] $EXE $($args -join ' ')" -ForegroundColor Cyan
Write-Host "[启动] 日志: $log"

$proc = Start-Process -FilePath $EXE -ArgumentList $args -WorkingDirectory $BasaltHome `
        -RedirectStandardOutput $log -RedirectStandardError "$log.err" `
        -PassThru -WindowStyle Hidden

Write-Host "[启动] pid = $($proc.Id)，等待就绪（首次加载约 20-30 秒）..." -ForegroundColor Cyan

# ── 等就绪 ───────────────────────────────────────────────────────────
$ok = $false
for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 3
    try {
        $m = Invoke-RestMethod "http://${ListenHost}:${Port}/v1/models" -TimeoutSec 3
        $ctx = $m.data[0].meta.n_ctx
        Write-Host ("[就绪] " + $m.data[0].id + "  ctx=" + $ctx) -ForegroundColor Green
        $ok = $true
        break
    } catch {
        if ($i % 5 -eq 0) { Write-Host "  ... 已等待 $(($i+1)*3) 秒" -ForegroundColor DarkGray }
    }
}

if (-not $ok) {
    Write-Host "[失败] 服务未就绪，日志尾部：" -ForegroundColor Red
    if (Test-Path $log) { Get-Content $log | Select-Object -Last 20 }
    if (Test-Path "$log.err") { Get-Content "$log.err" | Select-Object -Last 10 }
    exit 1
}

# ── 打印资源分配 ─────────────────────────────────────────────────────
try {
    $mt = Invoke-RestMethod "http://${ListenHost}:${Port}/metrics" -TimeoutSec 5
    $g = $mt.hardware.gpus[0]
    Write-Host ""
    Write-Host "资源分配：" -ForegroundColor Cyan
    Write-Host ("  VRAM  " + [math]::Round($g.mem_used/1GB,2) + " / " + [math]::Round($g.mem_total/1GB,2) + " GiB")
    Write-Host ("    experts " + [math]::Round($g.vram_parts.experts/1GB,2) + " | kv " + [math]::Round($g.vram_parts.kv/1GB,2) + " | other " + [math]::Round($g.vram_parts.other/1GB,2))
    Write-Host ("  RAM   " + [math]::Round($mt.hardware.ram_used/1GB,2) + " / " + [math]::Round($mt.hardware.ram_total/1GB,2) + " GiB")
    Write-Host ("  SSD   " + $mt.engine.spill.experts + " / " + $mt.engine.spill.total + " experts (" + [math]::Round($mt.engine.spill.bytes/1GB,2) + " GiB)")
} catch { }

Write-Host ""
Write-Host "[完成] 端点   http://${ListenHost}:${Port}/v1  (OpenAI + Anthropic 兼容)" -ForegroundColor Green
Write-Host "[完成] 统计面板 http://${ListenHost}:${Port}/" -ForegroundColor Green
