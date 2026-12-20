// 구글 서치 콘솔·애드센스 연결 (사장님 구글 계정으로 한 번 로그인 → 읽기 전용)
// 열쇠 파일(google-client.json)과 로그인 표(google-token.json)는 이 PC에만 둔다. 채팅·디스코드로 보내지 않는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const SCOPES = ['https://www.googleapis.com/auth/webmasters.readonly', 'https://www.googleapis.com/auth/adsense.readonly'];
const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const DAY = 86400000;

/** 사장님이 구글 화면에서 차례대로 누를 곳 (D-Cast가 평소 브라우저로 열어 준다) */
export const SETUP_PAGES = [
  ['1', 'https://console.cloud.google.com/projectcreate?name=dcast', '프로젝트 이름에 dcast 가 적혀 있으면 파란 「만들기」'],
  ['2', 'https://console.cloud.google.com/flows/enableapi?apiid=searchconsole.googleapis.com,adsense.googleapis.com', '위에서 dcast 프로젝트가 골라져 있는지 보고 「다음」 → 「사용 설정」'],
  ['3', 'https://console.cloud.google.com/auth/overview', '「시작하기」 → 앱 이름 dcast · 이메일 본인 → 대상 「외부」 → 끝까지 「다음」 → 「만들기」'],
  ['4', 'https://console.cloud.google.com/auth/audience', '「테스트 사용자」 → 「+ Add users」 → 본인 Gmail → 「저장」'],
  ['5', 'https://console.cloud.google.com/auth/clients/create', '애플리케이션 유형 「데스크톱 앱」 → 이름 dcast → 「만들기」 → 「JSON 다운로드」 (받은 파일은 D-Cast가 알아서 찾아요)'],
];

