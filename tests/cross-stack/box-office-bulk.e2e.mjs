// Box office: select several tickets and act on them at once (SOMA App
// Standard §24, @EM ask projects-meta#170, 2026-12-02).
//
//   node tests/cross-stack/box-office-bulk.e2e.mjs [shots-dir]   (npm run test:box-office-bulk)
//
// Real: the built front-row-vite page (vite build into a scratch dir) in
// Chromium. Stubbed: Supabase sign-in, and the box office routes, which keep
// their state in this script so each action is visible on the next list.

import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FE = path.join(ROOT, 'front-row-vite');
const SHOTS = process.argv[2] || null;
const { chromium } = createRequire(path.join(FE, 'package.json'))('playwright');

let pass = 0;
let fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('PASS [box-office-bulk]', m); } else { fail++; console.log('FAIL [box-office-bulk]', m); } };

// ── Build ────────────────────────────────────────────────────────────────────
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-bo-'));
const b = spawnSync('npx', ['vite', 'build', '--outDir', OUT, '--emptyOutDir'], { cwd: FE, encoding: 'utf8' });
if (b.status !== 0) { console.log(b.stdout, b.stderr); process.exit(1); }

// ── Static site with SPA fallback ────────────────────────────────────────────
const site = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f = path.join(OUT, p);
  if (!f.startsWith(OUT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(OUT, 'index.html');
  const type = f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : f.endsWith('.html') ? 'text/html' : 'application/octet-stream';
  res.writeHead(200, { 'content-type': type });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${site.address().port}`;

// ── Stub box office state ────────────────────────────────────────────────────
const tk = (id, extra) => ({ id, label: null, holder: null, channel: 'door', max_devices: 1, claimed: 0, revoked_at: null, sold_at: null, sold_by: null, sold_note: null, mail: null, ...extra });
const tickets = [
  tk('d1', { label: 'Door 1' }),
  tk('d2', { label: 'Door 2' }),
  tk('e1', { holder: 'ann@example.test', channel: 'sent', mail: { id: 'm1', email: 'ann@example.test', state: 'failed', error: 'Mac asleep', retryable: true } }),
  tk('d3', { label: 'Door 3' }),
  tk('d4', { label: 'Door 4', sold_at: '2026-12-01T00:00:00Z', sold_by: 'door' }),
];
const calls = [];
const list = () => ({ tickets, summary: {}, sender: { email: 'claude@example.test', display: 'Box office' }, mailReady: true, screens: null, performance: null, worker: null });

const ADMIN = { id: '00000000-0000-4000-8000-0000000000aa', email: 'admin@example.test' };
const STORAGE_KEY = 'sb-omfwcodoimjmbrhssvfl-auth-token';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ADMIN.id, email: ADMIN.email, exp: Math.floor(Date.now() / 1000) + 3600, role: 'authenticated' })}.sig`;

const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  await ctx.route('https://omfwcodoimjmbrhssvfl.supabase.co/**', (r) => {
    const h = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: h });
    if (new URL(r.request().url()).pathname.startsWith('/auth/v1/')) return r.fulfill({ status: 200, headers: h, contentType: 'application/json', body: JSON.stringify({ ...ADMIN, aud: 'authenticated' }) });
    return r.fulfill({ status: 200, headers: h, contentType: 'application/json', body: '[]' });
  });
  await ctx.route('**/api/**', async (r) => {
    const name = new URL(r.request().url()).pathname.replace(/^\/api\//, '');
    const body = r.request().postDataJSON?.() || {};
    const json = (o, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(o) });
    calls.push([name, body]);
    const t = tickets.find((x) => x.id === body.id);
    if (name === 'box-office-list') return json(list());
    if (name === 'box-office-sold') {
      if (t.id === 'd2' && body.sold) return json({ error: 'That card was revoked a moment ago' }, 409); // one fails on the server
      t.sold_at = body.sold ? new Date().toISOString() : null; t.sold_by = body.sold ? 'door' : null; return json({ ok: true });
    }
    if (name === 'box-office-retry') { const m = tickets.find((x) => x.mail?.id === body.id); m.mail = { ...m.mail, state: 'queued', error: null, retryable: false }; return json({ ok: true }); }
    if (name === 'ticket-revoke') { t.revoked_at = new Date().toISOString(); return json({ ok: true }); }
    if (name === 'performances' || name.startsWith('performance')) return json({ performances: [] });
    return json({});
  });
  await ctx.addInitScript(([key, token, id, email]) => {
    const now = Math.floor(Date.now() / 1000);
    localStorage.setItem(key, JSON.stringify({ access_token: token, refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: now + 3600,
      user: { id, email, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' } }));
  }, [STORAGE_KEY, jwt, ADMIN.id, ADMIN.email]);
  const page = await ctx.newPage();
  const shot = async (n) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${n}.png`), fullPage: false }); };
  await page.goto(`${SITE}/box-office?venue=front-row&room=live&performance=jess-wayne`);
  await page.getByText('Door 1').waitFor({ timeout: 15000 });
  const box = (n) => page.getByLabel(`Select ${n}`);
  const bar = page.getByTestId('bo-bulk-bar');

  ok(await page.getByTestId('bo-select').isVisible(), 'a Select button sits by the ticket list');
  ok((await box('Door 1').count()) === 0, 'no checkboxes until Select');
  await page.getByTestId('bo-select').click();
  await box('Door 1').click();
  await box('Door 3').click({ modifiers: ['Shift'] });
  ok((await page.getByTestId('bo-bulk-count').textContent()) === '4 of 5 selected', 'Shift-click selects the range (Door 1 to Door 3)');
  ok(await bar.getByRole('button', { name: 'Mark handed out 3 of 4' }).isVisible(), 'an action that fits only some says "3 of 4"');
  ok(await bar.getByRole('button', { name: 'Retry letter 1 of 4' }).isVisible(), 'retry counts only the letter');
  await shot('1-selected');

  // Door 2 fails on the server: it is named, and stays selected.
  await bar.getByRole('button', { name: 'Mark handed out 3 of 4' }).click();
  const status = page.getByRole('status');
  await status.waitFor();
  const line = await status.textContent();
  ok(/Marked handed out: 2\./.test(line) && /Door 2 \(That card was revoked a moment ago\)/.test(line) && /ann@example\.test \(not a door card\)/.test(line), 'the result names every skipped ticket and why');
  ok(!!(tickets.find((x) => x.id === 'd1').sold_at && tickets.find((x) => x.id === 'd3').sold_at), 'the others were marked');
  ok(await box('Door 2').isChecked() && await box('ann@example.test').isChecked() && !(await box('Door 1').isChecked()), 'skipped tickets stay selected, done ones do not');
  await shot('2-result');

  await bar.getByTestId('bo-bulk-undo').click();
  await page.waitForFunction(() => /Undone: 2\./.test(document.querySelector('[role=status]')?.textContent || ''));
  ok(!tickets.find((x) => x.id === 'd1').sold_at && !tickets.find((x) => x.id === 'd3').sold_at, 'Undo puts both back at the door');

  // Revoke: one confirm that names them.
  await bar.getByRole('button', { name: 'Select all shown' }).click();
  ok((await page.getByTestId('bo-bulk-count').textContent()) === '5 of 5 selected', 'Select all shown takes every row');
  let dialogText = '';
  page.once('dialog', (d) => { dialogText = d.message(); d.dismiss(); });
  await page.getByTestId('bo-bulk-revoke').click();
  await page.waitForTimeout(200);
  ok(/Revoke 5 tickets\?/.test(dialogText) && /cannot be undone/.test(dialogText) && /Door 4/.test(dialogText), 'Revoke asks once, names every ticket, says it cannot be undone');
  ok(!tickets.some((x) => x.revoked_at), 'saying no revokes nothing');
  await box('Door 4').click();
  await box('ann@example.test').click();
  await box('Door 1').click();
  page.once('dialog', (d) => d.accept());
  await page.getByTestId('bo-bulk-revoke').click();
  await page.waitForFunction(() => /Revoked 2\./.test(document.querySelector('[role=status]')?.textContent || ''));
  ok(tickets.filter((x) => x.revoked_at).map((x) => x.id).sort().join() === 'd2,d3', 'yes revokes exactly the selected two');
  ok(await bar.getByRole('button', { name: /^Revoke/ }).count() === 0, 'nothing left to revoke in the selection, so no Revoke button');
  await shot('3-revoked');

  await page.keyboard.press('Escape');
  ok((await bar.count()) === 0 && (await box('Door 1').count()) === 0, 'Escape leaves Select mode');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('bo-select').click();
  await box('Door 1').click();
  ok(await bar.isVisible(), 'the bar works at phone width');
  await shot('4-phone');
} catch (e) {
  fail++;
  console.log('FAIL [box-office-bulk]', e && e.stack);
} finally {
  await browser.close();
  site.close();
  fs.rmSync(OUT, { recursive: true, force: true });
}
console.log(`[box-office-bulk] ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
