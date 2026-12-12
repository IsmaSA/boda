// Presenter: projector stage + controls, question editor, participants, settings.
// Every action is checked on the server against the presenter key.
import { config } from '../config.js';
import { rpc, configured, createClock } from './api.js';
import { esc, shape, fmt, plural, podium, leaderboard, confetti } from './common.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const PIN_KEY = 'quiz-host-pin';
const AUTO_KEY = 'quiz-auto-reveal';
const clock = createClock();

const mem = {
  get(store, k) { try { return store.getItem(k); } catch { return null; } },
  set(store, k, v) { try { store.setItem(k, v); } catch { /* ignore */ } },
  del(store, k) { try { store.removeItem(k); } catch { /* ignore */ } },
};

let pin = mem.get(sessionStorage, PIN_KEY) || '';
let st = null;
let tab = 'game';
let stageKey = '';
let ctlKey = '';
let busy = false;
let autoReveal = mem.get(localStorage, AUTO_KEY) !== 'off';
let pollTimer = 0;
let failures = 0;
let celebrated = false;
let questions = null;
let shownNames = new Set();
let idleTimer = 0;

const ERR = {
  bad_pin: 'Clave incorrecta.',
  locked: 'Demasiados intentos fallidos. Espera 10 minutos y vuelve a probar.',
  no_pin: 'Todavía no hay clave. Créala en Supabase con la última línea de supabase/quiz.sql (ver docs/QUIZ.md).',
  network: 'No hay conexión con el servidor.',
  server: 'El servidor no responde. Prueba de nuevo en unos segundos.',
  not_configured: 'Falta conectar el concurso con Supabase: rellena quiz/config.js (ver docs/QUIZ.md).',
  wrong_phase: 'Ahora no se puede hacer eso.',
  reset_first: 'Para empezar otra partida, primero reiníciala en Ajustes.',
  no_questions: 'Añade al menos una pregunta antes de empezar.',
  game_running: 'Con la partida en marcha no se pueden editar las preguntas. Termínala o reiníciala.',
  bad_text: 'Escribe la pregunta (máximo 300 caracteres).',
  bad_answers: 'Rellena las cuatro respuestas (máximo 120 caracteres cada una).',
  bad_correct: 'Marca cuál es la respuesta correcta.',
  bad_time: 'El tiempo debe estar entre 5 y 120 segundos.',
  bad_file: 'El archivo no tiene el formato de preguntas.',
};
const errText = (r) => ERR[r?.error] || `Algo ha fallado (${r?.error || 'error'}).`;

function toast(text) {
  $('.toast')?.remove();
  const t = document.createElement('p');
  t.className = 'toast';
  t.setAttribute('role', 'status');
  t.textContent = text;
  document.body.append(t);
  setTimeout(() => t.remove(), 3200);
}

/* ================================================================ gate */
function showGate(message = '') {
  stopPolling();
  $('[data-shell]').hidden = true;
  $('[data-gate]').hidden = false;
  const err = $('[data-gate-err]');
  err.textContent = message;
  err.hidden = !message;
  $('#pin').focus();
}

$('[data-gate-form]').addEventListener('submit', async (e) => {
  e.preventDefault();
  const value = $('#pin').value;
  const btn = e.currentTarget.querySelector('button');
  btn.disabled = true;
  const r = await rpc('quiz_admin_state', { p_pin: value });
  btn.disabled = false;
  if (!r.ok) return showGate(errText(r));
  pin = value;
  mem.set(sessionStorage, PIN_KEY, pin);
  enter(r);
});

function enter(state) {
  $('[data-gate]').hidden = true;
  $('[data-shell]').hidden = false;
  $('#pin').value = '';
  apply(state, Date.now(), Date.now());
  schedule();
}

/* ================================================================ polling */
function stopPolling() { clearTimeout(pollTimer); }
function schedule(ms = 1000) { stopPolling(); pollTimer = setTimeout(poll, ms); }

async function poll() {
  const t0 = Date.now();
  const r = await rpc('quiz_admin_state', { p_pin: pin });
  const t1 = Date.now();
  if (r.ok) {
    failures = 0;
    apply(r, t0, t1);
  } else if (['bad_pin', 'locked', 'no_pin'].includes(r.error)) {
    mem.del(sessionStorage, PIN_KEY);
    return showGate(errText(r));
  } else {
    failures++;
    $('[data-status]').textContent = failures > 1 ? 'Sin conexión: reintentando…' : '';
  }
  schedule(failures ? Math.min(5000, 1000 * (failures + 1)) : 1000);
}

