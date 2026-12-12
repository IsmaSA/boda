-- =============================================================================
--  ¿CUÁNTO SABÉIS DE LOS NOVIOS?  ·  Backend del concurso (Supabase / Postgres)
-- =============================================================================
--  Cómo usarlo (una sola vez):
--    1. Supabase → tu proyecto → SQL Editor → New query.
--    2. Pega TODO este archivo y pulsa Run.
--    3. Al final del archivo, cambia la clave del presentador y ejecuta esa línea
--       (está explicado allí). Sin clave, nadie puede manejar el juego.
--
--  Se puede volver a ejecutar entero sin perder nada: no borra preguntas,
--  jugadores ni partidas que ya existan.
--
--  Seguridad (resumen):
--    · Las tablas no se pueden leer ni escribir desde la web (RLS sin políticas).
--      Todo pasa por funciones del servidor que comprueban cada acción.
--    · La respuesta correcta nunca sale del servidor antes de revelarla.
--    · La hora la pone el servidor: el tiempo de cada respuesta y los puntos
--      se calculan aquí, no en el móvil.
--    · Una sola respuesta por persona y pregunta (clave primaria).
--    · Las acciones del presentador exigen una clave (guardada con hash y sal).
--      Tras 8 intentos fallidos seguidos se bloquea 10 minutos.
-- =============================================================================

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- Tablas
-- ---------------------------------------------------------------------------
create table if not exists public.quiz_settings (
  id            int primary key default 1 check (id = 1),
  title         text not null default '¿CUÁNTO SABÉIS DE LOS NOVIOS?',
  subtitle      text not null default '¡Demostrad cuánto conocéis a Ismael y Sara!',
  speed_bonus   boolean not null default true,   -- más puntos cuanto más rápido
  max_points    int not null default 1000 check (max_points between 10 and 10000),
  default_time  int not null default 20 check (default_time between 5 and 120),
  late_joins    boolean not null default true,   -- se puede entrar con la partida empezada
  pin_hash      text,
  pin_salt      text,
  pin_fails     int not null default 0,
  pin_locked_until timestamptz
);
insert into public.quiz_settings (id) values (1) on conflict do nothing;
-- Abierto a los invitados. Mientras esté cerrado, solo puede entrar quien
-- tenga la clave del presentador (para probar).
alter table public.quiz_settings add column if not exists is_open boolean not null default false;

create table if not exists public.quiz_game (
  id          int primary key default 1 check (id = 1),
  phase       text not null default 'lobby'
              check (phase in ('lobby', 'question', 'reveal', 'leaderboard', 'final')),
  q_index     int not null default -1,
  q_total     int not null default 0,            -- preguntas al empezar la partida
  started_at  timestamptz,
  ends_at     timestamptz,
  version     bigint not null default 0,
  updated_at  timestamptz not null default now()
);
insert into public.quiz_game (id) values (1) on conflict do nothing;

create table if not exists public.quiz_questions (
  id          uuid primary key default gen_random_uuid(),
  position    int not null default 0,
  text        text not null check (char_length(text) between 1 and 300),
  answers     text[] not null check (array_length(answers, 1) = 4),
  correct     smallint not null check (correct between 0 and 3),
  explanation text check (explanation is null or char_length(explanation) <= 500),
  time_limit  int check (time_limit is null or time_limit between 5 and 120),
  needs_edit  boolean not null default false,    -- pregunta de ejemplo sin revisar
  updated_at  timestamptz not null default now()
);
create index if not exists quiz_questions_position on public.quiz_questions (position, id);

create table if not exists public.quiz_players (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  name_key    text not null unique,
  token_hash  text not null,
  score       int not null default 0,
  joined_at   timestamptz not null default now(),
  joined_q    int not null default -1,
  last_seen   timestamptz not null default now()
);

create table if not exists public.quiz_answers (
  player_id   uuid not null references public.quiz_players (id) on delete cascade,
  q_index     int not null,
  question_id uuid,
  choice      smallint not null check (choice between 0 and 3),
  correct     boolean not null,
  points      int not null,
  elapsed_ms  int not null,
  answered_at timestamptz not null default now(),
  primary key (player_id, q_index)
);
create index if not exists quiz_answers_q on public.quiz_answers (q_index);

