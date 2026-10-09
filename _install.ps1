# 把 dsh-persona-memory 装进 DSH 的 web profile，并停用 ask-brain
#
# 做四件事：
#   ① 依赖 junction —— 插件目录在 DSH 的 node_modules 树外，
#      不建这个的话 import '@deepseek-ai/dsh-llm' 会失败
#   ② profile/package.json 加 link 依赖，并跑 pnpm install 建软链
#   ③ cordis.patch.yml 加挂载项
#   ④ 停用 ask-brain（架构改为「一个大脑」后，转述链路不再需要）
#
# 改配置前都会备份；改完需要重启宿主才生效（用户插件无热重载）。

$ErrorActionPreference = 'Stop'
$utf8 = New-Object Text.UTF8Encoding($false)

$pluginDir = 'C:\Users\lx\dsh-persona-memory'
$pluginName = 'dsh-persona-memory'
$mountId = 'persona-memory'
$profileDir = Join-Path $env:USERPROFILE '.dsh\profiles\web'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

Write-Host "插件目录: $pluginDir"
Write-Host "profile : $profileDir`n"

# ── ① 依赖 junction ──
Write-Host "── ① 依赖 junction ──"
$dshRoot = Get-ChildItem "$env:LOCALAPPDATA\nvm" -Recurse -Directory -Filter 'dsh' -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -match 'node_modules\\@deepseek-ai\\dsh$' } |
  Select-Object -First 1
if (-not $dshRoot) { throw "找不到 DSH 安装目录，请手工改脚本里的路径" }

$dshModules = Join-Path $dshRoot.FullName 'node_modules\@deepseek-ai'
Write-Host "  DSH 的 @deepseek-ai: $dshModules"
if (-not (Test-Path $dshModules)) { throw "该路径不存在：$dshModules" }

$nmParent = Join-Path $pluginDir 'node_modules'
if (-not (Test-Path $nmParent)) { New-Item -ItemType Directory -Path $nmParent -Force | Out-Null }
$link = Join-Path $nmParent '@deepseek-ai'
if (Test-Path $link) {
  Write-Host "  junction 已存在，跳过"
} else {
  New-Item -ItemType Junction -Path $link -Target $dshModules | Out-Null
  Write-Host "  ✅ junction 已建"
}

Write-Host "`n  验证 import："
& node -e "import('file:///$($pluginDir -replace '\\','/')/lib/index.js').then(m=>console.log('    ✅ 成功  apply='+typeof m.apply+' inject='+JSON.stringify(m.inject))).catch(e=>console.log('    ❌ '+e.message))"

# ── ② package.json ──
Write-Host "`n── ② profile/package.json ──"
$pj = Join-Path $profileDir 'package.json'
Copy-Item $pj "$pj.bak-$stamp" -Force
Write-Host "  已备份 → package.json.bak-$stamp"
$json = Get-Content $pj -Raw | ConvertFrom-Json
$target = "link:$($pluginDir -replace '\\','/')"
if ($json.dependencies.PSObject.Properties.Name -contains $pluginName) {
  $json.dependencies.$pluginName = $target
  Write-Host "  依赖已存在，已更新指向"
} else {
  $json.dependencies | Add-Member -NotePropertyName $pluginName -NotePropertyValue $target
  Write-Host "  已加依赖 → $target"
}
[IO.File]::WriteAllText($pj, ($json | ConvertTo-Json -Depth 10), $utf8)

Write-Host "`n  跑 pnpm install 建软链："
Push-Location $profileDir
& pnpm install --prefer-offline 2>&1 | Select-Object -Last 4
Pop-Location
$nmLink = Join-Path $profileDir "node_modules\$pluginName"
Write-Host "  软链: $(if (Test-Path $nmLink) { '✅ ' + $nmLink } else { '❌ 没建成' })"

# ── ③ + ④ cordis.patch.yml ──
Write-Host "`n── ③ cordis.patch.yml ──"
$cy = Join-Path $profileDir 'cordis.patch.yml'
Copy-Item $cy "$cy.bak-$stamp" -Force
Write-Host "  已备份 → cordis.patch.yml.bak-$stamp"
$text = [IO.File]::ReadAllText($cy, $utf8)

# ③ 加挂载项
if ($text -match [regex]::Escape("id: $mountId")) {
  Write-Host "  挂载项已存在，跳过"
} else {
  $block = @"

    - id: $mountId
      name: $pluginName
      config:
        memoryUrl: http://127.0.0.1:8787
        budgetTokens: 2000
        injectEnabled: true
        writeBack: true
"@
  $text = $text.TrimEnd() + "`n" + $block + "`n"
  Write-Host "  ✅ 已加挂载项"
}

# ④ 停用 ask-brain（注释掉，不删除 —— 想恢复取消注释即可）
if ($text -match '(?m)^\s+- id: ask-brain\s*$') {
  $lines = $text -split "`n"
  $out = New-Object System.Collections.Generic.List[string]
  $inBlock = $false
  $inserted = $false
  foreach ($line in $lines) {
    if (-not $inBlock -and $line -match '^\s+- id: ask-brain\s*$') {
      $inBlock = $true
      if (-not $inserted) {
        $out.Add('    # ⚠️ 2026-10-09 停用：架构改为「一个大脑」——DSH 直接用本地部署的模型，')
        $out.Add('    # 不再需要两个模型互相转述（v4.1f 问大脑再把话讲给用户）。')
        $out.Add('    # 代码保留在 dsh-ask-brain 仓库，想恢复就取消下面这几行的注释。')
        $inserted = $true
      }
      $out.Add("    # $line")
      continue
    }
    if ($inBlock) {
      # 块内：只要还有缩进就继续注释；遇到下一个顶层条目就退出
      if ($line -match '^\s{4,}\S' -and $line -notmatch '^\s{4}-\s') {
        $out.Add("    # $line")
        continue
      }
      $inBlock = $false
    }
    $out.Add($line)
  }
  $text = ($out -join "`n")
  Write-Host "  ✅ 已停用 ask-brain（注释保留）"
} else {
  Write-Host "  ask-brain 未挂载或已停用，跳过"
}

[IO.File]::WriteAllText($cy, $text, $utf8)

Write-Host "`n════════ 完成 ════════"
Write-Host "⚠️ 需要重启宿主才生效（用户插件没有热重载）。"
Write-Host "   回滚：把 package.json.bak-$stamp 和 cordis.patch.yml.bak-$stamp 覆盖回去，再 pnpm install。"
