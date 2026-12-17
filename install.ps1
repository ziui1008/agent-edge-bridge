# install.ps1 — Agent Edge Bridge (v2.2.2-alpha) 一键安装/卸载脚本（Windows）
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File .\install.ps1
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -SkipMcp
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -SkipAutostart -SkipShim
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
param(
  [string]$TargetDir = (Join-Path $env:USERPROFILE '.agents\skills\edge-browser-control'),
  [string]$Node = '',
  [switch]$SkipMcp,
  [switch]$SkipAutostart,
  [switch]$SkipShim,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
$mcpConfigPath = Join-Path $env:USERPROFILE '.gemini\config\mcp_config.json'
$shimDir = Join-Path $env:USERPROFILE '.local\bin'
$shimPath = Join-Path $shimDir 'edge-ctl.cmd'

function Find-NodeExe([string]$Explicit) {
  if ($Explicit) {
    if (Test-Path $Explicit) { return (Resolve-Path $Explicit).Path }
    throw "指定的 Node 路径不存在: $Explicit"
  }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) { return $cmd.Source }
  foreach ($candidate in @(
    "$env:ProgramFiles\nodejs\node.exe",
    "${env:ProgramFiles(x86)}\nodejs\node.exe",
    "$env:LOCALAPPDATA\Programs\nodejs\node.exe"
  )) {
    if ($candidate -and (Test-Path $candidate)) { return $candidate }
  }
  throw '找不到 node.exe。请安装 Node.js 18+ 或通过 -Node "<路径>" 指定。'
}

function Assert-NodeVersion([string]$NodeExe) {
  $ver = (& $NodeExe -p "process.versions.node" 2>$null | Select-Object -First 1)
  if (-not $ver) { throw "无法获取 Node.js 版本: $NodeExe" }
  $major = [int]($ver.Trim().Split('.')[0])
  if ($major -lt 18) {
    throw "需要 Node.js 18+，当前版本为 $ver ($NodeExe)"
  }
  return $ver.Trim()
}

function Remove-McpEntry([string]$Path) {
  if (-not (Test-Path $Path)) { return $false }
  $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
  if (-not $raw.Trim()) { return $false }
  try {
    $cfg = $raw | ConvertFrom-Json
  } catch {
    Write-Warning "跳过 MCP 清理：现有配置文件 JSON 解析失败 ($Path)"
    return $false
  }
  if ($cfg.mcpServers -and ($cfg.mcpServers.PSObject.Properties.Name -contains 'edge-bridge')) {
    $cfg.mcpServers.PSObject.Properties.Remove('edge-bridge')
    $json = $cfg | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText($Path, $json + "`n", $utf8NoBom)
    return $true
  }
  return $false
}

if ($Uninstall) {
  $autostart = Join-Path $TargetDir 'runtime\bridge\install-autostart.ps1'
  if (Test-Path $autostart) {
    & $autostart -Uninstall
  } else {
    $task = Get-ScheduledTask -TaskName 'Agent-Edge-Bridge' -ErrorAction SilentlyContinue
    if ($task) {
      Unregister-ScheduledTask -TaskName 'Agent-Edge-Bridge' -Confirm:$false
      Write-Host '已移除计划任务 Agent-Edge-Bridge'
    }
  }

  if (Test-Path $shimPath) {
    Remove-Item -Path $shimPath -Force
    Write-Host "已移除全局命令: $shimPath"
  }

  if (Remove-McpEntry $mcpConfigPath) {
    Write-Host "已从 MCP 配置移除 edge-bridge: $mcpConfigPath"
  }

  Write-Host ''
  Write-Host '卸载完成。如需彻底删除文件与扩展，请手动执行：'
  Write-Host "  1. 删除目录: $TargetDir"
  Write-Host '  2. 在 Edge 打开 edge://extensions/ 移除「Agent Edge Bridge」扩展'
  return
}

$sourceSkillMd = Join-Path $PSScriptRoot 'skill\edge-browser-control\SKILL.md'
$sourceSkillRefs = Join-Path $PSScriptRoot 'skill\edge-browser-control\references'
$sourceBridge = Join-Path $PSScriptRoot 'bridge'
$sourceExt = Join-Path $PSScriptRoot 'extension'
$sourcePkg = Join-Path $PSScriptRoot 'package.json'
if (-not (Test-Path (Join-Path $sourceBridge 'bridge.mjs'))) {
  throw "找不到安装包文件: $sourceBridge"
}

$nodeExe = Find-NodeExe $Node
$nodeVer = Assert-NodeVersion $nodeExe
Write-Host "检测到 Node.js v${nodeVer}: $nodeExe"

# 1. 复制 skill 与 runtime 文件（过滤任何残留日志/pid）
$targetRuntime = Join-Path $TargetDir 'runtime'
$targetBridge = Join-Path $targetRuntime 'bridge'
$targetExt = Join-Path $targetRuntime 'extension'
New-Item -ItemType Directory -Path $targetBridge -Force | Out-Null
New-Item -ItemType Directory -Path $targetExt -Force | Out-Null

if (Test-Path $sourceSkillMd) {
  Copy-Item -Path $sourceSkillMd -Destination (Join-Path $TargetDir 'SKILL.md') -Force
}
if (Test-Path $sourceSkillRefs) {
  $targetRefs = Join-Path $TargetDir 'references'
  New-Item -ItemType Directory -Path $targetRefs -Force | Out-Null
  Copy-Item -Path (Join-Path $sourceSkillRefs '*') -Destination $targetRefs -Recurse -Force
}
if (Test-Path $sourcePkg) {
  Copy-Item -Path $sourcePkg -Destination (Join-Path $targetRuntime 'package.json') -Force
}
Get-ChildItem -Path $sourceBridge -File |
  Where-Object { $_.Name -notmatch '\.(log|err|pid)(\.\d+)?$' } |
  ForEach-Object { Copy-Item -Path $_.FullName -Destination (Join-Path $targetBridge $_.Name) -Force }
