// 블로그·유튜브 보고창: 공개 피드(RSS/Atom)만 읽어서 새 글·새 영상과 현황을 디스코드 한 채널에 보여준다.
// 로그인·비밀번호·API 키가 필요 없다(읽기 전용).

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) DCastReport/1.0';
const DAY = 86400000;
export const SECTIONS = [
  { kind: 'blog', icon: '📝', title: '블로그', ch: '📝블로그', example: 'https://주소', news: '📝 새 글' },
  { kind: 'youtube', icon: '▶️', title: '유튜브', ch: '▶️유튜브', example: '@채널', news: '▶️ 새 영상' },
  { kind: 'insta', icon: '📸', title: '인스타', ch: '📸인스타', example: 'https://www.instagram.com/아이디', news: '📸 새 게시물' },
  { kind: 'threads', icon: '🧵', title: '스레드', ch: '🧵스레드', example: 'https://www.threads.com/@아이디', news: '🧵 새 글' },
];
const MANUAL = new Set(['insta', 'threads']);

export async function getText(url, timeoutMs = 20000) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9' }, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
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
    const r = await resolveFeed(kind, url, this.fetchText);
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
      this.cache[item.name] = r;
      return r;
    } catch (e) {
      const r = { ok: false, err: e.message, posts: this.cache[item.name]?.posts || [], at: Date.now() };
      this.cache[item.name] = r;
      return r;
    }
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

  line(it, now = Date.now(), detail = false) {
    if (MANUAL.has(it.kind)) return `🔗 **${it.name}** — ${it.home || it.url}`;
    const r = this.cache[it.name];
    if (!r) return `⏳ **${it.name}** — 아직 안 읽음`;
    if (!r.ok && !r.posts.length) return `⚠️ **${it.name}** — 못 읽음 (${r.err})`;
    const last = r.posts[0];
    const age = last ? now - last.date : Infinity;
    const icon = !r.ok ? '⚠️' : age <= 2 * DAY ? '🟢' : age <= 7 * DAY ? '🟡' : '🔴';
    const week = r.posts.filter(p => now - p.date <= 7 * DAY).length;
    if (it.kind === 'youtube') {
      const sum = r.posts.reduce((a, p) => a + (p.views || 0), 0);
      return `${icon} **${it.name}** — 최근 7일 영상 ${week}개 · 최근 ${r.posts.length}개 조회 합계 ${n(sum)}\n　최신: 「${last ? last.title : '없음'}」 ${last ? ago(age) + ' · 조회 ' + n(last.views) : ''}`;
    }
    const out = [`${icon} **${it.name}** — ${r.total != null ? `총 ${n(r.total)}편 · ` : ''}최근 7일 ${week}편 · 마지막 글 ${last ? ago(age) : '없음'}\n　「${last ? last.title : '없음'}」`];
    if (detail) {
      const month = r.posts.filter(p => now - p.date <= 30 * DAY);
      const gap = month.length > 1 ? (month[0].date - month.at(-1).date) / DAY / (month.length - 1) : null;
      out.push(`　📈 진행: 최근 30일 ${month.length}편${gap != null ? ` · 평균 ${gap < 1 ? '하루 ' + Math.round(1 / gap) + '편' : Math.round(gap) + '일에 1편'}` : ''}${age > 7 * DAY && last ? ` · ⚠️ ${Math.floor(age / DAY)}일째 쉬는 중` : ''}`);
      if (r.comments) {
        const c7 = r.comments.filter(p => now - p.date <= 7 * DAY);
        const lc = r.comments[0];
        out.push(`　💬 반응: 최근 7일 댓글 ${c7.length}개${r.commentTotal != null ? ` · 총 ${n(r.commentTotal)}개` : ''}${lc ? `\n　　최근 댓글 「${lc.title.slice(0, 60)}」 ${ago(now - lc.date)}` : ''}`);
      }
    }
    return out.join('\n');
  }

  /** 한 칸(블로그·유튜브·인스타·스레드)의 현황판 */
  board(kind = 'blog', now = Date.now()) {
    const S = SECTIONS.find(x => x.kind === kind) || SECTIONS[0];
    const t = new Date(now).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    const list = this.s.items.filter(i => i.kind === S.kind);
    const out = [`${S.icon} **${S.title} 현황판** · ${t} 기준 · ${list.length}개`, ''];
    out.push(...(list.length ? list.map(i => this.line(i, now, true)) : [`　아직 없음 → 지휘실에 \`${S.title} ${S.example}\` 처럼 쓰면 붙어요`]));
    out.push('', MANUAL.has(S.kind)
      ? 'ℹ️ 인스타·스레드는 로그인 없이 읽을 수 있는 공개 목록이 없어서 지금은 계정 주소만 모아 둬요. 메타 공식 연결(API 토큰)을 하면 새 게시물·반응까지 자동으로 보여 줄 수 있어요.'
      : (S.kind === 'blog' ? '🔎 검색어·검색 순위·방문 수는 구글 서치 콘솔 연결이 필요해요 (아직 미연결)\n' : '') + '🟢 2일 안에 새 글 · 🟡 7일 안 · 🔴 7일 넘게 쉼 · 30분마다 자동으로 바뀌어요');
    return out.join('\n');
  }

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
