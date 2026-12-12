// Server rules of the quiz, against real Postgres running supabase/quiz.sql.
//   node --test tests/quiz/sql.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDb, rpc } from './db.mjs';

const PIN = 'clave-secreta';
const admin = (db, action, arg = {}) => rpc(db, 'quiz_admin_action', { p_pin: PIN, p_action: action, p_arg: arg });
const join = (db, name) => rpc(db, 'quiz_join', { p_name: name });
const state = (db, p) => rpc(db, 'quiz_state', { p_player: p.player, p_token: p.token });
const answer = (db, p, q, c) => rpc(db, 'quiz_answer', { p_player: p.player, p_token: p.token, p_q: q, p_choice: c });
// Pretend the current question started `ago` seconds ago and lasts `limit` seconds.
const setClock = (db, ago, limit = 20) => db.query(
  `update quiz_game set started_at = now() - make_interval(secs => $1), ends_at = now() - make_interval(secs => $1) + make_interval(secs => $2)`,
  [ago, limit]);
const correctOf = async (db, i) => (await db.query('select correct from quiz__question_at($1)', [i])).rows[0].correct;

test('the browser cannot read or write the tables, nor call internal functions', async () => {
  const db = await createDb();
  for (const sql of ['select * from quiz_questions', 'select * from quiz_players', "insert into quiz_answers values (gen_random_uuid(),0,null,0,true,1000,0)",
    "select quiz_set_pin('hackeado123')", "select quiz__hash('a','b')", 'update quiz_settings set pin_hash = null']) {
    await assert.rejects(db.transaction(async (tx) => { await tx.exec('set local role anon'); await tx.query(sql); }), /permission denied/, sql);
  }
});

test('joining: names are trimmed, required, limited and unique (ignoring case and spaces)', async () => {
  const db = await createDb();
  const a = await join(db, '  Lucía   Fernández ');
  assert.equal(a.ok, true);
  assert.equal(a.name, 'Lucía Fernández');
  assert.equal((await join(db, 'lucía fernández')).error, 'name_taken');
  assert.equal((await join(db, '   ')).error, 'name_required');
  assert.equal((await join(db, 'x'.repeat(25))).error, 'name_too_long');
  assert.equal((await rpc(db, 'quiz_state', { p_player: a.player, p_token: 'nope' })).error, 'unknown_player');
  assert.equal((await rpc(db, 'quiz_info')).players, 1);
});

test('the correct answer stays on the server until the host reveals it', async () => {
  const db = await createDb();
  const p = await join(db, 'Ana');
  await admin(db, 'start');
  const s = await state(db, p);
  assert.equal(s.phase, 'question');
  assert.equal(s.question.answers.length, 4);
  assert.equal(s.question.correct, undefined);
  assert.equal(s.question.explanation, undefined);
  assert.equal(s.counts, undefined);
  const ok = await answer(db, p, 0, 0);
  assert.equal(ok.ok, true);
  const after = await state(db, p);
  assert.equal(after.me.answered, true);
  assert.equal(after.me.choice, 0);
  assert.equal(after.me.points, undefined, 'points would reveal whether it was right');
  assert.equal(after.me.score, 0, 'the score must not move until the reveal');
  assert.equal(after.me.rank, undefined, 'nor the rank');
  await admin(db, 'reveal');
  const r = await state(db, p);
  assert.equal(r.question.correct, 0);
  assert.match(r.question.explanation, /2027/);
  assert.equal(r.me.correct, true);
  assert.ok(r.me.points > 0);
  assert.equal(r.me.score, r.me.points);
  assert.equal(r.me.rank, 1);
  assert.deepEqual(r.counts, [1, 0, 0, 0]);
});

test('scoring: right answers score more the faster they are; wrong ones score 0', async () => {
  const db = await createDb();
  await db.query("update quiz_questions set correct = 1, time_limit = 20");
  const fast = await join(db, 'Rápida');
  const slow = await join(db, 'Lenta');
  const wrong = await join(db, 'Fallo');
  await admin(db, 'start');
  await setClock(db, 0);
  await answer(db, fast, 0, 1);
  await setClock(db, 10);
  await answer(db, slow, 0, 1);
  await answer(db, wrong, 0, 3);
  const pts = (await db.query("select p.name, a.points from quiz_answers a join quiz_players p on p.id = a.player_id")).rows;
  const by = Object.fromEntries(pts.map((r) => [r.name, r.points]));
  assert.ok(by['Rápida'] >= 995 && by['Rápida'] <= 1000, JSON.stringify(by));
  assert.ok(by['Lenta'] >= 745 && by['Lenta'] <= 750, JSON.stringify(by));
  assert.equal(by['Fallo'], 0);
  // speed bonus off: every right answer is worth the maximum
  await rpc(db, 'quiz_admin_settings', { p_pin: PIN, p_settings: { speed_bonus: false, max_points: 500 } });
  await admin(db, 'reveal');
  await admin(db, 'next');
  await setClock(db, 15);
  await answer(db, slow, 1, 1);
  assert.equal((await db.query("select points from quiz_answers where q_index = 1")).rows[0].points, 500);
});

