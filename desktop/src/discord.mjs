// 디스코드 REST 클라이언트 (게이트웨이 없이 1~2초마다 새 글을 확인한다)

export const api = { base: 'https://discord.com/api/v10' };
const UA = 'DiscordBot (https://github.com/schmitt2024/d-cast-discord, 1.0)';
const WEBHOOK = /^https:\/\/(discord\.com|discordapp\.com|canary\.discord\.com|ptb\.discord\.com)\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+$/;
const MAX = 1900, CARD_MAX = 3900;
const sleep = ms => new Promise(r => setTimeout(r, ms));

export const validWebhook = u => typeof u === 'string' && WEBHOOK.test(u.trim());
export const bigger = (a, b) => (BigInt(a || 0) > BigInt(b || 0) ? a : b);

export class Discord {
  constructor(token) { this.token = token; }

  async http(method, url, body, auth = true, tries = 4) {
    for (let i = 0; i < tries; i++) {
      const headers = { 'User-Agent': UA };
      if (auth) headers.Authorization = 'Bot ' + this.token;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      let res;
      try {
        res = await fetch(url.startsWith('http') ? url : api.base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
      } catch (e) { if (i === tries - 1) throw e; await sleep(1000 * (i + 1)); continue; }
      if (res.status === 429) {
        let wait = 1;
        try { wait = (await res.json()).retry_after || 1; } catch {}
        await sleep(Math.min(30, wait) * 1000 + 100);
        continue;
      }
      const txt = await res.text();
      if (!res.ok) { const err = new Error(`디스코드 ${res.status}: ${txt.slice(0, 200)}`); err.status = res.status; throw err; }
      return txt ? JSON.parse(txt) : null;
    }
    throw new Error('디스코드: 요청이 너무 많아 잠시 막힘');
  }

  async latestId(channelId) {
    const r = await this.http('GET', `/channels/${channelId}/messages?limit=1`);
    return r && r.length ? r[0].id : '0';
  }

  /** afterId 다음에 올라온 사람 글(오래된 순). 봇·웹후크 글은 빼지만 마지막 ID는 넘긴다 */
  async after(channelId, afterId) {
    const r = await this.http('GET', `/channels/${channelId}/messages?limit=50` + (afterId && afterId !== '0' ? `&after=${afterId}` : ''));
    let last = afterId;
    const out = [];
    for (const m of (r || []).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))) {
      last = bigger(m.id, last);
      if (m.author?.bot || m.webhook_id || (m.type !== 0 && m.type !== 19)) continue;
      out.push({ id: m.id, channelId, text: m.content || '', userId: m.author?.id || '0', name: m.author?.global_name || m.author?.username || '' });
    }
    return { messages: out, last };
  }

  async send(channelId, text) {
    for (const part of split(String(text || '').trim() || '(빈 답)', MAX)) {
      await this.http('POST', `/channels/${channelId}/messages`, { content: part, allowed_mentions: { parse: [] }, flags: 4 });
    }
  }

  /** 글 하나를 올리고 그 글 ID를 돌려준다 (사용량 판처럼 나중에 고치거나 지울 글) */
  async post1(channelId, text) {
    const r = await this.http('POST', `/channels/${channelId}/messages`, { content: String(text).slice(0, MAX), allowed_mentions: { parse: [] }, flags: 4 });
    return r?.id || '';
  }
  async edit(channelId, id, text) { await this.http('PATCH', `/channels/${channelId}/messages/${id}`, { content: String(text).slice(0, MAX), allowed_mentions: { parse: [] } }); }
  async remove(channelId, id) { await this.http('DELETE', `/channels/${channelId}/messages/${id}`); }

  /** 색 띠가 있는 카드. 웹후크가 있으면 AI 이름·모양으로, 없으면 봇 이름으로 */
  async card(channelId, webhook, header, body, color, username) {
    const text = String(body || '').trim() || '(빈 답)';
    const parts = split(text, CARD_MAX);
    for (let i = 0; i < parts.length; i++) {
      const embed = { description: parts[i], color };
      if (i === 0 && header) embed.author = { name: header.slice(0, 250) };
      const payload = { embeds: [embed], allowed_mentions: { parse: [] } };
      try {
        if (validWebhook(webhook)) {
          if (username) payload.username = username.slice(0, 80);
          await this.http('POST', webhook.trim() + '?wait=true', payload, false);
        } else {
          await this.http('POST', `/channels/${channelId}/messages`, payload);
        }
      } catch (e) {
        if (e.status === 403 || e.status === 401) throw e;
        await this.send(channelId, (i === 0 && header ? header + '\n' : '') + parts[i]);
      }
    }
  }

  async typing(channelId) { try { await this.http('POST', `/channels/${channelId}/typing`, {}); } catch {} }
}

export function split(s, max) {
  const out = [];
  let rest = s;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest.length || !out.length) out.push(rest);
  return out;
}
