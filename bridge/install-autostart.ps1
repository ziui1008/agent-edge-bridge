# install-autostart.ps1 — 注册当前用户级计划任务（免管理员、无黑框、登录自启 + 脱离终端存活）
#
#   .\install-autostart.ps1              安装并立即启动任务
#   .\install-autostart.ps1 -Status      查看计划任务与桥在线状态
#   .\install-autostart.ps1 -Uninstall   停止桥并移除计划任务
param(
  [switch]$Uninstall,
  [switch]$Status,
  [int]$Port = 9223,
  [int]$Http = 9224,
  [string]$PreferBrowser = 'edge',
  [string]$AuthMode = 'dual'
)

$ErrorActionPreference = 'Stop'
$taskName = 'Agent-Edge-Bridge'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$vbs = Join-Path $here 'bridge-hidden.vbs'
$startPs1 = Join-Path $here 'start-bridge.ps1'

function Test-Health([int]$P) {
  try { return Invoke-RestMethod -Uri "http://127.0.0.1:$P/health" -TimeoutSec 2 } catch { return $null }
}

if ($Status) {
  $t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if ($t) {
    $info = Get-ScheduledTaskInfo -TaskName $taskName -ErrorAction SilentlyContinue
    "计划任务 ${taskName}: State=$($t.State) LastResult=$($info.LastTaskResult) LastRun=$($info.LastRunTime)"
  } else {
    "计划任务 ${taskName}: 未安装"
  }
  $h = Test-Health $Http
  if ($h) {
    "桥在线 (v$($h.version)) pid=$($h.pid)  扩展已连接=$($h.extensionConnected)  扩展版本=$($h.extension.version)"
  } else {
    '桥未运行'
  }
  return
}

if ($Uninstall) {
  & $startPs1 -Stop -Http $Http | Out-Null
  $t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if ($t) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    "已移除计划任务 $taskName"
  } else {
    "计划任务 $taskName 不存在"
  }
  return
}

if (-not (Test-Path $vbs)) {
  throw "找不到隐藏启动脚本: $vbs"
}

$vbsArgList = "`"$vbs`" --port $Port --http $Http"
if ($PreferBrowser) { $vbsArgList += " --prefer-browser $PreferBrowser" }
if ($AuthMode -eq 'strict') { $vbsArgList += ' --strict-auth' }
elseif ($AuthMode -eq 'none') { $vbsArgList += ' --compat-v1-no-auth' }
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument $vbsArgList -WorkingDirectory $here
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
"已注册计划任务 $taskName (当前用户开机自启、免管理员、无窗口)"

$h = Test-Health $Http
if (-not $h) {
  Start-ScheduledTask -TaskName $taskName
  $deadline = (Get-Date).AddSeconds(6)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 300
    $h = Test-Health $Http
    if ($h -and $h.extensionConnected) { break }
  }
}

if ($h) {
  "桥在线 (v$($h.version)) pid=$($h.pid)  扩展已连接=$($h.extensionConnected)  扩展版本=$($h.extension.version)"
} else {
  "计划任务已触发，但桥尚未就绪；请检查 $here\bridge.log"
}
