import dotenv from "dotenv";

dotenv.config();

function buildRedisUrl() {
  if (process.env.REDIS_URL) return process.env.REDIS_URL;
  const host = process.env.REDIS_HOST || "127.0.0.1";
  const port = process.env.REDIS_PORT || "6379";
  const password = process.env.REDIS_PASSWORD?.trim();
  if (password) {
    return `redis://:${encodeURIComponent(password)}@${host}:${port}`;
  }
  return `redis://${host}:${port}`;
}

const chatTtl =
  Number(process.env.MESSAGE_TTL) ||
  Number(process.env.CHAT_TTL_SECONDS) ||
  120;

function parseCorsOrigin() {
  const raw =
    process.env.CORS_ORIGIN ||
    "http://localhost:3000,http://localhost:3001";
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length === 1 ? list[0] : list;
}

export const config = {
  nodeEnv: process.env.NODE_ENV || "development",
  port: Number(process.env.PORT) || 4000,
  mongoUri:
    process.env.MONGODB_URI || "mongodb://127.0.0.1:27018/ghost_messenger",
  redisUrl: buildRedisUrl(),
  chatTtlSeconds: chatTtl,
  corsOrigin: parseCorsOrigin(),
  mfaEnabled: process.env.MFA_ENABLED === "true",
  twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || "",
  twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || "",
  twilioVerifySid:
    process.env.TWILIO_VERIFY_SERVICE_SID ||
    process.env.TWILIO_VERIFY_SERVICE_ID ||
    "",
  mfaPhoneE164:
    process.env.MFA_PHONE_E164 || process.env.TWILIO_PHONE_NUMBER || "",
  mfaOtpTtlSeconds: Number(process.env.MFA_OTP_TTL_SECONDS) || 300,
};
