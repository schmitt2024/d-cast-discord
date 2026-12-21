# D-Cast 데스크탑 시작: AI 전용 크롬을 켜고, 디스코드 중계 프로그램을 돌린다. 이 창을 닫으면 멈춰요.
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$Root = $PSScriptRoot
$host.UI.RawUI.WindowTitle = 'D-Cast 데스크탑 (이 창을 닫으면 멈춰요)'

# 이 창이 켜져 있는 동안 컴퓨터가 잠자기로 들어가지 않게 (화면은 꺼져도 됨)
$env:TEMP = $env:TMP = (New-Item -ItemType Directory -Force (Join-Path $Root 'tmp')).FullName # dcast-tmp: C 드라이브가 꽉 차도 되게 임시 파일은 F: 에
Add-Type -Namespace DCast -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'
[DCast.Power]::SetThreadExecutionState([uint32]'0x80000001') | Out-Null

$cfg = @('F:\클라임블룸\dcast.config.json', (Join-Path $Root 'dcast.config.json')) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $cfg) { Write-Host "❌ dcast.config.json 을 못 찾았어요 (F:\클라임블룸 확인)" -ForegroundColor Red; Read-Host; exit }

# 어떤 브라우저를 쓸지: 설정 파일에 "browser": "aside" 이면 Aside, 아니면 크롬
$conf = [IO.File]::ReadAllText($cfg) | ConvertFrom-Json
$useAside = ($conf.browser -eq 'aside')
$port = if ($conf.cdp) { ([uri]$conf.cdp).Port } elseif ($useAside) { 9223 } else { 9222 }
function Test-Chrome { try { Invoke-RestMethod "http://127.0.0.1:$port/json/version" -TimeoutSec 2 | Out-Null; $true } catch { $false } }
# dcast-one: 시작 창이 이미 떠 있으면 하나만 (두 번 켜면 브라우저도 두 개 뜸)
$me = $PID; $others = @(Get-CimInstance Win32_Process -Filter "name='powershell.exe' or name='pwsh.exe'" | Where-Object { $_.ProcessId -ne $me -and $_.CommandLine -match 'start-desktop' })
if ($others.Count) { Write-Host "이미 D-Cast 시작 창이 켜져 있어요. 이 창은 닫을게요." -ForegroundColor Yellow; Start-Sleep 3; exit }
# 전용 프로필 브라우저가 이미 떠 있는데 아직 준비 중이면 새로 켜지 말고 기다린다
$profHint = if ($useAside) { 'aside-profile' } else { 'chrome-profile' }
if (-not (Test-Chrome) -and (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match [regex]::Escape($profHint) })) { for ($i = 0; $i -lt 60 -and -not (Test-Chrome); $i++) { Start-Sleep 1 } }
if (-not (Test-Chrome)) {
  if ($useAside) { $list = @("$env:ProgramFiles\Aside\Application\Aside.exe", "$env:LOCALAPPDATA\Aside\Application\Aside.exe"); $prof = 'aside-profile' }
  else { $list = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"); $prof = 'chrome-profile' }
  $chrome = $list | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $chrome) { Write-Host "❌ 브라우저를 못 찾았어요" -ForegroundColor Red; Read-Host; exit }
  # AI 탭은 D-Cast가 없는 것만 열어요 (여기서 주소를 넘기면 켤 때마다 탭이 5개씩 늘어남)
  $chromeArgs = @("--remote-debugging-port=$port", "--user-data-dir=`"$Root\$prof`"", '--no-first-run',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows')
  Start-Process $chrome -ArgumentList $chromeArgs
  for ($i = 0; $i -lt 60 -and -not (Test-Chrome); $i++) { Start-Sleep 1 }
}
Write-Host "✅ AI 전용 브라우저($(if ($useAside) {'Aside'} else {'크롬'})) 켜짐 — 처음이면 각 탭에서 로그인해 주세요 (평소 크롬과 따로예요)" -ForegroundColor Green
Write-Host "   브라우저 창은 최소화해도 되지만 닫지는 마세요."

while ($true) {
  & "$Root\node\node.exe" "$Root\app\src\main.mjs" $cfg
  $code = $LASTEXITCODE
  if ($code -eq 2 -or $code -eq 3) { Write-Host "설정을 고친 뒤 다시 실행해 주세요." -ForegroundColor Yellow; Read-Host "Enter를 누르면 닫혀요"; break }
  Write-Host "프로그램이 멈춰서 10초 뒤 다시 시작해요… (끄려면 이 창을 닫으세요)" -ForegroundColor Yellow
  Start-Sleep 10
}
