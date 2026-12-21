// 크롬 탭 하나 = AI 하나. 입력창에 글을 넣고 보내고, 답이 다 나올 때까지 기다렸다가 글자를 가져온다.

export const AGENTS = [
  { id: 'claude', name: '클로드', aliases: ['클로드', 'claude', 'duet', '듀엣'], role: '리더·정리·글 초안', url: 'https://claude.ai/new',
    sel: { input: 'div.ProseMirror[contenteditable="true"]', send: 'button[aria-label="Send message"], button[aria-label="메시지 보내기"]',
      answer: '.font-claude-response, div[data-is-streaming]', stop: 'button[aria-label="Stop response"], button[aria-label*="중지"]' } },
  { id: 'chatgpt', name: '챗지피티', aliases: ['챗지피티', '지피티', 'gpt', 'chatgpt'], role: '아이디어·구성·문장 다듬기', url: 'https://chatgpt.com/',
    sel: { input: '#prompt-textarea', send: 'button[data-testid="send-button"]',
      answer: 'div[data-message-author-role="assistant"]', stop: 'button[data-testid="stop-button"]' } },
  { id: 'gemini', name: '제미나이', aliases: ['제미나이', 'gemini', '잼민이'], role: '구글 검색·유튜브·자료 요약', url: 'https://gemini.google.com/app',
    sel: { input: 'rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"]', send: 'button.send-button, button[aria-label*="Send"], button[aria-label*="보내기"]',
      answer: 'model-response message-content, message-content', stop: 'button[aria-label*="Stop"], button[aria-label*="중지"]' } },
  { id: 'perplexity', name: '퍼플렉시티', aliases: ['퍼플렉시티', '퍼플', 'perplexity'], role: '실시간 검색·출처 확인', url: 'https://www.perplexity.ai/',
    sel: { input: '#ask-input, textarea[placeholder], div[contenteditable="true"]', send: 'button[aria-label="Submit"], button[aria-label*="제출"]',
      answer: 'div.prose', stop: 'button[aria-label*="Stop"], button[aria-label*="중지"]' } },
  { id: 'grok', name: '그록', aliases: ['그록', 'grok'], role: 'X(트위터) 실시간 반응·트렌드', url: 'https://grok.com/',
    sel: { input: 'textarea, div[contenteditable="true"]', send: 'button[type="submit"]',
      answer: 'div.message-bubble', stop: 'button[aria-label*="Stop"], button[aria-label*="중지"]' } },
  { id: 'sider', name: '사이더', aliases: ['사이더', 'sider', '사이드'], role: '여러 AI 모델을 한곳에서(사이더)', url: 'https://sider.ai/chat', sel: {} },
  { id: 'muse', name: '뮤즈', aliases: ['뮤즈', 'muse'], role: '이미지·인스타 감성', url: '', sel: { answer: 'div.hatch-chat-groupable-bubble' }, stableSec: 15 },
  { id: 'suno', name: '수노', aliases: ['수노', 'suno'], role: '노래 만들기(수노, 직접 부를 때만)', url: 'https://suno.com/create', sel: { input: 'textarea', send: 'button[aria-label*="Create"], button:has-text("Create"), button:has-text("만들기")' }, guarded: true, stableSec: 20 },
  { id: 'pickle', name: '피클', aliases: ['피클', 'pickle'], role: '개인 기억·일정(직접 부를 때만)', url: '', sel: {}, guarded: true },
];

const COLORS = { claude: 0x9B59B6, chatgpt: 0x2ECC71, gemini: 0x3498DB, perplexity: 0x8D6E63, grok: 0x2C2F33, muse: 0xE67E22, pickle: 0xF1C40F, suno: 0xE91E63 };
const DOTS = { claude: '🟣', chatgpt: '🟢', gemini: '🔵', perplexity: '🟤', grok: '⚫', muse: '🟠', pickle: '🟡', suno: '🎵' };
export const color = a => COLORS[a.id] ?? 0x95A5A6;
export const dot = a => DOTS[a.id] ?? '⚪';