-- Nadie entra directamente a las tablas desde la web.
alter table public.quiz_settings  enable row level security;
alter table public.quiz_game      enable row level security;
alter table public.quiz_questions enable row level security;
alter table public.quiz_players   enable row level security;
alter table public.quiz_answers   enable row level security;
revoke all on public.quiz_settings, public.quiz_game, public.quiz_questions,
              public.quiz_players, public.quiz_answers from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Utilidades internas (no se pueden llamar desde la web)
-- ---------------------------------------------------------------------------
create or replace function public.quiz__hash(p_text text, p_salt text)
returns text language sql immutable set search_path = public, extensions, pg_temp as $$
  select encode(extensions.digest(coalesce(p_salt, '') || ':' || coalesce(p_text, ''), 'sha256'), 'hex')
$$;

create or replace function public.quiz__name_key(p_name text)
returns text language sql immutable set search_path = public, pg_temp as $$
  select lower(regexp_replace(btrim(p_name), '\s+', ' ', 'g'))
$$;

-- La pregunta número p_index (0, 1, 2…) según el orden.
create or replace function public.quiz__question_at(p_index int)
returns public.quiz_questions language sql stable set search_path = public, pg_temp as $$
  select q.* from public.quiz_questions q order by q.position, q.id offset greatest(p_index, 0) limit 1
$$;

create or replace function public.quiz__player(p_player uuid, p_token text)
returns public.quiz_players language sql stable set search_path = public, pg_temp as $$
  select p.* from public.quiz_players p
   where p.id = p_player and p.token_hash = public.quiz__hash(p_token, p.id::text)
$$;

-- Comprueba la clave del presentador y lleva la cuenta de intentos fallidos.
-- Devuelve null si es correcta, o el código de error.
create or replace function public.quiz__pin_error(p_pin text)
returns text language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare s public.quiz_settings;
begin
  select * into s from public.quiz_settings where id = 1 for update;
  if s.pin_hash is null then return 'no_pin'; end if;
  if s.pin_locked_until is not null and s.pin_locked_until > now() then return 'locked'; end if;
  if public.quiz__hash(p_pin, s.pin_salt) = s.pin_hash then
    if s.pin_fails <> 0 then
      update public.quiz_settings set pin_fails = 0, pin_locked_until = null where id = 1;
    end if;
    return null;
  end if;
  update public.quiz_settings
     set pin_fails = case when s.pin_fails + 1 >= 8 then 0 else s.pin_fails + 1 end,
         pin_locked_until = case when s.pin_fails + 1 >= 8 then now() + interval '10 minutes' else null end
   where id = 1;
  return 'bad_pin';
end $$;

create or replace function public.quiz__bump()
returns void language sql set search_path = public, pg_temp as $$
  update public.quiz_game set version = version + 1, updated_at = now() where id = 1
$$;

create or replace function public.quiz__question_json(q public.quiz_questions, p_with_answer boolean)
returns jsonb language sql stable set search_path = public, pg_temp as $$
  select case when q.id is null then null else
    jsonb_build_object('id', q.id, 'text', q.text, 'answers', to_jsonb(q.answers),
                       'time_limit', coalesce(q.time_limit, (select default_time from public.quiz_settings where id = 1)))
    || case when p_with_answer then jsonb_build_object('correct', q.correct, 'explanation', q.explanation) else '{}'::jsonb end
  end
$$;

create or replace function public.quiz__counts(p_q int)
returns jsonb language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_array(
    count(*) filter (where choice = 0), count(*) filter (where choice = 1),
    count(*) filter (where choice = 2), count(*) filter (where choice = 3))
  from public.quiz_answers where q_index = p_q
$$;

create or replace function public.quiz__top(p_limit int)
returns jsonb language sql stable set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'score', score, 'rank', rnk) order by rnk, name), '[]'::jsonb)
  from (select name, score, rank() over (order by score desc) as rnk
          from public.quiz_players order by score desc, joined_at limit p_limit) t
$$;

-- ---------------------------------------------------------------------------
-- Funciones públicas para los invitados
-- ---------------------------------------------------------------------------

-- Datos de la pantalla de bienvenida.
create or replace function public.quiz_info()
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'ok', true,
    'title', s.title, 'subtitle', s.subtitle,
    'phase', g.phase, 'late_joins', s.late_joins, 'open', s.is_open,
    'players', (select count(*) from public.quiz_players),
    'has_pin', s.pin_hash is not null)
  from public.quiz_settings s, public.quiz_game g where s.id = 1 and g.id = 1
$$;

