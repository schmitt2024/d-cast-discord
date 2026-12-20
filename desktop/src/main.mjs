// D-Cast 데스크탑: 디스코드 지휘실·패널 채널 ↔ PC 크롬의 AI 웹사이트 중계
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Discord, bigger, validWebhook } from './discord.mjs';
import { Router, brief, hitLimit } from './router.mjs';
import { buildAgents, Site, color, dot, hostOf } from './sites.mjs';
import { Usage, bar, hoursText, windowText } from './usage.mjs';
import { Report, SECTIONS } from './report.mjs';
import { Google, SETUP_PAGES } from './google.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => new Date().toLocaleTimeString('ko-KR', { hour12: false });
const log = (...a) => console.log(`[${now()}]`, ...a);

// ---------- 설정 ----------
export function findConfig(argv = process.argv, env = process.env) {
  const list = [argv[2], env.DCAST_CONFIG, 'F:\\클라임블룸\\dcast.config.json', path.join(HERE, '..', 'dcast.config.json'), path.join(HERE, '..', '..', 'dcast.config.json')];
  for (const p of list) if (p && fs.existsSync(p)) return p;
  return null;
}

export class App {
  constructor(cfgPath, opts = {}) {
    this.cfgPath = cfgPath; this.opts = opts;
    this.cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
    this.statePath = opts.statePath || path.join(path.dirname(cfgPath), 'dcast-desktop.state.json');
    this.state = fs.existsSync(this.statePath) ? JSON.parse(fs.readFileSync(this.statePath, 'utf8')) : {};
    this.state.last ||= {}; this.state.fired ||= {}; this.state.stats ||= {}; this.state.off ||= {}; this.state.urls ||= {};
    this.usage = new Usage(this.state, this.cfg.quota);
    this.report = new Report(this.state, opts.fetchText);
    this.google = opts.google || new Google(path.dirname(cfgPath));
    this.state.gsetup ||= 0;
    this.dc = new Discord(this.cfg.hubToken);
    this.agents = buildAgents(this.cfg);
    for (const a of this.agents) {
      if (this.state.urls[a.id]) { a.url = this.state.urls[a.id]; if (this.state.off[a.id] === undefined) a.enabled = true; }
      if (this.state.off[a.id] !== undefined) a.enabled = !this.state.off[a.id] && !!a.url;
    }
    this.leadId = this.state.lead || this.cfg.lead || 'claude';
    this.router = new Router(this.agents, this.leadId);
    this.main = String(this.cfg.chatId);
    this.owners = (this.cfg.ownerIds || []).map(String);
    this.maxHops = this.cfg.maxHops ?? 4;
    this.recent = [];
    this.full = {};
    this.sites = {};
    this.queues = {};
    this.typingChain = Promise.resolve();
    this.pending = 0;
    this.cdp = opts.cdp || this.cfg.cdp || 'http://127.0.0.1:9222';
    this.pollMs = opts.pollMs || 2000;
    this.stopped = false;
  }

  save() { fs.writeFileSync(this.statePath, JSON.stringify(this.state, null, 1)); }
  lead() { return this.router.find(this.leadId) || this.agents[0]; }
  channels() { return [this.main, ...this.agents.filter(a => a.panel).map(a => a.panel)]; }
  panelOwner(ch) { return this.agents.find(a => a.panel === ch) || null; }
  remember(who, text) { this.recent.push(`${who}: ${text}`); if (this.recent.length > 30) this.recent.shift(); }
  stat(id, key) { const s = (this.state.stats[id] ||= { ok: 0, fail: 0, limit: 0 }); s[key]++; }

  // ---------- 크롬 ----------
  async connect() {
    const { chromium } = await import('playwright-core');
    for (let i = 0; ; i++) {
      try { this.browser = await chromium.connectOverCDP(this.cdp); break; }
      catch (e) {
        if (i === 0) log('크롬을 기다리는 중… (start-desktop 으로 켠 크롬이 있어야 해요)');
        if (i > 60) throw new Error('크롬에 연결 못 함: ' + e.message.split('\n')[0]);
        await sleep(2000);
      }
    }
    this.ctx = this.browser.contexts()[0];
    this.siteOpts = { timeoutSec: this.cfg.timeoutSec || 150, stableSec: this.cfg.stableSec || 6, log };
    for (const a of this.agents) if (a.url) this.sites[a.id] = new Site(a, this.ctx, this.siteOpts);
    for (const a of this.agents) if (a.enabled) await this.sites[a.id].open().catch(e => log(a.name, '탭 열기 실패', e.message));
    await this.tidyTabs().catch(e => log('탭 정리 실패', e.message));
    log('크롬 연결됨. 켜진 AI:', this.agents.filter(a => a.enabled).map(a => a.name).join(', '));
  }

  /** 같은 AI 탭이 여러 개면 D-Cast가 쓰는 하나만 남기고 닫는다 (브라우저가 지난 탭을 되살리며 쌓이는 것 정리) */
  async tidyTabs() {
    const keep = new Set(Object.values(this.sites).map(s => s.page).filter(Boolean));
    const hosts = new Set(this.agents.filter(a => a.url).map(a => hostOf(a.url)).filter(Boolean));
    let closed = 0;
    for (const p of this.ctx.pages()) {
      if (keep.has(p) || keep.size === 0) continue;
      const u = p.url();
      const blank = !u || u === 'about:blank' || /newtab|^chrome-search:/i.test(u);
      if (blank || hosts.has(hostOf(u))) { await p.close().catch(() => {}); closed++; }
    }
    if (closed) log(`겹친 AI 탭 ${closed}개를 닫았어요`);
  }

  typingLock(fn) {
    const run = this.typingChain.then(fn, fn);
    this.typingChain = run.catch(() => {});
    return run;
  }

  /** AI별 줄 세우기: 같은 AI에는 한 번에 하나, 다른 AI끼리는 동시에 */
  enqueue(a, job) {
    this.pending++;
    const prev = this.queues[a.id] || Promise.resolve();
    const run = prev.then(job, job).finally(() => this.pending--);
    this.queues[a.id] = run.catch(() => {});
    return run;
  }

  async askAgent(a, prompt) {
    const site = this.sites[a.id];
    if (!site) throw new Error('주소가 설정되지 않았어요');
    const until = this.usage.blockedUntil(a.id);
    if (until) throw new Error(`🔴 사용 한도에 걸려 쉬는 중 — 약 ${hoursText(until - Date.now())} 뒤 다시 써요 (바로 풀기: !한도 ${a.aliases[0]} 풀기)`);
    const reply = await site.ask(prompt, fn => this.typingLock(fn));
    const warn = this.usage.record(a.id); this.save();
    if (warn) {
      const q = this.usage.quota(a.id);
      await this.say(this.main, `${dot(a)} ${a.name} 사용량 ${warn}% (최근 ${windowText(q.hours)} ${this.usage.used(a.id)}/${q.max}번, 추정) — 곧 막힐 수 있어요. 다른 AI를 섞어 써 주세요.`);
    }
    return reply;
  }

  // ---------- 디스코드로 올리기 ----------
  async say(ch, text) {
    if (this.hold && ch === this.main) { this.hold.push(String(text)); return; } // 묶어서 한 글로 올리는 중
    try { await this.dc.send(ch, text); } catch (e) { log('보내기 실패', e.message); }
  }
  /** 묶는 중이어도 바로 보낸다 (구글 연결처럼 사장님이 지금 봐야 하는 글) */
  async sayNow(ch, text) { try { await this.dc.send(ch, text); } catch (e) { log('보내기 실패', e.message); } }
  /** 그동안 모은 지휘실 알림을 한 글로 올린다 */
  async flush(title = '') {
    const h = this.hold; this.hold = null;
    const body = [title, ...(h || [])].filter(Boolean);
    if (body.length) await this.say(this.main, body.join('\n\n━━━━━━━━\n\n'));
  }

  webhookFor(ch) {
    if (ch === this.main) return this.cfg.webhookUrl;
    const o = this.panelOwner(ch);
    return o ? o.panelWebhook : '';
  }