function apply(r, t0, t1) {
  clock.sync(r.now, t0, t1);
  st = r;
  $('[data-status]').textContent = plural(r.players.length, 'jugador', 'jugadores');
  if (tab === 'game') { renderStage(); renderControls(); }
  if (tab === 'players') renderPlayers();
  autoAdvance();
}

async function act(action, arg = {}) {
  if (busy) return;
  busy = true;
  $$('[data-ctl] button').forEach((b) => { b.disabled = true; });
  const r = await rpc('quiz_admin_action', { p_pin: pin, p_action: action, p_arg: arg });
  busy = false;
  // wrong_phase usually means the game already moved on its own (e.g. the
  // automatic reveal fired just as the key was pressed): just refresh.
  if (!r.ok && r.error !== 'wrong_phase') toast(errText(r));
  ctlKey = '';
  await poll();
}

function autoAdvance() {
  if (!st || st.phase !== 'question' || !autoReveal || busy) return;
  const left = Date.parse(st.ends_at) - clock.now();
  const everyone = st.players.length > 0 && st.answered >= st.players.length;
  // wait for the 1.5 s of network grace the server allows before closing
  if (everyone || left < -1600) act('reveal');
}

/* ================================================================ tabs */
$$('[data-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
function setTab(name) {
  tab = name;
  $$('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  $$('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== name; });
  stageKey = ''; ctlKey = '';
  if (name !== 'game') $('canvas.confetti')?.remove();
  if (name === 'game' && st) { renderStage(); renderControls(); }
  if (name === 'questions') loadQuestions();
  if (name === 'players') renderPlayers();
  if (name === 'settings') renderSettings();
}

/* ================================================================ stage */
const C = 2 * Math.PI * 44;

function head() {
  return `<div class="st-head"><span>Pregunta <b>${st.q_index + 1}</b> de ${st.q_total}</span><span>${plural(st.players.length, 'jugador', 'jugadores')}</span></div>`;
}

function renderStage() {
  const stage = $('[data-stage]');
  const key = st.phase + ':' + st.q_index + ':' + (st.phase === 'final' ? JSON.stringify(st.top) : '');
  if (key !== stageKey) {
    stageKey = key;
    if (st.phase !== 'final') celebrated = false;
    if (st.phase !== 'lobby') shownNames = new Set();
    stage.innerHTML = ({ lobby: stageLobby, question: stageQuestion, reveal: stageReveal, leaderboard: stageBoard, final: stageFinal }[st.phase])();
    if (st.phase === 'final' && !celebrated) { celebrated = true; confetti({ count: 320, duration: 7000 }); }
  }
  updateStage();
}

function stageLobby() {
  const url = config.publicUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
  return `
    <div class="lobby">
      <div>
        <h1 class="lobby__title">${esc(st.settings.title)}</h1>
        ${st.settings.subtitle ? `<p class="lobby__sub">${esc(st.settings.subtitle)}</p>` : ''}
        <p class="lobby__count"><b data-count>${st.players.length}</b> <span data-count-word>${st.players.length === 1 ? 'persona dentro' : 'personas dentro'}</span></p>
        <div class="chips" data-chips></div>
      </div>
      <div class="lobby__join">
        <img class="lobby__qr" src="qr.svg" alt="Código QR para entrar al juego" width="400" height="400">
        <p class="lobby__url">${esc(url)}</p>
        <p class="lobby__how">Escanea con la cámara del móvil y escribe tu nombre</p>
      </div>
    </div>`;
}

function stageQuestion() {
  const q = st.question;
  return `${head()}
    <div class="sq">
      <div class="sq__row">
        <h1 class="sq__text">${esc(q.text)}</h1>
        <div class="ring" data-ring role="timer" aria-label="Tiempo restante">
          <svg viewBox="0 0 100 100" aria-hidden="true"><circle class="ring__bg" cx="50" cy="50" r="44"/><circle class="ring__fg" cx="50" cy="50" r="44" stroke-dasharray="${C}" stroke-dashoffset="0"/></svg>
          <span class="ring__n" data-secs></span>
        </div>
      </div>
      <div class="sopts">${q.answers.map((a, i) => `<div class="sopt sopt--${i}">${shape(i, 'sopt__shape')}<span class="sopt__txt">${esc(a)}</span></div>`).join('')}</div>
      <div class="sq__foot"><span class="sq__answered"><b data-answered>${st.answered}</b> de <span data-of>${st.players.length}</span> han respondido</span></div>
    </div>`;
}