-- Apuntarse con un nombre. Devuelve el identificador y una clave secreta que
-- el móvil guarda para poder volver si se recarga la página.
-- Con el concurso cerrado, solo se entra dando la clave del presentador (p_preview).
drop function if exists public.quiz_join(text);
create or replace function public.quiz_join(p_name text, p_preview text default null)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_pin_err text;
  v_name text := regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g');
  v_key  text := public.quiz__name_key(coalesce(p_name, ''));
  v_id   uuid := gen_random_uuid();
  v_tok  text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  g public.quiz_game; s public.quiz_settings;
begin
  if char_length(v_name) < 1 then return jsonb_build_object('ok', false, 'error', 'name_required'); end if;
  if char_length(v_name) > 24 then return jsonb_build_object('ok', false, 'error', 'name_too_long'); end if;
  select * into g from public.quiz_game where id = 1;
  select * into s from public.quiz_settings where id = 1;
  if not s.is_open then
    if p_preview is null or p_preview = '' then return jsonb_build_object('ok', false, 'error', 'not_open'); end if;
    v_pin_err := public.quiz__pin_error(p_preview);
    if v_pin_err is not null then return jsonb_build_object('ok', false, 'error', v_pin_err); end if;
  end if;
  if g.phase <> 'lobby' and not s.late_joins then return jsonb_build_object('ok', false, 'error', 'closed'); end if;
  if (select count(*) from public.quiz_players) >= 400 then return jsonb_build_object('ok', false, 'error', 'full'); end if;
  if exists (select 1 from public.quiz_players where name_key = v_key) then
    return jsonb_build_object('ok', false, 'error', 'name_taken');
  end if;
  insert into public.quiz_players (id, name, name_key, token_hash, joined_q)
  values (v_id, v_name, v_key, public.quiz__hash(v_tok, v_id::text), g.q_index);
  return jsonb_build_object('ok', true, 'player', v_id, 'token', v_tok, 'name', v_name);
exception when unique_violation then
  return jsonb_build_object('ok', false, 'error', 'name_taken');
end $$;

-- Estado del juego para un invitado. El móvil lo pide cada segundo o dos.
create or replace function public.quiz_state(p_player uuid, p_token text)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  p public.quiz_players; g public.quiz_game; q public.quiz_questions; a public.quiz_answers;
  v_with_answer boolean; v_out jsonb; v_rank int; v_players int;
begin
  p := public.quiz__player(p_player, p_token);
  if p.id is null then return jsonb_build_object('ok', false, 'error', 'unknown_player'); end if;
  if p.last_seen < now() - interval '20 seconds' then
    update public.quiz_players set last_seen = now() where id = p.id;
  end if;
  select * into g from public.quiz_game where id = 1;
  select count(*) into v_players from public.quiz_players;
  if g.q_index >= 0 then
    select * into a from public.quiz_answers where player_id = p.id and q_index = g.q_index;
  end if;

  if g.phase = 'question' then
    -- While the question is open, neither the score nor the rank may give away
    -- whether the answer just sent was right.
    v_out := jsonb_build_object('name', p.name, 'score', p.score - coalesce(a.points, 0));
  else
    select count(*) + 1 into v_rank from public.quiz_players where score > p.score;
    v_out := jsonb_build_object('name', p.name, 'score', p.score, 'rank', v_rank);
  end if;
  v_out := jsonb_build_object(
    'ok', true, 'now', now(), 'phase', g.phase, 'version', g.version,
    'q_index', g.q_index, 'q_total', g.q_total, 'started_at', g.started_at, 'ends_at', g.ends_at,
    'players', v_players, 'me', v_out);

  if g.phase in ('question', 'reveal', 'leaderboard') and g.q_index >= 0 then
    q := public.quiz__question_at(g.q_index);
    v_with_answer := g.phase in ('reveal', 'leaderboard');
    v_out := v_out || jsonb_build_object('question', public.quiz__question_json(q, v_with_answer));
    v_out := jsonb_set(v_out, '{me,answered}', to_jsonb(a.player_id is not null));
    if a.player_id is not null then
      v_out := jsonb_set(v_out, '{me,choice}', to_jsonb(a.choice));
      if v_with_answer then
        v_out := jsonb_set(v_out, '{me,correct}', to_jsonb(a.correct));
        v_out := jsonb_set(v_out, '{me,points}', to_jsonb(a.points));
      end if;
    end if;
    if v_with_answer then
      v_out := v_out || jsonb_build_object('counts', public.quiz__counts(g.q_index));
    end if;
  end if;
  if g.phase = 'leaderboard' then v_out := v_out || jsonb_build_object('top', public.quiz__top(5)); end if;
  if g.phase = 'final' then v_out := v_out || jsonb_build_object('top', public.quiz__top(10)); end if;
  return v_out;
