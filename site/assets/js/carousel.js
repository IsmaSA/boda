// Arrows and counter for the venue photo carousel. Swiping is native scroll-snap.
import { ui } from './ui.js';

export function initCarousel(root, lang) {
  root.querySelectorAll('[data-carousel]').forEach((el) => {
    const track = el.querySelector('.carousel__track');
    const count = el.querySelector('[data-slide-count]');
    const total = track.children.length;
    if (total < 2) return;
    const current = () => Math.round(track.scrollLeft / track.clientWidth);
    const go = (i) => track.scrollTo({ left: ((i + total) % total) * track.clientWidth, behavior: 'smooth' });
    el.querySelector('[data-prev]').addEventListener('click', () => go(current() - 1));
    el.querySelector('[data-next]').addEventListener('click', () => go(current() + 1));
    track.addEventListener('scroll', () => {
      count.textContent = ui[lang].viewer.count(current() + 1, total);
    }, { passive: true });
  });
}