function stageReveal() {
  const q = st.question;
  const counts = st.counts || [0, 0, 0, 0];
  const max = Math.max(1, ...counts);
  return `${head()}
    <div class="sq">
      <div class="sq__row"><h1 class="sq__text">${esc(q.text)}</h1></div>
      <div class="sopts">${q.answers.map((a, i) => `
        <div class="sopt sopt--${i} ${i === q.correct ? 'is-right' : 'is-dim'}">
          ${shape(i, 'sopt__shape')}<span class="sopt__txt">${esc(a)}</span>
          ${i === q.correct ? '<span class="sopt__check" aria-label="Correcta">✓</span>' : ''}
          <span class="sopt__n" aria-label="${counts[i]} respuestas">${counts[i]}</span>
          <span class="sopt__fill" style="width:${(counts[i] / max) * 100}%"></span>
        </div>`).join('')}</div>
      <div class="sq__foot">
        ${q.explanation ? `<p class="sq__expl">${esc(q.explanation)}</p>` : '<span></span>'}
        <span class="sq__answered"><b>${st.answered}</b> de ${st.players.length} respondieron</span>
      </div>
    </div>`;
}

function stageBoard() {
  return `${head()}<div class="slb"><h2>Clasificación</h2>${leaderboard(st.top || [])}</div>`;
}

function stageFinal() {
  const top = st.top || [];
  return `<div class="sfin">
      <h2>¡Y los ganadores son…!</h2>
      ${top.length ? podium(top) : '<p style="text-align:center">Nadie ha jugado esta partida.</p>'}
      ${top.length > 3 ? `<div class="slb" style="flex:none;margin-top:1rem">${leaderboard(top.slice(3))}</div>` : ''}
    </div>`;
}

function updateStage() {
  if (!st) return;
  if (st.phase === 'lobby') {
    const chips = $('[data-chips]');
    if (!chips) return;
    $('[data-count]').textContent = st.players.length;
    $('[data-count-word]').textContent = st.players.length === 1 ? 'persona dentro' : 'personas dentro';
    const names = st.players.map((p) => p.name).slice(-80);
    const fresh = shownNames.size > 0;
    if (names.length !== shownNames.size || names.some((n) => !shownNames.has(n))) {
      chips.innerHTML = names.map((n) => `<span class="chip ${fresh && !shownNames.has(n) ? 'is-new' : ''}">${esc(n)}</span>`).join('');
      shownNames = new Set(names);
    }
  }
  if (st.phase === 'question') {
    const a = $('[data-answered]');
    if (a) { a.textContent = st.answered; $('[data-of]').textContent = st.players.length; }
    tick();
  }
}

function tick() {
  if (!st || st.phase !== 'question' || tab !== 'game') return;
  const ring = $('[data-ring]');
  if (!ring) return;
  const total = (st.question.time_limit || 20) * 1000;
  const left = Math.max(0, Date.parse(st.ends_at) - clock.now());
  $('[data-secs]').textContent = Math.ceil(left / 1000);
  $('.ring__fg', ring).setAttribute('stroke-dashoffset', String(C * (1 - Math.min(1, left / total))));
  ring.classList.toggle('is-low', left < 5000);
  if (left <= 0) autoAdvance();
}
setInterval(tick, 150);

