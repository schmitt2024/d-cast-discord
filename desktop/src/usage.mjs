// AI별 사용량 어림: D-Cast가 보낸 횟수를 '최근 N시간' 창으로 세서 0~100%로 보여준다.
// 사이트들이 남은 양을 알려주지 않아서 요금제 기준 추정 한도를 쓴다. !한도 로 바꿀 수 있다.

export const DEFAULT_QUOTA = {
  claude: { plan: 'Max 5x', max: 200, hours: 5 },
  chatgpt: { plan: '무료', max: 10, hours: 5 },
  gemini: { plan: 'AI Plus', max: 30, hours: 24 },
  perplexity: { plan: '무료', max: 20, hours: 24 },
  grok: { plan: '무료', max: 10, hours: 2 },
  sider: { plan: '무료', max: 30, hours: 24 },
  muse: { plan: '토큰 10억', max: 0, hours: 24 },
  pickle: { plan: '토큰 10억', max: 0, hours: 24 },
};

const H = 3600000;

export class Usage {
  /** state: 저장되는 객체(앱 state), cfgQuota: 설정 파일의 quota 칸 */
  constructor(state, cfgQuota = {}) {
    this.s = state;
    this.s.usage ||= {}; this.s.quota ||= {}; this.s.blocked ||= {}; this.s.warned ||= {};
    this.cfgQuota = cfgQuota || {};
  }

  quota(id) { return { plan: '', max: 0, hours: 24, ...DEFAULT_QUOTA[id], ...this.cfgQuota[id], ...this.s.quota[id] }; }

  setQuota(id, max, hours) {
    const q = { max, hours, plan: max ? '직접 정함' : '무제한' };
    this.s.quota[id] = q;
    return this.quota(id);
  }

  list(id, now) {
    const q = this.quota(id);
    const keep = now - Math.max(q.hours, 24) * H;
    const arr = (this.s.usage[id] || []).filter(t => t > keep);
    this.s.usage[id] = arr.slice(-500);
    return this.s.usage[id];
  }

  used(id, now = Date.now()) { const q = this.quota(id); return this.list(id, now).filter(t => t > now - q.hours * H).length; }

  /** 막힘 표시가 있으면 풀리는 시각, 없으면 0 */
  blockedUntil(id, now = Date.now()) {
    const b = this.s.blocked[id];
    if (!b) return 0;
    const until = b + this.quota(id).hours * H;
    if (now >= until) { delete this.s.blocked[id]; return 0; }
    return until;
  }

  percent(id, now = Date.now()) {
    if (this.blockedUntil(id, now)) return 100;
    const q = this.quota(id);
    if (!q.max) return null;
    return Math.min(100, Math.round(this.used(id, now) / q.max * 100));
  }

  /** 한 번 보냈을 때. 80%를 처음 넘으면 경고 문구를 돌려준다 */
  record(id, now = Date.now()) {
    this.list(id, now).push(now);
    const p = this.percent(id, now);
    const q = this.quota(id);
    if (p !== null && p >= 80) {
      const w = this.s.warned[id];
      if (!w || now - w > q.hours * H) { this.s.warned[id] = now; return p; }
    }
    return 0;
  }

  block(id, now = Date.now()) { this.s.blocked[id] = now; }
  unblock(id) { delete this.s.blocked[id]; delete this.s.warned[id]; }
  reset(id) { delete this.s.usage[id]; this.unblock(id); }

  oldestInWindow(id, now = Date.now()) {
    const q = this.quota(id);
    return this.list(id, now).find(t => t > now - q.hours * H) || 0;
  }
}

export function bar(p) {
  if (p === null) return '∞ 무제한';
  const n = Math.round(p / 10);
  const icon = p >= 100 ? '🔴' : p >= 80 ? '🟠' : p >= 50 ? '🟡' : '🟢';
  return `${icon} ${'█'.repeat(n)}${'░'.repeat(10 - n)} ${p}%`;
}

export function hoursText(ms) {
  if (ms <= 0) return '곧';
  const m = Math.ceil(ms / 60000);
  return m < 60 ? `${m}분` : `${Math.floor(m / 60)}시간${m % 60 ? ' ' + (m % 60) + '분' : ''}`;
}

export function windowText(h) { return h % 24 === 0 ? (h === 24 ? '하루' : `${h / 24}일`) : `${h}시간`; }