/** 설정 파일(agents.<id>)로 주소·선택자·켬/끔·역할을 덮어쓴다. 'duet' 칸은 클로드로 본다 */
export function buildAgents(cfg) {
  const conf = cfg.agents || {};
  return AGENTS.map(base => {
    const c = conf[base.id] || (base.id === 'claude' ? conf.duet : null) || {};
    const url = c.url || base.url;
    return {
      ...base,
      url,
      role: c.role || base.role,
      rule: c.rule || '',
      sel: { ...base.sel, ...(c.selectors || {}) },
      panel: c.panel ? String(c.panel) : '',
      panelWebhook: c.panelWebhook || '',
      enabled: !!url && c.enabled !== false,
      guarded: !!base.guarded || !!c.guarded,
    };
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
export const hostOf = u => { try { return new URL(u).host.replace(/^www\./, ''); } catch { return ''; } };

export class Site {
  constructor(agent, context, opts = {}) {
    this.a = agent; this.ctx = context; this.page = null;
    this.timeoutMs = (opts.timeoutSec || 150) * 1000;
    this.stableMs = (agent.stableSec || opts.stableSec || 6) * 1000;
    this.log = opts.log || (() => {});
  }

  async open() {
    if (this.page && !this.page.isClosed()) return this.page;
    const host = hostOf(this.a.url);
    this.page = this.ctx.pages().find(p => hostOf(p.url()) === host) || null;
    if (!this.page) {
      this.page = await this.ctx.newPage();
      await this.page.goto(this.a.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    }
    return this.page;
  }

  async newChat() {
    const p = await this.open();
    await p.goto(this.a.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  }

  /** 입력창 찾기: 사이트 선택자 → 화면에 보이는 textarea / 편집 칸 */
  async findInput(waitMs = 20000) {
    const p = await this.open();
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      const h = await p.evaluateHandle(sel => {
        const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none'; };
        const pick = list => [...list].filter(el => visible(el) && !el.disabled && el.getAttribute('aria-hidden') !== 'true').pop();
        return (sel && pick(document.querySelectorAll(sel))) || pick(document.querySelectorAll('textarea')) || pick(document.querySelectorAll('[contenteditable]:not([contenteditable="false"]), [role="textbox"]')) || null;
      }, this.a.sel.input || '');
      const el = h.asElement() || await p.locator('textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], input[placeholder]:not([type="search"]):not([type="hidden"])').filter({ visible: true }).last().elementHandle({ timeout: 500 }).catch(() => null);
      if (el) return el;
      await sleep(700);
    }
    return null;
  }

  async check() {
    try {
      const p = await this.open();
      const url = p.url();
      const el = await this.findInput(12000);
      if (el) return '정상';
      return /login|signin|sign-in|auth|accounts\.google/i.test(url) ? '로그인 필요' : '입력창을 못 찾음(로그인 또는 첫 화면 안내 확인)';
    } catch (e) { return '탭 오류: ' + e.message.split('\n')[0]; }
  }

  /** 입력 단계는 화면 앞으로 가져와야 해서 typingLock으로 한 번에 하나만 */
  async ask(text, typingLock) {
    const p = await this.open();
    let before;
    await typingLock(async () => {
      await p.bringToFront().catch(() => {});
      const input = await this.findInput();
      if (!input) throw new Error('입력창을 못 찾음 — 크롬에서 로그인됐는지 확인해 주세요');
      before = await this.snapshot();
      await this.put(input, text);
      await sleep(400);
      await input.press('Enter').catch(() => {});
      await sleep(1200);
      // 아직 입력창에 글이 남아 있으면 보내기 버튼을 누른다
      if (await this.inputHasText(input)) {
        const btn = this.a.sel.send ? await p.$(this.a.sel.send) : null;
        if (btn) await btn.click().catch(() => {});
        else await input.press('Control+Enter').catch(() => {});
        await sleep(800);
      }
    });
    return await this.waitAnswer(before, text);
  }

  async put(input, text) {
    const tag = await input.evaluate(el => el.tagName);
    await input.click().catch(() => {});
    if (tag === 'TEXTAREA' || tag === 'INPUT') { await input.fill(text); return; }
    // 편집 칸(ProseMirror·Quill·Lexical): 붙여넣기 이벤트가 줄바꿈을 가장 잘 살린다
    await input.evaluate((el, t) => {
      el.focus();
      const dt = new DataTransfer();
      dt.setData('text/plain', t);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, text);
    await sleep(300);
    const got = await input.evaluate(el => el.innerText.trim().length);
    if (got < Math.min(20, text.trim().length)) {
      await input.evaluate(el => { el.focus(); document.execCommand('selectAll'); document.execCommand('delete'); });
      await this.page.keyboard.insertText(text); // ElementHandle 에는 page() 가 없다
    }
  }

  async inputHasText(input) {
    try { return await input.evaluate(el => ((el.value ?? el.innerText) || '').trim().length > 0); } catch { return false; }
  }

  async snapshot() {
    return this.page.evaluate(sel => {
      const list = sel ? [...document.querySelectorAll(sel)] : [];
      return { count: list.length, last: list.length ? list[list.length - 1].innerText : '', all: list.slice(-12).map(e => e.innerText), body: document.body.innerText };
    }, this.a.sel.answer || '');
  }

  async busy() {
    if (!this.a.sel.stop) return false;
    return this.page.evaluate(sel => [...document.querySelectorAll(sel)].some(el => el.getBoundingClientRect().width > 0), this.a.sel.stop).catch(() => false);
  }

  /** 답 칸이 새로 생기고 글자가 stableMs 동안 안 바뀌고 '중지' 버튼이 없으면 끝 */
  async waitAnswer(before, prompt) {
    const until = Date.now() + this.timeoutMs;
    let last = '', since = Date.now();
    while (Date.now() < until) {
      await sleep(1000);
      let now;
      try { now = await this.snapshot(); } catch { continue; }
      let cur = '';
      if (now.count > before.count || (now.count === before.count && now.count > 0 && now.last !== before.last)) cur = afterPrompt(now.all, now.last, prompt);
      else if (!this.a.sel.answer || now.count === 0) cur = diffBody(before.body, now.body, prompt);
      cur = (cur || '').trim();
      if (cur !== last) { last = cur; since = Date.now(); continue; }
      // '중지' 버튼이 늘 보이는 사이트도 있어서, 글이 20초 동안 그대로면 끝난 걸로 본다
      if (cur && Date.now() - since >= this.stableMs && (Date.now() - since >= 20000 || !(await this.busy()))) return cur;
    }
    if (last) return last + '\n\n(⏱ 시간이 다 돼서 여기까지만 가져왔어요)';
    throw new Error(`${Math.round(this.timeoutMs / 1000)}초 안에 답이 안 나왔어요`);
  }
}

/** 답 칸 선택자가 안 맞을 때: 보내기 전·후 화면 글자를 비교해 새로 생긴 부분만 */
export function diffBody(before, after, prompt) {
  let i = 0;
  const n = Math.min(before.length, after.length);
  while (i < n && before[i] === after[i]) i++;
  let added = after.slice(i);
  // 화면에 다시 보이는 내 질문은 빼기: 질문 마지막 줄 끝부분(줄바꿈 없는 조각)으로 찾는다
  const lines = String(prompt || '').split('\n').map(l => l.trim()).filter(Boolean);
  const tail = (lines.pop() || '').slice(-30);
  if (tail) { const k = added.lastIndexOf(tail); if (k >= 0) added = added.slice(k + tail.length); }
  return added.trim();
}
export function afterPrompt(all, last, prompt) { const lines = String(prompt || ``).split(`\n`).map(l => l.trim()).filter(Boolean); const tail = (lines.pop() || ``).slice(-30); if (!tail || !all) return last; let k = -1; all.forEach((t, i) => { if (t.includes(tail)) k = i; }); if (k < 0) return last; return all.slice(k + 1).join(`\n\n`); }
