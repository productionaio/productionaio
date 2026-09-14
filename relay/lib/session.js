'use strict';
const scopes = require('./scopes');
async function active(identity, denylist, now = Date.now()) {
  if (identity?.mode === 'secret') return true;
  if (identity?.mode !== 'jwt' || !Number.isFinite(identity.exp) || now >= identity.exp * 1000) return false;
  return !(await denylist.isRevoked(identity.jti));
}
function permitted(identity, kind, bridge) {
  if (identity?.mode === 'secret') return true;
  if (identity?.mode !== 'jwt') return false;
  return kind === 'bridge' ? scopes.canRegisterBridge(identity.claims).ok
    : !!bridge && scopes.canJoinBridge(identity.claims, bridge).ok;
}
// Serialize asynchronous checks in arrival order, with bounded pending work.
function receive(ws, handler) {
  let queue = Promise.resolve(), pending = 0;
  ws.on('message', raw => {
    if (++pending > 64) { ws.close(1008, 'Too many pending messages'); pending--; return; }
    queue = queue.then(() => { if (ws.readyState === 1) return handler(raw); })
      .catch(() => { ws.close(1011, 'Session validation failed'); })
      .finally(() => { pending--; });
  });
}
module.exports = { active, permitted, receive };