test('one answer per person and question; it cannot be changed', async () => {
  const db = await createDb();
  const p = await join(db, 'Pepe');
  await admin(db, 'start');
  const c = await correctOf(db, 0);
  assert.equal((await answer(db, p, 0, (c + 1) % 4)).ok, true);
  assert.equal((await answer(db, p, 0, c)).error, 'already_answered');
  assert.equal((await db.query('select count(*)::int n from quiz_answers')).rows[0].n, 1);
  assert.equal((await db.query('select score from quiz_players')).rows[0].score, 0);
});

test('answers are only accepted while the question is open (with 1.5 s of grace for the network)', async () => {
  const db = await createDb();
  const a = await join(db, 'A');
  const b = await join(db, 'B');
  const c = await join(db, 'C');
  assert.equal((await answer(db, a, 0, 0)).error, 'not_open', 'lobby');
  await admin(db, 'start');
  assert.equal((await answer(db, a, 1, 0)).error, 'not_open', 'wrong question');
  assert.equal((await answer(db, a, 0, 7)).error, 'bad_choice');
  await setClock(db, 21, 20); // ended 1 s ago
  assert.equal((await answer(db, b, 0, 0)).ok, true);
  await setClock(db, 23, 20); // ended 3 s ago
  assert.equal((await answer(db, c, 0, 0)).error, 'too_late');
  await admin(db, 'reveal');
  assert.equal((await answer(db, a, 0, 0)).error, 'not_open', 'after reveal');
});

test('host controls: the whole game flow, extra time and ending a question early', async () => {
  const db = await createDb();
  await db.query('delete from quiz_questions where position > 2');
  const p = await join(db, 'Jugadora');
  assert.equal((await admin(db, 'reveal')).error, 'wrong_phase');
  assert.equal((await admin(db, 'start')).ok, true);
  let s = await state(db, p);
  assert.equal(s.q_index, 0);
  assert.equal(s.q_total, 3);
  const before = new Date(s.ends_at);
  await admin(db, 'add_time', { seconds: 10 });
  s = await state(db, p);
  assert.ok(new Date(s.ends_at) - before >= 9000);
  await admin(db, 'end_now');
  s = await state(db, p);
  assert.ok(new Date(s.ends_at) <= new Date(s.now));
  assert.equal((await admin(db, 'start')).error, 'reset_first');
  await admin(db, 'reveal');
  await admin(db, 'leaderboard');
  s = await state(db, p);
  assert.equal(s.phase, 'leaderboard');
  assert.equal(s.top[0].name, 'Jugadora');
  await admin(db, 'next');
  assert.equal((await state(db, p)).q_index, 1);
  await admin(db, 'reveal');
  await admin(db, 'next');
  await admin(db, 'reveal');
  assert.equal((await admin(db, 'next')).phase, 'final', 'next after the last question ends the game');
  s = await state(db, p);
  assert.equal(s.phase, 'final');
  assert.ok(Array.isArray(s.top));
  assert.equal((await admin(db, 'nonsense')).error, 'unknown_action');
});

test('questions cannot be edited while a game is running', async () => {
  const db = await createDb();
  await admin(db, 'start');
  const q = { text: 'Nueva', answers: ['a', 'b', 'c', 'd'], correct: 0 };
  assert.equal((await rpc(db, 'quiz_admin_save_question', { p_pin: PIN, p_question: q })).error, 'game_running');
  await admin(db, 'final');
  assert.equal((await rpc(db, 'quiz_admin_save_question', { p_pin: PIN, p_question: q })).ok, true);
});

test('late joiners can play from the current question; this can be turned off', async () => {
  const db = await createDb();
  await join(db, 'Puntual');
  await admin(db, 'start');
  const late = await join(db, 'Tardón');
  assert.equal(late.ok, true);
  assert.equal((await answer(db, late, 0, 0)).ok, true);
  await rpc(db, 'quiz_admin_settings', { p_pin: PIN, p_settings: { late_joins: false } });
  assert.equal((await join(db, 'Muy tarde')).error, 'closed');
});

