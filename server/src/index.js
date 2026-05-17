import http from "http";
import express from "express";
import cors from "cors";
import { Server } from "socket.io";
import mongoose from "mongoose";
import Redis from "ioredis";
import { config } from "./config.js";
import { initFirebaseAdmin, verifyIdToken } from "./middleware/verifyFirebase.js";
import { createAuthRouter } from "./routes/auth.js";
import { createApiRouter } from "./routes/api.js";
import {
  redis,
  chatKey,
  appendMessage,
  listMessages,
  presenceKey,
} from "./redisClient.js";
import { emitPulse, pulseGhostPurged, pulseRedisCreated } from "./pulse.js";
import { User } from "./models/User.js";
import { isMfaPending } from "./mfa.js";

initFirebaseAdmin();

await mongoose.connect(config.mongoUri);

const app = express();
app.use(cors({ origin: config.corsOrigin, credentials: true }));
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: config.corsOrigin, credentials: true },
});

app.use("/auth", createAuthRouter(io));
app.use("/api", createApiRouter());

app.get("/", (_req, res) => {
  res.type("html").send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Ghost Messenger API</title></head>
<body style="font-family:system-ui,sans-serif;max-width:36rem;margin:2rem auto;line-height:1.5">
  <h1>Hybrid Ephemeral Messenger — API</h1>
  <p>This port serves <strong>Express + Socket.io</strong> only. There is no web UI here.</p>
  <p>Open the <strong>Next.js</strong> app instead (usually <a href="http://localhost:3000">http://localhost:3000</a> or <a href="http://localhost:3001">http://localhost:3001</a>).</p>
  <ul>
    <li><a href="/health"><code>GET /health</code></a> — readiness</li>
    <li><code>POST /auth/login</code> — Firebase ID token</li>
    <li><code>GET /api/users</code> — requires Bearer token</li>
  </ul>
</body></html>`);
});

app.get("/health", (_req, res) => res.json({ ok: true }));

const keyspaceSub = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
keyspaceSub.on("error", (e) => console.error("Redis sub error", e));

async function setupKeyspace() {
  try {
    await keyspaceSub.subscribe("__keyevent@0__:expired");
    keyspaceSub.on("message", (channel, expiredKey) => {
      if (!expiredKey.startsWith("chat:")) return;
      const [a, b] = expiredKey.split(":").slice(1).sort();
      
      // Enhanced logging for memory purge
      console.log(`[GHOST] Redis key expired and purged: ${expiredKey}`);
      console.log(`[GHOST] Memory freed for chat between users: ${a} and ${b}`);
      
      io.to(`user:${a}`).emit("chat:wipe", { key: expiredKey });
      io.to(`user:${b}`).emit("chat:wipe", { key: expiredKey });
      pulseGhostPurged(io, [a, b], expiredKey);
      
      // Additional detailed logging
      emitPulse(io, a, "GHOST", `Redis memory purged: key '${expiredKey}' expired and was removed`);
      emitPulse(io, b, "GHOST", `Redis memory purged: key '${expiredKey}' expired and was removed`);
    });
  } catch (e) {
    console.warn("Keyspace subscribe failed — enable notify-keyspace-events Ex on Redis", e);
  }
}

await setupKeyspace();

async function broadcastPresence() {
  try {
    const users = await User.find({}, { uid: 1, displayName: 1 }).lean();
    const presence = [];
    for (const u of users) {
      const v = await redis.get(presenceKey(u.uid));
      presence.push({ uid: u.uid, displayName: u.displayName, active: v === "1" });
    }
    io.emit("presence:list", { presence });
  } catch (e) {
    console.error("broadcastPresence", e);
  }
}

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error("auth_missing"));
    const decoded = await verifyIdToken(token);
    socket.data.uid = decoded.uid;
    socket.data.name = decoded.name || decoded.email || "User";
    if (config.mfaEnabled && (await isMfaPending(decoded.uid))) {
      return next(new Error("mfa_pending"));
    }
    next();
  } catch (e) {
    next(new Error("auth_invalid"));
  }
});

io.on("connection", async (socket) => {
  const uid = socket.data.uid;
  const name = socket.data.name;

  socket.join(`pulse:${uid}`);
  socket.join(`user:${uid}`);

  await redis.set(presenceKey(uid), "1");
  await broadcastPresence();
  emitPulse(io, uid, "SOCKET", `Connected as ${name} (${uid.slice(0, 8)}…).`);

  try {
    const u = await User.findOne({ uid });
    const dn = u?.displayName || name;
    emitPulse(io, uid, "AUTH", `Token verified for ${uid.slice(0, 12)}… (${dn}).`);
  } catch {
    emitPulse(io, uid, "AUTH", `Token verified for ${uid.slice(0, 12)}….`);
  }

  socket.on("chat:join", async ({ peerUid }, cb) => {
    if (!peerUid) {
      cb?.({ ok: false });
      return;
    }
    // Allow self-chat for testing
    if (peerUid === uid) {
      cb?.({ ok: true, key: chatKey(uid, peerUid), messages: [], ttlSeconds: config.chatTtlSeconds });
      return;
    }
    const key = chatKey(uid, peerUid);
    const room = `chatroom:${key}`;
    socket.join(room);
    emitPulse(
      io,
      uid,
      "SOCKET",
      `Joined private room for ${peerUid.slice(0, 8)}… (${room}).`
    );
    const rows = await listMessages(key);
    const messages = rows.map((r) => {
      try {
        return JSON.parse(r);
      } catch {
        return { text: r, fromUid: "?", fromName: "?" };
      }
    });
    cb?.({ ok: true, key, messages, ttlSeconds: config.chatTtlSeconds });
  });

  socket.on("chat:send", async ({ peerUid, text, encrypted }, cb) => {
    try {
      if (!peerUid || typeof text !== "string") {
        cb?.({ ok: false, error: "invalid" });
        return;
      }
      // Allow self-chat for testing
      const key = chatKey(uid, peerUid);
      const existed = await redis.exists(key);
      const payload = {
        fromUid: uid,
        fromName: socket.data.name,
        text,
        encrypted: !!encrypted,
        at: Date.now(),
      };
      
      console.log(`[REDIS] Processing message for key: ${key}`);
      console.log(`[REDIS] Key existed before: ${existed}`);
      console.log(`[REDIS] Message length: ${text.length} chars`);
      console.log(`[REDIS] Encrypted: ${!!encrypted}`);
      
      await appendMessage(key, JSON.stringify(payload));
      
      if (!existed) {
        console.log(`[REDIS] Created new key with TTL: ${config.chatTtlSeconds}s`);
        pulseRedisCreated(io, uid, key, config.chatTtlSeconds);
        pulseRedisCreated(io, peerUid, key, config.chatTtlSeconds);
      } else {
        console.log(`[REDIS] Appended to existing key`);
      }
      io.to(`user:${peerUid}`).emit("chat:message", payload);
      io.to(`user:${uid}`).emit("chat:message", payload);
      cb?.({ ok: true, key });
    } catch (e) {
      console.error(e);
      cb?.({ ok: false, error: String(e.message) });
    }
  });

  socket.on("chat:typing", ({ peerUid, isTyping }) => {
    if (peerUid && peerUid !== uid) {
      io.to(`user:${peerUid}`).emit("chat:typing", { uid, isTyping });
    }
  });

  socket.on("disconnect", async () => {
    await redis.del(presenceKey(uid));
    await broadcastPresence();
  });

  socket.on("user:update-profile", async ({ displayName, status }, cb) => {
    try {
      await User.findOneAndUpdate(
        { uid },
        { 
          displayName: displayName || socket.data.name,
          status: status || 'online',
          lastSeen: new Date()
        },
        { upsert: true }
      );
      await broadcastPresence();
      emitPulse(io, uid, "PROFILE", `Profile updated: ${displayName || socket.data.name}`);
      cb?.({ ok: true });
    } catch (e) {
      console.error("[PROFILE] Update error:", e);
      cb?.({ ok: false, error: String(e.message) });
    }
  });

  socket.on("chat:wipe", async ({ peerUid }, cb) => {
    try {
      const key = chatKey(uid, peerUid);
      console.log(`[WIPE] Manual wipe requested by ${uid} for key: ${key}`);
      await redis.del(key);
      io.to(`user:${peerUid}`).emit("chat:wipe", { key });
      io.to(`user:${uid}`).emit("chat:wipe", { key });
      emitPulse(io, uid, "GHOST", `Chat wiped manually: key '${key}' removed`);
      emitPulse(io, peerUid, "GHOST", `Chat wiped by peer: key '${key}' removed`);
      cb?.({ ok: true });
    } catch (e) {
      console.error("[WIPE] Error:", e);
      cb?.({ ok: false, error: String(e.message) });
    }
  });

  // Group chat handlers
  socket.on("group:create", async ({ groupId, members }, cb) => {
    try {
      console.log(`[GROUP] Creating group ${groupId} with members: ${members.join(", ")}`);
      
      // Join all members to the group room
      members.forEach(memberUid => {
        io.to(`user:${memberUid}`).emit("group:created", { groupId, members });
      });
      
      // Join socket to group room
      socket.join(groupId);
      
      emitPulse(io, uid, "GROUP", `Group ${groupId} created with ${members.length} members`);
      cb?.({ ok: true, groupId });
    } catch (e) {
      console.error("[GROUP] Create error:", e);
      cb?.({ ok: false, error: String(e.message) });
    }
  });

  socket.on("group:message", async ({ groupId, text, encrypted, fromName, at }, cb) => {
    try {
      const payload = {
        fromUid: uid,
        fromName: fromName || socket.data.name,
        text,
        encrypted: !!encrypted,
        at: at || Date.now(),
        groupId
      };
      
      console.log(`[GROUP] Message to ${groupId} from ${uid}: "${text}"`);
      
      // Send to all members in the group room
      io.to(groupId).emit("group:message", payload);
      
      emitPulse(io, uid, "GROUP", `Group message sent to ${groupId}`);
      cb?.({ ok: true });
    } catch (e) {
      console.error("[GROUP] Message error:", e);
      cb?.({ ok: false, error: String(e.message) });
    }
  });

  socket.on("group:join", async ({ groupId }, cb) => {
    try {
      console.log(`[GROUP] ${uid} joining group ${groupId}`);
      socket.join(groupId);
      emitPulse(io, uid, "GROUP", `Joined group ${groupId}`);
      cb?.({ ok: true });
    } catch (e) {
      console.error("[GROUP] Join error:", e);
      cb?.({ ok: false, error: String(e.message) });
    }
  });
});

server.listen(config.port, () => {
  console.log(`Ghost server on http://localhost:${config.port}`);
});

