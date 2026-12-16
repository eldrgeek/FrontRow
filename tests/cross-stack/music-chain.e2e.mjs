#!/usr/bin/env node
// A SOMA Rooms music chain plays on a Front Row stage, end to end, on a real
// LiveKit server (projects-meta mail #1054, option A).
//
//   LIVEKIT_BIN=livekit-server [CHROMIUM_PATH=…] node tests/cross-stack/music-chain.e2e.mjs [shots-dir]
//
// What is real: this repo's front-row-vite (built for this test), frontrow-server,
// livekit-server --dev, server/tickets.mjs handleToken minting every token, and
// three Chromium pages: the performer's laptop in the green room, a guest in a
// seat, and a stand-in for the SOMA Rooms host's browser on ANOTHER origin. That
// page does what SOMA Rooms' "Send to Front Row" does: asks Front Row's mint
// for role=performer&cam=chain with the host's sign-in, and publishes a tone as
// a Microphone-source track named "soma-chain:Ana, Ben, Cleo".
//
// Stood in: sign-in (a fixed FrontRow admin), as in two-cameras.e2e.mjs.
//
// Checks: the chain joins as performer-<id>-chain; the guest hears it in its
// own <audio> with the label "Live from SOMA Rooms: Ana, Ben, Cleo"; the
// performer's big screen and sound stay as they were; when the chain leaves,
// its sound and label go and the performer's stay.
//
// Exit 0 = every check passed, 1 = a check failed, 2 = could not run.

import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LK_BIN = process.env.LIVEKIT_BIN || 'livekit-server';
const SHOTS = process.argv[2] || null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const skip = (why) => { console.log(`SKIP: ${why}`); process.exit(2); };
if (spawnSync(LK_BIN, ['--version']).status !== 0) skip(`no LiveKit server (set LIVEKIT_BIN; tried "${LK_BIN}")`);
if (!fs.existsSync(path.join(ROOT, 'server/node_modules'))) skip('server/node_modules missing (npm ci in server/)');

const requireFn = createRequire(path.join(ROOT, 'netlify/functions/package.json'));
const { AccessToken, TrackSource } = requireFn('livekit-server-sdk');
const { chromium } = createRequire(import.meta.url)('playwright');
const T = await import(path.join(ROOT, 'server/tickets.mjs'));

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const procs = [];
const servers = [];
let pass = 0, fail = 0;
const check = (name, ok, extra = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + extra}`); };
const done = (code) => { procs.forEach((p) => p.kill('SIGKILL')); servers.forEach((s) => s.close()); process.exit(code); };
const waitFor = async (fn, ms = 20000, step = 250) => { const t = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t > ms) return null; await new Promise((r) => setTimeout(r, step)); } };

// ── LiveKit ──────────────────────────────────────────────────────────────────
const lkPort = await freePort();
const lk = spawn(LK_BIN, ['--dev', '--bind', '127.0.0.1', '--node-ip', '127.0.0.1', '--port', String(lkPort)], { stdio: 'ignore' });
procs.push(lk);
const LK_URL = `ws://127.0.0.1:${lkPort}`;

// ── frontrow-server ──────────────────────────────────────────────────────────
const apiPort = await freePort();
const api = spawn(process.execPath, ['index.js'], {
  cwd: path.join(ROOT, 'server'),
  env: { ...process.env, PORT: String(apiPort), NODE_ENV: 'development', SUPABASE_SERVICE_ROLE_KEY: 'dummy', LIVEKIT_API_KEY: 'devkey', LIVEKIT_API_SECRET: 'secret' },
  stdio: 'ignore',
});
procs.push(api);
const API = `http://127.0.0.1:${apiPort}`;