  async card(ch, a, body, tag = '') {
    const wh = this.webhookFor(ch);
    const named = validWebhook(wh);
    const header = named ? (tag || '') : `${dot(a)} ${a.name}${tag ? ' · ' + tag : ''}`;
    try { await this.dc.card(ch, wh, header, body, color(a), named ? `${a.name}` : ''); }
    catch (e) { log('카드 실패', e.message); await this.say(ch, `${dot(a)} ${a.name}\n${body}`); }
  }

  /** 리더 답·패널 없는 AI 답은 지휘실에 그대로, 패널 있는 AI 답은 패널에 전문 + 지휘실에 한 줄 */
  async post(a, reply, origin, quiet = false) {
    const lim = 700;
    if (origin && origin !== this.main) { await this.card(origin, a, reply); return; }
    if (quiet) { if (a.panel) await this.card(a.panel, a, reply); return; } // 지휘실에는 마지막에 하나로 묶어서
    if (a.id === this.lead().id || !a.panel) {
      const short = brief(reply, 1500);
      await this.card(this.main, a, short + (short.length < reply.length ? `\n\n▶ 전문: \`!full ${a.aliases[0]}\`` : ''));
      return;
    }
    await this.card(a.panel, a, reply);
    await this.say(this.main, `${dot(a)} ${a.name} → <#${a.panel}>\n${brief(reply, lim)}`);
  }

  /** 구글 연결: 열쇠가 없으면 구글 화면을 한 단계씩 열어 주고, 열쇠가 생기면 허용 화면을 띄운다 */
  async googleCmd(arg, ch = this.main) {
    const G = this.google;
    if (G.connected && arg !== '다시') { await this.googleData(true); return this.say(ch, `🔎 구글은 이미 연결돼 있어요. ${this.googleSummary()}\n다시 연결하려면 \`!구글 다시\``); }
    if (G.client()) { this.googleLogin(ch).catch(e => log('구글 연결 오류', e.message)); return; } // 허용을 기다리는 동안에도 D-Cast는 계속 말을 듣는다
    if (this.state.gsetup > 0 && arg !== '다음') return this.sayNow(ch, `📥 아직 열쇠 파일(client_secret_….json)을 못 찾았어요. 받은 파일을 다운로드 폴더나 ${this.google.dir} 에 두고 다시 \`!구글\` 이라고 써 주세요. (구글 화면 ${this.state.gsetup}단계부터 이어 하려면 \`다음\`)`);
    let step = arg === '다음' ? this.state.gsetup + 1 : 1;
    if (step > SETUP_PAGES.length) { this.state.gsetup = SETUP_PAGES.length; this.save(); return this.say(ch, '📥 「JSON 다운로드」로 받은 파일을 아직 못 찾았어요. 5번 화면에서 다운로드를 누른 뒤 \`다음\`이라고 써 주세요.'); }
    this.state.gsetup = step; this.save();
    const [n, url, what] = SETUP_PAGES[step - 1];
    G.open(url);
    return this.say(ch, `🔎 **구글 연결 ${n}/${SETUP_PAGES.length}** — 평소 브라우저에 화면을 열었어요\n👉 ${what}\n${step < SETUP_PAGES.length ? '끝나면 지휘실에 \`다음\`이라고만 써 주세요.' : '다운로드가 끝나면 D-Cast가 알아서 찾아서 허용 화면을 띄워요.'}\n(화면이 안 열리면: <${url}>)`);
  }

  async googleLogin(ch = this.main) {
    if (this.gLogging) return this.sayNow(ch, '🔐 구글 허용 화면을 띄워 두었어요 — 브라우저에서 계정 고르고 「계속」 → 「허용」만 누르면 돼요. (안 보이면 10분 뒤 다시 `!구글`)');
    this.gLogging = true;
    await this.sayNow(ch, '🔐 **마지막 단계** — 평소 브라우저에 구글 허용 화면을 띄웠어요. 사장님 계정을 고르고, 「확인되지 않은 앱」이 나오면 「계속」, 그다음 「허용」(또는 「계속」)만 누르면 끝나요.');
    try {
      await this.google.login();
      this.state.gsetup = 0; this.save();
      await this.googleData(true);
      await this.sayNow(ch, `✅ **구글 연결 완료** — 서치 콘솔(검색어·순위·클릭)과 애드센스(수익)를 블로그 창에 띄워요. 6시간마다 새로 받아요.\n${this.googleSummary()}`);
      await this.refreshReport(true, false);
    } catch (e) { await this.sayNow(ch, `⚠️ 구글 연결이 안 됐어요: ${e.message}\n다시 하려면 지휘실에 \`구글 연결\``); }
    finally { this.gLogging = false; }
  }

  /** 서치 콘솔·애드센스 숫자를 받아 보고서에 넣는다 (6시간에 한 번) */
  async googleData(force = false) {
    const G = this.google, R = this.report;
    if (!G.connected) {
      if (this.state.gsetup >= SETUP_PAGES.length && G.client() && !this.gLogging) this.googleLogin().catch(() => {}); // 열쇠 다운로드를 끝냈으면 바로 허용 화면
      return;
    }
    const every = R.s.google?.adsErr || R.s.google?.searchErr ? 30 * 60000 : 6 * 3600000; // 오류가 있었으면 30분 뒤 다시
    if (!force && Date.now() - (R.s.google?.at || 0) < every) return;
    const blogs = R.s.items.filter(i => i.kind === 'blog');
    const g = { at: Date.now() };
    try { g.search = await G.search(blogs); } catch (e) { g.searchErr = e.message; log('서치 콘솔 오류', e.message); }
    try { g.ads = await G.adsense(); } catch (e) { g.adsErr = e.message; log('애드센스 오류', e.message); }
    R.s.google = g; this.save();
  }

  googleSummary() {
    const g = this.report.s.google || {};
    const found = Object.entries(g.search || {}).filter(([, v]) => !v.none && !v.err).map(([k]) => k);
    const missing = Object.entries(g.search || {}).filter(([, v]) => v.none).map(([k, v]) => k + (v.unverified ? '(소유 확인 전)' : ''));
    return [g.search ? `서치 콘솔에서 찾은 블로그 ${found.length}개${found.length ? ': ' + found.join(', ') : ''}${missing.length ? `\n서치 콘솔에 없는 블로그 ${missing.length}개: ${missing.join(', ')}` : ''}` : g.searchErr ? `서치 콘솔 ⚠️ ${g.searchErr}` : '',
      g.ads ? `애드센스 최근 30일 예상 수익 ₩${Math.round(g.ads.total).toLocaleString('ko-KR')}` : g.adsErr ? `애드센스 ⚠️ ${g.adsErr}` : ''].filter(Boolean).join(' · ');
  }

  restOnce() {
    if (this.state.rest4) return;
    this.state.rest4 = 1;
    for (const id of ['chatgpt', 'gemini', 'grok', 'perplexity']) { this.state.off[id] = true; const a = this.router.find(id); if (a) a.enabled = false; }
    this.save();
  }

  // ---------- 일 처리 ----------
  /** 사용자 글 하나 = 한 판(round). 불린 AI들 → 넘기기(@이름) → 2명 이상이면 리더가 정리 */
  async round(text, origin) {
    this.remember('사용자', text);
    const owner = origin !== this.main ? this.panelOwner(origin) : null;
    const targets = owner ? (owner.enabled ? [owner] : []) : this.router.targetsForUser(text);
    if (!targets.length) { await this.say(origin, '지금 켜진 AI가 없어요. `!on 이름` 으로 켜 주세요.'); return; }
    const results = [];
    const quiet = !owner; // 지휘실에서 시킨 일: AI마다 따로 올리지 않고 끝에 한 글로
    if (quiet) this.hold = this.hold || [];
    const tasks = targets.map(a => this.task(a, '사용자', text, 0, origin, results, quiet));
    await Promise.all(tasks);
    if (!quiet) return;
    const errs = this.hold || []; this.hold = null;
    const who = [...new Set(results.map(r => r[0]))];
    const agentOf = n => this.agents.find(a => a.name === n);
    const where = who.map(n => agentOf(n)).filter(a => a?.panel).map(a => `${a.name} <#${a.panel}>`);
    const foot = (where.length ? `\n\n📎 각 AI 원문: ${where.join(' · ')}` : '') + (errs.length ? `\n\n${errs.join('\n')}` : '');
    if (who.length === 1) {
      const [n, body] = results.find(r => r[0] === who[0]);
      const a = agentOf(n), short = brief(body, 1500);
      await this.card(this.main, a, short + (short.length < body.length ? `\n\n▶ 전문: \`!full ${a.aliases[0]}\`` : '') + foot);
      return;
    }
    if (!who.length) { if (errs.length) await this.say(this.main, errs.join('\n')); return; }
    const lead = this.lead();
    let sum = '';
    if (lead.enabled) {
      await this.dc.typing(this.main);
      try {
        sum = await this.enqueue(lead, () => this.askAgent(lead, this.router.synthPrompt(lead, text, results)));
        this.remember(lead.name + '(정리)', sum);
        this.full[lead.id + ':정리'] = sum;
      } catch (e) { log('정리 실패', e.message); }
    }
    if (!sum) sum = results.map(([n, b]) => `**${n}**\n${brief(b, Math.floor(1400 / results.length))}`).join('\n\n');
    await this.card(this.main, lead, sum + foot, `📋 통합 정리 (${who.join('·')})`);
  }

