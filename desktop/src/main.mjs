// D-Cast 데스크탑: 디스코드 지휘실·패널 채널 ↔ PC 크롬의 AI 웹사이트 중계
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Discord, bigger, validWebhook } from './discord.mjs';
import { Router, brief, hitLimit } from './router.mjs';
import { buildAgents, Site, color, dot, hostOf } from './sites.mjs';
import { Usage, bar, hoursText, windowText } from './usage.mjs';
import { Report } from './report.mjs';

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
  async say(ch, text) { try { await this.dc.send(ch, text); } catch (e) { log('보내기 실패', e.message); } }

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
  async post(a, reply, origin) {
    const lim = 700;
    if (origin && origin !== this.main) { await this.card(origin, a, reply); return; }
    if (a.id === this.lead().id || !a.panel) {
      const short = brief(reply, 1500);
      await this.card(this.main, a, short + (short.length < reply.length ? `\n\n▶ 전문: \`!full ${a.aliases[0]}\`` : ''));
      return;
    }
    await this.card(a.panel, a, reply);
    await this.say(this.main, `${dot(a)} ${a.name} → <#${a.panel}>\n${brief(reply, lim)}`);
  }

  // ---------- 일 처리 ----------
  /** 사용자 글 하나 = 한 판(round). 불린 AI들 → 넘기기(@이름) → 2명 이상이면 리더가 정리 */
  async round(text, origin) {
    this.remember('사용자', text);
    const owner = origin !== this.main ? this.panelOwner(origin) : null;
    const targets = owner ? (owner.enabled ? [owner] : []) : this.router.targetsForUser(text);
    if (!targets.length) { await this.say(origin, '지금 켜진 AI가 없어요. `!on 이름` 으로 켜 주세요.'); return; }
    const results = [];
    const tasks = targets.map(a => this.task(a, '사용자', text, 0, origin, results));
    await Promise.all(tasks);
    const who = new Set(results.map(r => r[0]));
    if (!owner && who.size >= 2 && this.lead().enabled) {
      const lead = this.lead();
      await this.dc.typing(this.main);
      try {
        const sum = await this.enqueue(lead, () => this.askAgent(lead, this.router.synthPrompt(lead, text, results)));
        this.remember(lead.name + '(정리)', sum);
        this.full[lead.id + ':정리'] = sum;
        await this.card(this.main, lead, sum, '📋 정리');
      } catch (e) { await this.say(this.main, `📋 정리 실패: ${e.message}`); }
    }
  }

  async task(a, fromName, request, hop, origin, results) {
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
    await this.post(a, reply, origin);
    await this.refreshBoard(a, true);
    if (hop + 1 >= this.maxHops) return;
    const hand = this.router.handoffs(a, reply).filter(h => !h.to.guarded); // 피클 같은 'guarded'는 AI가 부를 수 없음
    await Promise.all(hand.map(h => this.task(h.to, a.name, h.text, hop + 1, origin, results)));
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
    if (cmd === '블로그' || cmd === '유튜브' || cmd === 'blog' || cmd === 'youtube') {
      const kind = cmd === '유튜브' || cmd === 'youtube' ? 'youtube' : 'blog';
      const url = p.length >= 3 ? p[p.length - 1] : '';
      const name = p.slice(1, -1).join(' ').trim();
      if (!name || !url) return this.say(ch, `쓰는 법: !${kind === 'youtube' ? '유튜브 클라임블룸 https://www.youtube.com/@채널' : '블로그 꿈의 세상 https://dream-ledger.blogspot.com'}`);
      try {
        await this.report.add(kind, name, url); this.save();
        await this.say(ch, `${kind === 'youtube' ? '▶️' : '📝'} 보고창에 연결했어요: ${this.report.line(this.report.find(name) || this.report.s.items.at(-1))}`);
        await this.refreshReport(true, false);
      } catch (e) { await this.say(ch, `⚠️ ${name} 연결 실패: ${e.message}`); }
      return;
    }
    if (cmd === '빼기' || cmd === 'remove') {
      const name = p.slice(1).join(' ').trim();
      if (!this.report.remove(name)) return this.say(ch, `보고창에 「${name}」이(가) 없어요.`);
      this.save(); await this.refreshReport(true, false);
      return this.say(ch, `보고창에서 뺐어요: ${name}`);
    }
    if (cmd === '보고창' || cmd === '보고' || cmd === 'report') {
      const m = text.match(/<#(\d+)>/);
      if (m) { this.report.s.channel = m[1]; this.report.s.board = ''; this.save(); }
      if (!this.report.s.channel) {
        const made = await this.makeReportChannel();
        if (!made) return this.say(ch, '보고창 채널을 못 만들었어요. 디스코드에서 채널을 하나 만들고 `!보고창 #채널이름` 으로 알려 주세요.');
      }
      await this.say(ch, `📊 보고창: <#${this.report.s.channel}> — 지금 새로 읽는 중…`);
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

  async makeReportChannel() {
    try {
      const main = await this.dc.http('GET', `/channels/${this.main}`);
      const c = await this.dc.http('POST', `/guilds/${main.guild_id}/channels`, { name: '📊보고창', type: 0, parent_id: main.parent_id || undefined, topic: '블로그·유튜브 현황 (D-Cast가 30분마다 자동으로 고쳐요)' });
      this.report.s.channel = c.id; this.report.s.board = ''; this.save();
      return true;
    } catch (e) { log('보고창 채널 만들기 실패', e.message); return false; }
  }

  /** 피드를 읽고, 새 글·영상 알림을 올린 뒤 현황판을 맨 아래에 둔다 */
  async refreshReport(repost = false, fetch = true) {
    const R = this.report, ch = R.s.channel;
    if (!ch || !R.s.items.length && !repost) return;
    try {
      const news = fetch ? await R.refresh() : [];
      for (const { item, post } of news) {
        await this.say(ch, `🆕 ${item.kind === 'youtube' ? '▶️ 새 영상' : '📝 새 글'} · **${item.name}**\n「${post.title}」\n${post.link}`);
      }
      const text = R.board();
      if (R.s.board && !repost && !news.length) {
        try { await this.dc.edit(ch, R.s.board, text); this.save(); return; } catch (e) { if (e.status !== 404) throw e; }
      } else if (R.s.board) await this.dc.remove(ch, R.s.board).catch(() => {});
      R.s.board = await this.dc.post1(ch, text);
      this.save();
    } catch (e) { log('보고창 오류', e.message); }
  }

  async refreshBoards(repost = false) { for (const a of this.agents) if (a.panel) await this.refreshBoard(a, repost); }

  /** '!' 없이 말로 한 짧은 부탁 중 D-Cast가 직접 할 일(보고창·유튜브·블로그·사용량)을 명령으로 바꾼다. 아니면 [] → AI에게 질문 */
  understand(text) {
    if (text.length > 200) return [];
    const out = [];
    const urls = text.match(/https?:\/\/\S+/g) || [];
    const handles = (text.match(/(^|\s)@[A-Za-z0-9_.-]{3,}/g) || []).map(h => h.trim()).filter(h => !this.router.find(h.slice(1)));
    const onlyHandles = handles.length && text.replace(/(^|\s)@[A-Za-z0-9_.-]{3,}/g, '').replace(/유튜브|유트브|youtube|채널|연결|추가|해줘|해 줘|[\s.,!?]/gi, '') === '';
    if (/보고창/.test(text) && !urls.length && !handles.length) out.push('!보고창');
    if (/유튜브|유트브|youtube/i.test(text) || onlyHandles) {
      for (const h of handles) out.push(`!유튜브 ${h.slice(1)} ${h}`);
      for (const u of urls.filter(u => /youtube\.com|youtu\.be/.test(u))) out.push(`!유튜브 ${(u.match(/@([\w.-]+)/) || [, '유튜브'])[1]} ${u}`);
    }
    if (/블로그|blog/i.test(text)) {
      for (const u of urls.filter(u => !/youtube\.com|youtu\.be/.test(u))) {
        let name = '블로그'; try { name = new URL(u).hostname.replace(/^(www|m)\./, '').split('.')[0]; } catch {}
        out.push(`!블로그 ${name} ${u}`);
      }
    }
    if (!out.length && /^(사용량|사용량\s*(보여|알려)\S*)$/.test(text.trim())) out.push('!사용량');
    return out;
  }

  /** 처음 한 번: 보고창이 없으면 만들고, 알고 있는 블로그·유튜브를 미리 붙여 둔다 */
  async seedReport() {
    const R = this.report;
    if (R.s.seeded) return;
    R.s.seeded = true; this.save();
    if (!R.s.channel && !(await this.makeReportChannel())) return;
    for (const [kind, name, url] of SEED_SOURCES) {
      if (R.find(name)) continue;
      try { await R.add(kind, name, url); } catch (e) { log('보고창 미리 연결 실패', name, e.message); }
    }
    this.save();
    await this.say(this.main, `📊 보고창을 준비했어요: <#${R.s.channel}> — ${SEED_SOURCES.map(s => s[1]).join(', ')} 연결. 나머지 블로그는 「블로그 https://주소」처럼 말만 하면 붙어요.`);
    await this.refreshReport(true, false);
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

  async run() {
    if (!this.cfg.hubToken || /REPLACE/.test(this.cfg.hubToken)) throw Object.assign(new Error('설정 파일에 봇 토큰(hubToken)이 없어요'), { exitCode: 3 });
    await this.connect();
    await this.pollOnce(true);
    await this.say(this.main, `🖥️ D-Cast 데스크탑 시작 — 켜진 AI: ${this.agents.filter(a => a.enabled).map(a => a.name).join(', ')}\n!check 로 로그인 상태, !도움 으로 명령을 볼 수 있어요.`);
    await this.refreshBoards(true);
    if (!this.opts?.noSeed) await this.seedReport().catch(e => log('보고창 준비 오류', e.message));
    let tick = 0, lastBoard = Date.now(), lastReport = Date.now() - 29 * 60000; // 켜고 1분 뒤 첫 보고
    while (!this.stopped) {
      await this.pollOnce();
      if (tick++ % 15 === 0) await this.runSchedule().catch(e => log('일정 오류', e.message));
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
];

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
  '!보고창 → 블로그·유튜브 현황 채널 만들기/새로 읽기 · !블로그 이름 주소 · !유튜브 이름 주소 · !빼기 이름',
].join('\n');

// 직접 실행할 때만 시작
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const p = findConfig();
  if (!p) { console.error('❌ dcast.config.json 을 못 찾았어요. F:\\클라임블룸 에 있는지 확인해 주세요.'); process.exit(2); }
  log('설정 파일:', p);
  const app = new App(p);
  process.on('unhandledRejection', e => log('오류', e?.stack || e));
  app.run().catch(e => { console.error('❌', e.message); process.exit(e.exitCode || 1); });
}
