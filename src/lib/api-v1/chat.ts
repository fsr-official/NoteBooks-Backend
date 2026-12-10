import "server-only";

import { createHash } from "node:crypto";
import { Ratelimit } from "@upstash/ratelimit";
import { ApiFailure, readJsonBody } from "./errors";
import { getRedisClient } from "./redis";
import {
  BODY_LIMIT_BYTES,
  CACHE_CONTROL,
  CACHE_TTL_SECONDS,
  CHAT_LIMITS,
  CHAT_RATE_POLICIES,
} from "@/lib/limits";

const CHAT_ROOMS = new Set(["global"]);
const CHAT_MAX_LENGTH = CHAT_LIMITS.maxLength;
const CHAT_MAX_BODY_BYTES = BODY_LIMIT_BYTES.chat;
const CHAT_PAGE_SIZE = CHAT_LIMITS.pageSize;
const CHAT_MAX_STORED = CHAT_LIMITS.maxStored;
const CHAT_COOLDOWN_MS = CHAT_LIMITS.cooldownMs;
const CHAT_TTL_SECONDS = CACHE_TTL_SECONDS.chat;
const CHAT_PREFIX = "notebooks:chat:v1";
const CHAT_POST_MESSAGE_SCRIPT = `
local seq = redis.call("INCR", KEYS[1])
redis.call("ZADD", KEYS[2], seq, '{"seq":' .. seq .. ',' .. ARGV[1] .. '}')
local excess = redis.call("ZCARD", KEYS[2]) - tonumber(ARGV[2])
if excess > 0 then
  redis.call("ZREMRANGEBYRANK", KEYS[2], 0, excess - 1)
end
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[3]))
redis.call("EXPIRE", KEYS[2], tonumber(ARGV[3]))
return seq
`;
const chatRateLimiters = new Map<string, Ratelimit>();

type ChatMessage = {
  seq: number;
  room: string;
  accountId: string;
  userName: string;
  text: string;
  createdAt: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertRoom(room: string): void {
  if (!CHAT_ROOMS.has(room)) {
    throw new ApiFailure(404, "NOT_FOUND", "The requested chat room was not found.");
  }
}

function parseCursor(request: Request): number | null {
  const values = new URL(request.url).searchParams.getAll("after");
  if (values.length > 1) {
    throw new ApiFailure(400, "BAD_REQUEST", "The after cursor is invalid.");
  }
  if (values.length === 0) return null;
  if (!/^\d{1,16}$/.test(values[0])) {
    throw new ApiFailure(400, "BAD_REQUEST", "The after cursor must be a non-negative integer.");
  }
  const after = Number(values[0]);
  if (!Number.isSafeInteger(after)) {
    throw new ApiFailure(400, "BAD_REQUEST", "The after cursor must be a non-negative integer.");
  }
  return after;
}

function parseStoredMessage(value: unknown): ChatMessage | null {
  let candidate = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(candidate)
    || typeof candidate.seq !== "number"
    || !Number.isSafeInteger(candidate.seq)
    || candidate.seq < 1
    || candidate.room !== "global"
    || typeof candidate.accountId !== "string"
    || typeof candidate.userName !== "string"
    || typeof candidate.text !== "string"
    || typeof candidate.createdAt !== "number"
    || !Number.isFinite(candidate.createdAt)) {
    return null;
  }
  return candidate as unknown as ChatMessage;
}

function publicMessage(message: ChatMessage) {
  return {
    seq: message.seq,
    userName: message.userName,
    text: message.text,
    createdAt: message.createdAt,
  };
}

function validateChatText(value: unknown): string {
  if (typeof value !== "string") {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Message text is required.");
  }
  const text = value
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text.length < 1) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Message cannot be empty.");
  }
  if ([...text].length > CHAT_MAX_LENGTH) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Messages can be at most 500 characters.");
  }
  return text;
}

function messageKeys(room: string) {
  return {
    sequence: `${CHAT_PREFIX}:${room}:seq`,
    messages: `${CHAT_PREFIX}:${room}:messages`,
  };
}

function hashAccountId(accountId: string): string {
  return createHash("sha256").update(accountId).digest("hex");
}

