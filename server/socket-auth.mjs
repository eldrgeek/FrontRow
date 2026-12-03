// Who may drive a house over the socket (2026-12-02).
//
// Until now any page that reached frontrow-server could end a set, reset the
// stage or change the house's look: the socket trusted every client
// (docs/REVIEW-2026-11-11.md, "The socket server trusts every client"). The
// LiveKit token was already gated, so a stranger could not publish video, but
// a stranger with the dev tools open could still end Jess's set.
//
// Now a page proves who it is with the same things the LiveKit token mint
// takes (server/tickets.mjs handleToken), sent in socket.io's handshake
// `auth`: {bearer: 'Bearer <supabase access token>', ticket, device}.
//
//   stage events  (go live, end, countdown, reset, walk on/off, position,
//                  spotlight, backstage)  a FrontRow admin, or a performer
//                  ticket that covers this house.
//   house events  (hm:configUpdate, hm:curtain)  a FrontRow admin, the
//                  theater's manager, or a manager ticket for this house.
//   everything else (seats, chat, reactions, WebRTC relay)  anyone.
//
// The check runs once per connection, on the first stage or house event, so
// an audience page costs nothing. A ticket is looked up with purpose 'check',
// which changes nothing (no use counted, no attendance row).
//
// Mode (FRONTROW_SOCKET_AUTH): 'log' lets every event through and logs the
// ones that would be refused; 'enforce' refuses them; 'off' skips the check.
// The default is 'log', so the server can go out before every page sends
// its credentials, and 'enforce' is a one-line env change after that.

import { createHash } from 'node:crypto';

export const NEEDS = Object.freeze({
  'artist-go-live': 'stage',
  'performer:goLive': 'stage',
  'artist-end-show': 'stage',
  'performer:goOffstage': 'stage',
  'performer:position': 'stage',
  'performer:spotlight': 'stage',
  'start-countdown': 'stage',
  'stop-countdown': 'stage',
  'reset-show': 'stage',
  'backstage:join': 'stage',
  'hm:configUpdate': 'house',
  'hm:curtain': 'house',
});

export const MODES = ['off', 'log', 'enforce'];

export function modeFrom(env) {
  const m = String((env && env.FRONTROW_SOCKET_AUTH) || '').trim().toLowerCase();
  return MODES.includes(m) ? m : 'log';
}

const CODE = /^[A-Za-z0-9_-]{8,128}$/;
const DEVICE = /^[A-Za-z0-9_-]{16,128}$/;
const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');

/** Nobody: the answer for a page with no credentials, or one that did not check out. */
export const NOBODY = Object.freeze({ admin: false, manager: false, performer: false, label: 'anonymous' });

/** May `who` send an event that needs `need`? */
export function permits(who, need) {
  if (!need) return true;
  if (!who) return false;
  if (need === 'stage') return !!(who.admin || who.performer);
  if (need === 'house') return !!(who.admin || who.manager);
  return false;
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise((resolve) => { t = setTimeout(() => resolve(null), ms); }),
  ]);
}

/**
 * Work out who a socket is, from its handshake auth and its house.
 * auth: {bearer?, ticket?, device?}; scope: {venue, room}.
 * deps: {getUser, isAdmin, rpc} as built for the token mint.
 * Never throws; a failure is NOBODY.
 */
export async function resolveSocketAuth(auth, scope, deps, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const a = auth && typeof auth === 'object' ? auth : {};
  const who = { admin: false, manager: false, performer: false, label: 'anonymous' };
  const work = (async () => {
    if (typeof a.bearer === 'string' && a.bearer && deps.getUser) {
      const user = await deps.getUser(a.bearer).catch(() => null);
      if (user) {
        who.label = user.email || user.id;
        if (deps.isAdmin && (await deps.isAdmin(user).catch(() => false))) who.admin = true;
        else if (deps.rpc && scope) {
          const r = await deps.rpc('frontrow_ticket_can_manage', { user_id: user.id, venue_id: scope.venue }).catch(() => null);
          if (r && (r.admin || r.manager)) {
            who.manager = true;
            if (r.admin) who.admin = true;
          }
        }
      }
    }
    if (!who.admin && CODE.test(a.ticket || '') && DEVICE.test(a.device || '') && deps.rpc && scope) {
      const r = await deps.rpc('frontrow_ticket_redeem', {
        code_hash: sha256(a.ticket), device_hash: sha256(a.device), purpose: 'check',
        venue_id: scope.venue, room_id: scope.room,
      }).catch(() => null);
      if (r && r.ok && r.ticket) {
        if (r.ticket.role === 'performer') who.performer = true;
        if (r.ticket.role === 'manager') who.manager = true;
        if (who.label === 'anonymous') who.label = `ticket:${r.ticket.id}`;
      }
    }
    return who;
  })().catch(() => null);
  const got = await withTimeout(work, timeoutMs);
  return got || { ...NOBODY };
}

/**
 * The per-packet gate for one socket: use as socket.use(gate).
 * resolve(): Promise<who>, called at most once (the caller caches it).
 * onRefuse(event, need, who, enforced): log or tell the page.
 */
export function makeGate({ mode, resolve, onRefuse }) {
  let whoP = null;
  return (packet, next) => {
    const event = Array.isArray(packet) ? packet[0] : undefined;
    const need = NEEDS[event];
    if (!need || mode === 'off') return next();
    if (!whoP) whoP = Promise.resolve().then(resolve).catch(() => ({ ...NOBODY }));
    whoP.then((who) => {
      if (permits(who, need)) return next();
      const enforced = mode === 'enforce';
      try { onRefuse && onRefuse(event, need, who, enforced); } catch { /* logging only */ }
      if (enforced) return; // dropped: the handler never runs
      next();
    });
  };
}