end $$;

-- Enviar una respuesta. Solo una por pregunta; no se puede cambiar.
create or replace function public.quiz_answer(p_player uuid, p_token text, p_q int, p_choice int)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  p public.quiz_players; g public.quiz_game; q public.quiz_questions; s public.quiz_settings;
  v_limit int; v_elapsed_ms int; v_correct boolean; v_points int;
begin
  p := public.quiz__player(p_player, p_token);
  if p.id is null then return jsonb_build_object('ok', false, 'error', 'unknown_player'); end if;
  if p_choice is null or p_choice not between 0 and 3 then return jsonb_build_object('ok', false, 'error', 'bad_choice'); end if;
  select * into g from public.quiz_game where id = 1 for share;
  if g.phase <> 'question' or g.q_index <> p_q then return jsonb_build_object('ok', false, 'error', 'not_open'); end if;
  if now() > g.ends_at + interval '1.5 seconds' then return jsonb_build_object('ok', false, 'error', 'too_late'); end if;
  if exists (select 1 from public.quiz_answers where player_id = p.id and q_index = p_q) then
    return jsonb_build_object('ok', false, 'error', 'already_answered');
  end if;
  select * into s from public.quiz_settings where id = 1;
  q := public.quiz__question_at(p_q);
  v_limit := greatest(1, extract(epoch from (g.ends_at - g.started_at))::int);
  v_elapsed_ms := least(v_limit * 1000, greatest(0, (extract(epoch from (now() - g.started_at)) * 1000)::int));
  v_correct := (p_choice = q.correct);
  v_points := case
    when not v_correct then 0
    when s.speed_bonus then round(s.max_points * (1 - (v_elapsed_ms::numeric / (v_limit * 1000)) / 2))::int
    else s.max_points end;
  insert into public.quiz_answers (player_id, q_index, question_id, choice, correct, points, elapsed_ms)
  values (p.id, p_q, q.id, p_choice, v_correct, v_points, v_elapsed_ms);
  update public.quiz_players set score = score + v_points, last_seen = now() where id = p.id;
  return jsonb_build_object('ok', true, 'choice', p_choice);
exception when unique_violation then
  return jsonb_build_object('ok', false, 'error', 'already_answered');
end $$;

-- ---------------------------------------------------------------------------
-- Funciones del presentador (todas piden la clave)
-- ---------------------------------------------------------------------------

-- Estado completo para la pantalla grande y el panel.
create or replace function public.quiz_admin_state(p_pin text)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_err text := public.quiz__pin_error(p_pin);
  g public.quiz_game; s public.quiz_settings; q public.quiz_questions; v_out jsonb;
begin
  if v_err is not null then return jsonb_build_object('ok', false, 'error', v_err); end if;
  select * into g from public.quiz_game where id = 1;
  select * into s from public.quiz_settings where id = 1;
  v_out := jsonb_build_object(
    'ok', true, 'now', now(), 'phase', g.phase, 'version', g.version,
    'q_index', g.q_index, 'q_total', g.q_total, 'started_at', g.started_at, 'ends_at', g.ends_at,
    'questions_available', (select count(*) from public.quiz_questions),
    'settings', jsonb_build_object('title', s.title, 'subtitle', s.subtitle, 'speed_bonus', s.speed_bonus,
                                   'max_points', s.max_points, 'default_time', s.default_time, 'late_joins', s.late_joins,
                                   'open', s.is_open),
    'players', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'name', p.name, 'score', p.score,
               'answered', exists (select 1 from public.quiz_answers a where a.player_id = p.id and a.q_index = g.q_index),
               'online', p.last_seen > now() - interval '45 seconds')
             order by p.score desc, p.joined_at)
      from public.quiz_players p), '[]'::jsonb));
  if g.q_index >= 0 and g.phase <> 'lobby' and g.phase <> 'final' then
    q := public.quiz__question_at(g.q_index);
    v_out := v_out || jsonb_build_object(
      'question', public.quiz__question_json(q, true),
      'answered', (select count(*) from public.quiz_answers where q_index = g.q_index),
      'counts', public.quiz__counts(g.q_index));
  end if;
  if g.phase in ('leaderboard', 'final') then v_out := v_out || jsonb_build_object('top', public.quiz__top(10)); end if;
  return v_out;
