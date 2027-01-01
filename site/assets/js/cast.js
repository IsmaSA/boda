// Los protagonistas: arrows move one card; a click turns a card into its sheet.
export function initCast(root) {
  const el = root.querySelector('[data-cast]');
  if (!el) return;
  const track = el.querySelector('.cast');
  const prev = el.querySelector('[data-prev]');
  const next = el.querySelector('[data-next]');
  const cards = [...el.querySelectorAll('.cast__card')];
  const move = (d) => {
    const [a, b] = track.children;
    if (b) track.scrollBy({ left: d * (b.offsetLeft - a.offsetLeft), behavior: 'smooth' });
  };
  const update = () => {
    prev.disabled = track.scrollLeft < 4;
    next.disabled = track.scrollLeft > track.scrollWidth - track.clientWidth - 4;
  };
  prev.addEventListener('click', () => move(-1));
  next.addEventListener('click', () => move(1));
  track.addEventListener('scroll', update, { passive: true });
  if ('ResizeObserver' in window) new ResizeObserver(update).observe(track);
  update();
  cards.forEach((c) => c.addEventListener('click', () => {
    const open = c.getAttribute('aria-expanded') !== 'true';
    cards.forEach((x) => x.setAttribute('aria-expanded', 'false'));
    c.setAttribute('aria-expanded', String(open));
  }));
}