const dateStr = t => new Date(t).toISOString().slice(0, 10);
const hostOf = u => { try { return new URL(/^https?:/.test(u) ? u : 'https://' + u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };

export function openBrowser(url) {
  // 평소 쓰는 기본 브라우저로 연다 (AI 전용 크롬은 쓰지 않는다)
  try {
    if (process.platform === 'win32') spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).unref();
    else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    return true;
  } catch { return false; }
}

export class Google {
  /** dir: 열쇠·로그인 표를 두는 폴더, fetchFn: 시험용 */
  constructor(dir, { fetchFn = fetch, open = openBrowser, downloads = path.join(os.homedir(), 'Downloads') } = {}) {
    this.dir = dir; this.fetch = fetchFn; this.open = open; this.downloads = downloads;
    this.clientPath = path.join(dir, 'google-client.json');
    this.tokenPath = path.join(dir, 'google-token.json');
    this.token = fs.existsSync(this.tokenPath) ? JSON.parse(fs.readFileSync(this.tokenPath, 'utf8')) : null;
  }

  /** 열쇠 파일: 정해진 자리에 없으면 다운로드 폴더의 client_secret_….json 을 찾아 옮겨 온다 */
  client() {
    if (!fs.existsSync(this.clientPath)) {
      for (const d of [this.downloads, this.dir, path.join(this.dir, '..')]) {
        let files = [];
        try { files = fs.readdirSync(d).filter(f => /^client_secret_.*\.json$/i.test(f)).map(f => path.join(d, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs); } catch {}
        if (files[0]) { fs.copyFileSync(files[0], this.clientPath); break; }
      }
    }
    if (!fs.existsSync(this.clientPath)) return null;
    try { const j = JSON.parse(fs.readFileSync(this.clientPath, 'utf8')); return j.installed || j.web || null; } catch { return null; }
  }

  get connected() { return !!this.token?.refresh_token; }

  /** 로그인: 기본 브라우저에 구글 허용 화면을 띄우고, 허용하면 이 PC로 돌아온 표를 받아 저장 */
  async login(timeoutMs = 10 * 60000) {
    const c = this.client();
    if (!c) throw new Error('열쇠 파일이 없어요');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(12).toString('hex');
    const { code, redirect } = await new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname !== '/cb') { res.writeHead(404).end(); return; }
        const ok = u.searchParams.get('state') === state && u.searchParams.get('code');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(ok ? '<h2>✅ D-Cast 구글 연결 완료 — 이 창은 닫아도 돼요</h2>' : '<h2>⚠️ 연결이 취소됐어요</h2>');
        const redirect = `http://127.0.0.1:${srv.address().port}/cb`;
        clearTimeout(timer); srv.close();
        ok ? resolve({ code: ok, redirect }) : reject(new Error(u.searchParams.get('error') || '취소됨'));
      });
      const timer = setTimeout(() => { srv.close(); reject(new Error('10분 안에 허용하지 않았어요')); }, timeoutMs);
      srv.listen(0, '127.0.0.1', () => {
        const q = new URLSearchParams({ client_id: c.client_id, redirect_uri: `http://127.0.0.1:${srv.address().port}/cb`, response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256' });
        this.authUrl = `${AUTH}?${q}`;
        this.open(this.authUrl);
      });
    });
    const t = await this.post(TOKEN, { code, client_id: c.client_id, client_secret: c.client_secret, redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: verifier });
    if (!t.refresh_token) throw new Error('구글이 로그인 표를 주지 않았어요');
    this.save({ ...t, expires_at: Date.now() + (t.expires_in || 3600) * 1000 });
    return true;
  }

  save(t) { this.token = t; fs.writeFileSync(this.tokenPath, JSON.stringify(t)); }

  async post(url, form) {
    const r = await this.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`구글 ${r.status} ${j.error || ''}`.trim());
    return j;
  }

  async access() {
    if (!this.connected) throw new Error('구글 연결 전이에요');
    if (Date.now() < (this.token.expires_at || 0) - 60000) return this.token.access_token;
    const c = this.client();
    if (!c) throw new Error('열쇠 파일이 없어요');
    const t = await this.post(TOKEN, { refresh_token: this.token.refresh_token, client_id: c.client_id, client_secret: c.client_secret, grant_type: 'refresh_token' });
    this.save({ ...this.token, access_token: t.access_token, expires_at: Date.now() + (t.expires_in || 3600) * 1000 });
    return t.access_token;
  }

  async api(url, body) {
    const tok = await this.access();
    const r = await this.fetch(url, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + tok, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`구글 ${r.status} ${j.error?.message || ''}`.trim());
    return j;
  }

  /** 서치 콘솔: 블로그마다 최근 28일 노출·클릭·평균 순위·인기 검색어 */
  async search(items, now = Date.now()) {
    const all = (await this.api('https://www.googleapis.com/webmasters/v3/sites')).siteEntry || [];
    const sites = all.filter(s => s.permissionLevel !== 'siteUnverifiedUser').map(s => s.siteUrl);
    const unverified = all.filter(s => s.permissionLevel === 'siteUnverifiedUser').map(s => s.siteUrl);
    const range = { startDate: dateStr(now - 30 * DAY), endDate: dateStr(now - 2 * DAY) };
    const out = {};
    for (const it of items) {
      const h = hostOf(it.home || it.url);
      if (!h) continue;
      const prop = sites.find(s => hostOf(s) === h) || sites.find(s => s.startsWith('sc-domain:') && (h === s.slice(10) || h.endsWith('.' + s.slice(10))));
      if (!prop) { out[it.name] = unverified.some(s => hostOf(s) === h) ? { none: true, unverified: true } : { none: true }; continue; }
      const filt = prop.startsWith('sc-domain:') ? [{ filters: [{ dimension: 'page', operator: 'contains', expression: '//' + h + '/' }] }] : undefined;
      const q = p => this.api(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(prop)}/searchAnalytics/query`, { ...range, ...p, ...(filt ? { dimensionFilterGroups: filt } : {}) });
      try {
        const tot = (await q({})).rows?.[0] || {};
        const qs = (await q({ dimensions: ['query'], rowLimit: 5 })).rows || [];
        out[it.name] = { clicks: tot.clicks || 0, imp: tot.impressions || 0, pos: tot.position || null, queries: qs.map(r => ({ q: r.keys[0], clicks: r.clicks, imp: r.impressions, pos: r.position })) };
      } catch (e) { out[it.name] = { err: e.message }; }
    }
    return out;
  }

  /** 애드센스: 최근 30일 사이트별 예상 수익 (기간 이름은 LAST_7_DAYS·LAST_30_DAYS 같은 정해진 것만 된다) */
  async adsense() {
    const acc = (await this.api('https://adsense.googleapis.com/v2/accounts')).accounts?.[0];
    if (!acc) return null;
    const q = new URLSearchParams({ dateRange: 'LAST_30_DAYS', currencyCode: 'KRW' });
    q.append('dimensions', 'DOMAIN_NAME'); q.append('metrics', 'ESTIMATED_EARNINGS'); q.append('metrics', 'PAGE_VIEWS');
    const r = await this.api(`https://adsense.googleapis.com/v2/${acc.name}/reports:generate?${q}`);
    const byHost = {};
    for (const row of r.rows || []) { const c = row.cells.map(x => x.value); byHost[String(c[0]).replace(/^www\./, '').toLowerCase()] = { won: +c[1] || 0, views: +c[2] || 0 }; }
    const tot = (r.totals?.cells || []).map(x => x.value);
    return { account: acc.name, byHost, total: +tot[1] || Object.values(byHost).reduce((a, b) => a + b.won, 0) };
  }
}
