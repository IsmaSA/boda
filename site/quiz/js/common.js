// Pieces shared by the phone and the projector.
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const SHAPES = [
  '<polygon points="12,2.5 22,20.5 2,20.5"/>',            // triangle
  '<polygon points="12,1.5 22.5,12 12,22.5 1.5,12"/>',    // diamond
  '<circle cx="12" cy="12" r="10"/>',                      // circle
  '<rect x="2.5" y="2.5" width="19" height="19" rx="1.5"/>', // square
];
export const SHAPE_NAMES = ['triángulo', 'rombo', 'círculo', 'cuadrado'];
export const shape = (i, cls) => `<svg class="${cls}" viewBox="0 0 24 24" fill="#fff" aria-hidden="true" focusable="false">${SHAPES[i]}</svg>`;

export const ordinal = (n) => `${n}.º`;
export const fmt = (n) => new Intl.NumberFormat('es-ES').format(n ?? 0);
export const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;

export function podium(top) {
  const at = (r) => top.filter((t) => t.rank === r);
  // show by place; ties share a step
  const cols = [[2, at(2)], [1, at(1)], [3, at(3)]];
  return `<div class="pod">${cols.map(([r, list]) => `
    <div class="pod__col pod__col--${r}">
      ${list.length ? `<span class="pod__name">${list.map((t) => esc(t.name)).join('<br>')}</span>
      <span class="pod__score">${fmt(list[0].score)} pts</span>` : '<span class="pod__name">&nbsp;</span>'}
      <div class="pod__step" aria-label="${ordinal(r)} puesto">${r}</div>
    </div>`).join('')}</div>`;
}

export function leaderboard(top, meName) {
  return `<ol class="lb">${top.map((t) => `
    <li class="${t.name === meName ? 'is-me' : ''}"><span class="lb__pos">${t.rank}</span>
      <span class="lb__name">${esc(t.name)}</span><span class="lb__score">${fmt(t.score)}</span></li>`).join('')}</ol>`;
}

/** Paper confetti in the wedding colours. Skipped for people who prefer less motion. */
export function confetti({ count = 180, duration = 5000 } = {}) {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false;
  document.querySelector('canvas.confetti')?.remove();
  const c = document.createElement('canvas');
  c.className = 'confetti';
  c.setAttribute('aria-hidden', 'true');
  document.body.append(c);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = innerWidth, H = innerHeight;
  c.width = W * dpr; c.height = H * dpr;
  const ctx = c.getContext('2d');
  if (!ctx) { c.remove(); return false; }
  ctx.scale(dpr, dpr);
  const colors = ['#d4b06a', '#b8452f', '#2c6a8a', '#9a6b12', '#4f6f2c', '#f4eee2'];
  const ps = Array.from({ length: count }, (_, i) => ({
    x: Math.random() * W, y: -20 - Math.random() * H * 0.7,
    vx: (Math.random() - 0.5) * 2.4, vy: 1.8 + Math.random() * 2.8,
    a: Math.random() * 6.3, va: (Math.random() - 0.5) * 0.25,
    w: 6 + Math.random() * 7, h: 9 + Math.random() * 10, round: i % 6 === 0,
    color: colors[i % colors.length], sway: Math.random() * 6.3,
  }));
  const t0 = performance.now();
  const frame = (now) => {
    const age = now - t0;
    ctx.clearRect(0, 0, W, H);
    ctx.globalAlpha = age > duration - 800 ? Math.max(0, (duration - age) / 800) : 1;
    for (const p of ps) {
      p.vy += 0.035; p.x += p.vx + Math.sin(now / 420 + p.sway) * 0.7; p.y += p.vy; p.a += p.va;
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.a); ctx.fillStyle = p.color;
      if (p.round) { ctx.beginPath(); ctx.arc(0, 0, p.w / 2, 0, 6.3); ctx.fill(); }
      else { const k = Math.abs(Math.cos(p.a * 1.7)); ctx.fillRect(-p.w / 2, -p.h * k / 2, p.w, p.h * k + 1); }
      ctx.restore();
    }
    if (age < duration) requestAnimationFrame(frame); else c.remove();
  };
  requestAnimationFrame(frame);
  return true;
}
