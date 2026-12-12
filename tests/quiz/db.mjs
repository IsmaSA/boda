// Real Postgres (PGlite, WASM) loaded with supabase/quiz.sql, acting like Supabase:
// the browser's calls run as the `anon` role, exactly as PostgREST does.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const SQL = fs.readFileSync(path.join(root, 'supabase/quiz.sql'), 'utf8');

export async function createDb({ pin = 'clave-secreta', open = true } = {}) {
  const db = await PGlite.create({ extensions: { pgcrypto } });
  await db.exec(`create role anon nologin; create role authenticated nologin;
                 grant usage on schema public to anon, authenticated;`);
  // Supabase grants everything on new objects to anon by default; reproduce that so the
  // script's own revokes are what keeps them out.
  await db.exec(`alter default privileges in schema public grant all on tables to anon, authenticated;
                 alter default privileges in schema public grant all on functions to anon, authenticated;`);
  await db.exec(SQL);
  await db.exec(SQL); // must be safe to run twice
  if (pin) await db.query('select public.quiz_set_pin($1)', [pin]);
  await db.exec('grant usage on schema extensions to anon, authenticated;');
  if (open) await db.exec('update public.quiz_settings set is_open = true');
  return db;
}

// Call an exposed function the way PostgREST does: as anon, with named arguments.
export async function rpc(db, fn, args = {}) {
  if (!/^quiz_[a-z_]+$/.test(fn)) throw new Error('bad fn');
  const names = Object.keys(args);
  const params = names.map((k) => {
    const v = args[k];
    return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
  });
  const call = `select public.${fn}(${names.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
  return db.transaction(async (tx) => {
    await tx.exec('set local role anon');
    const res = await tx.query(call, params);
    return res.rows[0].r;
  });
}
