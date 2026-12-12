// npm run test:quiz — server rules in real Postgres, then the browser suite
// (presenter + several phones + simulated players) against a local stand-in for Supabase.
import { spawn, spawnSync } from 'node:child_process';

const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
run('node', ['--test', 'tests/quiz/sql.test.mjs']);
const server = spawn('node', ['tests/quiz/server.mjs'], { env: { ...process.env, PORT: '8095' }, stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 2500));
const r = spawnSync('python3', ['tests/quiz/e2e.py'], { stdio: 'inherit', env: { ...process.env, QUIZ_BASE: 'http://localhost:8095' } });
server.kill();
process.exit(r.status ?? 1);
