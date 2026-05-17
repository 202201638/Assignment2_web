export function pulseMessage(tag, text) {
  const ts = Date.now();
  return { tag, text, ts };
}

export function formatPulseLine(p) {
  return `[${p.tag}]: ${p.text}`;
}

export function emitPulse(io, uid, tag, text) {
  if (!uid || !io) return;
  const payload = pulseMessage(tag, text);
  io.to(`pulse:${uid}`).emit("system:pulse", payload);
}

export function pulseRedisCreated(io, uid, key, ttlSec) {
  emitPulse(io, uid, "REDIS", `Key '${key}' created (TTL: ${ttlSec}s).`);
}

export function pulseGhostPurged(io, uids, key) {
  const msg = `TTL reached 0. Redis memory purged for '${key}'.`;
  for (const uid of uids) {
    emitPulse(io, uid, "GHOST", msg);
  }
}