test('leaderboard: ties share a position; my rank is reported to me', async () => {
  const db = await createDb();
  const ps = [];
  for (const n of ['Uno', 'Dos', 'Tres', 'Cuatro']) ps.push(await join(db, n));
  await db.query("update quiz_players set score = case name when 'Uno' then 900 when 'Dos' then 900 when 'Tres' then 500 else 0 end");
  await admin(db, 'start');
  await admin(db, 'reveal');
  await admin(db, 'leaderboard');
  const s = await state(db, ps[2]);
  assert.deepEqual(s.top.map((t) => [t.name, t.rank]), [['Dos', 1], ['Uno', 1], ['Tres', 3], ['Cuatro', 4]]);
  assert.equal(s.me.rank, 3);
});

test('restart (keeping or removing players) and removing one participant', async () => {
  const db = await createDb();
  const a = await join(db, 'A');
  const b = await join(db, 'B');
  await admin(db, 'start');
  await answer(db, a, 0, await correctOf(db, 0));
  await admin(db, 'reset', { keep_players: true });
  let s = await state(db, a);
  assert.equal(s.phase, 'lobby');
  assert.equal(s.me.score, 0);
  assert.equal((await db.query('select count(*)::int n from quiz_answers')).rows[0].n, 0);
  await admin(db, 'kick', { player_id: b.player });
  assert.equal((await state(db, b)).error, 'unknown_player');
  assert.equal((await join(db, 'B')).ok, true, 'the name is free again');
  await admin(db, 'reset', { keep_players: false });
  assert.equal((await state(db, a)).error, 'unknown_player');
  assert.equal((await rpc(db, 'quiz_info')).players, 0);
});

test('host key: wrong keys are refused and 8 failures in a row lock it for 10 minutes', async () => {
  const db = await createDb({ pin: null });
  assert.equal((await rpc(db, 'quiz_admin_state', { p_pin: 'x' })).error, 'no_pin');
  await db.query("select quiz_set_pin('clave-secreta')");
  assert.equal((await rpc(db, 'quiz_admin_state', { p_pin: PIN })).ok, true);
  for (let i = 0; i < 7; i++) assert.equal((await rpc(db, 'quiz_admin_state', { p_pin: 'mala' + i })).error, 'bad_pin');
  assert.equal((await rpc(db, 'quiz_admin_state', { p_pin: PIN })).ok, true, 'a right key resets the count');
  for (let i = 0; i < 8; i++) await rpc(db, 'quiz_admin_state', { p_pin: 'mala' + i });
  assert.equal((await rpc(db, 'quiz_admin_state', { p_pin: PIN })).error, 'locked');
  assert.equal((await admin(db, 'start')).error, 'locked');
  const row = (await db.query('select pin_hash, pin_salt from quiz_settings')).rows[0];
  assert.notEqual(row.pin_hash, PIN);
  assert.equal(row.pin_hash.length, 64);
  await assert.rejects(db.query("select quiz_set_pin('corta')"), /6 caracteres/);
});