/* ================================================================ controls */
function renderControls() {
  const ctl = $('[data-ctl]');
  const last = st.q_index + 1 >= st.q_total;
  const key = [st.phase, last, st.questions_available > 0, autoReveal, busy, st.settings.open].join(':');
  if (key === ctlKey) return;
  ctlKey = key;
  const b = (action, label, { primary = false, cls = '' } = {}) =>
    `<button class="btn ${primary ? '' : 'btn--ghost'} ${cls}" type="button" data-act="${action}" ${primary ? 'data-primary' : ''}>${label}${primary ? ' <span class="key">(espacio)</span>' : ''}</button>`;
  let html = '';
  if (st.phase === 'lobby') {
    html = b('start', 'Empezar el juego', { primary: true });
    if (!st.questions_available) html += `<span class="ctl__msg">Añade preguntas en la pestaña Preguntas.</span>`;
    else if (!st.settings.open) html += `<span class="ctl__msg">Cerrado a los invitados: solo entra quien tenga la clave. Ábrelo en Ajustes.</span>`;
  } else if (st.phase === 'question') {
    html = b('reveal', 'Revelar respuesta', { primary: true }) + b('add_time', '+10 segundos') + b('end_now', 'Terminar el tiempo') +
      `<label><input type="checkbox" data-auto ${autoReveal ? 'checked' : ''}> Revelar sola al acabar el tiempo o cuando respondan todos</label>`;
  } else if (st.phase === 'reveal') {
    html = (last ? b('final', 'Ver a los ganadores', { primary: true }) : b('next', 'Siguiente pregunta', { primary: true })) + b('leaderboard', 'Ver clasificación');
  } else if (st.phase === 'leaderboard') {
    html = last ? b('final', 'Ver a los ganadores', { primary: true }) : b('next', 'Siguiente pregunta', { primary: true });
  } else if (st.phase === 'final') {
    html = b('reset', 'Jugar otra vez con las mismas personas', { primary: true }) + b('reset-all', 'Reiniciar y borrar jugadores');
  }
  ctl.innerHTML = html;
  $$('[data-act]', ctl).forEach((btn) => btn.addEventListener('click', () => {
    const a = btn.dataset.act;
    if (a === 'reset') { if (confirm('¿Reiniciar la partida? Se borran las puntuaciones; los jugadores siguen dentro.')) act('reset', { keep_players: true }); return; }
    if (a === 'reset-all') { if (confirm('¿Reiniciar y borrar a todos los jugadores? Tendrán que volver a entrar con su nombre.')) act('reset', { keep_players: false }); return; }
    act(a, a === 'add_time' ? { seconds: 10 } : {});
  }));
  $('[data-auto]', ctl)?.addEventListener('change', (e) => {
    autoReveal = e.target.checked;
    mem.set(localStorage, AUTO_KEY, autoReveal ? 'on' : 'off');
    ctlKey = '';
  });
}

document.addEventListener('keydown', (e) => {
  if (tab !== 'game' || $('dialog[open]')) return;
  const t = e.target;
  if (t.closest?.('input, textarea, select, button, a, [contenteditable]')) return;
  if ([' ', 'Enter', 'ArrowRight'].includes(e.key)) {
    const p = $('[data-primary]');
    if (p && !p.disabled) { e.preventDefault(); p.click(); }
  } else if (e.key === 'f' || e.key === 'F') {
    toggleFullscreen();
  }
});

/* fullscreen with auto-hiding controls */
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.().catch(() => {});
}
$('[data-fs]').addEventListener('click', toggleFullscreen);
document.addEventListener('fullscreenchange', () => {
  document.body.classList.toggle('is-fs', Boolean(document.fullscreenElement));
  wake();
});
function wake() {
  const ctl = $('[data-ctl]');
  ctl.classList.remove('is-idle');
  clearTimeout(idleTimer);
  if (document.fullscreenElement) idleTimer = setTimeout(() => ctl.classList.add('is-idle'), 3000);
}
document.addEventListener('mousemove', wake);
document.addEventListener('keydown', wake);

/* ================================================================ questions */
const editable = () => !st || st.phase === 'lobby' || st.phase === 'final';

async function loadQuestions() {
  const box = $('[data-panel="questions"]');
  if (!questions) box.innerHTML = '<p>Cargando preguntas…</p>';
  const r = await rpc('quiz_admin_questions', { p_pin: pin });
  if (!r.ok) { box.innerHTML = `<p class="warn">${esc(errText(r))}</p>`; return; }
  questions = r.questions;
  renderQuestions();
}