Get-ChildItem -Path $targetExt -Force -ErrorAction SilentlyContinue |
  Remove-Item -Recurse -Force
Copy-Item -Path (Join-Path $sourceExt '*') -Destination $targetExt -Recurse -Force

Write-Host "已安装 Skill 与运行时至: $TargetDir"

# 2. 创建 edge-ctl.cmd 并加入用户 PATH
if (-not $SkipShim) {
  New-Item -ItemType Directory -Path $shimDir -Force | Out-Null
  $ctlJs = Join-Path $targetBridge 'ctl.mjs'
  $shimLines = @(
    '@echo off',
    'setlocal',
    "set `"NODE_EXE=$nodeExe`"",
    'if not exist "%NODE_EXE%" set "NODE_EXE=node"',
    "`"%NODE_EXE%`" `"$ctlJs`" %*",
    'exit /b %ERRORLEVEL%'
  )
  [System.IO.File]::WriteAllText($shimPath, ($shimLines -join "`r`n") + "`r`n", $utf8NoBom)
  Write-Host "已生成命令行入口: $shimPath"

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $normShim = $shimDir.TrimEnd('\').ToLowerInvariant()
  $parts = @()
  if ($userPath) {
    $parts = $userPath -split ';' | Where-Object { $_.Trim() -ne '' }
  }
  $hasShim = $false
  foreach ($p in $parts) {
    if ($p.Trim().TrimEnd('\').ToLowerInvariant() -eq $normShim) {
      $hasShim = $true
      break
    }
  }
  if (-not $hasShim) {
    $newUserPath = if ($parts.Count -gt 0) { ($parts + $shimDir) -join ';' } else { $shimDir }
    [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
    Write-Host "已将 $shimDir 加入当前用户 PATH（新开终端生效）"
  }
  if (($env:Path -split ';' | ForEach-Object { $_.Trim().TrimEnd('\').ToLowerInvariant() }) -notcontains $normShim) {
    $env:Path = "$shimDir;$env:Path"
  }
}

# 3. 注册 Antigravity MCP Server (~/.gemini/config/mcp_config.json)
if (-not $SkipMcp) {
  $mcpDir = Split-Path -Parent $mcpConfigPath
  New-Item -ItemType Directory -Path $mcpDir -Force | Out-Null

  $cfg = $null
  if (Test-Path $mcpConfigPath) {
    $raw = [System.IO.File]::ReadAllText($mcpConfigPath, [System.Text.Encoding]::UTF8)
    if ($raw.Trim()) {
      try {
        $cfg = $raw | ConvertFrom-Json
      } catch {
        $bak = "$mcpConfigPath.bak.$(Get-Date -Format 'yyyyMMddHHmmss')"
        Copy-Item -Path $mcpConfigPath -Destination $bak -Force
        Write-Warning "现有 $mcpConfigPath 不是合法 JSON，已备份为 $bak 并跳过自动修改；请参考 mcp-config.example.json 手动合并。"
        $cfg = $null
        $SkipMcp = $true
      }
    }
  }

  if (-not $SkipMcp) {
    if (-not $cfg) {
      $cfg = New-Object PSObject
    }
    if (-not ($cfg.PSObject.Properties.Name -contains 'mcpServers') -or $null -eq $cfg.mcpServers) {
      $cfg | Add-Member -NotePropertyName 'mcpServers' -NotePropertyValue (New-Object PSObject) -Force
    }

    $mcpServerPath = (Join-Path $targetBridge 'mcp-server.mjs') -replace '\\', '/'
    $nodeSlash = $nodeExe -replace '\\', '/'
    $entry = New-Object PSObject
    $entry | Add-Member -NotePropertyName 'command' -NotePropertyValue $nodeSlash
    $entry | Add-Member -NotePropertyName 'args' -NotePropertyValue ([string[]]@($mcpServerPath))

    $cfg.mcpServers | Add-Member -NotePropertyName 'edge-bridge' -NotePropertyValue $entry -Force
    $jsonOut = $cfg | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText($mcpConfigPath, $jsonOut + "`n", $utf8NoBom)
    Write-Host "已注册 MCP 服务 edge-bridge 至: $mcpConfigPath"
  }
}

# 4. 注册用户级计划任务并启动桥服务
if (-not $SkipAutostart) {
  & (Join-Path $targetBridge 'install-autostart.ps1')
}

Write-Host ''
Write-Host '================ 安装完成 (v1.8.0) ================'
Write-Host '请继续完成以下两步即可使用：'
Write-Host '  1. 在 Microsoft Edge 中打开 edge://extensions/（或 Chrome 打开 chrome://extensions/）'
Write-Host '     开启右上角「开发人员模式」 -> 点击「加载解压缩的扩展」（升级用户请点击刷新 🔄）-> 选择目录：'
Write-Host "     $targetExt"
Write-Host '  2. 重启 Antigravity（或新开终端）使 MCP 与 PATH 生效'
Write-Host ''
Write-Host '常用验证命令：'
Write-Host '  edge-ctl health'
Write-Host '  edge-ctl tabs'
Write-Host "  node `"$targetBridge\selftest.mjs`""
