import twilio from "twilio";
import { config } from "./config.js";
import { redis, mfaStateKey } from "./redisClient.js";
import { emitPulse } from "./pulse.js";

let twilioClient = null;

function getTwilio() {
  if (!config.twilioAccountSid || !config.twilioAuthToken) return null;
  if (!twilioClient) {
    twilioClient = twilio(config.twilioAccountSid, config.twilioAuthToken);
  }
  return twilioClient;
}

export async function startMfaChallenge(io, uid) {
  const client = getTwilio();
  if (!client || !config.twilioVerifySid || !config.mfaPhoneE164) {
    return { pending: false, reason: "not_configured" };
  }

  const verification = await client.verify.v2
    .services(config.twilioVerifySid)
    .verifications.create({ to: config.mfaPhoneE164, channel: "sms" });

  await redis.set(
    mfaStateKey(uid),
    JSON.stringify({ sid: verification.sid, status: "PENDING_MFA" }),
    "EX",
    config.mfaOtpTtlSeconds
  );

  const masked =
    config.mfaPhoneE164.length > 8
      ? `${config.mfaPhoneE164.slice(0, 4)}XXXXX${config.mfaPhoneE164.slice(-2)}`
      : "+20XXXXX…";
  emitPulse(io, uid, "TWILIO", `MFA Challenge dispatched to ${masked}.`);
  emitPulse(io, uid, "AUTH", "Awaiting SMS code verification.");

  return { pending: true, sid: verification.sid };
}

export async function verifyMfaCode(io, uid, code) {
  const client = getTwilio();
  const raw = await redis.get(mfaStateKey(uid));
  if (!raw) {
    emitPulse(io, uid, "AUTH", "MFA session expired or missing.");
    return false;
  }
  if (!client || !config.twilioVerifySid) return false;

  const check = await client.verify.v2
    .services(config.twilioVerifySid)
    .verificationChecks.create({ to: config.mfaPhoneE164, code });

  if (check.status !== "approved") {
    emitPulse(io, uid, "TWILIO", "SMS code invalid or expired.");
    return false;
  }

  await redis.del(mfaStateKey(uid));
  emitPulse(io, uid, "TWILIO", "SMS Code Verified. Session promoted to SECURE.");
  return true;
}

export async function isMfaPending(uid) {
  const raw = await redis.get(mfaStateKey(uid));
  if (!raw) return false;
  try {
    const o = JSON.parse(raw);
    return o.status === "PENDING_MFA";
  } catch {
    return !!raw;
  }
}

export function mfaRequiredButNotConfigured() {
  return (
    config.mfaEnabled &&
    (!config.twilioAccountSid ||
      !config.twilioAuthToken ||
      !config.twilioVerifySid ||
      !config.mfaPhoneE164)
  );
}
