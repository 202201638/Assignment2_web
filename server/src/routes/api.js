import { Router } from "express";
import { verifyIdToken } from "../middleware/verifyFirebase.js";
import { User } from "../models/User.js";
import { chatKey, listMessages, redis, presenceKey, popOneMessageAtomic } from "../redisClient.js";
import { config } from "../config.js";
import { isMfaPending } from "../mfa.js";

async function authReq(req, res, next) {
  try {
    const idToken = req.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (!idToken) return res.status(401).json({ error: "Unauthorized" });
    const decoded = await verifyIdToken(idToken);
    req.firebaseUser = decoded;
    if (config.mfaEnabled && (await isMfaPending(decoded.uid))) {
      return res.status(403).json({ error: "MFA_PENDING", message: "Complete SMS verification first" });
    }
    next();
  } catch (e) {
    return res.status(401).json({ error: "Invalid token" });
  }
}

export function createApiRouter() {
  const r = Router();
  r.use(authReq);

  r.get("/users", async (_req, res) => {
    const users = await User.find({}, { uid: 1, displayName: 1, photoURL: 1 }).lean();
    res.json({ users });
  });

  r.get("/chat/:peerUid/history", async (req, res) => {
    const self = req.firebaseUser.uid;
    const peer = req.params.peerUid;
    const key = chatKey(self, peer);
    const rows = await listMessages(key);
    const messages = rows.map((r) => {
      try {
        return JSON.parse(r);
      } catch {
        return { raw: r };
      }
    });
    res.json({ key, ttlSeconds: config.chatTtlSeconds, messages });
  });

  /** Bonus: read-once — atomically pop oldest message */
  r.post("/chat/:peerUid/read-once", async (req, res) => {
    const self = req.firebaseUser.uid;
    const peer = req.params.peerUid;
    const key = chatKey(self, peer);
    const popped = await popOneMessageAtomic(key);
    if (!popped) return res.json({ message: null });
    let message;
    try {
      message = JSON.parse(popped);
    } catch {
      message = { raw: popped };
    }
    res.json({ message });
  });

  r.get("/presence", async (_req, res) => {
    const users = await User.find({}, { uid: 1, displayName: 1 }).lean();
    const out = [];
    for (const u of users) {
      const v = await redis.get(presenceKey(u.uid));
      out.push({ ...u, active: v === "1" });
    }
    res.json({ presence: out });
  });

  r.get("/config", (_req, res) => {
    res.json({ chatTtlSeconds: config.chatTtlSeconds });
  });

  return r;
}
