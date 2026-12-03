// Socket sign-in selftest (server/socket-auth.mjs, 2026-12-02).
//
// Runs the real frontrow-server with FRONTROW_SOCKET_AUTH=enforce against a
// stub Supabase (auth + the three RPCs it calls), with real socket.io
// clients, and checks that only a performer or an admin drives the stage,
// only an admin or a manager drives the house, and everyone else can still
// sit and chat. Also: the five show-control HTTP routes refuse a stranger.
//
//   npm run test:socket-auth   (needs server/ and front-row-vite/ node_modules)

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const require = createRequire(import.meta.url);
const { io } = createRequire(path.join(root, 'front-row-vite/package.json'))('socket.io-client');
const SA = await import(path.join(root, 'server/socket-auth.mjs'));
const { ADMIN_EMAILS } = await import(path.join(root, 'server/tickets.mjs'));

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ok  ', msg); } else { fail++; console.log('  FAIL', msg); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => createHash('sha256').update(s).digest('hex');

// ── 1. Rules, no server ─────────────────────────────────────────────────────
console.log('rules');
ok(SA.modeFrom({}) === 'log', 'default mode is log');
ok(SA.modeFrom({ FRONTROW_SOCKET_AUTH: 'ENFORCE' }) === 'enforce', 'enforce, any case');
ok(SA.modeFrom({ FRONTROW_SOCKET_AUTH: 'nonsense' }) === 'log', 'unknown mode falls back to log');
ok(!SA.permits(SA.NOBODY, 'stage') && !SA.permits(SA.NOBODY, 'house'), 'nobody drives stage or house');
ok(SA.permits(SA.NOBODY, undefined), 'anyone sends an ungated event');
ok(SA.permits({ performer: true }, 'stage') && !SA.permits({ performer: true }, 'house'), 'a performer has the stage, not the house');
ok(SA.permits({ manager: true }, 'house') && !SA.permits({ manager: true }, 'stage'), 'a manager has the house, not the stage');
ok(SA.permits({ admin: true }, 'stage') && SA.permits({ admin: true }, 'house'), 'an admin has both');
ok(SA.NEEDS['select-seat'] === undefined && SA.NEEDS['postshow:chat'] === undefined, 'seats and chat are open');

{
  // Log mode lets a refused event through; enforce drops it. resolve runs once.
  let resolves = 0;
  const refusals = [];
  const run = async (mode, event) => {
    const gate = SA.makeGate({ mode, resolve: async () => { resolves++; return SA.NOBODY; }, onRefuse: (e, n, w, enf) => refusals.push([e, enf]) });
    let passed = false;
    gate([event], () => { passed = true; });
    await sleep(10);
    return passed;
  };
  ok((await run('log', 'artist-go-live')) === true, 'log mode lets a refused event through');
  ok((await run('enforce', 'artist-go-live')) === false, 'enforce mode drops it');
  ok((await run('enforce', 'select-seat')) === true, 'enforce mode passes an open event');
  ok((await run('off', 'artist-go-live')) === true, 'off mode passes everything');
  ok(refusals.length === 2 && refusals[0][1] === false && refusals[1][1] === true, 'each refusal is reported, with whether it was enforced');
  resolves = 0;
  const gate = SA.makeGate({ mode: 'enforce', resolve: async () => { resolves++; return { admin: true }; } });
  let n = 0;
  for (const ev of ['artist-go-live', 'hm:curtain', 'reset-show']) gate([ev], () => n++);
  await sleep(10);
  ok(resolves === 1 && n === 3, 'the check runs once per connection');
}
{
  const slow = { getUser: () => new Promise(() => {}) };
  const t0 = Date.now();
  const who = await SA.resolveSocketAuth({ bearer: 'Bearer x' }, { venue: 'a', room: 'b' }, slow, { timeoutMs: 50 });
  ok(!who.admin && Date.now() - t0 < 1000, 'a hung sign-in check times out to nobody');
}