  async task(a, fromName, request, hop, origin, results, quiet = false) {
    const prompt = this.router.prompt(a, fromName, request, this.recent.slice(0, -1));
    await this.dc.typing(origin === this.main && a.panel ? a.panel : origin);
    let reply;
    try {
      reply = await this.enqueue(a, () => this.askAgent(a, prompt));
    } catch (e) {
      this.stat(a.id, 'fail'); this.save();
      await this.say(origin === this.main ? this.main : origin, `⚠️ ${a.name}: ${e.message}`);
      return;
    }
    if (hitLimit(reply)) { this.stat(a.id, 'limit'); this.usage.block(a.id); this.save(); await this.say(origin, `⚠️ ${a.name}: 사용 한도에 걸린 것 같아요 — ${reply.slice(0, 200)}`); await this.refreshBoard(a, true); return; }
    this.stat(a.id, 'ok'); this.save();
    this.remember(a.name, reply);
    this.full[a.id] = reply;
    results.push([a.name, reply]);
    await this.post(a, reply, origin, quiet);
    await this.refreshBoard(a, true);
    if (hop + 1 >= this.maxHops) return;
    const hand = this.router.handoffs(a, reply).filter(h => !h.to.guarded); // 피클 같은 'guarded'는 AI가 부를 수 없음
    await Promise.all(hand.map(h => this.task(h.to, a.name, h.text, hop + 1, origin, results, quiet)));
  }

