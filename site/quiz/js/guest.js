// Guest screen (the phone). Polls the server for the game state and lets the
// guest answer once per question. All scoring happens on the server.
import { config } from '../config.js';
import { rpc, configured, createClock } from './api.js';
import { esc, shape, SHAPE_NAMES, ordinal, fmt, plural, podium, leaderboard, confetti } from './common.js';

const KEY = 'quiz-player';
const app = document.querySelector('[data-app]');
const meBox = document.querySelector('[data-me]');
const net = document.querySelector('[data-net]');
const live = document.querySelector('[data-live]');
const clock = createClock();

const store = {
  get() { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; } },
  set(v) { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch { /* private mode: lasts this visit */ } },
  del() { try { localStorage.removeItem(KEY); } catch { /* ignore */ } },
};

let me = store.get();
let st = null;             // last state from the server
let viewKey = '';
let pollTimer = 0;
let failures = 0;
let sending = null;        // { q, choice } while an answer is in flight
let localAnswer = null;    // { q, choice } accepted by the server, until state confirms it
let lostQ = -1;            // question we failed to answer (too late)
let celebrated = false;
let sendError = '';      // shown above the answers after a failed send

const PREVIEW = new URLSearchParams(location.search).has('prueba');
let closedTimer = 0;

const JOIN_ERRORS = {
  name_required: 'Escribe tu nombre o un apodo.',
  name_too_long: 'Como mucho 24 letras.',
  name_taken: 'Ese nombre ya lo tiene otra persona. Añade tu inicial o un apodo.',
  closed: 'La partida ya ha empezado y no se admiten más jugadores.',
  full: 'El juego está lleno.',
  network: 'No hay conexión. Comprueba los datos o el wifi y vuelve a probar.',
  not_open: 'El concurso todavía no está abierto.',
  bad_pin: 'La clave del presentador no es correcta.',
  locked: 'Demasiados intentos con la clave. Espera 10 minutos.',
  server: 'El servidor no responde. Prueba de nuevo en unos segundos.',
};

function say(text) { live.textContent = ''; requestAnimationFrame(() => { live.textContent = text; }); }

/* ------------------------------------------------------------ join */
async function showJoin(message = '') {
  stopPolling();
  meBox.textContent = '';
  viewKey = 'join';
  const info = await rpc('quiz_info');
  if (viewKey !== 'join') return;
  clearTimeout(closedTimer);
  const closed = info.ok && !info.open;
  if (closed && !PREVIEW) {
    // nobody but the presenter can play yet; check again now and then, so the
    // page turns into the join form by itself when the presenter opens the quiz
    app.innerHTML = `<section class="notice"><h1>Todavía no está abierto</h1>
      <p>El concurso se abrirá durante la boda. Entonces podrás entrar desde aquí o escaneando el código otra vez.</p></section>`;
    closedTimer = setTimeout(() => { if (viewKey === 'join') showJoin(); }, 15000);
    return;
  }
  const title = info.ok ? info.title : '¿CUÁNTO SABÉIS DE LOS NOVIOS?';
  const sub = info.ok ? info.subtitle : '';
  app.innerHTML = `
    <section class="join">
      <h1 class="join__title">${esc(title)}</h1>
      ${sub ? `<p class="join__sub">${esc(sub)}</p>` : '<div style="height:2rem"></div>'}
      <form class="join__form" novalidate data-join>
        <div class="field">
          <label for="name">Tu nombre o apodo</label>
          <input id="name" name="name" maxlength="24" autocomplete="nickname" autocapitalize="words" enterkeyhint="go" required aria-describedby="name-err">
          <p class="err" id="name-err" data-err ${message ? '' : 'hidden'}>${esc(message)}</p>
        </div>
        ${closed ? `<div class="field">
          <label for="preview">Clave del presentador</label>
          <input id="preview" type="password" autocomplete="current-password">
        </div>` : ''}
        <button class="btn btn--big" type="submit">Entrar al juego</button>
      </form>
      <p class="join__note">${closed ? 'Modo prueba: el concurso está cerrado a los invitados y solo se entra con la clave del presentador. ' : ''}${info.ok && info.phase !== 'lobby' ? 'La partida ya ha empezado: entrarás en la pregunta en curso. ' : ''}Solo guardamos tu nombre, y solo para este juego.</p>
    </section>`;
  const form = app.querySelector('[data-join]');
  const input = form.querySelector('input');
  const err = form.querySelector('[data-err]');
  const btn = form.querySelector('button');
  if (!info.ok && info.error !== 'not_configured') { err.textContent = JOIN_ERRORS[info.error] || JOIN_ERRORS.server; err.hidden = false; }
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) { err.textContent = JOIN_ERRORS.name_required; err.hidden = false; input.focus(); return; }
    btn.disabled = true;
    btn.textContent = 'Entrando…';
    const preview = form.querySelector('#preview')?.value;
    const r = await rpc('quiz_join', preview ? { p_name: name, p_preview: preview } : { p_name: name });
    if (r.ok) {
      me = { player: r.player, token: r.token, name: r.name };
      store.set(me);
      startPolling();
      return;
    }
    err.textContent = JOIN_ERRORS[r.error] || JOIN_ERRORS.server;
    err.hidden = false;
    btn.disabled = false;
    btn.textContent = 'Entrar al juego';
    input.focus();
    input.select();
  });
}

