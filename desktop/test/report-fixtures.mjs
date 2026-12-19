// 보고창 시험용 가짜 피드 (Blogger Atom, 유튜브 피드, 유튜브 채널 화면)
const now = Date.now(), iso = d => new Date(now - d * 3600000).toISOString();
export const blogger = (extra = '') => `<?xml version='1.0' encoding='UTF-8'?><feed xmlns='http://www.w3.org/2005/Atom' xmlns:openSearch='http://a9.com/-/spec/opensearchrss/1.0/'><openSearch:totalResults>128</openSearch:totalResults>${extra}
<entry><id>tag:blogger.com,1999:blog-1.post-2</id><published>${iso(30)}</published><title type='text'>1150회 로또 두 줄 &amp; 기록</title><link rel='alternate' type='text/html' href='https://dream-ledger.blogspot.com/2026/12/1150.html' title='x'/></entry>
<entry><id>tag:blogger.com,1999:blog-1.post-1</id><published>${iso(200)}</published><title type='text'>지난주 기록</title><link rel='alternate' type='text/html' href='https://dream-ledger.blogspot.com/2026/12/old.html'/></entry></feed>`;
export const newEntry = `<entry><id>tag:blogger.com,1999:blog-1.post-3</id><published>${iso(1)}</published><title type='text'>1151회 새 기록</title><link rel='alternate' type='text/html' href='https://dream-ledger.blogspot.com/2026/12/1151.html'/></entry>`;
export const ytPage = `<html><link rel="canonical" href="https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv"><script>{"externalId":"UCabcdefghijklmnopqrstuv"}</script></html>`;
export const ytFeed = `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
<entry><id>yt:video:AAA</id><yt:videoId>AAA</yt:videoId><title>클라임블룸 러닝곡 #3</title><link rel="alternate" href="https://www.youtube.com/watch?v=AAA"/><published>${iso(50)}</published><media:group><media:community><media:statistics views="1234"/></media:community></media:group></entry>
<entry><id>yt:video:BBB</id><yt:videoId>BBB</yt:videoId><title>노동요 #2</title><link rel="alternate" href="https://www.youtube.com/watch?v=BBB"/><published>${iso(400)}</published><media:group><media:community><media:statistics views="800"/></media:community></media:group></entry></feed>`;
export const comments = `<?xml version='1.0'?><feed xmlns='http://www.w3.org/2005/Atom' xmlns:openSearch='http://a9.com/-/spec/opensearchrss/1.0/'><openSearch:totalResults>42</openSearch:totalResults>
<entry><id>c2</id><published>${iso(5)}</published><title type='text'>번호 잘 보고 갑니다</title><link rel='alternate' href='https://dream-ledger.blogspot.com/2026/12/1150.html?c=2'/></entry>
<entry><id>c1</id><published>${iso(300)}</published><title type='text'>예전 댓글</title><link rel='alternate' href='https://dream-ledger.blogspot.com/2026/12/old.html?c=1'/></entry></feed>`;
export function makeFetch(state = { more: false }) {
  return async url => {
    if (url.includes('dream-ledger.blogspot.com/feeds/comments/default')) return comments;
    if (url.includes('secret.endic-shu.com')) throw new Error('HTTP 401 (비공개 — 로그인 필요)');
    if (url === 'https://dream-ledger.blogspot.com/ads.txt') return 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0';
    if (url === 'https://dream-ledger.blogspot.com/') return `<html><script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-1234567890123456"></script></html>`;
    if (/\/ads\.txt$/.test(url)) throw new Error('HTTP 404');
    if (url.includes('dream-ledger.blogspot.com/feeds/posts/default')) return blogger(state.more ? newEntry : '');
    if (/(blogspot|endic-shu)\.com\/feeds\/posts\/default/.test(url)) return blogger('');
    if (url.includes('blogspot.com/')) return `<html><link rel="alternate" type="application/atom+xml" href="${new URL(url).origin}/feeds/posts/default"></html>`;
    if (url.includes('feeds/videos.xml?channel_id=UCabcdefghijklmnopqrstuv')) return ytFeed;
    if (url.includes('youtube.com/@')) return ytPage;
    throw new Error('HTTP 404');
  };
}