  // ---------- 명령 ----------
  async command(text, ch) {
    const p = text.trim().split(/\s+/);
    const cmd = p[0].slice(1).toLowerCase();
    const arg = (p[1] || '').replace('@', '');
    const find = () => this.router.find(arg);
    if (cmd === 'on' || cmd === 'off') {
      const a = find();
      if (!a) return this.say(ch, '그런 AI가 없어요.');
      if (cmd === 'on' && !a.url) return this.say(ch, `${a.name}은(는) 웹 주소가 설정에 없어요. 설정 파일 agents.${a.id}.url 에 넣어 주세요.`);
      a.enabled = cmd === 'on'; this.state.off[a.id] = !a.enabled; this.save();
      if (a.enabled) await this.sites[a.id]?.open().catch(() => {});
      return this.say(ch, `${a.name} ${a.enabled ? '켬' : '끔'}`);
    }
    if (cmd === 'url' || cmd === '주소') {
      const a = find();
      const u = (p[2] || '').replace(/^<|>$/g, '');
      if (!a) return this.say(ch, '쓰는 법: !url 피클 https://… (그 AI의 웹 주소)');
      if (!/^(https:\/\/\S+|http:\/\/(127\.0\.0\.1|localhost)[:\/]\S*)$/.test(u)) return this.say(ch, `${a.name} 지금 주소: ${a.url || '없음'}\n바꾸려면: !url ${a.aliases[0]} https://…`);
      a.url = u; this.state.urls[a.id] = u; this.state.off[a.id] = false; a.enabled = true; this.save();
      this.sites[a.id] = new Site(a, this.ctx, this.siteOpts);
      await this.sites[a.id].open().catch(() => {});
      return this.say(ch, `${a.name} 주소 저장 + 켬: ${u}${a.guarded ? '\n(피클은 @피클 로 직접 부를 때만 움직여요)' : ''}\n로그인이 필요하면 AI 전용 크롬의 새 탭에서 해 주세요.`);
    }
    if (cmd === 'lead') {
      const a = find();
      if (!a) return this.say(ch, '그런 AI가 없어요.');
      this.leadId = a.id; this.router.leadId = a.id; this.state.lead = a.id; this.save();
      return this.say(ch, '기본 담당(정리): ' + a.name);
    }
    if (cmd === 'new') {
      const list = arg && arg !== '모두' ? [find()].filter(Boolean) : this.agents.filter(a => a.enabled);
      for (const a of list) await this.enqueue(a, () => this.sites[a.id].newChat());
      this.recent = [];
      return this.say(ch, '새 대화로 시작: ' + list.map(a => a.name).join(', '));
    }
    if (cmd === 'full') {
      const a = arg ? find() : null;
      const key = a ? a.id : Object.keys(this.full).pop();
      const body = key && this.full[key];
      return body ? this.say(ch, body) : this.say(ch, '보관된 답이 없어요.');
    }
    if (cmd === 'check') {
      const lines = ['🔎 연결 점검'];
      for (const a of this.agents.filter(x => x.enabled)) {
        const h = await this.enqueue(a, () => this.sites[a.id].check());
        lines.push(`${h === '정상' ? '✅' : '⚠️'} ${a.name} — ${h}`);
      }
      return this.say(ch, lines.join('\n'));
    }
    if (cmd === 'stats') {
      if (arg === 'reset') { this.state.stats = {}; this.save(); return this.say(ch, '사용 기록을 비웠어요.'); }
      const lines = ['📊 사용 기록 (성공/실패/한도)'];
      for (const a of this.agents) { const s = this.state.stats[a.id]; if (s) lines.push(`${dot(a)} ${a.name}: ${s.ok}/${s.fail}/${s.limit}`); }
      return this.say(ch, lines.length > 1 ? lines.join('\n') : '아직 기록이 없어요.');
    }
    if (cmd === 'usage' || cmd === '사용량') {
      if (arg === 'reset' || arg === '초기화') {
        const a = p[2] ? this.router.find(p[2].replace('@', '')) : null;
        for (const x of a ? [a] : this.agents) this.usage.reset(x.id);
        this.save(); await this.refreshBoards();
        return this.say(ch, `사용량을 0으로 돌렸어요: ${a ? a.name : '전부'}`);
      }
      return this.say(ch, this.usageReport());
    }
    if (cmd === 'quota' || cmd === '한도') {
      const a = find();
      if (!a) return this.say(ch, '쓰는 법: !한도 챗지피티 10 5 (5시간에 10번) · !한도 뮤즈 무제한 · !한도 그록 풀기');
      const v = p[2] || '';
      if (v === '풀기' || v === 'clear') { this.usage.unblock(a.id); this.save(); await this.refreshBoard(a); return this.say(ch, `${a.name} 막힘 표시를 풀었어요.`); }
      if (v === '무제한' || v === '0') { this.usage.setQuota(a.id, 0, 24); this.save(); await this.refreshBoard(a); return this.say(ch, `${a.name} 한도: 무제한`); }
      const max = parseInt(v, 10), hours = parseInt(p[3] || '24', 10);
      if (!(max > 0) || !(hours > 0)) { const q = this.usage.quota(a.id); return this.say(ch, `${a.name} 지금 한도: ${q.max ? `${windowText(q.hours)}에 ${q.max}번` : '무제한'} (${q.plan})\n바꾸기: !한도 ${a.aliases[0]} 횟수 시간`); }
      this.usage.setQuota(a.id, max, hours); this.save(); await this.refreshBoard(a);
      return this.say(ch, `${a.name} 한도: ${windowText(hours)}에 ${max}번 — 지금 ${bar(this.usage.percent(a.id))}`);
    }
    if (KIND[cmd]) {
      const kind = KIND[cmd], S = SECTIONS.find(x => x.kind === kind);
      const url = p.length >= 3 ? p[p.length - 1] : '';
      const name = p.slice(1, -1).join(' ').trim();
      if (!name || !url) return this.say(ch, `쓰는 법: !${S.title} 이름 ${S.example}`);
      try {
        await this.report.add(kind, name, url); this.save();
        const sec = this.report.s.sections?.[kind]?.channel;
        await this.say(ch, `${S.icon} 보고서에 연결했어요: ${this.report.line(this.report.find(name) || this.report.s.items.at(-1))}${sec ? ` → <#${sec}>` : ''}`);
        await this.refreshReport(true, false);
      } catch (e) { await this.say(ch, `⚠️ ${name} 연결 실패: ${e.message}`); }
      return;
    }
    if (cmd === '애드센스' || cmd === 'adsense') {
      const R = this.report;
      const pub = (p[1] || '').match(/pub-\d{10,20}/)?.[0];
      if (!pub) return this.say(ch, R.s.adsense ? `💰 애드센스 게시자 번호: ${R.s.adsense} · 블로그마다 연결 상태는 📋블로그-현황 창에 있어요` : '💰 애드센스 게시자 번호가 아직 없어요. 애드센스 화면 주소(pub-로 시작하는 번호가 들어 있는 주소)를 지휘실에 붙여 넣어 주세요.');
      R.s.adsense = pub; this.save();
      await this.say(ch, `💰 애드센스로 알아들었어요 (블로그 아님) — 게시자 번호 ${pub} 저장. 블로그마다 광고가 붙어 있는지 확인할게요…\nℹ️ 수익 숫자는 구글 로그인 연결(애드센스 API)을 해야 보여요. 지금은 로그인 없이 볼 수 있는 연결 상태만 봐요.`);
      for (const it of R.s.items) if (it.kind === 'blog' && R.cache[it.name]) delete R.cache[it.name].ads;
      await this.refreshReport(true, true);
      const blogs = R.s.items.filter(i => i.kind === 'blog');
      const lines = blogs.map(i => { const r = R.cache[i.name]; return r?.access === 'private' ? `🔒 **${i.name}** — 비공개라 확인 못 함` : r?.ads ? `${r.ads.txt && r.ads.code ? '✅' : '⚠️'} **${i.name}** — ${R.adsLine(r).replace(/^💰 애드센스: /, '')}` : `⏳ **${i.name}** — 못 읽음`; });
      return this.say(ch, `💰 **애드센스 연결 확인** — 블로그 ${blogs.length}개\n${lines.join('\n')}${lines.some(l => l.startsWith('⚠️')) ? '\n\n⚠️ 표시는 블로그 설정 → 수익 창출에서 ads.txt 사용과 애드센스 연결을 켜면 대개 해결돼요.' : ''}`);
    }
    if (cmd === '작성' || cmd === '담당') {
      const R = this.report, who = p[1], name = p.slice(2).join(' ');
      const it = R.find(name) || R.s.items.find(i => i.name.toLowerCase() === name.toLowerCase());
      if (!who || !it) return this.say(ch, '쓰는 법: !작성 피클 journey (그 블로그·채널을 쓰는 AI 표시) — 블로그가 아직 없으면 주소를 먼저 붙여 넣어 주세요');
      const ai = this.router.find(who);
      it.writer = ai ? ai.name : who; this.save();
      await this.say(ch, `✍️ **${it.name}**는 ${it.writer} 담당으로 표시했어요. 이제 **${this.report.title(it)}**로 보여요.${ai?.guarded ? ` (${ai.name}은 지금처럼 사장님이 직접 부를 때만 움직여요)` : ''}`);
      await this.refreshReport(true, false);
      return;
    }
    if (cmd === '구글' || cmd === 'google') return this.googleCmd(p[1] || '', ch);
    if (cmd === '관리주소') return this.say(ch, `🔐 ${p[1] || '그 주소'}는 로그인해야 열리는 관리 화면이라 블로그로 넣지 않았어요. D-Cast는 관리 화면에 들어가지 않아요. 블로그를 넣으려면 블로그 첫 화면 주소를 붙여 넣어 주세요.`);
    if (cmd === '방향' || cmd === 'direction') {
      const name = p.slice(1).join(' ').trim();
      if (name && !this.report.find(name)) return this.say(ch, `보고서에 「${name}」 블로그가 없어요.`);
      await this.say(ch, `🧭 ${name || '공개 블로그 전부'} 방향을 ${this.lead().name}에게 정리 부탁했어요. 끝나면 각 블로그 창에 올라가요.`);
      this.blogDirections(name, true).then(n => this.say(ch, `🧭 블로그 방향 ${n}개 정리 완료${n ? '' : ' (공개이고 글이 있는 블로그가 없거나, 정리 담당 AI가 쉬는 중이에요)'}`)).catch(e => log('방향 오류', e.message));
      return;
    }
    if (cmd === '빼기' || cmd === 'remove') {
      const name = p.slice(1).join(' ').trim();
      if (!this.report.remove(name)) return this.say(ch, `보고서에 「${name}」이(가) 없어요.`);
      const own = this.report.s.itemChans?.[name];
      if (own) { await this.dc.http('DELETE', `/channels/${own.channel}`).catch(() => {}); delete this.report.s.itemChans[name]; }
      this.save(); await this.refreshReport(true, false);
      return this.say(ch, `보고서에서 뺐어요: ${name}`);
    }
    if (cmd === '보고창' || cmd === '보고' || cmd === 'report') {
      const m = text.match(/<#(\d+)>/);
      if (m) { this.report.s.channel = m[1]; this.report.s.board = ''; this.save(); }
      if (!this.report.s.channel || !this.report.s.sections) {
        const made = await this.makeReportChannels();
        if (!made && !this.report.s.channel) return this.say(ch, '보고서 채널을 못 만들었어요. 봇에 「채널 관리」 권한이 있는지 확인해 주세요. (또는 채널을 하나 만들고 `!보고창 #채널이름`)');
      }
      await this.say(ch, `📊 보고서: ${this.reportLinks()} — 지금 새로 읽는 중…`);
      await this.refreshReport(true);
      return;
    }
    if (cmd === 'help' || cmd === '도움') return this.say(ch, HELP);
    return this.say(ch, this.status());
  }

  usageReport(now = Date.now()) {
    const lines = ['📊 AI 사용량 (0~100%, 추정)'];
    for (const a of this.agents) {
      if (!a.enabled && !this.usage.used(a.id, now)) continue;
      lines.push(this.usageLine(a, now));
    }
    lines.push('※ 사이트가 남은 양을 알려주지 않아서, D-Cast로 보낸 횟수를 요금제 기준 한도로 나눈 어림값이에요. 웹에서 직접 쓴 건 안 세요.');
    lines.push('한도 바꾸기: `!한도 이름 횟수 시간` · 막힘 풀기: `!한도 이름 풀기`');
    return lines.join('\n');
  }


  usageLine(a, now = Date.now()) {
    const q = this.usage.quota(a.id);
    const p = this.usage.percent(a.id, now);
    const used = this.usage.used(a.id, now);
    const until = this.usage.blockedUntil(a.id, now);
    let tail;
    if (until) tail = `막힘 · 약 ${hoursText(until - now)} 뒤 풀림`;
    else if (!q.max) tail = `최근 하루 ${used}번`;
    else {
      const first = this.usage.oldestInWindow(a.id, now);
      tail = `${used}/${q.max}번 · ${windowText(q.hours)} 기준` + (used && first ? ` · 하나씩 풀리기 시작: ${hoursText(first + q.hours * 3600000 - now)} 뒤` : '');
    }
    return `${dot(a)} **${a.name}** (${q.plan}) ${bar(p)}\n　${tail}${a.enabled ? '' : ' · 꺼짐'}`;
  }

  /** AI 채널(패널) 맨 아래에 그 AI 사용량 판을 띄워 둔다. repost면 지우고 새로 올려 맨 아래로, 아니면 그 자리에서 고친다 */
  async refreshBoard(a, repost = false) {
    if (!a?.panel) return;
    const boards = (this.state.boards ||= {});
    const t = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
    const note = a.guarded && !a.enabled ? '\n　(디스코드에 직접 연결돼 있어서 D-Cast가 횟수를 세지 못해요)' : '';
    const text = `📊 실시간 사용량 · ${t} 기준\n${this.usageLine(a)}${note}`;
    const b = boards[a.id] || {};
    try {
      if (b.id && b.ch === a.panel && !repost) {
        try { await this.dc.edit(a.panel, b.id, text); return; } catch (e) { if (e.status !== 404) throw e; }
      } else if (b.id && b.ch) await this.dc.remove(b.ch, b.id).catch(() => {});
      boards[a.id] = { ch: a.panel, id: await this.dc.post1(a.panel, text) };
      this.save();
    } catch (e) { log('사용량 판 실패', a.name, e.message); }
  }

  /** 「📊 보고서」 분류에는 종합, 그리고 「📝 블로그」「▶️ 유튜브」「📸 인스타」「🧵 스레드」 분류를 따로 만들어 각자 현황 창을 둔다 (이미 있는 건 옮기기만) */
  async makeReportChannels() {
    const R = this.report.s;
    this.triedSections = true;
    try {
      const main = await this.dc.http('GET', `/channels/${this.main}`);
      const make = body => this.dc.http('POST', `/guilds/${main.guild_id}/channels`, body);
      if (!R.category) R.category = (await make({ name: '📊 보고서', type: 4 })).id;
      if (R.channel) await this.dc.http('PATCH', `/channels/${R.channel}`, { name: '📊종합', parent_id: R.category }).catch(e => log('종합 창 옮기기 실패', e.message));
      else { R.channel = (await make({ name: '📊종합', type: 0, parent_id: R.category, topic: '블로그·유튜브·인스타·스레드 한눈에 (D-Cast가 30분마다 자동으로 고쳐요)' })).id; R.board = ''; }
      R.sections ||= {}; R.cats ||= {};
      for (const S of SECTIONS) {
        if (!R.cats[S.kind]) { R.cats[S.kind] = (await make({ name: S.cat, type: 4 })).id; this.save(); }
        const sec = R.sections[S.kind];
        if (sec?.channel) {
          if (sec.parent !== R.cats[S.kind]) await this.dc.http('PATCH', `/channels/${sec.channel}`, { name: S.ch, parent_id: R.cats[S.kind], position: 0 }).then(() => { sec.parent = R.cats[S.kind]; }).catch(e => log('현황 창 옮기기 실패', S.title, e.message));
          continue;
        }
        const c = await make({ name: S.ch, type: 0, parent_id: R.cats[S.kind], position: 0, topic: `${S.title} 전체 현황 (D-Cast가 30분마다 자동으로 고쳐요)` });
        R.sections[S.kind] = { channel: c.id, board: '', parent: R.cats[S.kind] };
        this.save();
      }
      this.save();
      return true;
    } catch (e) { log('보고서 창 만들기 실패', e.message); this.save(); return false; }
  }
  makeReportChannel() { return this.makeReportChannels(); }

  /** 개별 창 이름: 블로그는 🔓/🔒 + 이름, 나머지는 이름만 (분류가 이미 블로그·유튜브·인스타·스레드를 알려 준다) */
  itemLabel(it) { return `${this.report.lock(it)}${chanName(it.name)}${it.writer ? `（${it.writer}）` : ''}`; } // 디스코드 창 이름은 반각 괄호를 지워서 전각 괄호를 쓴다
  itemParent(it) { const R = this.report.s; return R.cats?.[it.kind] || R.category; }

  /** 블로그·유튜브·인스타·스레드는 하나마다 개별 창을 그 분류 안에 만든다 (없는 것만) */
  async ensureItemChannels() {
    const R = this.report.s;
    if (!R.category) return;
    R.itemChans ||= {};
    let guild = null;
    for (const it of R.items) {
      if (!ITEM_KINDS.has(it.kind) || R.itemChans[it.name]?.channel) continue;
      try {
        guild ||= (await this.dc.http('GET', `/channels/${this.main}`)).guild_id;
        const label = this.itemLabel(it), parent = this.itemParent(it);
        const c = await this.dc.http('POST', `/guilds/${guild}/channels`, { name: label, type: 0, parent_id: parent, topic: `${it.name} 현황 · ${it.home || it.url} (D-Cast가 30분마다 자동으로 고쳐요)` });
        R.itemChans[it.name] = { channel: c.id, board: '', label, parent };
        this.save();
      } catch (e) { log('개별 창 만들기 실패', it.name, e.message); return; }
    }
  }

  /** 예전에 블로그로 잘못 들어간 관리 화면 주소(애드센스·서치 콘솔 등)를 빼고 그 창도 지운다. 애드센스 번호는 살려서 저장 */
  async cleanAdminItems() {
    const R = this.report, bad = R.s.items.filter(i => { try { return /(^|\.)(google\.[a-z.]+|blogger\.com|googleusercontent\.com)$/.test(new URL(i.url).hostname); } catch { return false; } });
    for (const it of bad) {
      const pub = String(it.url).match(/pub-\d{10,20}/)?.[0];
      if (pub && !R.s.adsense) R.s.adsense = pub;
      const own = R.s.itemChans?.[it.name];
      if (own) { await this.dc.http('DELETE', `/channels/${own.channel}`).catch(() => {}); delete R.s.itemChans[it.name]; }
      R.remove(it.name);
    }
    if (bad.length) { this.save(); await this.say(this.main, `🧹 블로그로 잘못 들어갔던 관리 화면 주소 ${bad.length}개(${bad.map(i => i.name).join(', ')})를 뺐어요.${R.s.adsense ? ` 💰 애드센스 번호 ${R.s.adsense}는 저장해 두었어요.` : ''}`); }
    return bad.length;
  }

  reportLinks() {
    const R = this.report.s;
    return [R.channel && `📊종합 <#${R.channel}>`, ...SECTIONS.map(S => R.sections?.[S.kind]?.channel && `${S.ch} <#${R.sections[S.kind].channel}>`)].filter(Boolean).join(' · ');
  }

  /** 공개 블로그마다 최근 글 제목을 정리 담당 AI에게 보여 주고 「블로그 방향」을 그 블로그 창에 올린다 (블로그마다 7일에 한 번, 또는 부탁할 때) */
  async blogDirections(only = '', force = false) {
    if (this.directing) return 0;
    this.directing = true;
    let done = 0;
    try {
      const R = this.report;
      for (const it of R.s.items) {
        if (it.kind !== 'blog' || (only && it.name !== only)) continue;
        const h = R.s.itemChans?.[it.name], r = R.cache[it.name];
        if (!h?.channel || !r?.ok || r.access !== 'open' || !r.posts.length) continue;
        if (!force && h.dirAt && Date.now() - h.dirAt < 7 * 86400000) continue;
        const lead = this.lead();
        if (!lead?.enabled || this.usage.blockedUntil(lead.id)) break;
        h.dirAt = Date.now(); this.save();
        const titles = r.posts.slice(0, 30).map(p => `- ${p.title} (${new Date(p.date).toISOString().slice(0, 10)})`).join('\n');
        const prompt = `다음은 블로그 「${it.name}」(${it.home || it.url})의 최근 글 제목과 날짜야. 총 ${r.total ?? '?'}편, 댓글 총 ${r.commentTotal ?? '?'}개.\n${titles}\n\n이 블로그의 방향을 한국어로 짧게 정리해 줘. 형식:\n1) 지금 주제 (한 줄)\n2) 잘 되고 있는 점 2개\n3) 비어 있거나 겹치는 점 2개\n4) 다음에 쓸 글 제목 5개\n5) 앞으로 2주 방향 (두 줄)\n제목 목록만 보고 판단하고, 모르는 숫자나 사실은 지어내지 마.`;
        try {
          const ans = await this.enqueue(lead, () => this.askAgent(lead, prompt));
          const day = new Date().toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric' });
          await this.say(h.channel, `🧭 **${it.name} 블로그 방향** · ${day} · ${lead.name} 정리\n\n${ans}`);
          if (h.board) { await this.dc.remove(h.channel, h.board).catch(() => {}); h.board = await this.dc.post1(h.channel, R.itemBoard(it)); }
          done++; this.save();
        } catch (e) { h.dirAt = 0; this.save(); log('블로그 방향 실패', it.name, e.message); if (hitLimit(e.message)) break; }
      }
    } finally { this.directing = false; }
    return done;
  }

  /** 현황판 하나를 그 창 맨 아래에 두기 (바뀐 것만 고치고, 새 글이 올라왔으면 다시 올림) */
  async putBoard(ch, holder, text, repost) {
    if (holder.board && !repost) {
      try { await this.dc.edit(ch, holder.board, text); return; } catch (e) { if (e.status !== 404) throw e; }
    } else if (holder.board) await this.dc.remove(ch, holder.board).catch(() => {});
    holder.board = await this.dc.post1(ch, text);
  }

  /** 피드를 읽고, 새 글·영상 알림을 각 창에 올린 뒤 현황판들을 맨 아래에 둔다 */
  async refreshReport(repost = false, fetch = true) {
    const R = this.report;
    if (!R.s.channel || !R.s.items.length && !repost) return;
    if (!R.s.sections && !this.triedSections) await this.makeReportChannels();
    try {
      await this.ensureItemChannels();
      const secs = R.s.sections || {}, items = R.s.itemChans || {};
      const chOf = (k, name) => items[name]?.channel || secs[k]?.channel || R.s.channel;
      const news = fetch ? await R.refresh() : [];
      if (fetch) await this.googleData();
      const touched = new Set();
      for (const { item, post } of news) {
        const S = SECTIONS.find(x => x.kind === item.kind) || SECTIONS[0];
        await this.say(chOf(item.kind, item.name), `🆕 ${S.news} · **${item.name}**\n「${post.title}」\n${post.link}`);
        touched.add(item.kind); touched.add('@' + item.name);
      }
      for (const it of R.s.items) {
        const h = items[it.name];
        const label = this.itemLabel(it), parent = this.itemParent(it);
        if (h?.channel && (h.label !== label || h.parent !== parent)) { // 공개/비공개가 바뀌거나 분류를 옮길 때 창 이름·자리도 바꾼다
          await this.dc.http('PATCH', `/channels/${h.channel}`, { name: label, parent_id: parent }).then(() => { h.label = label; h.parent = parent; }).catch(e => log('창 이름 바꾸기 실패', it.name, e.message));
        }
        if (h?.channel) await this.putBoard(h.channel, h, R.itemBoard(it), repost || touched.has('@' + it.name)).catch(e => log('개별 창 판 오류', it.name, e.message));
      }
      const links = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, v.channel]));
      for (const S of SECTIONS) if (secs[S.kind]?.channel) await this.putBoard(secs[S.kind].channel, secs[S.kind], R.board(S.kind, Date.now(), links), repost);
      const chans = Object.fromEntries(SECTIONS.map(S => [S.kind, secs[S.kind]?.channel]));
      const text = R.s.sections ? R.summary(chans) : SECTIONS.filter(S => R.s.items.some(i => i.kind === S.kind)).map(S => R.board(S.kind)).join('\n\n') || R.summary();
      await this.putBoard(R.s.channel, R.s, text, repost || (!R.s.sections && news.length > 0));
      this.save();
      if (!this.opts.noDirection) this.blogDirections().catch(e => log('블로그 방향 오류', e.message));
    } catch (e) { log('보고서 오류', e.message); }
  }

  async refreshBoards(repost = false) { for (const a of this.agents) if (a.panel) await this.refreshBoard(a, repost); }

  /** '!' 없이 말로 한 부탁 중 D-Cast가 직접 할 일(보고창·유튜브·블로그·사용량)을 명령으로 바꾼다. 아니면 [] → AI에게 질문 */
  understand(text) {
    const urls = [...new Set((text.match(/https?:\/\/[!-;=?-~]+/g) || []).map(u => u.replace(/[),.]+$/, '')))];
    const handles = [...new Set((text.match(/(^|\s)@[A-Za-z0-9_.-]{3,}/g) || []).map(h => h.trim()).filter(h => !this.router.find(h.slice(1))))];
    if (!urls.length && !handles.length && text.length > 200) return [];
    // 주소·@채널·흔한 부탁 말을 빼고 남는 게 거의 없으면 "등록해 달라"는 뜻으로 본다
    const rest = text.replace(/https?:\/\/[!-;=?-~]+/g, '').replace(/(^|\s)@[A-Za-z0-9_.-]{3,}/g, '')
      .replace(/블로그|유튜브|유트브|youtube|blog|인스타그램|인스타|instagram|스레드|쓰레드|threads|채널|계정|아이디|주소|링크|연결|추가|등록|넣어|붙여|체크|확인|정리|보고창|보고서|보고|해줘|해 줘|해주세요|줘|좀|이거|여기|전부|다|들|[\s.,!?~:;·\-]/gi, '');
    const plain = rest.length <= 6;
    const tubeWord = /유튜브|유트브|youtube/i.test(text), instaWord = /인스타|instagram/i.test(text), threadWord = /스레드|쓰레드|threads/i.test(text);
    // "○○는 피클이 작성해" → 그 블로그·채널의 담당 AI 표시
    if (/작성|담당|쓴다|써|씀|운영/.test(text)) {
      const ai = this.agents.find(a => [a.name, ...(a.aliases || [])].some(n => new RegExp(`${n}(?:이|가|을|를|은|는|으로|로|에게)?\\s*(?:작성|담당|쓴다|써|씀|운영)`, 'i').test(text)));
      if (ai) {
        const R = this.report;
        const hostKey = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
        const it = urls.map(hostKey).filter(Boolean).map(h => R.s.items.find(i => [i.url, i.home].some(x => x && hostKey(/^https?:/.test(x) ? x : 'https://' + x) === h))).find(Boolean)
          || R.s.items.find(i => text.includes(i.name));
        if (it) return [`!작성 ${ai.name} ${it.name}`];
        if (urls[0]) return [`!블로그 ${blogName(urls[0])} ${urls[0]}`, `!작성 ${ai.name} ${blogName(urls[0])}`];
      }
    }
    const out = [];
    const isTube = u => /youtube\.com|youtu\.be/.test(u), isInsta = u => /instagram\.com/.test(u), isThread = u => /threads\.(net|com)/.test(u);
    const idOf = u => (u.match(/(?:instagram\.com|threads\.(?:net|com))\/@?([A-Za-z0-9_.]+)/) || [, '계정'])[1];
    if (handles.length && (instaWord || threadWord || tubeWord || plain)) {
      const cmd = instaWord ? '!인스타' : threadWord ? '!스레드' : '!유튜브';
      for (const h of handles) out.push(`${cmd} ${h.slice(1)} ${h}`);
    }
    if (tubeWord || plain) for (const u of urls.filter(isTube)) out.push(`!유튜브 ${(u.match(/@([\w.-]+)/) || [, '유튜브'])[1]} ${u}`);
    // 구글·블로거 관리 화면(애드센스·서치 콘솔·블로거 관리자 등)은 블로그 주소가 아니다
    const hostOfU = u => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };
    const isAdmin = u => /(^|\.)(google\.[a-z.]+|blogger\.com|googleusercontent\.com|studio\.youtube\.com|facebook\.com|business\.facebook\.com)$/.test(hostOfU(u));
    const pubIn = t => (t.match(/(?:ca-)?pub-\d{10,20}/) || [])[0];
    for (const u of urls.filter(isAdmin)) {
      if (/adsense/.test(hostOfU(u) + u) && pubIn(u)) out.push(`!애드센스 ${pubIn(u).replace(/^ca-/, '')}`);
      else out.push(`!관리주소 ${hostOfU(u)}`);
    }
    if (!urls.length && /(구글|서치\s*콘솔|search\s*console).{0,10}(연결|연동|로그인|다시)/i.test(text)) return ['!구글'];
    if (this.state.gsetup > 0 && /^(다음|다음 화면|했어|됐어|완료)\s*[.!]?$/.test(text.trim())) return ['!구글 다음'];
    if (urls.some(u => /search\.google\.com\/search-console/.test(u)) && !this.google.connected) return ['!구글'];
    if (!urls.length && /애드센스|adsense/i.test(text) && pubIn(text)) out.push(`!애드센스 ${pubIn(text).replace(/^ca-/, '')}`);
    for (const u of urls.filter(isInsta)) out.push(`!인스타 ${idOf(u)} ${u}`);
    for (const u of urls.filter(isThread)) out.push(`!스레드 ${idOf(u)} ${u}`);
    if (/블로그|blog/i.test(text) || plain) for (const u of urls.filter(u => !isTube(u) && !isInsta(u) && !isThread(u) && !isAdmin(u))) out.push(`!블로그 ${blogName(u)} ${u}`);
    if (!out.length && !urls.length && !handles.length) {
      if (/방향/.test(text) && /블로그/.test(text)) out.push('!방향');
      else if (/보고창|보고서|(블로그|유튜브|유트브|인스타|스레드).{0,12}(체크|확인|정리|현황|어때|보여)/.test(text)) out.push('!보고창');
      else if (/^(사용량|사용량\s*(보여|알려)\S*)$/.test(text.trim())) out.push('!사용량');
    }
    return out;
  }

  /** 블로그·유튜브 여러 개를 한 번에: 하나씩 확인해서 연결됨 / 이미 있음 / 실패로 정리해 한 번에 알려 준다 */
  async addMany(cmds, ch = this.main, title = '확인 결과') {
    const R = this.report, ok = [], had = [], bad = [];
    const key = u => { const s = String(u).trim().toLowerCase(); if (s.startsWith('@')) return s; try { const x = new URL(s.startsWith('http') ? s : 'https://' + s); return x.hostname.replace(/^www\./, '') + (/youtube\.com$/.test(x.hostname) ? x.pathname.replace(/\/$/, '') : ''); } catch { return s; } };
    for (const c of cmds) {
      const p = c.trim().split(/\s+/);
      const kind = KIND[p[0].replace(/^!/, '')] || 'blog';
      const url = p[p.length - 1], name = p.slice(1, -1).join(' ');
      const dup = R.s.items.find(i => i.name === name || key(i.url) === key(url) || (i.home && key(i.home) === key(url)));
      if (dup) { had.push(dup.name); continue; }
      try { await R.add(kind, name, url); const it = R.find(name) || R.s.items.at(-1); if (!R.cache[it.name]) await R.read(it); ok.push(it); }
      catch (e) { bad.push(`❌ **${name}** (${url}) — ${e.message}`); }
    }
    this.save();
    const lines = [`📋 **${title}** — ${cmds.length}개 중 ✅ ${ok.length} · ⏭️ ${had.length} · ❌ ${bad.length}`];
    if (ok.length) lines.push('\n✅ **새로 연결**', ...ok.map(it => `${(SECTIONS.find(S => S.kind === it.kind) || SECTIONS[0]).icon} ` + R.line(it)));
    if (had.length) lines.push(`\n⏭️ **이미 연결돼 있음**: ${had.join(', ')}`);
    if (bad.length) lines.push('\n❌ **연결 못 함** (주소가 맞는지, 블로그가 공개인지 확인해 주세요)', ...bad);
    if (ok.length || had.length) lines.push(`\n📊 ${this.reportLinks()}`);
    await this.say(ch, lines.join('\n'));
    if (ok.length) await this.refreshReport(true, false);
  }

  seedWriters() { for (const [n, w] of Object.entries(SEED_WRITERS)) { const it = this.report.find(n); if (it && !it.writer) it.writer = w; } this.save(); }

  /** 처음 한 번: 보고창이 없으면 만들고, 알고 있는 블로그·유튜브를 미리 붙여 둔다 */
  async seedReport() {
    const R = this.report;
    const ver = R.s.seeded === true ? 1 : (R.s.seeded || 0);
    if (ver >= SEED_VERSION) return;
    R.s.seeded = SEED_VERSION; this.save();
    if (!(await this.makeReportChannels()) && !R.s.channel) return;
    if (ver >= 1) { // 예전에 한 번 준비했으면: 창을 나누고, 새로 알게 된 것만 붙이고 정리해서 알린다
      if (ver < 3) await this.say(this.main, `📊 보고서를 창별로 나눴어요 → ${this.reportLinks()}`);
      if (ver < 6) await this.cleanAdminItems();
      await this.ensureItemChannels();
      if (ver < 5) await this.say(this.main, `📂 보고서를 📝블로그 · ▶️유튜브 · 📸인스타 · 🧵스레드 분류로 나눴어요. 각 분류 안에 하나마다 창이 있어요 → ${this.reportLinks()}`);
      const more = SEED_SOURCES.filter(([, name]) => !R.find(name)).map(([kind, name, url]) => `!${kind === 'youtube' ? '유튜브' : '블로그'} ${name} ${url}`);
      if (more.length) await this.addMany(more, this.main, '블로그 주소 자동 연결');
      this.seedWriters();
      await this.refreshReport(true, true);
      return;
    }
    await this.say(this.main, `📊 보고서를 준비했어요 → ${this.reportLinks()} — 사장님 블로그·유튜브를 하나씩 확인해서 붙일게요. 인스타·스레드는 주소만 붙여넣으면 돼요.`);
    const all = SEED_SOURCES.filter(([, name]) => !R.find(name)).map(([kind, name, url]) => `!${kind === 'youtube' ? '유튜브' : '블로그'} ${name} ${url}`);
    if (all.length) await this.addMany(all, this.main, '블로그·유튜브 연결');
    else await this.refreshReport(true, false);
    this.seedWriters();
  }

  status() {
    const lines = ['🖥️ D-Cast 데스크탑 (PC 크롬 중계)', `정리 담당: ${this.lead().name} · 대기 작업: ${this.pending}`];
    for (const a of this.agents) lines.push(`${dot(a)} ${a.name}: ${a.enabled ? '켜짐' : a.url ? '꺼짐' : '주소 없음'}${a.guarded ? ' (직접 부를 때만)' : ''}${a.panel ? ` · <#${a.panel}>` : ''}`);
    lines.push('명령: !도움');
    return lines.join('\n');
  }

  // ---------- 디스코드 받기 ----------
  async onMessage(m) {
    const text = m.text.trim();
    if (!text) return;
    if (!this.owners.length) {
      if (text.startsWith('!claim') && m.channelId === this.main) {
        this.owners = [m.userId]; this.cfg.ownerIds = this.owners;
        fs.writeFileSync(this.cfgPath, JSON.stringify(this.cfg, null, 2));
        return this.say(this.main, '주인으로 등록했어요. 이제 이 분 말만 들어요.');
      }
      return;
    }
    if (!this.owners.includes(m.userId)) return; // 주인 말만 듣는다
    if (text.startsWith('!')) return this.command(text, m.channelId);
    const auto = m.channelId === this.main ? this.understand(text) : [];
    if (auto.length) {
      log('알아들음', auto.join(' / '));
      const adds = auto.filter(c => /^!(블로그|유튜브|인스타|스레드) /.test(c));
      if (adds.length > 1 && adds.length === auto.length) {
        await this.say(this.main, `🤖 알아들었어요 → 주소 ${adds.length}개를 하나씩 확인할게요… (조금 걸려요)`);
        return this.addMany(adds, this.main);
      }
      await this.say(this.main, `🤖 알아들었어요 → ${auto.map(c => '`' + c + '`').join(' · ')}`);
      for (const c of auto) await this.command(c, m.channelId);
      return;
    }
    log('받음', m.channelId === this.main ? '지휘실' : (this.panelOwner(m.channelId)?.name || '?'), text.slice(0, 60));
    this.round(text, m.channelId).catch(e => log('처리 오류', e.stack || e.message));
  }

  async pollOnce(first = false) {
    for (const ch of this.channels()) {
      try {
        if (first && !this.state.last[ch]) { this.state.last[ch] = await this.dc.latestId(ch); continue; }
        const { messages, last } = await this.dc.after(ch, this.state.last[ch] || '0');
        if (last && last !== this.state.last[ch]) { this.state.last[ch] = bigger(last, this.state.last[ch]); this.save(); }
        if (!first) for (const m of messages) await this.onMessage(m);
      } catch (e) {
        if (e.status === 401) { this.fatal = '봇 토큰이 틀렸어요. 설정 파일의 hubToken 을 확인해 주세요'; this.stopped = true; return; }
        if (e.status === 403 || e.status === 404) { if (!this.warned?.[ch]) { (this.warned ||= {})[ch] = 1; log(`⚠️ 채널 ${ch} 를 읽을 수 없어요 (${e.status})`); } continue; }
        log('디스코드 확인 오류', e.message);
      }
    }
  }

  // ---------- 정해진 시간 일 ----------
  async runSchedule(d = new Date()) {
    const days = '일월화수목금토';
    const today = d.toISOString().slice(0, 10);
    for (const s of this.cfg.schedule || []) {
      const [h, mi] = String(s.at || '').split(':').map(Number);
      if (Number.isNaN(h)) continue;
      if (s.days && !s.days.includes(days[d.getDay()])) continue;
      const at = new Date(d); at.setHours(h, mi || 0, 0, 0);
      const key = `${today} ${s.at} ${s.text}`.slice(0, 120);
      if (d < at || this.state.fired[key]) continue;
      this.state.fired[key] = 1;
      for (const k of Object.keys(this.state.fired)) if (!k.startsWith(today)) delete this.state.fired[k];
      this.save();
      if (d - at > 30 * 60000) continue; // 30분 넘게 늦었으면(컴퓨터가 꺼져 있었으면) 건너뜀
      await this.say(this.main, `⏰ 정해진 시간 일 (${s.at})\n${s.text}`);
      this.round(s.text, this.main).catch(e => log('일정 오류', e.message));
    }
  }

  /** D-Cast는 한 PC에 하나만: 이미 켜져 있으면 새로 켠 쪽이 조용히 끝난다 */
  lockOnce() {
    const lock = path.join(path.dirname(this.cfgPath), 'dcast-desktop.lock');
    try {
      const pid = +fs.readFileSync(lock, 'utf8');
      if (pid && pid !== process.pid) { try { process.kill(pid, 0); throw Object.assign(new Error(`D-Cast가 이미 켜져 있어요 (번호 ${pid}) — 하나만 켜 둘게요`), { exitCode: 0 }); } catch (e) { if (e.exitCode === 0) throw e; } }
    } catch (e) { if (e.exitCode === 0) throw e; }
    fs.writeFileSync(lock, String(process.pid));
    const off = () => { try { if (+fs.readFileSync(lock, 'utf8') === process.pid) fs.unlinkSync(lock); } catch {} };
    process.once('exit', off);
  }

  async run() {
    if (!this.opts?.noLock) this.lockOnce();
    if (!this.cfg.hubToken || /REPLACE/.test(this.cfg.hubToken)) throw Object.assign(new Error('설정 파일에 봇 토큰(hubToken)이 없어요'), { exitCode: 3 });
    await this.connect();
    await this.pollOnce(true);
    if (!this.opts?.keepAgents) this.restOnce();
    this.hold = [];
    if (!this.opts?.noSeed) await this.seedReport().catch(e => log('보고창 준비 오류', e.message));
    await this.flush(`🖥️ D-Cast 데스크탑 시작 — 켜진 AI: ${this.agents.filter(a => a.enabled).map(a => a.name).join(', ')}\n!check 로 로그인 상태, !도움 으로 명령을 볼 수 있어요.`);
    await this.refreshBoards(true);
    let tick = 0, lastBoard = Date.now(), lastReport = Date.now() - 29 * 60000; // 켜고 1분 뒤 첫 보고
    while (!this.stopped) {
      await this.pollOnce();
      if (tick++ % 15 === 0) { await this.runSchedule().catch(e => log('일정 오류', e.message)); if (this.state.gsetup >= SETUP_PAGES.length && !this.google.connected && !this.gLogging && this.google.client()) this.googleLogin().catch(() => {}); }
      if (Date.now() - lastBoard > 5 * 60000) { lastBoard = Date.now(); await this.refreshBoards(); }
      if (Date.now() - lastReport > 30 * 60000) { lastReport = Date.now(); await this.refreshReport(); }
      await sleep(this.pollMs);
    }
    if (this.fatal) throw Object.assign(new Error(this.fatal), { exitCode: 3 });
  }
}