function renderQuestions() {
  const box = $('[data-panel="questions"]');
  const can = editable();
  const pending = questions.filter((q) => q.needs_edit).length;
  const def = st?.settings.default_time ?? 20;
  box.innerHTML = `
    <h2>Preguntas</h2>
    <p class="panel__lede">${plural(questions.length, 'pregunta', 'preguntas')}. Se juegan en este orden.${pending ? ` Hay ${plural(pending, 'pregunta de ejemplo', 'preguntas de ejemplo')} por revisar: cambia sus respuestas y guárdalas.` : ''}</p>
    ${can ? '' : `<p class="warn">${ERR.game_running}</p>`}
    <div class="panel__bar">
      <button class="btn btn--small" type="button" data-q-add ${can ? '' : 'disabled'}>Añadir pregunta</button>
      <button class="btn btn--ghost btn--small" type="button" data-q-import ${can ? '' : 'disabled'}>Importar archivo…</button>
      <button class="btn btn--ghost btn--small" type="button" data-q-export>Descargar copia</button>
      <input type="file" accept="application/json,.json" data-q-file hidden>
    </div>
    <ol class="qlist">${questions.map((q, i) => `
      <li class="qitem" data-qid="${q.id}">
        <span class="qitem__n">${i + 1}</span>
        <div>
          <p class="qitem__text">${esc(q.text)}${q.needs_edit ? '<span class="badge">por revisar</span>' : ''}</p>
          <ul class="qitem__ans">${q.answers.map((a, j) => `<li class="${j === q.correct ? 'is-right' : ''}">${esc(a)}</li>`).join('')}</ul>
          <p class="qitem__ans" style="margin-top:.35rem">${q.time_limit || def} segundos${q.explanation ? ', con explicación' : ''}</p>
        </div>
        <div class="qitem__acts">
          <button class="ibtn" type="button" data-q-up aria-label="Subir la pregunta ${i + 1}" ${!can || i === 0 ? 'disabled' : ''}>↑</button>
          <button class="ibtn" type="button" data-q-down aria-label="Bajar la pregunta ${i + 1}" ${!can || i === questions.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="ibtn" type="button" data-q-edit ${can ? '' : 'disabled'}>Editar</button>
          <button class="ibtn ibtn--danger" type="button" data-q-del ${can ? '' : 'disabled'}>Borrar</button>
        </div>
      </li>`).join('')}</ol>`;
  $('[data-q-add]', box).addEventListener('click', () => openEditor(null));
  $('[data-q-export]', box).addEventListener('click', exportQuestions);
  $('[data-q-import]', box).addEventListener('click', () => $('[data-q-file]', box).click());
  $('[data-q-file]', box).addEventListener('change', importQuestions);
  $$('[data-qid]', box).forEach((li) => {
    const id = li.dataset.qid;
    const q = questions.find((x) => x.id === id);
    $('[data-q-edit]', li).addEventListener('click', () => openEditor(q));
    $('[data-q-del]', li).addEventListener('click', async () => {
      if (!confirm(`¿Borrar la pregunta «${q.text}»?`)) return;
      const r = await rpc('quiz_admin_delete_question', { p_pin: pin, p_id: id });
      if (!r.ok) return toast(errText(r));
      toast('Pregunta borrada');
      loadQuestions();
    });
    $('[data-q-up]', li).addEventListener('click', () => move(id, -1));
    $('[data-q-down]', li).addEventListener('click', () => move(id, 1));
  });
}

async function move(id, dir) {
  const ids = questions.map((q) => q.id);
  const i = ids.indexOf(id);
  const j = i + dir;
  if (j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  const r = await rpc('quiz_admin_reorder', { p_pin: pin, p_ids: ids });
  if (!r.ok) return toast(errText(r));
  await loadQuestions();
  $(`[data-qid="${id}"] [data-q-${dir < 0 ? 'up' : 'down'}]`)?.focus();
}

const dlg = $('[data-qdlg]');
const qform = $('[data-qform]');
let editingId = null;
$$('[data-shape]', qform).forEach((el) => { el.innerHTML = shape(Number(el.dataset.shape), 'opt__shape'); el.firstElementChild.style.width = '1rem'; el.firstElementChild.style.height = '1rem'; });

function openEditor(q) {
  editingId = q?.id || null;
  $('[data-qdlg-title]').textContent = q ? 'Editar pregunta' : 'Nueva pregunta';
  const def = st?.settings.default_time ?? 20;
  const sel = qform.time_limit;
  sel.innerHTML = [['', `El de siempre (${def} s)`], ...[10, 15, 20, 25, 30, 45, 60, 90].map((n) => [String(n), `${n} segundos`])]
    .map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  qform.text.value = q?.text || '';
  for (let i = 0; i < 4; i++) qform['a' + i].value = q?.answers[i] || '';
  $$('[name="correct"]', qform).forEach((r) => { r.checked = q ? Number(r.value) === q.correct : false; });
  qform.explanation.value = q?.explanation || '';
  sel.value = q?.time_limit ? String(q.time_limit) : '';
  if (q?.time_limit && !sel.value) { sel.insertAdjacentHTML('beforeend', `<option value="${q.time_limit}">${q.time_limit} segundos</option>`); sel.value = String(q.time_limit); }
  $('[data-qerr]').hidden = true;
  dlg.showModal();
  qform.text.focus();
}
$('[data-qcancel]').addEventListener('click', () => dlg.close());
qform.addEventListener('submit', async (e) => {
  e.preventDefault();
  const correct = $('[name="correct"]:checked', qform);
  const err = $('[data-qerr]');
  const q = {
    id: editingId,
    text: qform.text.value.trim(),
    answers: [0, 1, 2, 3].map((i) => qform['a' + i].value.trim()),
    correct: correct ? Number(correct.value) : null,
    explanation: qform.explanation.value.trim(),
    time_limit: qform.time_limit.value ? Number(qform.time_limit.value) : null,
  };
  const local = !q.text ? 'bad_text' : q.answers.some((a) => !a) ? 'bad_answers' : q.correct == null ? 'bad_correct' : null;
  if (local) { err.textContent = ERR[local]; err.hidden = false; return; }
  const btn = $('[data-qsave]');
  btn.disabled = true;
  const r = await rpc('quiz_admin_save_question', { p_pin: pin, p_question: q });
  btn.disabled = false;
  if (!r.ok) { err.textContent = errText(r); err.hidden = false; return; }
  dlg.close();
  toast('Pregunta guardada');
  await loadQuestions();
});

function exportQuestions() {
  const data = questions.map(({ text, answers, correct, explanation, time_limit }) => ({ text, answers, correct, explanation, time_limit }));
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'preguntas-boda.json';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const impDlg = $('[data-importdlg]');
async function importQuestions(e) {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let list;
  try { list = JSON.parse(await file.text()); } catch { return toast('El archivo no es un JSON válido.'); }
  if (!Array.isArray(list) || !list.length) return toast(ERR.bad_file);
  $('[data-import-summary]').textContent = `El archivo tiene ${plural(list.length, 'pregunta', 'preguntas')}. ¿Qué hago con las ${questions.length} que hay ahora?`;
  impDlg.showModal();
  const choice = await new Promise((res) => {
    const on = (ev) => { const v = ev.target.closest('[data-imp]')?.dataset.imp; if (v) { impDlg.removeEventListener('click', on); res(v); } };
    impDlg.addEventListener('click', on);
    impDlg.addEventListener('cancel', () => res('cancel'), { once: true });
  });
  impDlg.close();
  if (choice === 'cancel') return;
  const r = await rpc('quiz_admin_import', { p_pin: pin, p_questions: list, p_replace: choice === 'replace' });
  if (!r.ok) return toast(errText(r) + (r.at ? ` (pregunta ${r.at} del archivo)` : ''));
  toast(`${plural(r.imported, 'pregunta importada', 'preguntas importadas')}`);
  loadQuestions();
}

/* ================================================================ players */
function renderPlayers() {
  const box = $('[data-panel="players"]');
  if (!st) return;
  const showAnswered = st.phase === 'question' || st.phase === 'reveal';
  const focusId = document.activeElement?.closest?.('[data-pid]')?.dataset.pid;
  box.innerHTML = `
    <h2>Participantes</h2>
    <p class="panel__lede">${plural(st.players.length, 'persona', 'personas')} en la partida. Si alguien entra con un nombre inapropiado o repetido por error, puedes sacarlo.</p>
    ${st.players.length ? `<table class="ptable">
      <thead><tr><th scope="col">Nombre</th><th scope="col">Puntos</th><th scope="col">Estado</th>${showAnswered ? '<th scope="col">Esta pregunta</th>' : ''}<th scope="col"><span class="sr">Acciones</span></th></tr></thead>
      <tbody>${st.players.map((p) => `<tr data-pid="${p.id}">
        <td>${esc(p.name)}</td><td class="num">${fmt(p.score)}</td>
        <td><span class="dot ${p.online ? 'is-on' : ''}" aria-hidden="true"></span>${p.online ? 'Conectado' : 'Sin señal'}</td>
        ${showAnswered ? `<td>${p.answered ? 'Ha respondido' : '—'}</td>` : ''}
        <td><button class="ibtn ibtn--danger" type="button" data-kick>Sacar</button></td></tr>`).join('')}</tbody>
    </table>` : '<p>Todavía no ha entrado nadie. Cuando escaneen el código aparecerán aquí.</p>'}`;
  $$('[data-pid]', box).forEach((tr) => $('[data-kick]', tr).addEventListener('click', async () => {
    const p = st.players.find((x) => x.id === tr.dataset.pid);
    if (!p || !confirm(`¿Sacar a «${p.name}» de la partida? Perderá sus puntos.`)) return;
    const r = await rpc('quiz_admin_action', { p_pin: pin, p_action: 'kick', p_arg: { player_id: p.id } });
    toast(r.ok ? `${p.name} ya no está en la partida` : errText(r));
    poll();
  }));
  if (focusId) $(`[data-pid="${focusId}"] [data-kick]`, box)?.focus();
}

/* ================================================================ settings */
function renderSettings() {
  const box = $('[data-panel="settings"]');
  const s = st.settings;
  box.innerHTML = `
    <h2>Ajustes</h2>
    <p class="panel__lede">Se aplican al momento en todos los móviles.</p>
    <form class="form" data-settings novalidate>
      <div><label for="s-title">Título</label><input class="in" id="s-title" name="title" maxlength="120" value="${esc(s.title)}"></div>
      <div><label for="s-sub">Subtítulo</label><input class="in" id="s-sub" name="subtitle" maxlength="200" value="${esc(s.subtitle)}"></div>
      <div><label for="s-time">Tiempo por pregunta, en segundos <span class="hint">(si la pregunta no tiene uno propio)</span></label><input class="in" id="s-time" name="default_time" type="number" min="5" max="120" value="${s.default_time}"></div>
      <div><label for="s-max">Puntos por acierto</label><input class="in" id="s-max" name="max_points" type="number" min="10" max="10000" step="10" value="${s.max_points}"></div>
      <label class="check"><input type="checkbox" name="speed_bonus" ${s.speed_bonus ? 'checked' : ''}> Más puntos cuanto antes se responda <span class="hint">(acertar al final del tiempo da la mitad)</span></label>
      <label class="check"><input type="checkbox" name="late_joins" ${s.late_joins ? 'checked' : ''}> Dejar entrar con la partida empezada</label>
      <label class="check"><input type="checkbox" name="open" ${s.open ? 'checked' : ''}> Abierto a los invitados <span class="hint">(si no, quien abra el enlace ve «Todavía no está abierto»)</span></label>
      <p class="hint" style="margin:0">Para probarlo tú con el concurso cerrado: abre <a href="./?prueba" target="_blank" style="color:inherit">${esc(config.publicUrl.replace(/^https?:\/\//, ''))}?prueba</a> y entra con tu nombre y esta misma clave.</p>
      <div><button class="btn" type="submit">Guardar ajustes</button></div>
    </form>
    <h2 style="margin-top:2.5rem">Reiniciar</h2>
    <p class="panel__lede">Vuelve a la pantalla de espera con las puntuaciones a cero.</p>
    <div class="panel__bar">
      <button class="btn btn--ghost btn--small" type="button" data-reset="keep">Reiniciar con las mismas personas</button>
      <button class="btn btn--danger btn--small" type="button" data-reset="all">Reiniciar y borrar jugadores</button>
    </div>`;
  $('[data-settings]', box).addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const r = await rpc('quiz_admin_settings', { p_pin: pin, p_settings: {
      title: f.title.value, subtitle: f.subtitle.value, default_time: Number(f.default_time.value),
      max_points: Number(f.max_points.value), speed_bonus: f.speed_bonus.checked, late_joins: f.late_joins.checked, open: f.open.checked,
    } });
    toast(r.ok ? 'Ajustes guardados' : errText(r));
    await poll();
  });
  $$('[data-reset]', box).forEach((b) => b.addEventListener('click', async () => {
    const all = b.dataset.reset === 'all';
    if (!confirm(all ? '¿Reiniciar y borrar a todos los jugadores?' : '¿Reiniciar la partida con las mismas personas?')) return;
    const r = await rpc('quiz_admin_action', { p_pin: pin, p_action: 'reset', p_arg: { keep_players: !all } });
    toast(r.ok ? 'Partida reiniciada' : errText(r));
    await poll();
  }));
}

/* ================================================================ start */
(async () => {
  if (!configured) return showGate(ERR.not_configured);
  if (!pin) return showGate();
  const r = await rpc('quiz_admin_state', { p_pin: pin });
  if (r.ok) enter(r); else { mem.del(sessionStorage, PIN_KEY); showGate(['bad_pin', 'locked', 'no_pin'].includes(r.error) ? errText(r) : ''); }
})();
