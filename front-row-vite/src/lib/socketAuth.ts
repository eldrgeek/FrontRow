import { tokenRequestHeaders } from './ticketPass';

/**
 * socket.io's handshake `auth`, as a callback so each (re)connect reads the
 * current sign-in. frontrow-server checks it before it lets a page drive the
 * stage or the house (server/socket-auth.mjs): the same ticket, device and
 * sign-in the LiveKit token mint takes. An audience page may send it too;
 * the server looks only when the page asks to do something on stage.
 */
export function socketAuth(): (cb: (data: Record<string, string>) => void) => void {
  return (cb) => {
    tokenRequestHeaders()
      .then((h) => {
        const a: Record<string, string> = {};
        if (h.Authorization) a.bearer = h.Authorization;
        if (h['X-Frontrow-Ticket']) a.ticket = h['X-Frontrow-Ticket'];
        if (h['X-Frontrow-Device']) a.device = h['X-Frontrow-Device'];
        cb(a);
      })
      .catch(() => cb({}));
  };
}