/* ------------------------------------------------------------ polling */
function stopPolling() { clearTimeout(pollTimer); pollTimer = 0; }
function startPolling() { stopPolling(); poll(); }
function schedule() {
  stopPolling();
  const ms = document.hidden ? 5000 : failures ? Math.min(8000, config.pollMs * (1 + failures)) : config.pollMs;
  pollTimer = setTimeout(poll, ms);
}

async function poll() {
  if (!me) return showJoin();
  const t0 = Date.now();
  const r = await rpc('quiz_state', { p_player: me.player, p_token: me.token });
  const t1 = Date.now();
  if (!me) return;
  if (r.ok) {
    failures = 0;
    net.hidden = true;
    clock.sync(r.now, t0, t1);
    st = r;
    render();
  } else if (r.error === 'unknown_player') {
    store.del();
    me = null;
    return showJoin('Te has quedado fuera de la partida (puede que se haya reiniciado). Vuelve a entrar con tu nombre.');
  } else {
    failures++;
    if (failures >= 2) net.hidden = false;
  }
  schedule();
}

document.addEventListener('visibilitychange', () => { if (!document.hidden && me) startPolling(); });
addEventListener('online', () => { if (me) startPolling(); });

/* ------------------------------------------------------------ render */
function answeredChoice() {
  if (!st) return null;
  if (st.me.answered) return st.me.choice;
  if (localAnswer && localAnswer.q === st.q_index) return localAnswer.choice;
  return null;
}

function render() {
  const s = st;
  meBox.innerHTML = `<b>${esc(s.me.name)}</b><br>${s.phase === 'question' ? '' : fmt(s.me.score) + ' pts'}`;
  const choice = answeredChoice();
  const remaining = s.ends_at ? Date.parse(s.ends_at) - clock.now() : 0;
  let key = s.phase + ':' + s.q_index;
  if (s.phase === 'question') key += ':' + (choice ?? (sending?.q === s.q_index ? 'sending' : lostQ === s.q_index || remaining <= 0 ? 'late' : 'open'));
  if (s.phase === 'lobby') key += ':' + s.players;
  if (key === viewKey) return updateLive();
  viewKey = key;
  if (s.phase !== 'final') celebrated = false;
  ({ lobby: viewLobby, question: viewQuestion, reveal: viewReveal, leaderboard: viewBoard, final: viewFinal }[s.phase] || viewLobby)(s, choice, remaining);
  updateLive();
}

function viewLobby(s) {
  app.innerHTML = `
    <section class="wait">
      <p class="wait__big">¡Ya estás dentro, ${esc(s.me.name)}!</p>
      <p class="wait__txt">El juego empieza enseguida. Las preguntas saldrán aquí, en tu móvil, y también en la pantalla grande.</p>
      <div class="pulse" aria-hidden="true"></div>
      <p class="wait__count">${plural(s.players, 'persona jugando', 'personas jugando')}</p>
    </section>`;
}

function head(s) {
  return `<div class="q__meta"><span>Pregunta ${s.q_index + 1} de ${s.q_total}</span><span class="q__secs" data-secs aria-hidden="true"></span></div>
    <div class="timebar" data-bar><i></i></div>`;
}

function viewQuestion(s, choice, remaining) {
  const q = s.question;
  const late = choice == null && (lostQ === s.q_index || remaining <= 0) && sending?.q !== s.q_index;
  if (choice != null || sending?.q === s.q_index || late) {
    const c = choice ?? sending?.choice;
    app.innerHTML = `${head(s)}
      <section class="wait">
        ${c != null ? `<div class="opts" style="margin:0 0 1.5rem"><div class="opt opt--${c} is-picked">${shape(c, 'opt__shape')}<span>${esc(q.answers[c])}</span></div></div>` : ''}
        <p class="wait__big">${late ? '¡Se acabó el tiempo!' : choice != null ? '¡Respuesta enviada!' : 'Enviando…'}</p>
        <p class="wait__txt">${late ? 'Esta vez no ha dado tiempo. Atento a la siguiente.' : 'Ya no se puede cambiar. Espera a que se revele la correcta.'}</p>
      </section>`;
    if (choice != null) say('Respuesta enviada');
    if (late) say('Se acabó el tiempo');
    return;
  }
  app.innerHTML = `${head(s)}
    <h1 class="q__text">${esc(q.text)}</h1>
    ${sendError ? `<p class="err" role="alert" style="margin:0 0 .75rem">${esc(sendError)}</p>` : ''}
    <div class="opts" role="group" aria-label="Respuestas">
      ${q.answers.map((a, i) => `<button type="button" class="opt opt--${i}" data-choice="${i}" aria-label="${SHAPE_NAMES[i]}: ${esc(a)}">${shape(i, 'opt__shape')}<span>${esc(a)}</span></button>`).join('')}
    </div>`;
  say(`Pregunta ${s.q_index + 1}. ${q.text}`);
  app.querySelectorAll('[data-choice]').forEach((b) => b.addEventListener('click', () => send(s.q_index, Number(b.dataset.choice))));
}

