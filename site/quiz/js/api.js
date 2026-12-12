// Talks to the Supabase database functions (PostgREST /rest/v1/rpc/<name>).
// Plain fetch, no library: small and fast to load on any phone.
import { config } from '../config.js';

export const configured = Boolean(config.supabaseUrl && config.supabaseKey);

export async function rpc(fn, args = {}, { timeout = 8000 } = {}) {
  if (!configured) return { ok: false, error: 'not_configured' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  const headers = { 'Content-Type': 'application/json', apikey: config.supabaseKey };
  // Legacy anon keys are JWTs and also go in Authorization; new publishable keys must not.
  if (/^eyJ/.test(config.supabaseKey)) headers.Authorization = 'Bearer ' + config.supabaseKey;
  try {
    const res = await fetch(config.supabaseUrl.replace(/\/+$/, '') + '/rest/v1/rpc/' + fn, {
      method: 'POST', headers, body: JSON.stringify(args), signal: ctrl.signal, cache: 'no-store',
    });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.json()).message || ''; } catch { /* not json */ }
      return { ok: false, error: res.status >= 500 ? 'server' : 'http_' + res.status, detail };
    }
    return (await res.json()) ?? { ok: false, error: 'empty' };
  } catch {
    return { ok: false, error: 'network' };
  } finally {
    clearTimeout(timer);
  }
}

/** Server-synchronised clock: every phone counts down to the same instant. */
export function createClock() {
  let offset = 0;
  let bestRtt = Infinity;
  let samples = 0;
  return {
    /** Feed it the server's "now" with the local send/receive times of that request. */
    sync(serverNow, t0, t1) {
      const server = Date.parse(serverNow);
      if (!Number.isFinite(server)) return;
      const rtt = t1 - t0;
      samples++;
      // keep the most precise sample, but let the estimate drift slowly with new ones
      if (rtt <= bestRtt * 1.5 || samples < 3) {
        const o = server - (t0 + t1) / 2;
        offset = samples < 3 || rtt < bestRtt ? o : offset * 0.8 + o * 0.2;
        bestRtt = Math.min(bestRtt, rtt);
      }
    },
    now: () => Date.now() + offset,
  };
}
