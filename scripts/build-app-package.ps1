# build-app-package.ps1 —— 从源码目录直接打出可发行的 App 包
#
# 用法（在仓库根目录）：
#   pwsh -File scripts/build-app-package.ps1 -OutDir dist
#   pwsh -File scripts/build-app-package.ps1 -OutDir dist -Version 0.1.7
#
# 产物：
#   <OutDir>\app-<id>-<version>.zip         扁平 zip，入口文件在根
#   <OutDir>\app-<id>-<version>.entry.json  市场条目（archive.url 用 {{BASE_URL}} 占位）
#
# 为什么要有这个脚本：
#   * 宿主导出的 .hana-package 在 Windows 上条目名会带反斜杠（assets\icon.svg），
#     ZIP 规范要求正斜杠；HanaAgent 安装侧用 yauzl 的 strictFileNames 解包，遇到
#     反斜杠直接判非法文件名，对外表现为「安装准备失败：Archive could not be read safely.」，
#     而市场侧只比对 sha256/体积，包坏着也照样「验证通过」。
#     所以这里从源码构建，条目名一律正斜杠，并跑一遍宿主同款校验。
#   * 不用 tar -a：它会产生 data descriptor（GP bit 3），宿主解包同样会失败。

param(
  [Parameter(Mandatory = $true)][string]$OutDir,
  [string]$ProjectDir = (Join-Path $PSScriptRoot '..'),
  [string]$Version,
  # 市场登记里审阅过的发布者名，必须与 registry 一致
  [string]$Publisher = 'Swimming Cat'
)

$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.IO.Compression.FileSystem

$ProjectDir = (Resolve-Path -LiteralPath $ProjectDir).Path
# 相对路径按 PowerShell 当前位置展开（.NET 的 File API 不认 PS 的 cd）
if (-not [System.IO.Path]::IsPathRooted($OutDir)) { $OutDir = Join-Path (Get-Location).Path $OutDir }
$manifestPath = Join-Path $ProjectDir 'manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath)) { throw "manifest.json not found in $ProjectDir" }
$manifestText = [System.IO.File]::ReadAllText($manifestPath, $utf8)
$manifest = $manifestText | ConvertFrom-Json
$id = $manifest.id
if (-not $id) { throw 'manifest has no id' }
if (-not $Version) { $Version = $manifest.version }
if (-not $Version) { throw 'no version: pass -Version or set it in manifest.json' }
Write-Output "project  : $ProjectDir"
Write-Output "id       : $id"
Write-Output "version  : $($manifest.version) -> $Version"

# --- 1. 打包时不进包的目录/文件 ---
$excludedDirs = @('.git', '_aux', 'scripts', 'tests', 'node_modules', 'dist')
$excludedFiles = @('.gitignore', '.gitattributes')

# --- 2. 收集文件，manifest.json 单独处理 ---
$files = @()
foreach ($item in Get-ChildItem -LiteralPath $ProjectDir -Recurse -File) {
  $rel = $item.FullName.Substring($ProjectDir.Length + 1) -replace '\\', '/'
  $top = $rel.Split('/')[0]
  if ($excludedDirs -contains $top) { continue }
  if ($excludedFiles -contains $rel) { continue }
  $files += [pscustomobject]@{ Rel = $rel; Full = $item.FullName }
}
$files = $files | Sort-Object Rel
if ($files.Count -eq 0) { throw 'no files to pack' }

if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
$zipPath = Join-Path $OutDir "app-$id-$Version.zip"
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }

# 版本号只写进包内 manifest.json，源码不动
if (-not [regex]::IsMatch($manifestText, '("version"\s*:\s*")')) { throw 'version field not found in manifest.json' }
$manifestOut = [regex]::Replace($manifestText, '("version"\s*:\s*")[^"]*(")', "`${1}$Version`${2}", 1)

# --- 3. 写 zip：条目名一律正斜杠 ---
$fs = [System.IO.File]::Open($zipPath, [System.IO.FileMode]::Create)
$zip = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($f in $files) {
    $entry = $zip.CreateEntry($f.Rel, [System.IO.Compression.CompressionLevel]::Optimal)
    $os = $entry.Open()
    try {
      if ($f.Rel -eq 'manifest.json') {
        $bytes = $utf8.GetBytes($manifestOut)
        $os.Write($bytes, 0, $bytes.Length)
      } else {
        $src = [System.IO.File]::OpenRead($f.Full)
        try { $src.CopyTo($os) } finally { $src.Dispose() }
      }
    } finally { $os.Dispose() }
  }
} finally {
  $zip.Dispose(); $fs.Dispose()
}

# --- 4. 自检：不能有 data descriptor；条目名不能含反斜杠/绝对路径/.. ---
$head = [System.IO.File]::ReadAllBytes($zipPath)[0..7]
$flag = $head[6] -bor ($head[7] -shl 8)
if (($flag -band 0x0008) -ne 0) { throw ("data descriptor present: 0x{0:X4}" -f $flag) }

$verify = Join-Path $PSScriptRoot 'verify-package.cjs'
if (Test-Path -LiteralPath $verify) {
  $out = & node $verify $zipPath
  Write-Output $out
  if ($LASTEXITCODE -ne 0) { throw 'package verification failed' }
}

$sha = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
$size = (Get-Item -LiteralPath $zipPath).Length

# --- 5. 市场条目 entry.json ---
$entry = [ordered]@{
  kind        = 'app'
  id          = $id
  name        = $manifest.name
  publisher   = $Publisher
  description = $manifest.description
  version     = $Version
  permissions = @($manifest.capabilities | ForEach-Object { [ordered]@{ capability = $_ } })
  compatibility = [ordered]@{ minAppVersion = $manifest.minAppVersion }
  icon        = $manifest.icon
  archive     = [ordered]@{
    url    = "{{BASE_URL}}/app-$id-$Version.zip"
    sha256 = $sha
    size   = $size
    format = 'zip'
  }
}
$entryPath = Join-Path $OutDir "app-$id-$Version.entry.json"
[System.IO.File]::WriteAllText($entryPath, ($entry | ConvertTo-Json -Depth 8), $utf8)

Write-Output "zip      : $zipPath"
Write-Output "zip size : $size bytes (entries $($files.Count), gp flag 0x$('{0:X4}' -f $flag))"
Write-Output "SHA256   : $sha"
Write-Output "entry    : $entryPath"
