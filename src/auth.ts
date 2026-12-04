export const SESSION_COOKIE_NAME = "wn_session";
export const SESSION_MAX_AGE_SECONDS = 90 * 24 * 3600;
const PBKDF2_ITERATIONS = 100_000;

const encoder = new TextEncoder();

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function randomHex(numBytes: number): string {
  const bytes = new Uint8Array(numBytes);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function constantTimeEqualText(a: string, b: string): boolean {
  return constantTimeEqual(encoder.encode(a), encoder.encode(b));
}

async function derivePbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 6) {
    throw new Error("密码长度至少需要 6 位");
  }
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const derived = await derivePbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toHex(salt)}$${toHex(derived)}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") {
    return false;
  }
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > PBKDF2_ITERATIONS) {
    return false;
  }
  const salt = fromHex(parts[2]);
  const expected = fromHex(parts[3]);
  if (!salt || !expected) {
    return false;
  }
  const derived = await derivePbkdf2(password, salt, iterations);
  return constantTimeEqual(derived, expected);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return new Uint8Array(sig);
}

export async function createSessionToken(
  userId: string,
  secret: string,
  maxAgeSeconds = SESSION_MAX_AGE_SECONDS,
  nowSec?: number,
): Promise<string> {
  const issuedAt = Math.floor(nowSec ?? Date.now() / 1000);
  const expiresAt = issuedAt + maxAgeSeconds;
  const payload = `${userId}.${expiresAt}`;
  const sig = await hmacSha256(secret, payload);
  return `${payload}.${toBase64Url(sig)}`;
}

export async function verifySessionToken(
  token: string,
  secret: string,
  nowSec?: number,
): Promise<string | null> {
  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;
  const [userId, expStr, sigB64] = parts;
  if (!userId || !/^\d+$/.test(expStr)) return null;
  const expiresAt = Number(expStr);
  const currentSec = Math.floor(nowSec ?? Date.now() / 1000);
  if (currentSec >= expiresAt) return null;

  const payload = `${userId}.${expiresAt}`;
  const expectedSig = toBase64Url(await hmacSha256(secret, payload));
  if (!constantTimeEqualText(sigB64, expectedSig)) return null;
  return userId;
}
