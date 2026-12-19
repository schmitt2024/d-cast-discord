# D-Cast 데스크탑 설치 — 압축을 푼 폴더에서 실행:
#   powershell -ExecutionPolicy Bypass -File ".\install-desktop.ps1"
param([string]$Root = 'F:\dcast-desktop')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$here = $PSScriptRoot
Write-Host "=== D-Cast 데스크탑 설치 ===" -ForegroundColor Cyan

if (-not (Test-Path (Split-Path $Root -Qualifier))) { $Root = Join-Path $env:LOCALAPPDATA 'dcast-desktop' }
New-Item -ItemType Directory -Force -Path $Root | Out-Null
Write-Host "설치 위치: $Root"

# 1) 프로그램 파일 복사
$app = Join-Path $Root 'app'
if (Test-Path $app) { Remove-Item -Recurse -Force $app }
Copy-Item -Recurse (Join-Path $here 'app') $app
Copy-Item -Force (Join-Path $here 'start-desktop.ps1') $Root
Write-Host "✅ 프로그램 복사 완료"

# 2) Node.js (설치 없이 폴더에 풀어서 씀)
$node = Join-Path $Root 'node\node.exe'
if (-not (Test-Path $node)) {
  Write-Host "Node.js 내려받는 중… (약 30MB)"
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $index = Invoke-RestMethod 'https://nodejs.org/dist/index.json'
  $ver = ($index | Where-Object { $_.version -like 'v22.*' -and $_.files -contains 'win-x64-zip' } | Select-Object -First 1).version
  $zip = Join-Path $Root "node-$ver.zip"
  Invoke-WebRequest "https://nodejs.org/dist/$ver/node-$ver-win-x64.zip" -OutFile $zip -UseBasicParsing
  Expand-Archive $zip -DestinationPath $Root -Force
  Rename-Item (Join-Path $Root "node-$ver-win-x64") 'node'
  Remove-Item $zip
}
Write-Host "✅ Node.js 준비: $(& $node -v)"

# 3) 크롬 찾기
$chrome = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($chrome) { Write-Host "✅ 크롬: $chrome" } else { Write-Host "⚠️ 크롬을 못 찾았어요. 크롬을 먼저 설치해 주세요." -ForegroundColor Yellow }

# 4) 설정 파일 확인 + 피클 웹 주소
$cfgPath = @('F:\클라임블룸\dcast.config.json', (Join-Path $Root 'dcast.config.json')) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $cfgPath) {
  Write-Host "⚠️ dcast.config.json 이 없어요. setup-discord.ps1 을 먼저 실행해 주세요." -ForegroundColor Yellow
} else {
  Write-Host "✅ 설정 파일: $cfgPath"
  $url = Read-Host "피클 웹 주소가 있으면 붙여 넣으세요 (없으면 그냥 Enter)"
  if ($url -match '^https://') {
    $raw = [IO.File]::ReadAllText($cfgPath)
    $cfg = $raw | ConvertFrom-Json
    if (-not $cfg.agents.pickle) { $cfg.agents | Add-Member -NotePropertyName pickle -NotePropertyValue ([pscustomobject]@{}) }
    $cfg.agents.pickle | Add-Member -Force -NotePropertyName url -NotePropertyValue $url.Trim()
    $cfg.agents.pickle | Add-Member -Force -NotePropertyName enabled -NotePropertyValue $true
    Copy-Item $cfgPath "$cfgPath.bak" -Force
    [IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding $false))
    Write-Host "✅ 피클 주소 저장 (피클은 '@피클'로 직접 부를 때만 움직여요)"
  }
}

# 5) 바탕화면 바로가기
$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'D-Cast 데스크탑.lnk'
$sh = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$sh.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$sh.Arguments = "-ExecutionPolicy Bypass -File `"$Root\start-desktop.ps1`""
$sh.WorkingDirectory = $Root
if ($chrome) { $sh.IconLocation = "$chrome,0" }
$sh.Save()
Write-Host "✅ 바탕화면에 'D-Cast 데스크탑' 아이콘을 만들었어요" -ForegroundColor Green
Write-Host ""
Write-Host "다음: 바탕화면의 'D-Cast 데스크탑'을 더블클릭 → 뜨는 크롬 창에서 각 AI 사이트에 로그인 (처음 한 번만)"
Read-Host "Enter를 누르면 닫혀요"