// 사장님 블로그·유튜브 (처음 켤 때 보고창에 미리 붙임)
const SEED_SOURCES = [
  ['blog', '꿈의 세상', 'https://dream-ledger.blogspot.com'],
  ['youtube', 'CLIMBLOOM', '@CLIMBLOOM'],
  ['youtube', 'Harbor Echo Horizon', '@HarborEchoHorizon'],
  ['blog', '칠이공 노트', 'https://note720.blogspot.com/'],
  ['blog', 'Wander Korea-log', 'https://wander.endic-shu.com/'],
  ['blog', 'benefitory', 'https://benefitory.endic-shu.com/'],
  ['blog', 'kor', 'https://kor.endic-shu.com/'],
  ['blog', 'player', 'https://player.endic-shu.com/'],
  ['blog', 'journey', 'https://journey.endic-shu.com/'],
  ['blog', 'endic-shu', 'https://www.endic-shu.com/'],
];
const SEED_VERSION = 7;
/** 처음부터 담당 AI가 정해진 블로그 */
const SEED_WRITERS = { journey: '피클' };
const ITEM_KINDS = new Set(['blog', 'youtube', 'insta', 'threads']);
/** 창 이름으로 쓸 한글 이름 (영어 이름은 디스코드가 소문자로 바꿔서 알아보기 어렵다) */
const CHAN_ALIAS = { harborechohorizon: '하보에코호라이즌', climbloom: '클라임블룸' };
const chanName = n => CHAN_ALIAS[String(n).toLowerCase().replace(/[^a-z0-9]/g, '')] || n;
const KIND = { 블로그: 'blog', blog: 'blog', 유튜브: 'youtube', youtube: 'youtube', 인스타: 'insta', 인스타그램: 'insta', instagram: 'insta', 스레드: 'threads', threads: 'threads' };

