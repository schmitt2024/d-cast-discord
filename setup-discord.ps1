# 엔디캐스트 디스코드 서버 자동 준비 (윈도우 PowerShell)
#  - 'AI 허브' 카테고리와 채널 7개(지휘실·perplexity·grok·chatgpt·gemini·muse·pickle)를 만든다(이미 있으면 그대로 쓴다)
#  - 채널마다 웹후크를 만들어 AI가 자기 이름으로 말하게 한다
#  - dcast.config.json(설정 파일)을 이 폴더에 만든다 → 공폰 연결 후: bash dcast.sh config dcast.config.json
# 실행: 이 파일을 오른쪽 클릭 → "PowerShell에서 실행"
#   또는 PowerShell 창에서: powershell -ExecutionPolicy Bypass -File .\setup-discord.ps1
# 봇 토큰은 이 PC에서만 입력되고 discord.com으로만 보내진다. 설정 파일에 저장되니 그 파일은 아무에게도 보내지 말 것.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$Api = 'https://discord.com/api/v10'
if ($env:DCAST_DISCORD_API) { $Api = $env:DCAST_DISCORD_API }   # 시험용
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Out = Join-Path $Here 'dcast.config.json'

$CategoryName = 'AI 허브'
$Main = '지휘실'
$Panels = [ordered]@{ perplexity = 'perplexity'; grok = 'grok'; chatgpt = 'chatgpt'; gemini = 'gemini'; muse = 'muse'; pickle = 'pickle' }

function Fail($msg) {
  Write-Host ""
  Write-Host "❌ $msg" -ForegroundColor Red
  Read-Host "엔터를 누르면 창이 닫혀요"
  exit 1
}

function Call($method, $path, $body) {
  $h = @{ Authorization = "Bot $script:Token"; 'User-Agent' = 'DiscordBot (https://github.com/TangSooYuk/d-cast, 1.0)' }
  for ($i = 0; $i -lt 4; $i++) {
    try {
      if ($null -ne $body) {
        $json = $body | ConvertTo-Json -Depth 10 -Compress
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
        $r = Invoke-RestMethod -Method $method -Uri "$Api$path" -Headers $h -Body $bytes -ContentType 'application/json; charset=utf-8'
      } else {
        $r = Invoke-RestMethod -Method $method -Uri "$Api$path" -Headers $h
      }
      return $r   # 변수에 담았다 돌려줘야 목록이 한 건씩 풀린다(PowerShell 7은 목록을 한 덩어리로 줌)
    } catch {
      $code = 0
      if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
      if ($code -eq 429) { Start-Sleep -Seconds 2; continue }
      if ($code -eq 401) { Fail "토큰이 틀렸어요. 개발자 포털 → 봇 → '토큰 재설정'으로 새 토큰을 받아 다시 실행해 주세요." }
      if ($code -eq 403) { Fail "봇 권한이 부족해요. 채널 관리·웹후크 관리 권한이 있는 초대 주소로 봇을 다시 초대한 뒤 실행해 주세요." }
      throw
    }
  }
  Fail "디스코드가 잠시 요청을 막았어요. 1분 뒤 다시 실행해 주세요."
}

Write-Host "=== 엔디캐스트 디스코드 서버 준비 ===" -ForegroundColor Cyan
Write-Host "개발자 포털 → 봇 → '토큰 재설정'으로 받은 토큰을 붙여 넣으세요(화면에는 안 보여요)."
if ($env:DCAST_TEST_TOKEN) { $script:Token = $env:DCAST_TEST_TOKEN }   # 시험용
else {
  $sec = Read-Host "봇 토큰" -AsSecureString
  $script:Token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)).Trim()
}
if ($script:Token.Length -lt 20) { Fail "토큰이 비었거나 너무 짧아요." }

# 1. 봇이 들어가 있는 서버 고르기
$guilds = @(Call GET '/users/@me/guilds' $null)
if ($guilds.Count -eq 0) { Fail "봇이 들어간 서버가 없어요. 봇 초대 주소로 먼저 서버에 초대해 주세요." }
$guild = $guilds | Where-Object { $_.name -like '*디캐스트*' -or $_.name -like '*캐스트*' } | Select-Object -First 1
if (-not $guild) {
  if ($guilds.Count -eq 1) { $guild = $guilds[0] }
  else {
    for ($i = 0; $i -lt $guilds.Count; $i++) { Write-Host "  $($i + 1). $($guilds[$i].name)" }
    $n = [int](Read-Host "몇 번 서버에 만들까요?")
    $guild = $guilds[$n - 1]
  }
}
Write-Host "서버: $($guild.name)" -ForegroundColor Green
$g = Call GET "/guilds/$($guild.id)" $null
$ownerId = [string]$g.owner_id

