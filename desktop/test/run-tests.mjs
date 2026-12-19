// 전체 흐름 시험: 가짜 디스코드 + 가짜 AI 사이트 5개 + 진짜 크롬(CDP)
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { api } from '../src/discord.mjs';
import { App } from '../src/main.mjs';
import { Router, brief } from '../src/router.mjs';
import { diffBody } from '../src/sites.mjs';

import { makeFetch } from './report-fixtures.mjs';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0;
const ok = (c, m) => { console.log((c ? 'OK  ' : 'FAIL') + ' ' + m); if (!c) fails++; };

// ---------- 단위 ----------
{
  const r = new Router([{ id: 'claude', name: '클로드', aliases: ['클로드', 'duet'], role: 'r', enabled: true },
    { id: 'grok', name: '그록', aliases: ['그록'], role: 'r', enabled: true },
    { id: 'pickle', name: '피클', aliases: ['피클'], role: 'r', enabled: true, guarded: true }], 'duet');
  ok(r.targetsForUser('안녕').map(a => a.id).join() === 'claude', '아무도 안 부르면 리더(duet→클로드)');
  ok(r.targetsForUser('@모두 hi').map(a => a.id).join() === 'claude,grok', '@모두에 피클 빠짐');
  ok(r.targetsForUser('@피클 일정').map(a => a.id).join() === 'pickle', '피클은 직접 부르면 됨');
  ok(r.handoffs(r.find('claude'), '좋아\n@그록 X 반응 봐줘\n끝').length === 1, '줄 맨 앞 @이름 넘기기');
  ok(brief('요약: 결론 A\n\n긴 내용', 100) === '[요약] 결론 A', '요약 뽑기');
  ok(diffBody('머리 꼬리', '머리 규칙 첫줄 질문문장 답이에요 꼬리', '규칙\n첫줄\n질문문장') === '답이에요 꼬리', '화면 비교로 새 글 뽑기(줄바꿈이 사라져도)');
}

// ---------- 가짜 AI 사이트 ----------
const page = (kind, name, reply) => `<!doctype html><meta charset=utf-8><body><h1>${name}</h1><style>.answer,.x{white-space:pre-wrap}</style><div id=log></div>
${kind === 'edit' ? '<div id=in contenteditable=true style="min-height:40px;border:1px solid"></div>' : '<textarea id=in rows=3 cols=60></textarea>'}
<button id=stop style="display:none" aria-label="Stop">stop</button>
<script>
const inp=document.getElementById('in'), log=document.getElementById('log'), stop=document.getElementById('stop');
inp.addEventListener('paste',e=>{e.preventDefault();inp.innerText=e.clipboardData.getData('text/plain');});
inp.addEventListener('keydown',e=>{ if(e.key!=='Enter'||e.shiftKey) return; e.preventDefault();
  const q=(inp.value??inp.innerText)||inp.innerText; if(!q.trim()) return; inp.value!==undefined?inp.value='':0; inp.innerText='';
  const u=document.createElement('div'); u.className='user'; u.textContent=q; log.appendChild(u);
  const a=document.createElement('div'); a.className='${kind === 'nosel' ? 'x' : 'answer'}'; log.appendChild(a);
  const full=${JSON.stringify(reply)}.replace('{N}', q.length).replace('{REQ}', q.includes('정리 요청]')?'정리본':'일반'); let i=0; stop.style.display='';
  const t=setInterval(()=>{ i+=6; a.textContent=full.slice(0,i); if(i>=full.length){clearInterval(t); setTimeout(()=>stop.style.display='none',300);} },150);
});
</script>`;
const SITES = {
  claude: ['edit', '클로드', '요약: 클로드 답({REQ}) 글자수 {N}\n\n전문 내용입니다.'],
  chatgpt: ['area', '챗지피티', '챗지피티 답 {N}'],
  gemini: ['nosel', '제미나이', '제미나이 화면비교 답'],
  perplexity: ['area', '퍼플렉시티', '퍼플 답입니다\n@그록 X 반응도 봐줘'],
  grok: ['area', '그록', '그록 답: X 반응 좋음'],
};
const servers = [];
const urls = {};
let port = 47100;
for (const [id, [kind, name, reply]] of Object.entries(SITES)) {
  const p = port++;
  const s = http.createServer((q, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(page(kind, name, reply)); }).listen(p, '127.0.0.1');
  servers.push(s); urls[id] = `http://127.0.0.1:${p}/`;
}