test('question editor: create, validate, update, delete, reorder and import', async () => {
  const db = await createDb();
  const save = (q) => rpc(db, 'quiz_admin_save_question', { p_pin: PIN, p_question: q });
  const list = async () => (await rpc(db, 'quiz_admin_questions', { p_pin: PIN })).questions;
  const start = await list();
  assert.equal(start.length, 18);
  assert.ok(start.filter((q) => q.needs_edit).length >= 8);
  assert.equal((await save({ text: '', answers: ['a', 'b', 'c', 'd'], correct: 0 })).error, 'bad_text');
  assert.equal((await save({ text: 'x', answers: ['a', 'b', 'c'], correct: 0 })).error, 'bad_answers');
  assert.equal((await save({ text: 'x', answers: ['a', '', 'c', 'd'], correct: 0 })).error, 'bad_answers');
  assert.equal((await save({ text: 'x', answers: ['a', 'b', 'c', 'd'], correct: 4 })).error, 'bad_correct');
  assert.equal((await save({ text: 'x', answers: ['a', 'b', 'c', 'd'], correct: 1, time_limit: 2 })).error, 'bad_time');
  const made = await save({ text: '¿Cómo se llama el gato? 🐈', answers: ['Ñu', 'Pelusa', 'Garbanzo', 'Michi'], correct: 2, explanation: 'Así es', time_limit: 25 });
  assert.equal(made.ok, true);
  let qs = await list();
  assert.equal(qs.at(-1).text, '¿Cómo se llama el gato? 🐈');
  assert.deepEqual(qs.at(-1).answers, ['Ñu', 'Pelusa', 'Garbanzo', 'Michi']);
  const ex = qs.find((q) => q.needs_edit);
  await save({ ...ex, answers: ['1', '2', '3', '4'], correct: 3 });
  qs = await list();
  const edited = qs.find((q) => q.id === ex.id);
  assert.equal(edited.needs_edit, false);
  assert.equal(edited.correct, 3);
  await rpc(db, 'quiz_admin_reorder', { p_pin: PIN, p_ids: [made.id, ...qs.filter((q) => q.id !== made.id).map((q) => q.id)] });
  assert.equal((await list())[0].id, made.id);
  assert.equal((await db.query('select id from quiz__question_at(0)')).rows[0].id, made.id, 'the game follows the new order');
  await rpc(db, 'quiz_admin_delete_question', { p_pin: PIN, p_id: made.id });
  assert.equal((await list()).length, 18);
  const bad = await rpc(db, 'quiz_admin_import', { p_pin: PIN, p_questions: [{ text: 'ok', answers: ['a', 'b', 'c', 'd'], correct: 0 }, { text: 'mal', answers: [], correct: 0 }], p_replace: true });
  assert.equal(bad.error, 'bad_answers');
  assert.equal(bad.at, 2);
  assert.equal((await list()).length, 18, 'a bad file changes nothing');
  const good = await rpc(db, 'quiz_admin_import', { p_pin: PIN, p_questions: [{ text: 'Una', answers: ['a', 'b', 'c', 'd'], correct: 0 }, { text: 'Dos', answers: ['a', 'b', 'c', 'd'], correct: 1 }], p_replace: true });
  assert.equal(good.imported, 2);
  assert.deepEqual((await list()).map((q) => q.text), ['Una', 'Dos']);
});

test('admin state shows who has answered, the live count and the correct answer', async () => {
  const db = await createDb();
  const a = await join(db, 'A');
  await join(db, 'B');
  await admin(db, 'start');
  await answer(db, a, 0, 2);
  const s = await rpc(db, 'quiz_admin_state', { p_pin: PIN });
  assert.equal(s.answered, 1);
  assert.deepEqual(s.counts, [0, 0, 1, 0]);
  assert.equal(typeof s.question.correct, 'number');
  assert.deepEqual(s.players.map((p) => [p.name, p.answered]).sort(), [['A', true], ['B', false]]);
  assert.equal(s.settings.speed_bonus, true);
});

test('40 people answering at the same moment: every answer counted once', async () => {
  const db = await createDb();
  const ps = await Promise.all(Array.from({ length: 40 }, (_, i) => join(db, 'Invitado ' + (i + 1))));
  assert.ok(ps.every((p) => p.ok));
  await admin(db, 'start');
  const c = await correctOf(db, 0);
  const res = await Promise.all(ps.flatMap((p, i) => [answer(db, p, 0, i % 4), answer(db, p, 0, c)]));
  assert.equal(res.filter((r) => r.ok).length, 40);
  assert.equal(res.filter((r) => r.error === 'already_answered').length, 40);
  const n = (await db.query('select count(*)::int n, count(distinct player_id)::int d from quiz_answers')).rows[0];
  assert.deepEqual(n, { n: 40, d: 40 });
  const s = await rpc(db, 'quiz_admin_state', { p_pin: PIN });
  assert.equal(s.answered, 40);
  assert.equal(s.counts.reduce((x, y) => x + y, 0), 40);
});

test('closed quiz: guests cannot join; the presenter can, with the key, to try it out', async () => {
  const db = await createDb({ open: false });
  assert.equal((await rpc(db, 'quiz_info')).open, false);
  assert.equal((await join(db, 'Curioso')).error, 'not_open');
  assert.equal((await rpc(db, 'quiz_join', { p_name: 'Curioso', p_preview: 'mala' })).error, 'bad_pin');
  const me = await rpc(db, 'quiz_join', { p_name: 'Isma', p_preview: PIN });
  assert.equal(me.ok, true);
  assert.equal((await state(db, me)).ok, true);
  await rpc(db, 'quiz_admin_settings', { p_pin: PIN, p_settings: { open: true } });
  assert.equal((await rpc(db, 'quiz_admin_state', { p_pin: PIN })).settings.open, true);
  assert.equal((await join(db, 'Invitada')).ok, true);
});