# 2. 카테고리와 채널(이미 있으면 그대로 사용)
$channels = @(Call GET "/guilds/$($guild.id)/channels" $null)
$cat = $channels | Where-Object { $_.type -eq 4 -and $_.name -eq $CategoryName } | Select-Object -First 1
if (-not $cat) {
  $cat = Call POST "/guilds/$($guild.id)/channels" @{ name = $CategoryName; type = 4 }
  Write-Host "  + 카테고리 '$CategoryName' 만듦"
}

function Ensure-Channel($name, $topic) {
  $c = $script:channels | Where-Object { $_.type -eq 0 -and $_.name -eq $name } | Select-Object -First 1
  if ($c) { Write-Host "  = #$name (이미 있음)"; return $c }
  Start-Sleep -Milliseconds 400
  $c = Call POST "/guilds/$($script:guild.id)/channels" @{ name = $name; type = 0; parent_id = [string]$script:cat.id; topic = $topic }
  Write-Host "  + #$name 만듦"
  return $c
}

function Ensure-Webhook($channelId) {
  $hooks = @(Call GET "/channels/$channelId/webhooks" $null)
  $w = $hooks | Where-Object { $_.name -eq '엔디캐스트' -and $_.token } | Select-Object -First 1
  if (-not $w) { Start-Sleep -Milliseconds 400; $w = Call POST "/channels/$channelId/webhooks" @{ name = '엔디캐스트' } }
  return "https://discord.com/api/webhooks/$($w.id)/$($w.token)"
}

$mainCh = Ensure-Channel $Main '사장님 ↔ 리더 Claude. 일을 맡기면 패널에게 나눠 주고 정리해서 보고합니다. 명령: !status !check !stats !full 이름 !on 이름 !off 이름'
$cfg = [ordered]@{
  platform   = 'discord'
  hubToken   = $script:Token
  chatId     = [string]$mainCh.id
  ownerIds   = @($ownerId)
  webhookUrl = (Ensure-Webhook $mainCh.id)
  lead       = 'duet'
  maxHops    = 4
  timeoutSec = 150
  agents     = [ordered]@{}
}
$topics = @{ perplexity = '출처 있는 검색·사실 확인'; grok = '실시간 뉴스·X 트렌드'; chatgpt = '카피·아이디어·두 번째 의견'; gemini = '구글 서비스·긴 자료 요약'; muse = '쇼핑·여행·생활 계획'; pickle = '실행 담당(전화·예약·주문) — 기본으로 꺼 둠' }
foreach ($id in $Panels.Keys) {
  $ch = Ensure-Channel $Panels[$id] $topics[$id]
  $a = [ordered]@{ panel = [string]$ch.id; panelWebhook = (Ensure-Webhook $ch.id) }
  if ($id -eq 'pickle') { $a.enabled = $false }
  $cfg.agents[$id] = $a
}
$cfg.schedule = @(
  [ordered]@{ at = '07:30'; text = '@그록 @퍼플렉시티 오늘 네이버·X에서 뜨는 이슈 5개를 출처와 함께 정리해 줘. 블로그 글감으로 쓸 만한 것엔 ★ 표시' },
  [ordered]@{ at = '21:00'; text = '오늘 패널들이 모은 이슈 중 블로그와 인스타에 맞는 글감을 골라 제목·소제목·핵심 3줄로 초안을 만들어 줘' }
)

# 3. 설정 파일 저장(BOM 없는 UTF-8)
$json = $cfg | ConvertTo-Json -Depth 10
[System.IO.File]::WriteAllText($Out, $json, (New-Object System.Text.UTF8Encoding $false))

Write-Host ""
Write-Host "✅ 끝났어요!" -ForegroundColor Green
Write-Host "  서버: $($guild.name) / 카테고리: $CategoryName / 채널 7개 + 웹후크 준비"
Write-Host "  주인(사장님) ID: $ownerId"
Write-Host "  설정 파일: $Out"
Write-Host "  ⚠ 이 파일에는 봇 토큰과 웹후크 주소가 들어 있어요. 채팅·메일로 보내지 마세요."
Write-Host "  다음: 공폰 연결 후  bash dcast.sh config dcast.config.json"
if (-not $env:DCAST_TEST_TOKEN) { Read-Host "엔터를 누르면 창이 닫혀요" }