// ── The token mint: tickets.mjs handleToken, with a fixed admin ──────────────
const tokPort = await freePort();
const ADMIN = { id: 'a1b2c3d4e5f6a7b8', email: 'admin@example.test' };
const minted = [];
const rooms = [];
servers.push(http.createServer(async (req, res) => {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  const u = new URL(req.url, 'http://x');
  // A ticket stands in for the admin here (its redemption has its own selftest).
  const signedIn = req.headers.authorization || req.headers['x-frontrow-ticket'];
  const out = await T.handleToken({ query: Object.fromEntries(u.searchParams), authorization: signedIn ? 'Bearer admin' : null }, {
    AccessToken, TrackSource, livekitKey: 'devkey', livekitSecret: 'secret', mode: 'stage',
    getUser: async () => ADMIN, isAdmin: async () => true,
  });
  const body = out.body;
  if (body?.identity) { minted.push(body.identity); rooms.push(u.searchParams.get('room')); }
  res.writeHead(out.status || 200, { ...cors, 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}).listen(tokPort, '127.0.0.1'));
const TOKEN_URL = `http://127.0.0.1:${tokPort}/token`;

// ── The site, built for this stack ───────────────────────────────────────────
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-music-chain-'));
try {
  execFileSync('npx', ['vite', 'build', '--outDir', outDir, '--emptyOutDir'], {
    cwd: path.join(ROOT, 'front-row-vite'), stdio: 'ignore',
    env: { ...process.env, VITE_BACKEND_URL: API, VITE_LIVEKIT_URL: LK_URL, VITE_TOKEN_URL: TOKEN_URL, VITE_ENABLE_TEST_MODE: 'true' },
  });
} catch (e) { console.log('FAIL build', e.message); done(1); }
const sitePort = await freePort();
const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.mp3': 'audio/mpeg', '.json': 'application/json', '.wasm': 'application/wasm' };
servers.push(http.createServer((req, res) => {
  let f = path.join(outDir, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!f.startsWith(outDir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(outDir, 'index.html');
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
}).listen(sitePort, '127.0.0.1'));
const SITE = `http://127.0.0.1:${sitePort}`;

if (!(await waitFor(async () => (await fetch(`${API}/health`)).ok))) { console.log('FAIL frontrow-server did not start'); done(1); }
await fetch(`${API}/api/debug-reset-show`, { method: 'POST' }).catch(() => undefined);

// ── Browsers ─────────────────────────────────────────────────────────────────
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || (fs.existsSync('/opt/pw-browsers/chromium') ? undefined : undefined),
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const STORAGE_KEY = 'sb-omfwcodoimjmbrhssvfl-auth-token';
const fakeJwt = () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ADMIN.id, email: ADMIN.email, exp: Math.floor(Date.now() / 1000) + 3600, role: 'authenticated' })}.sig`;
};
async function context({ signedIn }) {
  const ctx = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 800 } });
  await ctx.route('https://omfwcodoimjmbrhssvfl.supabase.co/**', (r) => {
    const p = new URL(r.request().url()).pathname;
    const h = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: h });
    if (p.startsWith('/auth/v1/')) return r.fulfill({ status: 200, headers: h, contentType: 'application/json', body: JSON.stringify({ id: ADMIN.id, email: ADMIN.email, aud: 'authenticated' }) });
    return r.fulfill({ status: 200, headers: h, contentType: 'application/json', body: '[]' });
  });
  await ctx.route('**/api/am-i-frontrow-admin', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ admin: signedIn }) }));
  await ctx.route('**/api/ticket-issue', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, tickets: [{ id: 't1', code: 'frt_' + 'S'.repeat(24), role: 'performer' }] }) }));
  if (signedIn) {
    await ctx.addInitScript(([key, token, id, email]) => {
      const now = Math.floor(Date.now() / 1000);
      localStorage.setItem(key, JSON.stringify({ access_token: token, refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: now + 3600,
        user: { id, email, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' } }));
    }, [STORAGE_KEY, fakeJwt(), ADMIN.id, ADMIN.email]);
  }
  return ctx;
}
const state = (page) => page.evaluate(() => window.__frontrow_state__ || null);
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };


// ── The SOMA Rooms host's browser: another origin, livekit-client only ───────
const LKC = path.join(ROOT, 'front-row-vite/node_modules/livekit-client/dist/livekit-client.umd.js');
const hostPort = await freePort();
servers.push(http.createServer((req, res) => {
  if (req.url === '/lk.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return fs.createReadStream(LKC).pipe(res); }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>SOMA Rooms stand-in</title><script src="/lk.js"></script><body>host</body>');
}).listen(hostPort, '127.0.0.1'));
const HOST = `http://127.0.0.1:${hostPort}`;

try {
  // The guest takes a seat.
  const guestCtx = await context({ signedIn: false });
  const guest = await guestCtx.newPage();
  await guest.goto(`${SITE}/show/jess-wayne`);
  await guest.getByTestId('fr-take-seat').click();
  await guest.getByTestId('fr-name').fill('Ruth');
  await guest.getByTestId('fr-get-ticket').click();
  await guest.getByTestId('fr-enter-lobby').click();
  await guest.getByTestId('fr-door-live').click();
  await guest.getByTestId('fr-hud').waitFor({ timeout: 30000 });
  await waitFor(() => guest.evaluate(() => !!window.__FRONTROW_SCENE__?.clickSeat), 20000);
  await guest.evaluate(() => window.__FRONTROW_SCENE__.clickSeat('seat-3'));
  check('the guest is seated', !!(await waitFor(async () => (await state(guest))?.selectedSeat === 'seat-3')));

  // The performer is up in the green room.
  const perfCtx = await context({ signedIn: true });
  const perf = await perfCtx.newPage();
  await perf.goto(`${SITE}/show/jess-wayne/green-room`);
  await perf.getByTestId('fr-green-room').waitFor({ timeout: 30000 });
  await perf.getByTestId('fr-green-camera').click();
  check('the performer camera is up', !!(await waitFor(async () => (await state(perf))?.hasPerformerStream, 45000)));
  check('the guest has the performer camera and sound', !!(await waitFor(async () => (await state(guest))?.performerStreamTracks === 2, 30000)));
  const guestRoom = rooms[minted.findIndex((i) => !/^performer/.test(i))];

  // The SOMA Rooms host sends the chain to this house.
  // A real SOMA room has the mic granted; without it Chrome hides its local
  // address (mDNS) and a dev LiveKit cannot reach the page.
  const hostCtx = await browser.newContext({ permissions: ['microphone'] });
  const host = await hostCtx.newPage();
  await host.goto(HOST);
  const sent = await host.evaluate(async ([tokenUrl, lkUrl, room]) => {
    const r = await fetch(`${tokenUrl}?identity=performer&role=performer&cam=chain&room=${encodeURIComponent(room)}`, { headers: { Authorization: 'Bearer soma-session' } });
    const j = await r.json();
    if (!r.ok) return { error: j };
    const { Room, Track, LocalAudioTrack } = window.LivekitClient;
    (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach((t) => t.stop());
    const ac = new AudioContext();
    const osc = ac.createOscillator(); osc.frequency.value = 440;
    const dest = ac.createMediaStreamDestination(); osc.connect(dest); osc.start();
    const room2 = new Room();
    await room2.connect(lkUrl, j.token);
    await room2.localParticipant.publishTrack(new LocalAudioTrack(dest.stream.getAudioTracks()[0]), { source: Track.Source.Microphone, name: 'soma-chain:Ana, Ben, Cleo', dtx: false, red: false });
    window.__room = room2;
    return { identity: j.identity };
  }, [TOKEN_URL, LK_URL, guestRoom]);
  check('the chain joins the house as performer-<id>-chain', /^performer-[a-z0-9]+-chain$/.test(sent?.identity || ''), JSON.stringify(sent));

  const chain = await waitFor(() => guest.evaluate(() => {
    const a = document.querySelector('[data-testid="chain-audio"]');
    const t = a?.srcObject?.getAudioTracks?.()[0];
    return a && t && t.readyState === 'live' && !a.muted && !a.paused ? true : null;
  }), 20000);
  check('the guest hears the chain in its own unmuted <audio>', !!chain);
  const label = await guest.getByTestId('chain-audio-label').textContent({ timeout: 5000 }).catch(() => '');
  check('the house sees who is playing', /Live from SOMA Rooms: Ana, Ben, Cleo/.test(label || ''), label);
  await guest.waitForTimeout(1500);
  check('the performer keeps the big screen and its sound', (await state(guest))?.performerStreamTracks === 2);
  const perfAudio = await guest.evaluate(() => {
    const a = document.querySelector('[data-testid="performer-audio"]');
    const t = a?.srcObject?.getAudioTracks?.()[0];
    return !!(a && t && t.readyState === 'live' && !a.paused);
  });
  check('the performer\'s own sound still plays beside the chain', perfAudio);
  await shot(guest, '1-guest-hears-chain');

  // The chain stops.
  await host.evaluate(() => window.__room.disconnect());
  check('when the chain leaves, its sound and label go', !!(await waitFor(async () => (await guest.getByTestId('chain-audio-label').count()) === 0 ? true : null, 15000)));
  check('and the performer stays', (await state(guest))?.performerStreamTracks === 2);
} catch (e) {
  console.log('FAIL', e.message);
  fail++;
}
await browser.close();
fs.rmSync(outDir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
done(fail ? 1 : 0);