async function send(q, choice) {
  if (sending || answeredChoice() != null) return;
  sending = { q, choice };
  sendError = '';
  app.querySelectorAll('[data-choice]').forEach((b) => { b.disabled = true; b.classList.toggle('is-dim', Number(b.dataset.choice) !== choice); });
  let r;
  for (let attempt = 0; attempt < 3; attempt++) {
    r = await rpc('quiz_answer', { p_player: me.player, p_token: me.token, p_q: q, p_choice: choice });
    if (r.ok || !['network', 'server'].includes(r.error)) break;
    await new Promise((res) => setTimeout(res, 700));
  }
  sending = null;
  if (r.ok || r.error === 'already_answered') localAnswer = { q, choice };
  else if (r.error === 'too_late' || r.error === 'not_open') lostQ = q;
  else {
    // could not reach the server: let them try again
    sendError = 'No se ha podido enviar. Vuelve a tocar tu respuesta.';
    say(sendError);
  }
  viewKey = '';
  if (st) render();
  startPolling();
}

function viewReveal(s) {
  const q = s.question;
  const m = s.me;
  const kind = m.answered ? (m.correct ? 'ok' : 'bad') : 'none';
  const title = { ok: '¡Correcto!', bad: 'Incorrecto', none: 'Sin respuesta' }[kind];
  app.innerHTML = `
    <section class="res res--${kind}">
      <div class="res__icon" aria-hidden="true">${kind === 'ok' ? '✓' : '✕'}</div>
      <h1 class="res__title">${title}</h1>
      <p class="res__pts">${kind === 'ok' ? '+' + fmt(m.points) + ' puntos' : '0 puntos'}</p>
      <div class="res__right">
        <p style="margin:0 0 .5rem;font-weight:600">La respuesta correcta era</p>
        <div class="opt opt--${q.correct}">${shape(q.correct, 'opt__shape')}<span>${esc(q.answers[q.correct])}</span></div>
      </div>
      ${q.explanation ? `<p class="res__expl">${esc(q.explanation)}</p>` : ''}
    </section>
    <div class="standing"><span>Vas en el puesto <b>${ordinal(m.rank)}</b></span><span><b>${fmt(m.score)}</b> pts</span></div>`;
  say(`${title}. ${kind === 'ok' ? m.points + ' puntos.' : ''} Vas en el puesto ${m.rank}.`);
}

function viewBoard(s) {
  app.innerHTML = `
    <section>
      <h1 class="res__title" style="text-align:left;margin:.5rem 0 1rem">Clasificación</h1>
      ${leaderboard(s.top || [], s.me.name)}
    </section>
    <div class="standing"><span>Tú vas <b>${ordinal(s.me.rank)}</b></span><span><b>${fmt(s.me.score)}</b> pts</span></div>`;
  say(`Clasificación. Vas en el puesto ${s.me.rank} con ${s.me.score} puntos.`);
}

function viewFinal(s) {
  const top = s.top || [];
  const onPodium = s.me.rank <= 3;
  app.innerHTML = `
    <section>
      <h1 class="final__title">${onPodium ? '¡Estás en el podio!' : '¡Fin del juego!'}</h1>
      ${podium(top)}
      <p class="final__me">Has quedado en el puesto <b>${ordinal(s.me.rank)}</b> con <b>${fmt(s.me.score)}</b> puntos.</p>
      ${top.length > 3 ? leaderboard(top, s.me.name) : ''}
      <p class="wait__txt" style="text-align:center;margin-top:1.5rem">Gracias por jugar. ¡Y ahora, a bailar!</p>
    </section>`;
  say(`Fin del juego. Has quedado en el puesto ${s.me.rank}.`);
  if (!celebrated) { celebrated = true; confetti({ count: onPodium ? 220 : 120 }); }
}

/* countdown bar, updated between polls */
function updateLive() {
  if (!st || st.phase !== 'question') return;
  const total = (st.question?.time_limit || 20) * 1000;
  const left = Math.max(0, Date.parse(st.ends_at) - clock.now());
  const secs = app.querySelector('[data-secs]');
  const bar = app.querySelector('[data-bar]');
  if (secs) secs.textContent = Math.ceil(left / 1000);
  if (bar) {
    bar.firstElementChild.style.transform = `scaleX(${Math.min(1, left / total)})`;
    bar.classList.toggle('is-low', left < 5000);
  }
  if (left <= 0 && answeredChoice() == null && !sending && viewKey.endsWith(':open')) render();
}
setInterval(updateLive, 150);

/* ------------------------------------------------------------ start */
if (!configured) {
  app.innerHTML = `<section class="notice"><h1>El concurso todavía no está activo</h1><p>Vuelve a escanear el código cuando empiece el juego.</p></section>`;
} else if (me) {
  startPolling();
} else {
  showJoin();
}