async function consumeChatRateLimit(accountHash: string): Promise<void> {
  let results;
  try {
    results = await Promise.all(CHAT_RATE_POLICIES.map(async (policy) => {
      const key = policy.window;
      let limiter = chatRateLimiters.get(key);
      if (!limiter) {
        limiter = new Ratelimit({
          redis: getRedisClient(),
          limiter: Ratelimit.slidingWindow(policy.limit, policy.window),
          prefix: `notebooks:chat-rate-limit:v1:${policy.window.replaceAll(" ", "-")}`,
        });
        chatRateLimiters.set(key, limiter);
      }
      return limiter.limit(accountHash);
    }));
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Chat protection is temporarily unavailable.");
  }
  if (results.some((result) => result.reason === "timeout")) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Chat protection is temporarily unavailable.");
  }
  const rejected = results.find((result) => !result.success);
  if (rejected) {
    throw new ApiFailure(429, "RATE_LIMITED", "The chat message limit has been reached.", {
      "Retry-After": String(Math.max(1, Math.ceil((rejected.reset - Date.now()) / 1_000))),
    });
  }
}

async function acquireChatCooldown(accountId: string): Promise<void> {
  const key = `${CHAT_PREFIX}:cooldown:${hashAccountId(accountId)}`;
  let acquired: string | null;
  try {
    acquired = await getRedisClient().set(key, "1", { nx: true, px: CHAT_COOLDOWN_MS });
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Chat protection is temporarily unavailable.");
  }
  if (acquired === "OK") return;

  let remainingMs: number;
  try {
    remainingMs = await getRedisClient().pttl(key);
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Chat protection is temporarily unavailable.");
  }
  throw new ApiFailure(429, "RATE_LIMITED", "You are sending messages too quickly.", {
    "Retry-After": String(Math.max(1, Math.ceil((remainingMs > 0 ? remainingMs : CHAT_COOLDOWN_MS) / 1_000))),
  });
}

async function listMessages(room: string, after: number | null): Promise<ChatMessage[]> {
  const redis = getRedisClient();
  const key = messageKeys(room).messages;
  let raw: unknown[];
  try {
    if (after === null) {
      raw = (await redis.zrange(key, 0, CHAT_PAGE_SIZE - 1, { rev: true })).reverse();
    } else if (after === Number.MAX_SAFE_INTEGER) {
      raw = [];
    } else {
      raw = await redis.zrange(key, after + 1, "+inf", {
        byScore: true,
        offset: 0,
        count: CHAT_PAGE_SIZE,
      });
    }
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Chat is temporarily unavailable.");
  }
  return raw.flatMap((item) => {
    const message = parseStoredMessage(item);
    return message ? [message] : [];
  });
}

async function storeMessage(input: {
  room: string;
  accountId: string;
  userName: string;
  text: string;
}): Promise<ChatMessage> {
  const body = { ...input, createdAt: Date.now() };
  const keys = messageKeys(input.room);
  let seq: unknown;
  try {
    seq = await getRedisClient().eval(
      CHAT_POST_MESSAGE_SCRIPT,
      [keys.sequence, keys.messages],
      [JSON.stringify(body).slice(1, -1), String(CHAT_MAX_STORED), String(CHAT_TTL_SECONDS)],
    );
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Chat is temporarily unavailable.");
  }
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Chat is temporarily unavailable.");
  }
  return { seq, ...body };
}

export async function getChatMessages(request: Request, room: string): Promise<Response> {
  assertRoom(room);
  const messages = await listMessages(room, parseCursor(request));
  return Response.json({ messages: messages.map(publicMessage) }, {
    headers: { "Cache-Control": CACHE_CONTROL.chat },
  });
}

export async function postChatMessage(
  request: Request,
  room: string,
  account: { accountId: string; userName: string },
): Promise<Response> {
  assertRoom(room);
  const body = await readJsonBody(request, CHAT_MAX_BODY_BYTES);
  if (!isRecord(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, "text")) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "The request does not match the required schema.");
  }
  const text = validateChatText(body.text);
  const accountHash = hashAccountId(account.accountId);
  await acquireChatCooldown(account.accountId);
  await consumeChatRateLimit(accountHash);
  const message = await storeMessage({
    room,
    accountId: account.accountId,
    userName: account.userName,
    text,
  });
  return Response.json({ message: publicMessage(message) }, {
    status: 201,
    headers: { "Cache-Control": CACHE_CONTROL.noStore },
  });
}
