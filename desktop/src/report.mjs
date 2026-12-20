// 블로그·유튜브 보고창: 공개 피드(RSS/Atom)만 읽어서 새 글·새 영상과 현황을 디스코드 한 채널에 보여준다.
// 로그인·비밀번호·API 키가 필요 없다(읽기 전용).

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) DCastReport/1.0';
const DAY = 86400000;
export const SECTIONS = [
  { kind: 'blog', icon: '📝', title: '블로그', ch: '📋블로그-현황', cat: '📝 블로그', example: 'https://주소', news: '📝 새 글' },
  { kind: 'youtube', icon: '▶️', title: '유튜브', ch: '📋유튜브-현황', cat: '▶️ 유튜브', example: '@채널', news: '▶️ 새 영상' },
  { kind: 'insta', icon: '📸', title: '인스타', ch: '📋인스타-현황', cat: '📸 인스타', example: 'https://www.instagram.com/아이디', news: '📸 새 게시물' },
  { kind: 'threads', icon: '🧵', title: '스레드', ch: '📋스레드-현황', cat: '🧵 스레드', example: 'https://www.threads.com/@아이디', news: '🧵 새 글' },
];
const MANUAL = new Set(['insta', 'threads']);

export async function getText(url, timeoutMs = 20000) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9' }, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  // 비공개 블로그는 구글 로그인 화면으로 넘어간다
  if (/accounts\.google\.com|ServiceLogin|blogger\.com\/blogin/.test(res.url || '')) throw new Error('HTTP 401 (비공개 — 로그인 필요)');
  return res.text();
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function unxml(s = '') {
  return String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ').trim();
}
const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`)); return m ? m[1] : ''; };
const attr = (xml, re) => { const m = xml.match(re); return m ? m[1] : ''; };

/** RSS 또는 Atom 글 목록 → [{id,title,link,date,views}] (최신순) */
export function parseFeed(xml) {
  const out = [];
  const blocks = xml.match(/<entry[\s>][\s\S]*?<\/entry>/g) || xml.match(/<item[\s>][\s\S]*?<\/item>/g) || [];
  for (const b of blocks) {
    const link = attr(b, /<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/) || attr(b, /<link[^>]*href=["']([^"']+)["'][^>]*rel=["']alternate["']/) || unxml(tag(b, 'link')) || attr(b, /<link[^>]*href=["']([^"']+)["']/);
    const date = Date.parse(unxml(tag(b, 'published') || tag(b, 'pubDate') || tag(b, 'updated') || tag(b, 'dc:date'))) || 0;
    const views = +attr(b, /<media:statistics[^>]*views=["'](\d+)["']/) || null;
    out.push({ id: unxml(tag(b, 'yt:videoId') || tag(b, 'id') || tag(b, 'guid')) || link, title: unxml(tag(b, 'title')) || '(제목 없음)', link: unxml(link), date, views });
  }
  return out.sort((a, b) => b.date - a.date);
}

export function totalOf(xml) { const t = unxml(tag(xml, 'openSearch:totalResults')); return t ? +t : null; }

/** 주소 하나를 읽을 수 있는 피드 주소로 바꾼다 */
export async function resolveFeed(kind, input, fetchText = getText) {
  let s = String(input || '').trim().replace(/^<|>$/g, '');
  if (kind === 'youtube') {
    let id = (s.match(/(UC[\w-]{22})/) || [])[1];
    if (!id) {
      if (/^@/.test(s)) s = 'https://www.youtube.com/' + s;
      if (!/^https?:\/\//.test(s)) throw new Error('유튜브 주소(https://www.youtube.com/@채널이름)를 넣어 주세요');
      const html = await fetchText(s);
      id = (html.match(/"(?:channelId|externalId)":"(UC[\w-]{22})"/) || html.match(/youtube\.com\/channel\/(UC[\w-]{22})/) || [])[1];
      if (!id) throw new Error('채널 번호(UC…)를 못 찾았어요');
    }
    return { feed: `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`, home: `https://www.youtube.com/channel/${id}` };
  }
  if (kind === 'insta' || kind === 'threads') {
    const h = (s.match(/^@?([A-Za-z0-9_.]{2,30})$/) || s.match(/(?:instagram\.com|threads\.(?:net|com))\/@?([A-Za-z0-9_.]{2,30})/) || [])[1];
    if (!h) throw new Error(kind === 'insta' ? '인스타 주소(https://www.instagram.com/아이디) 또는 @아이디를 넣어 주세요' : '스레드 주소(https://www.threads.com/@아이디) 또는 @아이디를 넣어 주세요');
    return { feed: '', home: kind === 'insta' ? `https://www.instagram.com/${h}/` : `https://www.threads.com/@${h}` };
  }
  if (!/^https?:\/\//.test(s)) s = 'https://' + s;
  const u = new URL(s);
  const naver = u.hostname.match(/^(?:m\.)?blog\.naver\.com$/) && u.pathname.split('/').filter(Boolean)[0];
  if (naver) return { feed: `https://rss.blog.naver.com/${naver}.xml`, home: `https://blog.naver.com/${naver}` };
  if (/\.tistory\.com$/.test(u.hostname)) return { feed: `${u.origin}/rss`, home: u.origin };
  const tries = [`${u.origin}/feeds/posts/default?max-results=50`];
  try {
    const html = await fetchText(u.origin + '/');
    const alt = html.match(/<link[^>]+type=["']application\/(?:rss|atom)\+xml["'][^>]*>/i);
    if (alt) { const h = (alt[0].match(/href=["']([^"']+)["']/) || [])[1]; if (h) tries.unshift(new URL(h, u.origin).href); }
  } catch {}
  tries.push(`${u.origin}/feed`, `${u.origin}/rss`);
  for (const f of tries) {
    try { const x = await fetchText(f); if (/<(entry|item)[\s>]/.test(x) || /<(feed|rss)[\s>]/.test(x)) return { feed: f, home: u.origin }; } catch {}
  }
  throw new Error('글 목록(RSS)을 못 찾았어요 — 블로그 첫 화면 주소를 넣어 주세요');
}

export function ago(ms) {
  if (!ms) return '?';
  const d = Math.floor(ms / DAY);
  if (d >= 1) return `${d}일 전`;
  const h = Math.floor(ms / 3600000);
  return h >= 1 ? `${h}시간 전` : '방금';
}
const n = v => (v == null ? '?' : Number(v).toLocaleString('ko-KR'));

export class Report {
  /** state: 앱 state(저장됨), fetchText: 주소 → 글자 */
  constructor(state, fetchText = getText) {
    this.s = (state.report ||= { channel: '', board: '', items: [] });
    this.s.items ||= [];
    this.fetchText = fetchText;
    this.cache = {};
  }

  find(name) { return this.s.items.find(i => i.name === name); }

  async add(kind, name, url) {
    let r;
    try { r = await resolveFeed(kind, url, this.fetchText); }
    catch (e) {
      // 비공개 블로그도 보고서에는 넣어 두고 🔒로 표시한다
      if (kind !== 'blog') throw e;
      const origin = new URL(/^https?:\/\//.test(url) ? url : 'https://' + url).origin;
      let locked = false;
      for (const u of [origin + '/feeds/posts/default', origin + '/']) { try { await this.fetchText(u); } catch (x) { if (/HTTP 40[13]/.test(x.message)) { locked = true; break; } } }
      if (!locked) throw e;
      r = { feed: origin + '/feeds/posts/default?max-results=50', home: origin };
    }
    const old = this.find(name) || this.s.items.find(i => (r.feed ? i.feed === r.feed : i.home === r.home));
    const item = { kind, name, url, feed: r.feed, home: r.home, seen: [] };
    if (old) Object.assign(old, item); else this.s.items.push(item);
    const it = old || this.find(name);
    const fresh = await this.read(it);
    it.seen = fresh.posts.slice(0, 50).map(p => p.id); // 처음엔 '새 글' 알림 없이 기준만 잡는다
    return fresh;
  }

  remove(name) { const i = this.s.items.findIndex(x => x.name === name); if (i < 0) return false; this.s.items.splice(i, 1); return true; }

  async read(item) {
    if (MANUAL.has(item.kind)) return (this.cache[item.name] = { ok: true, manual: true, posts: [], at: Date.now() });
    try {
      const xml = await this.fetchText(item.feed);
      const r = { ok: true, posts: parseFeed(xml), total: totalOf(xml), at: Date.now() };
      // 블로거 블로그면 댓글 목록도 읽어서 독자 반응을 본다 (못 읽어도 글 현황은 그대로)
      if (item.kind === 'blog' && /\/feeds\/posts\/default/.test(item.feed)) {
        try {
          const cx = await this.fetchText(item.feed.replace(/\/feeds\/posts\/default.*$/, '/feeds/comments/default?max-results=50'));
          r.comments = parseFeed(cx); r.commentTotal = totalOf(cx);
        } catch {}
      }
      r.access = 'open';
      if (item.kind === 'blog' && this.s.adsense) r.ads = await this.adsCheck(item);
      this.cache[item.name] = r;
      return r;
    } catch (e) {
      const access = /HTTP 40[13]/.test(e.message) ? 'private' : /HTTP 404/.test(e.message) ? 'gone' : 'unknown';
      const r = { ok: false, access, err: access === 'private' ? '비공개 — 로그인해야 볼 수 있어요' : e.message, posts: this.cache[item.name]?.posts || [], at: Date.now() };
      this.cache[item.name] = r;
      return r;
    }
  }

  /** 애드센스: 블로그의 공개 ads.txt 와 첫 화면 광고 코드에 사장님 게시자 번호가 있는지 (로그인 없이, 6시간에 한 번) */
  async adsCheck(item) {
    const pub = String(this.s.adsense || '').replace(/^ca-/, ''), num = pub.replace(/^pub-/, '');
    const prev = this.cache[item.name]?.ads;
    if (prev && prev.pub === pub && Date.now() - prev.at < 6 * 3600000) return prev;
    let origin; try { origin = new URL(item.home || item.url).origin; } catch { return null; }
    const has = async u => { try { return (await this.fetchText(u)).includes(num); } catch { return false; } };
    const [txt, code] = [await has(origin + '/ads.txt'), await has(origin + '/')];
    return { pub, txt, code, at: Date.now() };
  }

  adsLine(r) {
    if (!r?.ads) return '';
    const { txt, code } = r.ads;
    return txt && code ? '💰 애드센스: ✅ 연결됨 (ads.txt ✅ · 광고 코드 ✅)'
      : `💰 애드센스: ⚠️ ${[!txt && 'ads.txt에 내 번호 없음', !code && '첫 화면에 광고 코드 없음'].filter(Boolean).join(' · ')}`;
  }

  /** 전부 읽고, 새로 올라온 글·영상 목록을 돌려준다 */
  async refresh() {
    const news = [];
    for (const it of this.s.items) {
      const r = await this.read(it);
      if (!r.ok) continue;
      const seen = new Set(it.seen || []);
      for (const p of r.posts.slice(0, 10).reverse()) if (!seen.has(p.id)) news.push({ item: it, post: p });
      it.seen = r.posts.slice(0, 50).map(p => p.id);
    }
    return news;
  }

  /** 보이는 이름: 담당 AI가 있으면 「journey (피클)」 */
  title(it) { return it.writer ? `${it.name} (${it.writer})` : it.name; }

  line(it, now = Date.now(), detail = false) {
    if (MANUAL.has(it.kind)) return `🔗 **${this.title(it)}** — ${it.home || it.url}`;
    const r = this.cache[it.name];
    if (!r) return `⏳ **${this.title(it)}** — 아직 안 읽음`;
    if (r.access === 'private') return `🔒 **${this.title(it)}** — 비공개 블로그 (로그인한 사람만 볼 수 있어서 글 목록을 못 읽어요)`;
    if (!r.ok && !r.posts.length) return `⚠️ **${this.title(it)}** — 못 읽음 (${r.err})`;
    const last = r.posts[0];
    const age = last ? now - last.date : Infinity;
    const icon = !r.ok ? '⚠️' : age <= 2 * DAY ? '🟢' : age <= 7 * DAY ? '🟡' : '🔴';
    const week = r.posts.filter(p => now - p.date <= 7 * DAY).length;
    if (it.kind === 'youtube') {
      const sum = r.posts.reduce((a, p) => a + (p.views || 0), 0);
      return `${icon} **${this.title(it)}** — 최근 7일 영상 ${week}개 · 최근 ${r.posts.length}개 조회 합계 ${n(sum)}\n　최신: 「${last ? last.title : '없음'}」 ${last ? ago(age) + ' · 조회 ' + n(last.views) : ''}`;
    }
    const out = [`${icon} **${this.title(it)}** — ${r.total != null ? `총 ${n(r.total)}편 · ` : ''}최근 7일 ${week}편 · 마지막 글 ${last ? ago(age) : '없음'}\n　「${last ? last.title : '없음'}」`];
    if (detail) {
      const month = r.posts.filter(p => now - p.date <= 30 * DAY);
      const gap = month.length > 1 ? (month[0].date - month.at(-1).date) / DAY / (month.length - 1) : null;
      out.push(`　📈 진행: 최근 30일 ${month.length}편${gap != null ? ` · 평균 ${gap < 1 ? '하루 ' + Math.round(1 / gap) + '편' : Math.round(gap) + '일에 1편'}` : ''}${age > 7 * DAY && last ? ` · ⚠️ ${Math.floor(age / DAY)}일째 쉬는 중` : ''}`);
      const g = this.s.google;
      if (it.kind === 'blog' && g?.search && detail === true) {
        const v = g.search[it.name];
        if (v?.none) out.push(v.unverified ? '　🔎 검색: 서치 콘솔에 있지만 소유 확인이 안 됐어요' : '　🔎 검색: 서치 콘솔에 이 블로그가 등록돼 있지 않아요');
        else if (v?.err) out.push(`　🔎 검색: ⚠️ ${v.err}`);
        else if (v) out.push(`　🔎 검색(최근 28일): 노출 ${n(v.imp)} · 클릭 ${n(v.clicks)}${v.pos ? ` · 평균 ${v.pos.toFixed(1)}위` : ''}${v.queries.length ? `\n　　인기 검색어: ${v.queries.map(q => `「${q.q}」 ${q.pos.toFixed(0)}위`).join(' · ')}` : ''}`);
      }
      if (it.kind === 'blog' && g?.ads && detail === true) {
        let h = ''; try { h = new URL(it.home || it.url).hostname.replace(/^www\./, '').toLowerCase(); } catch {}
        const a = g.ads.byHost?.[h];
        out.push(`　💵 수익(최근 30일): ${a ? `₩${Math.round(a.won).toLocaleString('ko-KR')} · 광고 페이지 조회 ${n(a.views)}` : '아직 없음'}`);
      }
      if (r.ads) out.push('　' + this.adsLine(r));
      if (r.comments) {
        const c7 = r.comments.filter(p => now - p.date <= 7 * DAY);
        const lc = r.comments[0];
        out.push(`　💬 반응: 최근 7일 댓글 ${c7.length}개${r.commentTotal != null ? ` · 총 ${n(r.commentTotal)}개` : ''}${lc ? `\n　　최근 댓글 「${lc.title.slice(0, 60)}」 ${ago(now - lc.date)}` : ''}`);
      }
    }
    return out.join('\n');
  }

  /** 한 칸(블로그·유튜브·인스타·스레드)의 현황판 */
  board(kind = 'blog', now = Date.now(), links = {}) {
    const S = SECTIONS.find(x => x.kind === kind) || SECTIONS[0];
    const t = new Date(now).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    const list = this.s.items.filter(i => i.kind === S.kind);
    const out = [`${S.icon} **${S.title} 현황판** · ${t} 기준 · ${list.length}개`, ''];
    if (S.kind === 'blog' && list.length) {
      const acc = list.map(i => this.cache[i.name]?.access);
      const op = list.filter((_, k) => acc[k] === 'open').map(i => i.name), pr = list.filter((_, k) => acc[k] === 'private').map(i => i.name);
      out.push(`🔓 공개 ${op.length}개${op.length ? ': ' + op.join(', ') : ''}`, `🔒 비공개 ${pr.length}개${pr.length ? ': ' + pr.join(', ') : ''}`);
      if (this.s.adsense) {
        const ads = list.map(i => this.cache[i.name]?.ads), ok = list.filter((_, k) => ads[k]?.txt && ads[k]?.code).map(i => i.name), no = list.filter((_, k) => ads[k] && !(ads[k].txt && ads[k].code)).map(i => i.name);
        out.push(`💰 애드센스 연결 ${ok.length}개${ok.length ? ': ' + ok.join(', ') : ''}${no.length ? ` · ⚠️ 확인 필요 ${no.length}개: ${no.join(', ')}` : ''}`);
      }
      out.push('');
    }
    const g = this.s.google;
    if (S.kind === 'blog' && g?.at) {
      const sv = Object.values(g.search || {}).filter(v => v && !v.none && !v.err);
      out.splice(out.length - 1, 0, `🔎 최근 28일 검색 클릭 ${n(sv.reduce((a, v) => a + v.clicks, 0))} · 노출 ${n(sv.reduce((a, v) => a + v.imp, 0))}${g.ads ? ` · 💵 예상 수익 ₩${Math.round(g.ads.total).toLocaleString('ko-KR')}` : ''} (블로그별 자세한 건 각 블로그 창)`);
    }
    out.push(...(list.length ? list.map(i => this.line(i, now, this._short ? false : 'board').replace(/\n|$/, m => (links[i.name] ? ` → <#${links[i.name]}>` : '') + m)) : [`　아직 없음 → 지휘실에 \`${S.title} ${S.example}\` 처럼 쓰면 붙어요`]));
    out.push('', MANUAL.has(S.kind)
      ? 'ℹ️ 인스타·스레드는 로그인 없이 읽을 수 있는 공개 목록이 없어서 지금은 계정 주소만 모아 둬요. 메타 공식 연결(API 토큰)을 하면 새 게시물·반응까지 자동으로 보여 줄 수 있어요.'
      : (S.kind === 'blog' ? (this.s.google?.at ? `🔎 검색·💵 수익은 구글 서치 콘솔·애드센스에서 6시간마다 받아요 (${ago(Date.now() - this.s.google.at)} 받음)` : '🔎 검색어·검색 순위·수익을 보려면 지휘실에 「구글 연결」이라고 써 주세요') + '\n' : '') + '🟢 2일 안에 새 글 · 🟡 7일 안 · 🔴 7일 넘게 쉼 · 30분마다 자동으로 바뀌어요');
    const text = out.join('\n');
    if (text.length > 1950 && !this._short) { this._short = true; try { return this.board(kind, now, links); } finally { this._short = false; } } // 디스코드 한 글 2000자: 넘치면 블로그마다 한두 줄로
    return text;
  }

  /** 블로그·유튜브 하나만 보는 개별 창의 현황판: 상태 + 최근 글·영상 5개 + 최근 댓글 */
  itemBoard(it, now = Date.now()) {
    const S = SECTIONS.find(x => x.kind === it.kind) || SECTIONS[0];
    const t = new Date(now).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    const r = this.cache[it.name];
    const acc = r?.access === 'private' ? '🔒 비공개' : r?.access === 'open' ? '🔓 공개' : '';
    const out = [`${S.icon} **${this.title(it)}** 현황판 · ${t} 기준${S.kind === 'blog' && acc ? ` · ${acc}` : ''}`, `🔗 <${it.home || it.url}>`, '', this.line(it, now, true)];
    if (r?.posts?.length) {
      out.push('', `🗂️ **최근 ${S.kind === 'youtube' ? '영상' : '글'}**`);
      for (const p of r.posts.slice(0, 5)) out.push(`• 「${p.title}」 ${ago(now - p.date)}${p.views != null ? ` · 조회 ${n(p.views)}` : ''} <${p.link}>`);
    }
    if (r?.comments?.length) {
      out.push('', '💬 **최근 댓글**');
      for (const c of r.comments.slice(0, 3)) out.push(`• 「${c.title.slice(0, 80)}」 ${ago(now - c.date)}`);
    }
    if (MANUAL.has(S.kind)) { out.push('', 'ℹ️ 인스타는 로그인 없이 읽을 수 있는 공개 목록이 없어서 지금은 계정 주소만 둬요. 메타 공식 연결(API 토큰)을 하면 새 게시물·반응까지 자동으로 보여 줄 수 있어요.'); return out.join('\n'); }
    if (S.kind === 'blog' && !this.s.google?.at) out.push('', '🔎 검색어·검색 순위·수익을 보려면 지휘실에 「구글 연결」이라고 써 주세요');
    out.push('🟢 2일 안에 새 글 · 🟡 7일 안 · 🔴 7일 넘게 쉼 · 30분마다 자동으로 바뀌어요');
    return out.join('\n');
  }

  /** 채널 이름 앞에 붙일 공개/비공개 표시 (블로그만) */
  lock(it) { const a = this.cache[it.name]?.access; return it.kind !== 'blog' ? '' : a === 'private' ? '🔒' : a === 'open' ? '🔓' : ''; }

  /** 종합 창: 칸마다 몇 개 · 상태 요약 · 바로가기 */
  summary(chans = {}, now = Date.now()) {
    const t = new Date(now).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    const out = [`📊 **종합 보고서** · ${t} 기준`, ''];
    for (const S of SECTIONS) {
      const list = this.s.items.filter(i => i.kind === S.kind);
      let st = '';
      if (!MANUAL.has(S.kind) && list.length) {
        const c = { g: 0, y: 0, r: 0, x: 0 };
        for (const i of list) { const r = this.cache[i.name]; const last = r?.posts?.[0]; if (!r || !r.ok || !last) { c.x++; continue; } const age = now - last.date; age <= 2 * DAY ? c.g++ : age <= 7 * DAY ? c.y++ : c.r++; }
        st = ` · 🟢${c.g} 🟡${c.y} 🔴${c.r}${c.x ? ` ⚠️${c.x}` : ''}`;
      }
      out.push(`${S.icon} **${S.title}** ${list.length}개${st}${chans[S.kind] ? ` → <#${chans[S.kind]}>` : ''}`);
    }
    out.push('', '자세한 건 각 창에서 · 30분마다 자동으로 바뀌어요');
    return out.join('\n');
  }
}
