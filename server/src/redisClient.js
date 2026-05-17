import Redis from "ioredis";
import { config } from "./config.js";

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });

export function chatKey(uidA, uidB) {
  const [a, b] = [uidA, uidB].sort();
  return `chat:${a}_${b}`;
}

export function presenceKey(uid) {
  return `presence:${uid}`;
}

export function mfaStateKey(uid) {
  return `mfa:state:${uid}`;
}

export async function appendMessage(chatKeyName, payloadJson) {
  const multi = redis.multi();
  multi.rpush(chatKeyName, payloadJson);
  multi.expire(chatKeyName, config.chatTtlSeconds);
  await multi.exec();
}

export async function listMessages(chatKeyName) {
  return redis.lrange(chatKeyName, 0, -1);
}

/** Bonus: MULTI/EXEC — read head + remove in one atomic step (read-once) */
export async function popOneMessageAtomic(chatKeyName) {
  const multi = redis.multi();
  multi.lindex(chatKeyName, 0);
  multi.lpop(chatKeyName);
  const res = await multi.exec();
  const value = res[0][1] ?? res[1][1];
  return value;
}