// ── 2. Stub Supabase ────────────────────────────────────────────────────────
const ADMIN = { id: '00000000-0000-4000-8000-000000000001', email: ADMIN_EMAILS[0] };
const MANAGER = { id: '00000000-0000-4000-8000-000000000002', email: 'manager@example.test' };
const GUEST = { id: '00000000-0000-4000-8000-000000000003', email: 'guest@example.test' };
const USERS = { 'admin-token': ADMIN, 'manager-token': MANAGER, 'guest-token': GUEST };
const PERF_CODE = 'PERF-CODE-0001';
const DEVICE = 'device-id-0000000000001';
const redeemPurposes = [];
const stub = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/auth/v1/user') {
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      return USERS[tok] ? send(200, USERS[tok]) : send(401, { msg: 'bad jwt' });
    }
    const m = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(req.url || '');
    const p = (JSON.parse(body || '{}').p) || {};
    if (m && m[1] === 'frontrow_ticket_can_manage') return send(200, { admin: false, manager: p.user_id === MANAGER.id && p.venue_id === 'front-row' });
    if (m && m[1] === 'frontrow_ticket_redeem') {
      redeemPurposes.push(p.purpose);
      if (p.code_hash !== sha(PERF_CODE) || p.device_hash !== sha(DEVICE)) return send(200, { ok: false, reason: 'unknown' });
      if (p.venue_id !== 'front-row') return send(200, { ok: false, reason: 'wrong-room' });
      return send(200, { ok: true, ticket: { id: 't-perf', role: 'performer', venue_id: 'front-row', room_id: null, valid_until: '2099-01-01T00:00:00Z' } });
    }
    send(404, {});
  });
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const STUB = `http://127.0.0.1:${stub.address().port}`;

