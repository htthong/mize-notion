const SESSION_AAD = new TextEncoder().encode("mize-session-v1");
const AES_INFO = new TextEncoder().encode("mize-session-aes-256-gcm-v1");
const HMAC_INFO = new TextEncoder().encode("mize-oauth-state-hmac-v1");
const HKDF_SALT = new TextEncoder().encode("mize-notion-cloudflare-web-v1");
const IV_BYTES = 12;
const DEFAULT_STATE_TTL_MS = 10 * 60 * 1000;

export interface GithubSessionPayload {
  v: 1;
  role?: "github";
  login: string;
  name?: string;
  avatarUrl?: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  issuedAt: number;
}

export interface GuestSessionPayload {
  v: 1;
  role: "guest";
  login: "guest";
  name: "Guest";
  codeHash: string;
  issuedAt: number;
  expiresAt: number;
}

export type EncryptedSessionPayload = GithubSessionPayload | GuestSessionPayload;

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function sha256Bytes(input: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return new Uint8Array(digest);
}

export async function sha256Base64Url(input: string): Promise<string> {
  return bytesToBase64Url(await sha256Bytes(input));
}

export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  return timingSafeEqualBytes(hashA, hashB);
}

export function randomBase64Url(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

async function importHkdfBase(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const baseKey = await importHkdfBase(secret);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: AES_INFO },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function deriveHmacKey(secret: string): Promise<CryptoKey> {
  const baseKey = await importHkdfBase(secret);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: HMAC_INFO },
    baseKey,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"]
  );
}

export async function encryptSessionPayload(
  payload: EncryptedSessionPayload,
  secret: string
): Promise<string> {
  if (!secret || secret.length < 16) {
    throw new Error("SESSION_SECRET must be configured with at least 16 characters");
  }
  const key = await deriveAesKey(secret);
  const iv = new Uint8Array(IV_BYTES);
  crypto.getRandomValues(iv);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const cipherBuffer = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: SESSION_AAD },
    key,
    plaintext
  );
  const cipherBytes = new Uint8Array(cipherBuffer);
  const combined = new Uint8Array(iv.length + cipherBytes.length);
  combined.set(iv, 0);
  combined.set(cipherBytes, iv.length);
  return bytesToBase64Url(combined);
}

export async function decryptSessionPayload(
  token: string,
  secret: string
): Promise<EncryptedSessionPayload | null> {
  if (!token || !secret) return null;
  const combined = base64UrlToBytes(token);
  if (!combined || combined.length <= IV_BYTES + 16) return null;
  try {
    const iv = combined.slice(0, IV_BYTES);
    const ciphertext = combined.slice(IV_BYTES);
    const key = await deriveAesKey(secret);
    const plainBuffer = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: SESSION_AAD },
      key,
      ciphertext
    );
    const parsed = JSON.parse(new TextDecoder().decode(plainBuffer)) as Record<string, unknown>;
    if (parsed.v !== 1 || typeof parsed.issuedAt !== "number" || !Number.isFinite(parsed.issuedAt)) {
      return null;
    }
    if (parsed.role === "guest") {
      if (
        parsed.login !== "guest" ||
        typeof parsed.codeHash !== "string" ||
        !parsed.codeHash.trim() ||
        typeof parsed.expiresAt !== "number" ||
        !Number.isFinite(parsed.expiresAt) ||
        "accessToken" in parsed ||
        "refreshToken" in parsed
      ) {
        return null;
      }
      return {
        v: 1,
        role: "guest",
        login: "guest",
        name: "Guest",
        codeHash: parsed.codeHash,
        issuedAt: parsed.issuedAt,
        expiresAt: parsed.expiresAt,
      };
    }
    if (
      (parsed.role !== undefined && parsed.role !== "github") ||
      typeof parsed.login !== "string" ||
      !parsed.login.trim() ||
      typeof parsed.accessToken !== "string" ||
      !parsed.accessToken.trim()
    ) {
      return null;
    }
    return parsed as unknown as GithubSessionPayload;
  } catch {
    return null;
  }
}

export async function signOAuthState(
  nonce: string,
  issuedAt: number,
  secret: string
): Promise<string> {
  const key = await deriveHmacKey(secret);
  const data = `${nonce}.${issuedAt}`;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  return `${data}.${bytesToBase64Url(sig)}`;
}

export async function verifyOAuthState(
  state: string,
  secret: string,
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_STATE_TTL_MS
): Promise<boolean> {
  if (!state || !secret) return false;
  const parts = state.split(".");
  if (parts.length !== 3) return false;
  const [nonce, issuedAtRaw, sigB64] = parts;
  if (!nonce || !/^\d+$/.test(issuedAtRaw) || !sigB64) return false;
  const issuedAt = Number(issuedAtRaw);
  if (!Number.isFinite(issuedAt)) return false;
  if (nowMs - issuedAt > maxAgeMs || issuedAt - nowMs > 60_000) return false;

  const providedSig = base64UrlToBytes(sigB64);
  if (!providedSig) return false;
  try {
    const key = await deriveHmacKey(secret);
    const expectedSig = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${nonce}.${issuedAtRaw}`))
    );
    return timingSafeEqualBytes(providedSig, expectedSig);
  } catch {
    return false;
  }
}
