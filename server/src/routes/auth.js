import { Router } from "express";
import { verifyIdToken } from "../middleware/verifyFirebase.js";
import { User } from "../models/User.js";
import {
  startMfaChallenge,
  verifyMfaCode,
  mfaRequiredButNotConfigured,
} from "../mfa.js";
import { config } from "../config.js";

function loginPayload(user) {
  return {
    user: {
      uid: user.uid,
      displayName: user.displayName,
      photoURL: user.photoURL,
    },
    chatTtlSeconds: config.chatTtlSeconds,
  };
}

export function createAuthRouter(io) {
  const r = Router();

  r.post("/login", async (req, res) => {
    try {
      const idToken = req.body?.idToken || req.headers.authorization?.replace(/^Bearer\s+/i, "");
      if (!idToken) {
        return res.status(401).json({ error: "Missing id token" });
      }

      const decoded = await verifyIdToken(idToken);
      const uid = decoded.uid;
      const displayName = decoded.name || decoded.email || "User";
      const photoURL = decoded.picture || "";

      let user = await User.findOne({ uid });
      if (!user) {
        user = await User.create({ uid, displayName, photoURL });
      } else {
        user.displayName = displayName;
        user.photoURL = photoURL;
        await user.save();
      }

      if (config.mfaEnabled) {
        if (mfaRequiredButNotConfigured()) {
          return res.status(500).json({
            error: "MFA enabled but Twilio env vars incomplete",
          });
        }
        const mfa = await startMfaChallenge(io, uid);
        return res.json({
          ...loginPayload(user),
          mfaPending: mfa.pending,
        });
      }

      return res.json({ ...loginPayload(user), mfaPending: false });
    } catch (e) {
      console.error(e);
      return res.status(401).json({ error: "Invalid token", detail: String(e.message) });
    }
  });

  r.post("/mfa/verify", async (req, res) => {
    try {
      const idToken = req.body?.idToken;
      const code = req.body?.code;
      if (!idToken || !code) {
        return res.status(400).json({ error: "idToken and code required" });
      }
      const decoded = await verifyIdToken(idToken);
      const ok = await verifyMfaCode(io, decoded.uid, String(code).trim());
      if (!ok) return res.status(401).json({ error: "MFA failed" });
      const user = await User.findOne({ uid: decoded.uid });
      if (!user) return res.status(404).json({ error: "User not found" });
      return res.json({ ...loginPayload(user), mfaPending: false });
    } catch (e) {
      console.error(e);
      return res.status(401).json({ error: String(e.message) });
    }
  });

  return r;
}