// 주소 → 보고창 이름 (아는 블로그는 한글 이름, 나머지는 주소 앞부분)
const BLOG_NAMES = { 'dream-ledger.blogspot.com': '꿈의 세상', 'note720.blogspot.com': '칠이공 노트', 'wander.endic-shu.com': 'Wander Korea-log' };
function blogName(u) {
  try { const h = new URL(u).hostname.replace(/^(www|m)\./, ''); return BLOG_NAMES[h] || h.split('.')[0]; } catch { return '블로그'; }
}

const HELP = [
  '📖 D-Cast 데스크탑 명령',
  '그냥 쓰기 → 정리 담당(클로드)이 답해요',
  '@그록 @퍼플렉시티 … → 부른 AI들이 각자 답하고 클로드가 정리',
  '@모두 … → 켜진 AI 전부(피클 빼고)',
  '패널 채널에 쓰기 → 그 AI에게만',
  '!status 상태 · !check 로그인 점검 · !사용량 AI별 사용량(%) · !stats 사용 기록',
  '!한도 이름 횟수 시간 → 한도 바꾸기 (예: !한도 챗지피티 10 5) · !한도 이름 풀기',
  '!full 이름 → 그 AI의 마지막 답 전체',
  '!on 이름 / !off 이름 · !lead 이름 · !new (모두|이름) 새 대화',
  '!url 이름 https://… → 그 AI의 웹 주소 바꾸기(피클·뮤즈·클로드 프로젝트)',
  '구글 연결 (또는 !구글) → 서치 콘솔·애드센스 연결: 구글 화면을 차례로 열어 주고, 끝나면 허용만 누르면 돼요',
  '!보고창 → 보고서(종합·블로그·유튜브·인스타·스레드 창) 만들기/새로 읽기 · !방향 [블로그] → 블로그 방향 정리 · !블로그·!유튜브·!인스타·!스레드 이름 주소 · !빼기 이름 · 주소만 붙여넣어도 알아서 분류',
].join('\n');

// 직접 실행할 때만 시작
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const p = findConfig();
  if (!p) { console.error('❌ dcast.config.json 을 못 찾았어요. F:\\클라임블룸 에 있는지 확인해 주세요.'); process.exit(2); }
  log('설정 파일:', p);
  const app = new App(p);
  process.on('unhandledRejection', e => log('오류', e?.stack || e));
  app.run().catch(e => { console.error('❌', e.message); process.exit(e.exitCode ?? 1); });
}
