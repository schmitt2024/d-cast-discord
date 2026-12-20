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
import { Google } from '../src/google.mjs';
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
const posted = [], deleted = [], edits = [], made = [], patched = [];
const dsrv = http.createServer((q, res) => {
  let body = '';
  q.on('data', c => body += c);
  q.on('end', () => {
    const m = q.url.match(/^\/api\/v10\/channels\/(\d+)\/(messages|typing)/);
    res.setHeader('content-type', 'application/json');
    if (q.headers.authorization !== 'Bot test-token') { res.statusCode = 401; return res.end('{}'); }
    if (q.method === 'GET' && q.url === `/api/v10/channels/${MAIN}`) return res.end(JSON.stringify({ id: MAIN, guild_id: '77', parent_id: '88' }));
    if (q.method === 'POST' && q.url === '/api/v10/guilds/77/channels') { const b = JSON.parse(body); made.push(b); return res.end(JSON.stringify({ id: String(1000000000000000010n + BigInt(made.length - 1)) })); }
    const cm = q.url.match(/^\/api\/v10\/channels\/(\d+)$/);
    if (q.method === 'PATCH' && cm) { patched.push({ id: cm[1], ...JSON.parse(body) }); return res.end('{}'); }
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
// 가짜 구글: 로그인 표 · 서치 콘솔 · 애드센스
const gDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcast-g-')), dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcast-dl-')), opened = [];
const J = (o, st = 200) => ({ ok: st < 300, status: st, json: async () => o });
const gFetch = async (url, o = {}) => {
  if (url.startsWith('https://oauth2.googleapis.com/token')) { const f = new URLSearchParams(o.body); return f.get('client_secret') === 'sec' ? J({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 }) : J({ error: 'invalid_client' }, 401); }
  if (o.headers?.Authorization !== 'Bearer at') return J({ error: { message: 'no auth' } }, 401);
  if (url.endsWith('/webmasters/v3/sites')) return J({ siteEntry: [{ siteUrl: 'https://dream-ledger.blogspot.com/', permissionLevel: 'siteOwner' }, { siteUrl: 'sc-domain:endic-shu.com', permissionLevel: 'siteOwner' }] });
  if (url.includes('/searchAnalytics/query')) { const b = JSON.parse(o.body); const wander = /wander/.test(JSON.stringify(b.dimensionFilterGroups || '')); return J(b.dimensions ? { rows: [{ keys: [wander ? '서울 여행' : '로또 번호'], clicks: 9, impressions: 300, position: 4.2 }] } : { rows: [{ clicks: wander ? 7 : 56, impressions: wander ? 210 : 1000, position: wander ? 8.5 : 12.3 }] }); }
  if (url.endsWith('/v2/accounts')) return J({ accounts: [{ name: 'accounts/pub-1234567890123456' }] });
  if (url.includes('reports:generate') && !/dateRange=(TODAY|YESTERDAY|MONTH_TO_DATE|YEAR_TO_DATE|LAST_7_DAYS|LAST_30_DAYS)&/.test(url)) return J({ error: { message: "Invalid value at 'date_range'" } }, 400);
  if (url.includes('reports:generate')) return J({ rows: [{ cells: [{ value: 'dream-ledger.blogspot.com' }, { value: '1234.5' }, { value: '880' }] }], totals: { cells: [{}, { value: '1234.5' }, { value: '880' }] } });
  return J({}, 404);
};
const google = new Google(gDir, { fetchFn: gFetch, open: u => opened.push(u), downloads: dlDir });
const app = new App(cfgPath, { cdp: 'http://127.0.0.1:47222', pollMs: 300, fetchText: makeFetch(feedState), noSeed: true, noDirection: true, keepAgents: true, google, noLock: true });
const waitFor = async (fn, ms, what) => { const until = Date.now() + ms; while (Date.now() < until) { if (fn()) return true; await sleep(250); } console.log('  (기다림 끝:', what, ')'); return false; };
const has = (ch, re) => posted.some(p => p.ch === ch && re.test(p.text));
try {
  const run = app.run();
  run.catch(e => { console.log('run 오류', e); fails++; });
  ok(await waitFor(() => has(MAIN, /데스크탑 시작/), 30000, '시작'), '시작 알림');
  { const st = app.state, keep = { ...st.off }, r = st.rest4; delete st.rest4; app.restOnce();
    ok(['chatgpt', 'gemini', 'grok', 'perplexity'].every(id => st.off[id] && !app.router.find(id).enabled) && app.router.find('claude').enabled, '한 번만: 챗지피티·제미나이·그록·퍼플렉시티 끄기 (클로드는 그대로)');
    st.off = keep; st.rest4 = r; for (const a of app.agents) if (['chatgpt', 'gemini', 'grok', 'perplexity'].includes(a.id)) a.enabled = true; }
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
  ok(await waitFor(() => /제미나이 화면비교 답/.test(app.full.gemini || ''), 40000, '제미나이') && !/\[엔디캐스트/.test(app.full.gemini), '답 칸 선택자 없어도 화면 비교로 답만 가져옴');
  ok(await waitFor(() => has(PANEL_G, /그록 답/), 40000, '그록'), '퍼플이 @그록 넘김 → 그록 패널');
  ok(await waitFor(() => has(MAIN, /정리본/), 60000, '정리'), '2명 이상이면 클로드가 정리');
  ok(has(MAIN, /📋 통합 정리 \([^)]*퍼플렉시티[^)]*\)[\s\S]*정리본[\s\S]*📎 각 AI 원문: .*퍼플렉시티 <#/) && !has(MAIN, /퍼플렉시티 → <#|제미나이 화면비교 답|그록 답/), '지휘실엔 AI마다 따로 안 올리고 통합 정리 글 하나만');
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
  const [CAT, SUM, CB, BLOG, CY, YT, CI, IG, CT, TH] = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map(n => String(1000000000000000000n + BigInt(n)));
  ok(await waitFor(() => has(MAIN, /📊 보고서: 📊종합 <#\d+> · 📋블로그-현황 <#\d+> · 📋유튜브-현황 <#\d+> · 📋인스타-현황 <#\d+> · 📋스레드-현황 <#\d+>/), 10000, 'make ch'), '!보고창 → 보고서 창 5개 안내');
  ok(made[0]?.type === 4 && made[0]?.name === '📊 보고서', '「📊 보고서」 분류를 만듦');
  ok(made.slice(1).map(m => m.name).join(',') === '📊종합,📝 블로그,📋블로그-현황,▶️ 유튜브,📋유튜브-현황,📸 인스타,📋인스타-현황,🧵 스레드,📋스레드-현황' && made[1].parent_id === CAT, '📊 보고서엔 종합, 블로그·유튜브·인스타·스레드는 각자 분류');
  ok([[CB, BLOG], [CY, YT], [CI, IG], [CT, TH]].every(([c, ch]) => made.find(m => m.parent_id === c && m.name.startsWith('📋'))) && [CB, CY, CI, CT].every(c => made.find(m => m.type === 4 && String(1000000000000000010n + BigInt(made.indexOf(m))) === c)), '현황 창은 각 분류 안 맨 위');
  userSays(MAIN, '!블로그 꿈의 세상 dream-ledger.blogspot.com');
  ok(await waitFor(() => has(MAIN, new RegExp(`📝 보고서에 연결했어요: 🟢 \\*\\*꿈의 세상\\*\\* — 총 128편[\\s\\S]*<#${BLOG}>`)), 10000, 'blog add'), '!블로그 이름(띄어쓰기 포함) 주소 → 블로그 창 안내');
  userSays(MAIN, '!유튜브 클라임블룸 https://www.youtube.com/@climbloom');
  ok(await waitFor(() => has(MAIN, /▶️ 보고서에 연결했어요: .*클라임블룸\*\* — 최근 7일 영상 1개/), 10000, 'yt add'), '!유튜브 @채널 주소 → 채널 번호 찾아 연결');
  ok(await waitFor(() => has(BLOG, /📝 \*\*블로그 현황판\*\*[\s\S]*꿈의 세상/) && has(YT, /▶️ \*\*유튜브 현황판\*\*[\s\S]*조회 1,234/), 10000, 'boards'), '블로그·유튜브가 각자 창에 따로 현황판');
  ok(!has(BLOG, /클라임블룸/) && !has(YT, /꿈의 세상/), '블로그 창엔 블로그만, 유튜브 창엔 유튜브만');
  ok(has(BLOG, /📈 진행: 최근 30일 2편 · 평균 7일에 1편/) && has(BLOG, /💬 반응: 최근 7일 댓글 1개 · 총 42개\n　　최근 댓글 「번호 잘 보고 갑니다」 5시간 전/) && has(BLOG, /🔎 검색어·검색 순위·수익을 보려면 지휘실에 「구글 연결」이라고 써 주세요/), '블로그 창: 진행 상황 · 댓글 반응 · 검색 자료 안내');
  ok(await waitFor(() => has(SUM, new RegExp(`📊 \\*\\*종합 보고서\\*\\*[\\s\\S]*📝 \\*\\*블로그\\*\\* 1개 · 🟢1[\\s\\S]*<#${BLOG}>[\\s\\S]*📸 \\*\\*인스타\\*\\* 0개[\\s\\S]*🧵 \\*\\*스레드\\*\\* 0개`)), 10000, 'summary'), '종합 창: 칸별 개수·상태·바로가기');
  ok(!has(BLOG, /🆕/), '처음 연결할 땐 옛 글을 새 글로 안 알림');
  feedState.more = true; await app.refreshReport();
  ok(has(app.report.s.itemChans['꿈의 세상'].channel, /🆕 📝 새 글 · \*\*꿈의 세상\*\*\n「1151회 새 기록」/) && !has(BLOG, /🆕/) && !has(YT, /🆕/), '새 글 알림은 그 블로그 개별 창에만');
  ok(/📝 \*\*블로그 현황판/.test((msgs[BLOG] || []).at(-1)?.content || ''), '현황판은 늘 맨 아래');
  ok((msgs[BLOG] || []).filter(x => /블로그 현황판/.test(x.content)).length === 1, '현황판은 창마다 하나만');
  userSays(MAIN, '인스타 https://www.instagram.com/endic.shu/');
  ok(await waitFor(() => has(MAIN, /📸 보고서에 연결했어요: 🔗 \*\*endic\.shu\*\*/) && has(IG, /📸 \*\*인스타 현황판\*\*[\s\S]*endic\.shu[\s\S]*공식 연결/), 10000, 'insta'), '인스타 주소 → 인스타 창 (공개 목록 없음 안내)');
  const own = n => app.report.s.itemChans?.[n]?.channel;
  ok(await waitFor(() => own('꿈의 세상') && own('클라임블룸') && own('endic.shu'), 10000, 'item chans'), '블로그·유튜브·인스타는 하나마다 개별 창');
  ok(made.some(m => m.name === '🔓꿈의 세상' && m.parent_id === CB) && made.some(m => m.name === '클라임블룸' && m.parent_id === CY) && made.some(m => m.name === 'endic.shu' && m.parent_id === CI), '개별 창은 제 분류 안에: 🔓꿈의 세상(블로그) · 클라임블룸(유튜브) · endic.shu(인스타)');
  await app.refreshReport();
  ok(has(own('꿈의 세상'), /📝 \*\*꿈의 세상\*\* 현황판[\s\S]*🗂️ \*\*최근 글\*\*[\s\S]*「1151회 새 기록」[\s\S]*💬 \*\*최근 댓글\*\*[\s\S]*번호 잘 보고 갑니다/), '블로그 개별 창: 최근 글 5개 + 최근 댓글');
  ok(has(own('클라임블룸'), /▶️ \*\*클라임블룸\*\* 현황판[\s\S]*「클라임블룸 러닝곡 #3」 .* 조회 1,234/), '유튜브 개별 창: 최근 영상 + 조회수');
  ok(has(BLOG, new RegExp(`꿈의 세상\\*\\* — .*→ <#${own('꿈의 세상')}>`)), '📝블로그 창에서 개별 창으로 바로가기');
  userSays(MAIN, '블로그 https://secret.endic-shu.com/');
  ok(await waitFor(() => has(MAIN, /보고서에 연결했어요: 🔒 \*\*secret\*\* — 비공개 블로그/), 10000, 'private'), '비공개 블로그도 넣고 🔒 표시');
  await app.refreshReport();
  ok(made.some(m => m.name === '🔒secret') || patched.some(x => x.name === '🔒secret'), '비공개 블로그 창 이름 앞에 🔒');
  ok(made.some(m => m.name === '🔓꿈의 세상') || patched.some(x => x.id === own('꿈의 세상') && x.name === '🔓꿈의 세상'), '공개 블로그 창 이름 앞에 🔓');
  ok(has(BLOG, /🔓 공개 \d+개: 꿈의 세상[\s\S]*🔒 비공개 1개: secret/), '📝블로그 창 맨 위에 공개·비공개 목록');
  userSays(MAIN, '블로그 방향 정리해줘');
  ok(await waitFor(() => has(MAIN, /`!방향`/) && has(own('꿈의 세상'), /🧭 \*\*꿈의 세상 블로그 방향\*\*/), 30000, 'direction'), '「블로그 방향 정리해줘」→ 정리 담당 AI가 블로그 창에 방향 정리');
  ok(!has(own('secret'), /🧭/), '비공개 블로그는 방향 정리 안 함');
  ok(/현황판/.test((msgs[own('꿈의 세상')] || []).at(-1)?.content || ''), '방향 정리 뒤에도 현황판은 맨 아래');
  userSays(MAIN, '스레드 @endic_shu');
  ok(await waitFor(() => has(MAIN, /`!스레드 endic_shu @endic_shu`/) && has(TH, /🧵 \*\*스레드 현황판\*\*[\s\S]*threads\.com\/@endic_shu/), 10000, 'threads'), '「스레드 @아이디」→ 스레드 창');
  ok(await waitFor(() => made.some(m => m.name === 'endic_shu' && m.parent_id === CT), 10000, 'th chan'), '스레드도 🧵 스레드 분류 안에 개별 창');
  userSays(MAIN, '유트브\n@climbloom2');
  ok(await waitFor(() => has(MAIN, /🤖 알아들었어요 → `!유튜브 climbloom2 @climbloom2`/) && has(MAIN, /▶️ 보고서에 연결했어요: .*climbloom2/), 15000, 'natural'), '! 없이 「유튜브 @채널」만 써도 알아듣고 연결');
  ok(!has(MAIN, /클로드 답\(일반\)[\s\S]*climbloom2/), '그 말은 AI에게 질문으로 안 넘어감');
  // 주소만 여러 줄 붙여넣기 (200자 넘음, '블로그'라는 말도 없음) → 하나씩 확인해서 한 번에 정리
  userSays(MAIN, 'https://benefitory.endic-shu.com/\nhttps://kor.endic-shu.com/\nhttps://dream-ledger.blogspot.com/\nhttps://note720.blogspot.com/\nhttps://nope.example/\nhttps://journey.endic-shu.com/\nhttps://wander.endic-shu.com/ 이거 체크해서 정리해줘');
  ok(await waitFor(() => has(MAIN, /📋 \*\*확인 결과\*\* — 7개 중 ✅ 5 · ⏭️ 1 · ❌ 1/), 15000, 'batch'), '주소만 붙여넣어도 알아듣고 연결됨/이미 있음/실패로 한 번에 정리');
  ok(has(MAIN, /⏭️ \*\*이미 연결돼 있음\*\*: 꿈의 세상/) && has(MAIN, /❌ \*\*nope\*\*/) && has(MAIN, /칠이공 노트/) && has(MAIN, /Wander Korea-log/), '아는 블로그는 한글 이름, 이미 있는 건 건너뜀');
  ok(app.report.find('꿈의 세상') && app.report.find('칠이공 노트') && app.report.find('kor'), '보고창 목록에 들어감');
  userSays(MAIN, 'https://adsense.google.com/adsense/u/0/pub-1234567890123456/home');
  ok(await waitFor(() => has(MAIN, /💰 \*\*애드센스 연결 확인\*\*/), 20000, 'adsense'), '애드센스 주소 → 블로그로 안 넣고 게시자 번호 저장 + 블로그마다 연결 확인');
  ok(!app.report.find('adsense') && !has(MAIN, /연결 실패: .*adsense|❌ \*\*adsense/) && app.report.s.adsense === 'pub-1234567890123456', '애드센스 주소는 블로그 목록에 안 들어감');
  ok(has(MAIN, /✅ \*\*꿈의 세상\*\* — ✅ 연결됨/) && has(MAIN, /⚠️ \*\*칠이공 노트\*\* — ⚠️ ads\.txt에 내 번호 없음/) && has(MAIN, /🔒 \*\*secret\*\* — 비공개라 확인 못 함/), '블로그마다 ads.txt·광고 코드 확인 결과');
  ok(has(BLOG, /💰 애드센스 연결 1개: 꿈의 세상 · ⚠️ 확인 필요/) && has(own('꿈의 세상'), /💰 애드센스: ✅ 연결됨/), '블로그 현황판과 블로그 창에 💰 애드센스 표시');
  userSays(MAIN, '구글 연결해줘');
  ok(await waitFor(() => has(MAIN, /🔎 \*\*구글 연결 1\/5\*\*/) && /projectcreate/.test(opened[0] || ''), 10000, 'g1'), '「구글 연결해줘」→ 구글 화면 1단계를 평소 브라우저로 열어 줌');
  for (let k = 2; k <= 5; k++) { userSays(MAIN, '다음'); ok(await waitFor(() => has(MAIN, new RegExp(`구글 연결 ${k}/5`)), 10000, 'g' + k), `「다음」→ ${k}단계 화면`); }
  ok(/clients\/create/.test(opened[4] || ''), '5단계는 데스크톱 앱 열쇠 만들기');
  fs.writeFileSync(path.join(dlDir, 'client_secret_123.apps.googleusercontent.com.json'), JSON.stringify({ installed: { client_id: 'cid', client_secret: 'sec' } }));
  userSays(MAIN, '다음');
  ok(await waitFor(() => has(MAIN, /🔐 \*\*마지막 단계\*\*/) && /accounts\.google\.com/.test(opened[5] || ''), 10000, 'glogin'), '다운로드 폴더의 열쇠를 찾아 구글 허용 화면을 띄움');
  { const n0 = posted.filter(p => p.ch === MAIN && /정리 담당:/.test(p.text)).length; userSays(MAIN, '!status');
  ok(await waitFor(() => posted.filter(p => p.ch === MAIN && /정리 담당:/.test(p.text)).length > n0, 10000, 'not blocked'), '구글 허용을 기다리는 동안에도 다른 명령을 받음'); }
  { const u = new URL(opened[5]); const cb = new URL(u.searchParams.get('redirect_uri')); cb.searchParams.set('code', 'c0de'); cb.searchParams.set('state', u.searchParams.get('state')); await fetch(cb); }
  ok(await waitFor(() => has(MAIN, /✅ \*\*구글 연결 완료\*\*[\s\S]*서치 콘솔에서 찾은 블로그 \d+개: [^\n]*꿈의 세상[\s\S]*서치 콘솔에 없는 블로그 \d+개: [^\n]*칠이공 노트[\s\S]*예상 수익 ₩1,235/), 15000, 'gdone'), '허용하면 연결 완료 + 찾은 블로그·수익 요약');
  ok(fs.existsSync(path.join(gDir, 'google-token.json')) && fs.existsSync(path.join(gDir, 'google-client.json')) && !posted.some(p => /rt|sec"/.test(p.text) && /refresh|client_secret/.test(p.text)), '로그인 표·열쇠는 PC 파일에만 (디스코드에 안 올림)');
  ok(await waitFor(() => has(own('꿈의 세상'), /🔎 검색\(최근 28일\): 노출 1,000 · 클릭 56 · 평균 12\.3위\n　　인기 검색어: 「로또 번호」 4위/) && has(own('꿈의 세상'), /💵 수익\(최근 30일\): ₩1,235/), 10000, 'g board'), '블로그 창에 검색 노출·클릭·순위·인기 검색어와 수익');
  ok(has(own('Wander Korea-log'), /🔎 검색\(최근 28일\): 노출 210 · 클릭 7[\s\S]*「서울 여행」/) && has(own('칠이공 노트'), /🔎 검색: 서치 콘솔에 이 블로그가 등록돼 있지 않아요/), '도메인 속성(sc-domain)도 블로그별로 나눠 읽음 · 등록 안 된 블로그는 안내');
  ok(await waitFor(() => has(BLOG, /🔎 검색·💵 수익은 구글 서치 콘솔·애드센스에서 6시간마다 받아요/), 10000, 'g foot'), '현황판 안내가 「연결됨」으로 바뀜');
  userSays(MAIN, 'https://search.google.com/search-console?resource_id=x');
  ok(await waitFor(() => has(MAIN, /🔐 search\.google\.com는 로그인해야 열리는 관리 화면이라 블로그로 넣지 않았어요/), 10000, 'admin url'), '서치 콘솔 같은 관리 화면 주소도 블로그로 안 넣음');
  userSays(MAIN, 'https://journey.endic-shu.com/이거는 피클을 작성해');
  ok(await waitFor(() => has(MAIN, /`!작성 피클 journey`/) && has(MAIN, /✍️ \*\*journey\*\*는 피클 담당으로 표시했어요/), 10000, 'writer'), '「주소+이거는 피클이 작성해」(주소에 한글이 붙어도) → journey 담당 피클 표시');
  ok(app.report.find('journey')?.writer === '피클' && !app.report.find('journey.endic-shu.com이거는') && await waitFor(() => has(own('journey'), /\*\*journey \(피클\)\*\* 현황판/) && made.concat(patched).some(x => /journey（피클）$/.test(x.name || '')), 10000, 'writer chan'), 'journey 창 이름·현황판이 「journey (피클)」');
  userSays(MAIN, '블로그 현황 체크해줘');
  ok(await waitFor(() => has(MAIN, /🤖 알아들었어요 → `!보고창`/), 10000, 'status'), '「블로그 현황 체크해줘」→ 보고창 새로 읽기');
  app.report.s.seeded = true; await app.seedReport();
  ok(await waitFor(() => has(MAIN, /📋 \*\*블로그 주소 자동 연결\*\*/) && has(MAIN, /📊 보고서를 창별로 나눴어요/) && has(MAIN, /📂 보고서를 📝블로그 · ▶️유튜브 · 📸인스타 · 🧵스레드 분류로 나눴어요/), 10000, 'seed2'), '예전에 준비했으면 창을 나누고 새로 알게 된 블로그만 자동 연결해 정리');
  ok(made.filter(m => m.type === 4).length === 5 && made.filter(m => m.name === '📊종합').length === 1 && new Set(made.map(m => m.parent_id + m.name)).size === made.length && patched.some(x => x.id === SUM && x.parent_id === CAT), '이미 있는 창은 다시 안 만듦');
  ok(app.report.find('player') && app.report.find('endic-shu'), '자동 연결: player, endic-shu');
  { const h = app.report.s.itemChans['Harbor Echo Horizon']; h.parent = CAT; h.label = '▶️Harbor Echo Horizon'; patched.length = 0; await app.refreshReport(false, false);
    ok(patched.some(x => x.id === h.channel && x.parent_id === CY && x.name === '하보에코호라이즌'), '예전 창(📊 보고서 안 ▶️Harbor…)은 ▶️ 유튜브 분류로 옮기고 한글 이름 「하보에코호라이즌」'); }
  ok(app.itemLabel({ name: 'Harbor Echo Horizon', kind: 'youtube' }) === '하보에코호라이즌' && app.itemLabel({ name: 'harborechohorizon', kind: 'insta' }) === '하보에코호라이즌', '하보에코호라이즌은 유튜브·인스타 모두 한글 창 이름');
  { const R = app.report; R.s.adsense = ''; R.s.items.push({ kind: 'blog', name: 'adsense', url: 'https://adsense.google.com/adsense/u/0/pub-1234567890123456/home', feed: '', home: 'https://adsense.google.com', seen: [] }); R.s.itemChans.adsense = { channel: '1999999999999999999', board: '' };
    deleted.length = 0; R.s.seeded = 5; await app.seedReport();
    ok(!R.find('adsense') && !R.s.itemChans.adsense && R.s.adsense === 'pub-1234567890123456' && has(MAIN, /🧹 블로그로 잘못 들어갔던 관리 화면 주소 1개\(adsense\)를 뺐어요/), '예전에 블로그로 잘못 들어간 애드센스 주소는 빼고, 번호는 살려 저장'); }
  app.report.s.seeded = false; app.report.s.items = []; await app.seedReport();
  ok(has(MAIN, /📊 보고서를 준비했어요 → 📊종합/) && has(MAIN, /📋 \*\*블로그·유튜브 연결\*\* — 10개 중 ✅ 10/), '처음 켤 때 보고서 준비 + 블로그·유튜브 10개 미리 연결');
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