// ── 3. The real server, enforcing ───────────────────────────────────────────
const PORT = 39000 + Math.floor(Math.random() * 1000);
const URL = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, PORT: String(PORT), SUPABASE_URL: STUB, SUPABASE_SERVICE_ROLE_KEY: 'stub', FRONTROW_SOCKET_AUTH: 'enforce' };
delete env.NODE_ENV;
delete env.ENABLE_TEST_ENDPOINTS;
const srv = spawn(process.execPath, ['index.js'], { cwd: path.join(root, 'server'), env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
srv.stdout.on('data', (d) => { log += d; });
srv.stderr.on('data', (d) => { log += d; });
for (let i = 0; i < 50 && !/Server running/.test(log); i++) await sleep(100);
ok(/Socket sign-in check: enforce/.test(log), 'server starts and says it enforces');

const clients = [];
function connect(query, auth) {
  return new Promise((resolve, reject) => {
    const s = io(URL, { query, auth, transports: ['websocket'], forceNew: true });
    s.events = [];
    s.onAny((ev, data) => s.events.push([ev, data]));
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
    clients.push(s);
  });
}
const saw = (s, ev, pred = () => true) => s.events.some(([e, d]) => e === ev && pred(d));
const live = (d) => d && d.status === 'live';

try {
  console.log('stage');
  const house = { venue: 'front-row', room: 'live' };
  const watcher = await connect(house);
  const stranger = await connect(house);
  stranger.emit('artist-go-live', { name: 'Mallory' });
  await sleep(300);
  ok(saw(stranger, 'auth:refused', (d) => d.event === 'artist-go-live' && d.need === 'stage'), 'a stranger is told go-live was refused');
  ok(!saw(watcher, 'show-status-update', live), 'and the house never goes live');

  const guest = await connect(house, { bearer: 'Bearer guest-token' });
  guest.emit('start-countdown', { seconds: 5 });
  await sleep(300);
  ok(saw(guest, 'auth:refused', (d) => d.event === 'start-countdown'), 'a signed-in non-admin cannot start a countdown');

  const performer = await connect(house, { ticket: PERF_CODE, device: DEVICE });
  performer.emit('artist-go-live', { name: 'Jess' });
  await sleep(400);
  ok(saw(watcher, 'show-status-update', (d) => live(d) && d.by === 'Jess'), 'a performer ticket goes live');
  ok(redeemPurposes.length > 0 && redeemPurposes.every((p) => p === 'check'), 'the ticket is only checked, never redeemed');

  stranger.emit('artist-end-show');
  stranger.emit('reset-show');
  await sleep(300);
  ok(!saw(watcher, 'show-status-update', (d) => d && d.status === 'post-show'), 'a stranger cannot end the set');
  ok(!saw(watcher, 'show-state-change', (d) => d && d.status === 'idle'), 'or reset the stage');

  performer.emit('artist-end-show');
  await sleep(300);
  ok(saw(watcher, 'show-status-update', (d) => d && d.status === 'post-show'), 'the performer ends their own set');

  console.log('house');
  stranger.emit('hm:curtain', { action: 'open' });
  performer.emit('hm:curtain', { action: 'open' });
  await sleep(300);
  ok(!saw(watcher, 'venue:curtain'), 'neither a stranger nor a performer works the curtain');
  ok(saw(performer, 'auth:refused', (d) => d.event === 'hm:curtain' && d.need === 'house'), 'the performer is told why');
  const manager = await connect(house, { bearer: 'Bearer manager-token' });
  manager.emit('hm:curtain', { action: 'open' });
  await sleep(300);
  ok(saw(watcher, 'venue:curtain', (d) => d.action === 'open'), "the theater's manager works the curtain");
  const otherHouse = { venue: 'other-house', room: 'live' };
  const watcher2 = await connect(otherHouse);
  const manager2 = await connect(otherHouse, { bearer: 'Bearer manager-token' });
  manager2.emit('hm:curtain', { action: 'close' });
  const perf2 = await connect(otherHouse, { ticket: PERF_CODE, device: DEVICE });
  perf2.emit('artist-go-live', { name: 'Jess' });
  await sleep(400);
  ok(!saw(watcher2, 'venue:curtain'), "a manager of one theater cannot work another's curtain");
  ok(!saw(watcher2, 'show-status-update', live), "a ticket for one theater cannot take another's stage");
  const admin = await connect(otherHouse, { bearer: 'Bearer admin-token' });
  admin.emit('hm:curtain', { action: 'close' });
  admin.emit('artist-go-live', { name: 'Mike' });
  await sleep(400);
  ok(saw(watcher2, 'venue:curtain', (d) => d.action === 'close') && saw(watcher2, 'show-status-update', live), 'an admin works any house and stage');

  console.log('open to everyone');
  await sleep(1100);
  stranger.emit('postshow:chat', { text: 'can you hear me?', name: 'Mallory' });
  await sleep(300);
  ok(saw(watcher, 'postshow:chat', (d) => d && d.text === 'can you hear me?'), 'a stranger can still chat');

  console.log('http');
  const post = (p, auth) => fetch(`${URL}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: '{}' });
  for (const p of ['/api/debug-reset-show', '/api/end-show', '/api/artist-simulate-live', '/api/artist-simulate-end', '/api/shows']) {
    ok((await post(p)).status === 401, `POST ${p} refuses a stranger`);
  }
  ok((await post('/api/debug-reset-show', 'Bearer guest-token')).status === 401, 'and a signed-in non-admin');
  ok((await post('/api/debug-reset-show', 'Bearer admin-token')).status === 200, 'an admin may still use it');
  ok((await fetch(`${URL}/health`)).status === 200, 'GET routes are unchanged');
} catch (err) {
  fail++;
  console.log('  FAIL', err && err.stack);
} finally {
  for (const c of clients) c.close();
  srv.kill();
  stub.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('--- server log (tail) ---\n' + log.split('\n').slice(-30).join('\n')); }
process.exit(fail ? 1 : 0);
