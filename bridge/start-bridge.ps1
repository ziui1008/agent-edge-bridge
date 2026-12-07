# start-bridge.ps1 — 在后台启动本地桥（脱离终端存活）
#
#   .\start-bridge.ps1              启动（已在跑则只报状态）
#   .\start-bridge.ps1 -Stop        停止
#   .\start-bridge.ps1 -Restart     重启
#   .\start-bridge.ps1 -Status      只查状态
#   .\start-bridge.ps1 -Port 9225 -Http 9226
param(
  [switch]$Stop,
  [switch]$Status,
  [switch]$Restart,
  [int]$Port = 9223,
  [int]$Http = 9224,
  [string]$Node = '',
  [int]$WaitSec = 5
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$pidFile = Join-Path $here 'bridge.pid'
$logFile = Join-Path $here 'bridge.log'
$bridge = Join-Path $here 'bridge.mjs'

function Find-Node {
  if ($Node -and (Test-Path $Node)) { return $Node }
  $c = Get-Command node -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  foreach ($p in @("$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
    if (Test-Path $p) { return $p }
  }
  throw '找不到 node.exe。请安装 Node.js 18+ 或使用 -Node "<路径>" 指定。'
}

function Test-Health([int]$P) {
  try { return Invoke-RestMethod -Uri "http://127.0.0.1:$P/health" -TimeoutSec 2 } catch { return $null }
}

function Stop-BridgeInstance([int]$P) {
  $stopped = $false
  try {
    $null = Invoke-RestMethod -Uri "http://127.0.0.1:$P/shutdown" -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 2
    Start-Sleep -Milliseconds 350
    $stopped = $true
    '已通过 /shutdown 停止 bridge'
  } catch { }

  if (-not $stopped -and (Test-Path $pidFile)) {
    $p = (Get-Content $pidFile -Raw).Trim()
    if ($p) {
      try {
        Stop-Process -Id ([int]$p) -Force -ErrorAction Stop
        $stopped = $true
        "已停止 bridge (pid $p)"
      } catch {
        "进程 $p 已不在"
      }
    }
  }

  if (-not $stopped) {
    $procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -match 'bridge\.mjs' -and ($_.CommandLine -match "--http\s+$P" -or $P -eq 9224) }
    foreach ($pr in $procs) {
      try {
        Stop-Process -Id $pr.ProcessId -Force -ErrorAction Stop
        $stopped = $true
        "已停止残留 bridge (pid $($pr.ProcessId))"
      } catch { }
    }
  }

  if (Test-Path $pidFile) { Remove-Item $pidFile -Force -ErrorAction SilentlyContinue }
  if (-not $stopped) { '没有运行中的 bridge' }
}

if ($Status) {
  $h = Test-Health $Http
  if ($h) {
    "桥在线 (v$($h.version))  扩展已连接: $($h.extensionConnected)  运行 $($h.uptimeSec)s  node $($h.node)"
  } else {
    '桥未运行'
  }
  return
}

if ($Stop) {
  Stop-BridgeInstance $Http
  return
}

if ($Restart) {
  Stop-BridgeInstance $Http | Out-Null
  Start-Sleep -Milliseconds 250
}

$h = Test-Health $Http
if ($h) {
  "桥已在运行 (v$($h.version))：扩展已连接 = $($h.extensionConnected)"
  "  日志: $logFile"
  return
}

$usedTask = $false
if ($Port -eq 9223 -and $Http -eq 9224 -and -not $Node) {
  $task = Get-ScheduledTask -TaskName 'Agent-Edge-Bridge' -ErrorAction SilentlyContinue
  if ($task) {
    Start-ScheduledTask -TaskName 'Agent-Edge-Bridge'
    $usedTask = $true
  }
}

$proc = $null
if (-not $usedTask) {
  $exe = Find-Node
  $proc = Start-Process -FilePath $exe -ArgumentList @($bridge, '--port', $Port, '--http', $Http) `
    -WorkingDirectory $here -RedirectStandardOutput $logFile -RedirectStandardError "$logFile.err" `
    -PassThru -WindowStyle Hidden
  $proc.Id | Set-Content $pidFile -Encoding utf8
}

$deadline = (Get-Date).AddSeconds($WaitSec)
$h = $null
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 300
  $h = Test-Health $Http
  if ($h -and $h.extensionConnected) { break }
}

if ($h) {
  $pidShow = if ($proc) { $proc.Id } else { $h.pid }
  "桥已启动 (pid $pidShow)  v$($h.version)$(if ($usedTask) { ' [ScheduledTask]' } else { '' })"
  "  ws   : ws://127.0.0.1:$Port"
  "  http : http://127.0.0.1:$Http"
  "  扩展已连接: $($h.extensionConnected)"
  if (-not $h.extensionConnected) {
    "  → 扩展尚未连上。请确认 Edge 已打开，并在 edge://extensions 启用「Agent Edge Bridge」。"
  }
  "  日志: $logFile"
} else {
  "启动失败，请查看日志:"
  if (Test-Path "$logFile.err") { Get-Content "$logFile.err" -Tail 20 }
  if (Test-Path $logFile) { Get-Content $logFile -Tail 20 }
}