// ---------- 가짜 디스코드 ----------
const MAIN = '1000000000000000001', PANEL_P = '1000000000000000002', PANEL_G = '1000000000000000003', OWNER = '1583629213389291541';
let seq = 1583629213389291600n;
const msgs = { [MAIN]: [], [PANEL_P]: [], [PANEL_G]: [] };
const posted = [], deleted = [], edits = [], made = [];
const dsrv = http.createServer((q, res) => {
  let body = '';
  q.on('data', c => body += c);
  q.on('end', () => {
    const m = q.url.match(/^\/api\/v10\/channels\/(\d+)\/(messages|typing)/);
    res.setHeader('content-type', 'application/json');
    if (q.headers.authorization !== 'Bot test-token') { res.statusCode = 401; return res.end('{}'); }
    if (q.method === 'GET' && q.url === `/api/v10/channels/${MAIN}`) return res.end(JSON.stringify({ id: MAIN, guild_id: '77', parent_id: '88' }));
    if (q.method === 'POST' && q.url === '/api/v10/guilds/77/channels') { const b = JSON.parse(body); made.push(b); return res.end(JSON.stringify({ id: '1000000000000000010' })); }
    if (!m) { res.statusCode = 404; return res.end('{}'); }
    const ch = m[1];
    if (m[2] === 'typing') { res.statusCode = 204; return res.end(); }
    if (q.method === 'GET') {
      const u = new URL(q.url, 'http://x');
      const after = BigInt(u.searchParams.get('after') || 0);
      let list = (msgs[ch] || []).filter(x => BigInt(x.id) > after);
      if (!u.searchParams.get('after')) list = list.slice(-Number(u.searchParams.get('limit')));
      return res.end(JSON.stringify(list.slice().reverse()));
    }
    const mid = (q.url.match(/messages\/(\d+)/) || [])[1];
    if (q.method === 'DELETE') { deleted.push(mid); msgs[ch] = (msgs[ch] || []).filter(x => x.id !== mid); res.statusCode = 204; return res.end(); }
    const b = JSON.parse(body || '{}');
    if (q.method === 'PATCH') { edits.push({ ch, id: mid, text: b.content }); return res.end(JSON.stringify({ id: mid })); }
    const text = b.content || (b.embeds || []).map(e => (e.author?.name ? e.author.name + '\n' : '') + e.description).join('\n');
    posted.push({ ch, text, pings: b.allowed_mentions });
    const id = String(seq++);
    (msgs[ch] ||= []).push({ id, type: 0, content: text, author: { id: '9', bot: true } });
    res.end(JSON.stringify({ id }));
  });
}).listen(47199, '127.0.0.1');
api.base = 'http://127.0.0.1:47199/api/v10';
const userSays = (ch, text, uid = OWNER) => msgs[ch].push({ id: String(seq++), type: 0, content: text, author: { id: uid, username: 'u' } });
msgs[MAIN].push({ id: String(seq++), type: 0, content: '옛날 글', author: { id: OWNER } });

// ---------- 크롬 ----------
const exe = process.env.CHROME || '/opt/pw-browsers/chromium';
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'dcast-prof-'));
const chrome = spawn(exe, ['--headless=new', '--no-sandbox', '--remote-debugging-port=47222', `--user-data-dir=${prof}`, '--disable-background-timer-throttling', 'about:blank'], { stdio: 'ignore' });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcast-cfg-'));
const cfgPath = path.join(dir, 'dcast.config.json');
fs.writeFileSync(cfgPath, '\uFEFF' + JSON.stringify({
  platform: 'discord', hubToken: 'test-token', chatId: MAIN, ownerIds: [OWNER], lead: 'duet', maxHops: 4, timeoutSec: 40, stableSec: 1.5,
  agents: {
    duet: { url: urls.claude, selectors: { input: '#in', answer: '.answer', stop: '#stop' } },
    chatgpt: { url: urls.chatgpt, selectors: { input: '#in', answer: '.answer', stop: '#stop' } },
    gemini: { url: urls.gemini, selectors: { input: '#in', answer: '', stop: '#stop' } },
    perplexity: { url: urls.perplexity, panel: PANEL_P, selectors: { input: '#in', answer: '.answer', stop: '#stop' } },
    grok: { url: urls.grok, panel: PANEL_G, selectors: { input: '#in', answer: '.answer', stop: '#stop' } },
    muse: { panel: '1000000000000000004' },
    pickle: { enabled: false },
  },
  schedule: [{ at: '00:00', text: '@챗지피티 일정 시험' }],
}));