end $$;

-- Mover el juego: start, reveal, leaderboard, next, final, add_time, end_now,
-- reset, kick.
create or replace function public.quiz_admin_action(p_pin text, p_action text, p_arg jsonb default '{}'::jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_err text := public.quiz__pin_error(p_pin);
  g public.quiz_game; q public.quiz_questions; s public.quiz_settings;
  v_total int; v_next int; v_limit int;
begin
  if v_err is not null then return jsonb_build_object('ok', false, 'error', v_err); end if;
  select * into g from public.quiz_game where id = 1 for update;
  select * into s from public.quiz_settings where id = 1;
  p_arg := coalesce(p_arg, '{}'::jsonb);

  if p_action in ('start', 'next') then
    if p_action = 'start' then
      if g.phase not in ('lobby') then return jsonb_build_object('ok', false, 'error', 'reset_first'); end if;
      select count(*) into v_total from public.quiz_questions;
      if v_total = 0 then return jsonb_build_object('ok', false, 'error', 'no_questions'); end if;
      v_next := 0;
    else
      if g.phase not in ('reveal', 'leaderboard') then return jsonb_build_object('ok', false, 'error', 'wrong_phase'); end if;
      v_total := g.q_total; v_next := g.q_index + 1;
      if v_next >= v_total then
        update public.quiz_game set phase = 'final', ends_at = null where id = 1;
        perform public.quiz__bump();
        return jsonb_build_object('ok', true, 'phase', 'final');
      end if;
    end if;
    q := public.quiz__question_at(v_next);
    v_limit := coalesce(q.time_limit, s.default_time);
    update public.quiz_game
       set phase = 'question', q_index = v_next, q_total = v_total,
           started_at = now() + interval '1 second',             -- un segundo para leer
           ends_at = now() + interval '1 second' + make_interval(secs => v_limit)
     where id = 1;

  elsif p_action = 'reveal' then
    if g.phase <> 'question' then return jsonb_build_object('ok', false, 'error', 'wrong_phase'); end if;
    update public.quiz_game set phase = 'reveal', ends_at = least(ends_at, now()) where id = 1;

  elsif p_action = 'leaderboard' then
    if g.phase not in ('reveal', 'leaderboard') then return jsonb_build_object('ok', false, 'error', 'wrong_phase'); end if;
    update public.quiz_game set phase = 'leaderboard' where id = 1;

  elsif p_action = 'final' then
    if g.phase = 'lobby' then return jsonb_build_object('ok', false, 'error', 'wrong_phase'); end if;
    update public.quiz_game set phase = 'final', ends_at = null where id = 1;

  elsif p_action = 'add_time' then
    if g.phase <> 'question' then return jsonb_build_object('ok', false, 'error', 'wrong_phase'); end if;
    update public.quiz_game
       set ends_at = greatest(ends_at, now()) + make_interval(secs => least(60, greatest(1, coalesce((p_arg->>'seconds')::int, 10))))
     where id = 1;

  elsif p_action = 'end_now' then
    if g.phase <> 'question' then return jsonb_build_object('ok', false, 'error', 'wrong_phase'); end if;
    update public.quiz_game set ends_at = least(ends_at, now()) where id = 1;

  elsif p_action = 'reset' then
    delete from public.quiz_answers where true;
    if coalesce((p_arg->>'keep_players')::boolean, true) then
      update public.quiz_players set score = 0, joined_q = -1 where true;
    else
      delete from public.quiz_players where true;
    end if;
    update public.quiz_game set phase = 'lobby', q_index = -1, q_total = 0, started_at = null, ends_at = null where id = 1;

  elsif p_action = 'kick' then
    delete from public.quiz_players where id = (p_arg->>'player_id')::uuid;

  else
    return jsonb_build_object('ok', false, 'error', 'unknown_action');
  end if;

  perform public.quiz__bump();
  return jsonb_build_object('ok', true);
end $$;

-- Ajustes del juego.
create or replace function public.quiz_admin_settings(p_pin text, p_settings jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare v_err text := public.quiz__pin_error(p_pin);
begin
  if v_err is not null then return jsonb_build_object('ok', false, 'error', v_err); end if;
  update public.quiz_settings set
    title        = coalesce(nullif(left(btrim(p_settings->>'title'), 120), ''), title),
    subtitle     = coalesce(left(btrim(p_settings->>'subtitle'), 200), subtitle),
    speed_bonus  = coalesce((p_settings->>'speed_bonus')::boolean, speed_bonus),
    max_points   = coalesce(least(10000, greatest(10, (p_settings->>'max_points')::int)), max_points),
    default_time = coalesce(least(120, greatest(5, (p_settings->>'default_time')::int)), default_time),
    late_joins   = coalesce((p_settings->>'late_joins')::boolean, late_joins),
    is_open      = coalesce((p_settings->>'open')::boolean, is_open)
  where id = 1;
  perform public.quiz__bump();
  return jsonb_build_object('ok', true);
end $$;

-- Preguntas: listar (con respuesta correcta), guardar, borrar, reordenar, importar.
create or replace function public.quiz_admin_questions(p_pin text)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare v_err text := public.quiz__pin_error(p_pin);
begin
  if v_err is not null then return jsonb_build_object('ok', false, 'error', v_err); end if;
  return jsonb_build_object('ok', true, 'questions', coalesce((
    select jsonb_agg(jsonb_build_object('id', id, 'text', text, 'answers', to_jsonb(answers), 'correct', correct,
                                        'explanation', explanation, 'time_limit', time_limit, 'needs_edit', needs_edit)
                     order by position, id)
    from public.quiz_questions), '[]'::jsonb));
end $$;

create or replace function public.quiz__editing_allowed()
returns boolean language sql stable set search_path = public, pg_temp as $$
  select phase in ('lobby', 'final') from public.quiz_game where id = 1
$$;

create or replace function public.quiz__clean_question(p_q jsonb)
returns jsonb language plpgsql immutable set search_path = public, pg_temp as $$
declare v_answers text[]; v_text text; v_correct int; v_time int;
begin
  v_text := btrim(coalesce(p_q->>'text', ''));
  select array_agg(btrim(x) order by n) into v_answers
    from jsonb_array_elements_text(coalesce(p_q->'answers', '[]'::jsonb)) with ordinality as t(x, n);
  v_correct := (p_q->>'correct')::int;
  v_time := nullif(p_q->>'time_limit', '')::int;
  if char_length(v_text) < 1 or char_length(v_text) > 300 then return jsonb_build_object('error', 'bad_text'); end if;
  if v_answers is null or array_length(v_answers, 1) <> 4
     or exists (select 1 from unnest(v_answers) a where char_length(a) < 1 or char_length(a) > 120) then
    return jsonb_build_object('error', 'bad_answers');
  end if;
  if v_correct is null or v_correct not between 0 and 3 then return jsonb_build_object('error', 'bad_correct'); end if;
  if v_time is not null and v_time not between 5 and 120 then return jsonb_build_object('error', 'bad_time'); end if;
  return jsonb_build_object('text', v_text, 'answers', to_jsonb(v_answers), 'correct', v_correct,
    'explanation', nullif(left(btrim(coalesce(p_q->>'explanation', '')), 500), ''), 'time_limit', v_time);
end $$;

create or replace function public.quiz_admin_save_question(p_pin text, p_question jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare v_err text := public.quiz__pin_error(p_pin); c jsonb; v_id uuid;
begin
  if v_err is not null then return jsonb_build_object('ok', false, 'error', v_err); end if;
  if not public.quiz__editing_allowed() then return jsonb_build_object('ok', false, 'error', 'game_running'); end if;
  c := public.quiz__clean_question(p_question);
  if c ? 'error' then return jsonb_build_object('ok', false, 'error', c->>'error'); end if;
  v_id := nullif(p_question->>'id', '')::uuid;
  if v_id is not null and exists (select 1 from public.quiz_questions where id = v_id) then
    update public.quiz_questions set
      text = c->>'text', answers = array(select jsonb_array_elements_text(c->'answers')),
      correct = (c->>'correct')::smallint, explanation = c->>'explanation',
      time_limit = (c->>'time_limit')::int, needs_edit = false, updated_at = now()
    where id = v_id;
  else
    insert into public.quiz_questions (position, text, answers, correct, explanation, time_limit)
    values (coalesce((select max(position) + 1 from public.quiz_questions), 0),
            c->>'text', array(select jsonb_array_elements_text(c->'answers')),
            (c->>'correct')::smallint, c->>'explanation', (c->>'time_limit')::int)
    returning id into v_id;
  end if;
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function public.quiz_admin_delete_question(p_pin text, p_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare v_err text := public.quiz__pin_error(p_pin);
begin
  if v_err is not null then return jsonb_build_object('ok', false, 'error', v_err); end if;
  if not public.quiz__editing_allowed() then return jsonb_build_object('ok', false, 'error', 'game_running'); end if;
  delete from public.quiz_questions where id = p_id;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.quiz_admin_reorder(p_pin text, p_ids jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare v_err text := public.quiz__pin_error(p_pin);
begin
  if v_err is not null then return jsonb_build_object('ok', false, 'error', v_err); end if;
  if not public.quiz__editing_allowed() then return jsonb_build_object('ok', false, 'error', 'game_running'); end if;
  update public.quiz_questions q set position = t.n - 1
    from jsonb_array_elements_text(p_ids) with ordinality as t(id, n)
   where q.id = t.id::uuid;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.quiz_admin_import(p_pin text, p_questions jsonb, p_replace boolean default false)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare v_err text := public.quiz__pin_error(p_pin); item jsonb; c jsonb; v_pos int; v_n int := 0;
begin
  if v_err is not null then return jsonb_build_object('ok', false, 'error', v_err); end if;
  if not public.quiz__editing_allowed() then return jsonb_build_object('ok', false, 'error', 'game_running'); end if;
  if jsonb_typeof(p_questions) <> 'array' then return jsonb_build_object('ok', false, 'error', 'bad_file'); end if;
  for item in select * from jsonb_array_elements(p_questions) loop
    c := public.quiz__clean_question(item);
    if c ? 'error' then return jsonb_build_object('ok', false, 'error', c->>'error', 'at', v_n + 1); end if;
    v_n := v_n + 1;
  end loop;
  if p_replace then delete from public.quiz_questions where true; end if;
  v_pos := coalesce((select max(position) + 1 from public.quiz_questions), 0);
  for item in select * from jsonb_array_elements(p_questions) loop
    c := public.quiz__clean_question(item);
    insert into public.quiz_questions (position, text, answers, correct, explanation, time_limit)
    values (v_pos, c->>'text', array(select jsonb_array_elements_text(c->'answers')),
            (c->>'correct')::smallint, c->>'explanation', (c->>'time_limit')::int);
    v_pos := v_pos + 1;
  end loop;
  return jsonb_build_object('ok', true, 'imported', v_n);
end $$;

-- Cambiar la clave del presentador. SOLO desde el SQL Editor de Supabase.
create or replace function public.quiz_set_pin(p_pin text)
returns text language plpgsql volatile security definer set search_path = public, extensions, pg_temp as $$
declare v_salt text := encode(extensions.gen_random_bytes(16), 'hex');
begin
  if p_pin is null or char_length(p_pin) < 6 then raise exception 'La clave debe tener al menos 6 caracteres'; end if;
  update public.quiz_settings
     set pin_salt = v_salt, pin_hash = public.quiz__hash(p_pin, v_salt), pin_fails = 0, pin_locked_until = null
   where id = 1;
  return 'Clave guardada';
end $$;

-- ---------------------------------------------------------------------------
-- Permisos: la web solo puede llamar a estas funciones.
-- ---------------------------------------------------------------------------
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'quiz%' loop
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
  end loop;
end $$;
grant execute on function
  public.quiz_info(), public.quiz_join(text, text), public.quiz_state(uuid, text), public.quiz_answer(uuid, text, int, int),
  public.quiz_admin_state(text), public.quiz_admin_action(text, text, jsonb), public.quiz_admin_settings(text, jsonb),
  public.quiz_admin_questions(text), public.quiz_admin_save_question(text, jsonb),
  public.quiz_admin_delete_question(text, uuid), public.quiz_admin_reorder(text, jsonb),
  public.quiz_admin_import(text, jsonb, boolean)
to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Preguntas de ejemplo (solo si todavía no hay ninguna).
-- Las marcadas con needs_edit son sobre vosotros: cambiadlas en el panel.
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from public.quiz_questions) then
    insert into public.quiz_questions (position, text, answers, correct, explanation, time_limit, needs_edit) values
    (0,  '¿Qué día se casan Ismael y Sara?', array['18 de septiembre de 2027', '18 de agosto de 2027', '27 de septiembre de 2027', '8 de septiembre de 2027'], 0, 'Sábado 18 de septiembre de 2027. ¡Hoy!', 15, false),
    (1,  '¿Dónde se conocieron Ismael y Sara?', array['En la universidad', 'En una fiesta', 'Por amigos en común', 'Por internet'], 2, '✏️ Pregunta de ejemplo: cambia las respuestas y marca la correcta.', null, true),
    (2,  '¿Quién dijo «te quiero» primero?', array['Ismael', 'Sara', 'Los dos a la vez', 'El gato'], 0, '✏️ Pregunta de ejemplo.', null, true),
    (3,  '¿En qué pueblo se cocinó, según un documento de 1798, la primera tortilla de patatas?', array['Villanueva de la Serena', 'Betanzos', 'Mérida', 'Don Benito'], 0, 'Un estudio de Javier López Linage la sitúa en Villanueva de la Serena el 27 de febrero de 1798. Y sin cebolla.', null, false),
    (4,  '¿Cuál fue su primera cita?', array['Un café', 'Una cena', 'Un concierto', 'Un paseo'], 1, '✏️ Pregunta de ejemplo.', null, true),
    (5,  '¿Quién es más dormilón?', array['Ismael', 'Sara', 'El gato', 'Empate técnico'], 2, '✏️ Pregunta de ejemplo.', null, true),
    (6,  '¿Cuál es la capital de Extremadura?', array['Badajoz', 'Cáceres', 'Mérida', 'Plasencia'], 2, 'Mérida, la antigua Emerita Augusta.', 15, false),
    (7,  '¿Quién cocina mejor?', array['Ismael', 'Sara', 'Los dos igual', 'El que pide a domicilio'], 1, '✏️ Pregunta de ejemplo.', null, true),
    (8,  '¿Dónde fue la pedida de mano?', array['En un mirador', 'En la playa', 'En casa', 'En un restaurante'], 0, '✏️ Pregunta de ejemplo.', null, true),
    (9,  '¿Qué aniversario de boda se llama «bodas de oro»?', array['25 años', '40 años', '50 años', '60 años'], 2, 'Las de plata son a los 25, las de oro a los 50 y las de diamante a los 60.', 15, false),
    (10, '¿Cuál es la comida favorita de Sara?', array['La tortilla de patatas', 'El sushi', 'La pizza', 'El jamón'], 0, '✏️ Pregunta de ejemplo.', null, true),
    (11, '¿Qué famoso jugador de baloncesto nació en Villanueva de la Serena?', array['Pau Gasol', 'José Calderón', 'Rudy Fernández', 'Juan Carlos Navarro'], 1, 'José Calderón, base de la selección española y de la NBA.', null, false),
    (12, '¿Quién tarda más en arreglarse?', array['Ismael', 'Sara', 'Los dos igual', 'Depende del día'], 0, '✏️ Pregunta de ejemplo.', null, true),
    (13, 'Algo viejo, algo nuevo, algo prestado y algo…', array['rojo', 'azul', 'dorado', 'blanco'], 1, 'La tradición dice que la novia lleve algo azul para la buena suerte.', 15, false),
    (14, '¿Cuál fue su primer viaje juntos?', array['Portugal', 'Italia', 'República Checa', 'París'], 2, '✏️ Pregunta de ejemplo.', null, true),
    (15, '¿Qué río pasa por Mérida?', array['El Tajo', 'El Guadiana', 'El Guadalquivir', 'El Duero'], 1, 'El Guadiana, con su puente romano de casi 800 metros.', null, false),
    (16, '¿Quién pide perdón primero después de una discusión?', array['Ismael', 'Sara', 'Nadie: el gato media', 'Nunca discuten'], 3, '✏️ Pregunta de ejemplo.', null, true),
    (17, '¿En qué año empezaron a salir?', array['2018', '2019', '2020', '2021'], 1, '✏️ Pregunta de ejemplo.', null, true);
  end if;
end $$;

-- =============================================================================
--  CLAVE DEL PRESENTADOR
--  Cambia el texto entre comillas por tu clave (mínimo 6 caracteres; mejor una
--  frase) y ejecuta solo esta línea: selecciónala y pulsa Run.
--  Puedes volver a ejecutarla cuando quieras para cambiar la clave.
-- =============================================================================
-- select public.quiz_set_pin('escribe-aqui-tu-clave');