const feedState = { more: false };
const app = new App(cfgPath, { cdp: 'http://127.0.0.1:47222', pollMs: 300, fetchText: makeFetch(feedState), noSeed: true });
const waitFor = async (fn, ms, what) => { const until = Date.now() + ms; while (Date.now() < until) { if (fn()) return true; await sleep(250); } console.log('  (기다림 끝:', what, ')'); return false; };
const has = (ch, re) => posted.some(p => p.ch === ch && re.test(p.text));
try {
  const run = app.run();
  run.catch(e => { console.log('run 오류', e); fails++; });
  ok(await waitFor(() => has(MAIN, /데스크탑 시작/), 30000, '시작'), '시작 알림');
  ok(app.agents.find(a => a.id === 'muse').enabled === false, '주소 없는 뮤즈는 꺼짐');
  ok(!has(MAIN, /옛날 글/), '옛날 글은 처리 안 함');
  // 일정은 첫 확인 때 바로 (00:00이 30분 넘게 지났으면 건너뜀)
  const late = new Date().getHours() * 60 + new Date().getMinutes() > 30;
  if (!late) ok(await waitFor(() => has(MAIN, /일정 시험/), 15000, '일정'), '정해진 시간 일');
  else ok(!has(MAIN, /정해진 시간/), '늦은 일정은 건너뜀');

  userSays(MAIN, '안녕 클로드');
  ok(await waitFor(() => has(MAIN, /\[요약\] 클로드 답\(일반\)/), 40000, '리더'), '그냥 쓰면 클로드 답(요약만 + 전문 안내)');
  ok(has(MAIN, /!full 클로드/), '전문 보기 안내');

  userSays(MAIN, '남이 쓴 글', '42');
  userSays(MAIN, '@퍼플렉시티 @제미나이 오늘 이슈');
  ok(await waitFor(() => has(PANEL_P, /퍼플 답입니다/), 40000, '퍼플'), '퍼플 답은 퍼플 패널에 전문');
  ok(await waitFor(() => has(MAIN, /퍼플렉시티 → <#/), 5000, '포인터'), '지휘실엔 한 줄 안내');
  ok(await waitFor(() => has(MAIN, /제미나이 화면비교 답/), 40000, '제미나이') && !has(MAIN, /제미나이\n\[엔디캐스트/), '답 칸 선택자 없어도 화면 비교로 답만 가져옴');
  ok(await waitFor(() => has(PANEL_G, /그록 답/), 40000, '그록'), '퍼플이 @그록 넘김 → 그록 패널');
  ok(await waitFor(() => has(MAIN, /정리본/), 60000, '정리'), '2명 이상이면 클로드가 정리');
  ok(!posted.some(p => /남이 쓴 글/.test(p.text)), '주인 아닌 사람 글 무시');

  const before = posted.length;
  userSays(PANEL_G, '패널에서 직접');
  ok(await waitFor(() => posted.slice(before).some(p => p.ch === PANEL_G && /그록 답/.test(p.text)), 40000, '패널'), '패널 채널 글은 그 AI만');
  ok(!posted.slice(before).some(p => p.ch === MAIN), '패널 대화는 지휘실에 안 올라감');

  userSays(MAIN, '!off 그록'); userSays(MAIN, '!status');
  ok(await waitFor(() => has(MAIN, /그록: 꺼짐/), 10000, 'status'), '!off / !status');
  userSays(MAIN, '!on 뮤즈');
  ok(await waitFor(() => has(MAIN, /웹 주소가 설정에 없어요/), 10000, 'on muse'), '주소 없는 AI 켜기 거절');
  userSays(MAIN, '!url 피클 ' + urls.grok);
  ok(await waitFor(() => has(MAIN, /피클 주소 저장 \+ 켬/), 15000, 'url'), '!url 로 피클 주소 넣기');
  ok(app.router.targetsForUser('@모두 hi').every(a => a.id !== 'pickle'), '주소 넣어도 @모두에는 피클 빠짐');
  userSays(MAIN, '!check');
  ok(await waitFor(() => has(MAIN, /✅ 챗지피티 — 정상/), 30000, 'check'), '!check 점검');
  userSays(MAIN, '!full 퍼플');
  ok(await waitFor(() => posted.filter(p => p.ch === MAIN && /^퍼플 답입니다\n@그록/.test(p.text)).length > 0, 10000, 'full'), '!full 전문');
  userSays(MAIN, '!사용량');
  ok(await waitFor(() => has(MAIN, /📊 AI 사용량[\s\S]*클로드\*\* \(Max 5x\) 🟢 █*░+ \d+%[\s\S]*퍼플렉시티/), 10000, 'usage'), '!사용량 에 AI별 % 막대');
  userSays(MAIN, '!한도 퍼플 2 5');
  ok(await waitFor(() => has(MAIN, /퍼플렉시티 한도: 5시간에 2번 — 지금 \S+ █*░* \d+%/), 10000, 'quota'), '!한도 로 한도 바꾸기');
  app.usage.block('chatgpt');
  userSays(MAIN, '@챗지피티 막혔니');
  ok(await waitFor(() => has(MAIN, /챗지피티: 🔴 사용 한도에 걸려 쉬는 중/), 10000, 'blocked'), '막힌 AI는 안 보내고 안내');
  userSays(MAIN, '!한도 챗지피티 풀기');
  ok(await waitFor(() => has(MAIN, /챗지피티 막힘 표시를 풀었어요/), 10000, 'unblock'), '!한도 이름 풀기');
  ok(has(PANEL_P, /📊 실시간 사용량[\s\S]*퍼플렉시티\*\* \(/), '퍼플 채널에 실시간 사용량 판');
  ok(has('1000000000000000004', /📊 실시간 사용량[\s\S]*뮤즈\*\* \(토큰 10억\) ∞ 무제한/), '꺼진 뮤즈 채널에도 사용량 판');
  ok(deleted.length > 0, '답이 오면 옛 판을 지우고 새 판을 맨 아래로');
  const lastP = (msgs[PANEL_P] || []).at(-1);
  ok(lastP && /📊 실시간 사용량/.test(lastP.content), '퍼플 채널 맨 아래 글이 사용량 판');
  ok(msgs[PANEL_P].filter(x => /📊 실시간 사용량/.test(x.content)).length === 1, '판은 채널마다 하나만');
  userSays(MAIN, '!보고창');
  ok(await waitFor(() => has(MAIN, /📊 보고창: <#1000000000000000010>/), 10000, 'make ch') && made[0]?.name === '📊보고창' && made[0]?.parent_id === '88', '!보고창 만 쓰면 같은 분류에 채널을 만들어 줌');
  const REPORT = '1000000000000000009';
  userSays(MAIN, `!보고창 <#${REPORT}>`);
  ok(await waitFor(() => has(MAIN, /📊 보고창: <#1000000000000000009>/), 10000, 'report ch'), '!보고창 #채널 로 보고창 정하기');
  userSays(MAIN, '!블로그 꿈의 세상 dream-ledger.blogspot.com');
  ok(await waitFor(() => has(MAIN, /📝 보고창에 연결했어요: 🟢 \*\*꿈의 세상\*\* — 총 128편/), 10000, 'blog add'), '!블로그 이름(띄어쓰기 포함) 주소');
  userSays(MAIN, '!유튜브 클라임블룸 https://www.youtube.com/@climbloom');
  ok(await waitFor(() => has(MAIN, /▶️ 보고창에 연결했어요: .*클라임블룸\*\* — 최근 7일 영상 1개/), 10000, 'yt add'), '!유튜브 @채널 주소 → 채널 번호 찾아 연결');
  ok(await waitFor(() => (msgs[REPORT] || []).some(x => /블로그 1개[\s\S]*꿈의 세상[\s\S]*유튜브 1개[\s\S]*조회 1,234/.test(x.content)), 10000, 'board'), '보고창에 현황판');
  ok(!has(REPORT, /🆕/), '처음 연결할 땐 옛 글을 새 글로 안 알림');
  feedState.more = true; await app.refreshReport();
  ok(has(REPORT, /🆕 📝 새 글 · \*\*꿈의 세상\*\*\n「1151회 새 기록」/), '새 글이 올라오면 보고창에 알림');
  ok(/📊 \*\*블로그·유튜브 보고창/.test((msgs[REPORT] || []).at(-1)?.content || ''), '현황판은 늘 맨 아래');
  ok((msgs[REPORT] || []).filter(x => /📊 \*\*블로그·유튜브 보고창/.test(x.content)).length === 1, '현황판은 하나만');
  userSays(MAIN, '유트브\n@climbloom2');
  ok(await waitFor(() => has(MAIN, /🤖 알아들었어요 → `!유튜브 climbloom2 @climbloom2`/) && has(MAIN, /▶️ 보고창에 연결했어요: .*climbloom2/), 15000, 'natural'), '! 없이 「유튜브 @채널」만 써도 알아듣고 연결');
  ok(!has(MAIN, /클로드 답\(일반\)[\s\S]*climbloom2/), '그 말은 AI에게 질문으로 안 넘어감');
  // 주소만 여러 줄 붙여넣기 (200자 넘음, '블로그'라는 말도 없음) → 하나씩 확인해서 한 번에 정리
  userSays(MAIN, 'https://benefitory.endic-shu.com/\nhttps://kor.endic-shu.com/\nhttps://dream-ledger.blogspot.com/\nhttps://note720.blogspot.com/\nhttps://nope.example/\nhttps://journey.endic-shu.com/\nhttps://wander.endic-shu.com/ 이거 체크해서 정리해줘');
  ok(await waitFor(() => has(MAIN, /📋 \*\*확인 결과\*\* — 7개 중 ✅ 5 · ⏭️ 1 · ❌ 1/), 15000, 'batch'), '주소만 붙여넣어도 알아듣고 연결됨/이미 있음/실패로 한 번에 정리');
  ok(has(MAIN, /⏭️ \*\*이미 연결돼 있음\*\*: 꿈의 세상/) && has(MAIN, /❌ \*\*nope\*\*/) && has(MAIN, /칠이공 노트/) && has(MAIN, /Wander Korea-log/), '아는 블로그는 한글 이름, 이미 있는 건 건너뜀');
  ok(app.report.find('꿈의 세상') && app.report.find('칠이공 노트') && app.report.find('kor'), '보고창 목록에 들어감');
  userSays(MAIN, '블로그 현황 체크해줘');
  ok(await waitFor(() => has(MAIN, /🤖 알아들었어요 → `!보고창`/), 10000, 'status'), '「블로그 현황 체크해줘」→ 보고창 새로 읽기');
  app.report.s.seeded = true; await app.seedReport();
  ok(await waitFor(() => has(MAIN, /📋 \*\*블로그 주소 자동 연결\*\*/), 10000, 'seed2'), '예전에 준비했으면 새로 알게 된 블로그만 자동 연결해 정리');
  ok(app.report.find('player') && app.report.find('endic-shu'), '자동 연결: player, endic-shu');
  app.report.s.seeded = false; app.report.s.items = []; await app.seedReport();
  ok(has(MAIN, /📊 보고창을 준비했어요: <#\d+>/) && has(MAIN, /📋 \*\*블로그·유튜브 연결\*\* — 10개 중 ✅ 10/), '처음 켤 때 보고창 준비 + 블로그·유튜브 10개 미리 연결');
  ok(app.report.s.items.filter(i => i.feed.includes('UCabcdefghijklmnopqrstuv')).length === 1, '같은 채널은 이름이 달라도 한 번만');
  userSays(MAIN, '!블로그 없는곳 https://nope.example');
  ok(await waitFor(() => has(MAIN, /⚠️ 없는곳 연결 실패: 글 목록\(RSS\)을 못 찾았어요/), 10000, 'bad'), '잘못된 주소는 실패 안내');
  ok(posted.every(p => p.pings && p.pings.parse.length === 0), '알림(멘션) 안 울림');
  ok(JSON.parse(fs.readFileSync(path.join(dir, 'dcast-desktop.state.json'), 'utf8')).last[MAIN] > '1583629213389291600', '마지막 글 ID 저장(큰 숫자 그대로)');
} finally {
  app.stopped = true;
  await sleep(500);
  try { await app.browser?.close(); } catch {}
  chrome.kill(); dsrv.close(); servers.forEach(s => s.close());
  if (fails) for (const p of posted) console.log('  >', p.ch.slice(-1), JSON.stringify(p.text.slice(0, 160)));
  console.log(fails ? `\n${fails}개 실패` : '\nALL OK');
  process.exit(fails ? 1 : 0);
}
