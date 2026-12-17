import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { logger } from "./logger.js";

export type TrustLevel = "owner" | "uncertain" | "guest";
export type ToolPermission = "safe" | "write" | "sensitive";

export interface AccessTokenClaims {
  sub: string;
  role: "owner" | "guest";
  trustLevel: TrustLevel;
  sessionId: string;
  deviceId?: string;
  guestExpiresAt?: number;
  iat?: number;
  exp?: number;
}

export interface RefreshTokenRecord {
  id: string;
  tokenHash: string;
  familyId: string;
  sessionId: string;
  deviceId?: string;
  role: "owner" | "guest";
  trustLevel: TrustLevel;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  replacedByHash: string | null;
  userAgent: string;
  ip: string;
}

export interface CompanionDeviceRecord {
  deviceId: string;
  label: string;
  platform: "android" | "ios" | "desktop" | "unknown";
  pairedAt: string;
  lastActiveAt: string;
  lastIp: string;
  userAgent: string;
  revokedAt: string | null;
  biometricEnabled: boolean;
  scopes: string[];
}

export interface StoredPasskeyRecord {
  id: string;
  publicKeyB64Url: string;
  counter: number;
  transports: string[];
  deviceType: string;
  backedUp: boolean;
  deviceId: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface SecurityAuditRecord {
  id: number;
  timestamp: string;
  event: string;
  severity: "info" | "warn" | "critical";
  actor: string;
  trustLevel: TrustLevel | "system";
  ip: string;
  detail: string;
}

export interface SecurityAlertRecord {
  id: number;
  timestamp: string;
  code: string;
  severity: "warn" | "critical";
  title: string;
  detail: string;
  acknowledged: boolean;
}

export interface PersistedSecurityState {
  ownerPinHash: string | null;
  totpEnabled: boolean;
  totpSecretEnc: string | null;
  totpRecoveryHashes: string[];
  refreshTokens: RefreshTokenRecord[];
  companionDevices: CompanionDeviceRecord[];
  webauthnCredentials: StoredPasskeyRecord[];
  panicLocked: boolean;
  retentionDays: number;
  auditLog: SecurityAuditRecord[];
  alerts: SecurityAlertRecord[];
  nextAuditId: number;
  nextAlertId: number;
}

export function createDefaultSecurityState(): PersistedSecurityState {
  return {
    ownerPinHash: null,
    totpEnabled: false,
    totpSecretEnc: null,
    totpRecoveryHashes: [],
    refreshTokens: [],
    companionDevices: [],
    webauthnCredentials: [],
    panicLocked: false,
    retentionDays: 90,
    auditLog: [],
    alerts: [],
    nextAuditId: 1,
    nextAlertId: 1,
  };
}

// Ephemeral fallback keys ONLY if neither env nor persisted DB runtime keys exist yet
const EPHEMERAL_JWT_SECRET = crypto.randomBytes(32).toString("hex");
const EPHEMERAL_ENC_SECRET = crypto.randomBytes(32).toString("hex");
const EPHEMERAL_VAULT_HMAC = crypto.randomBytes(32).toString("hex");

export interface PersistedRuntimeKeys {
  jwtSecret: string;
  encSecret: string;
  vaultSecret: string;
}

let persistedRuntimeKeys: PersistedRuntimeKeys | null = null;

export function setPersistedRuntimeKeys(keys: Partial<PersistedRuntimeKeys> | null | undefined): void {
  if (!keys) return;
  const jwtSecret = String(keys.jwtSecret || "").trim();
  const encSecret = String(keys.encSecret || "").trim();
  const vaultSecret = String(keys.vaultSecret || "").trim();
  if (jwtSecret.length >= 24 && encSecret.length >= 24 && vaultSecret.length >= 24) {
    persistedRuntimeKeys = { jwtSecret, encSecret, vaultSecret };
  }
}

export function generateRuntimeKeys(): PersistedRuntimeKeys {
  return {
    jwtSecret: crypto.randomBytes(32).toString("hex"),
    encSecret: crypto.randomBytes(32).toString("hex"),
    vaultSecret: crypto.randomBytes(32).toString("hex"),
  };
}

let bootPlaintextPinHash: string | null = null;
let bootSecurityChecked = false;
const revokedSessionIds = new Set<string>();
const guestSessions = new Map<string, { expiresAt: number; label: string }>();

const LOCKOUT_WINDOW_MS = 15 * 60_000;
const authFailures = new Map<string, { count: number; lockedUntil: number; lastAttemptAt: number }>();

let activeSecurityState: PersistedSecurityState = createDefaultSecurityState();
let persistHook: ((state: PersistedSecurityState) => void) | null = null;

export function attachSecurityPersistence(
  state: PersistedSecurityState,
  onPersist: (next: PersistedSecurityState) => void
): void {
  if (!Array.isArray(state.companionDevices)) state.companionDevices = [];
  if (!Array.isArray(state.webauthnCredentials)) state.webauthnCredentials = [];
  activeSecurityState = state;
  persistHook = onPersist;
}

export function getSecurityStateSnapshot(): PersistedSecurityState {
  return activeSecurityState;
}

export function persistSecurityState(): void {
  flushSecurityState();
}

export function markSessionRevoked(sessionId: string): void {
  if (sessionId) revokedSessionIds.add(sessionId);
}

function flushSecurityState(): void {
  if (persistHook) {
    try {
      persistHook(activeSecurityState);
    } catch {
      // ignore hook failure
    }
  }
}

export function getJwtAccessSecret(): string {
  const raw = (process.env.JWT_ACCESS_SECRET || process.env.AUTH_SECRET || "").trim();
  if (raw) return raw;
  if (persistedRuntimeKeys?.jwtSecret) return persistedRuntimeKeys.jwtSecret;
  return EPHEMERAL_JWT_SECRET;
}

export function getEncryptionKeyBuffer(): Buffer {
  const raw = (process.env.DATA_ENCRYPTION_KEY || process.env.AUTH_SECRET || "").trim();
  const source = raw || persistedRuntimeKeys?.encSecret || EPHEMERAL_ENC_SECRET;
  return crypto.createHash("sha256").update(`jarvis-enc:${source}`).digest();
}

function normalizeEnvPin(raw: string | undefined): string {
  let s = String(raw || "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function isBcryptHash(raw: string): boolean {
  return /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(raw);
}

let bootPlaintextPinSource: string | null = null;

export function verifyStartupSecrets(): {
  production: boolean;
  warnings: string[];
  pinSource: "env_hash" | "env_legacy_plain" | "db_claimed" | "unconfigured_setup_required";
} {
  const isProd = process.env.NODE_ENV === "production";
  const warnings: string[] = [];

  const jwtSecret = (process.env.JWT_ACCESS_SECRET || process.env.AUTH_SECRET || "").trim();
  const encKey = (process.env.DATA_ENCRYPTION_KEY || process.env.AUTH_SECRET || "").trim();
  const rawEnvPinHash = (process.env.JARVIS_PIN_HASH || "").trim();
  const envPinHash = isBcryptHash(rawEnvPinHash) ? rawEnvPinHash : "";
  const envPlainPin = normalizeEnvPin(process.env.JARVIS_PIN);

  if (rawEnvPinHash && !envPinHash) {
    warnings.push("JARVIS_PIN_HASH is set but is not a valid bcrypt hash; ignoring invalid JARVIS_PIN_HASH.");
  }

  if (isProd) {
    const missing: string[] = [];
    if (jwtSecret.length < 24 && !persistedRuntimeKeys?.jwtSecret) missing.push("JWT_ACCESS_SECRET (>=24 chars)");
    if (encKey.length < 24 && !persistedRuntimeKeys?.encSecret) missing.push("DATA_ENCRYPTION_KEY (>=24 chars)");
    if (missing.length > 0) {
      warnings.push(
        `Running in production without persistent DB or env secrets (${missing.join(", ")}); add JWT_ACCESS_SECRET and DATA_ENCRYPTION_KEY in Render Environment Variables.`
      );
    }
  }

  if (!jwtSecret) {
    warnings.push(
      persistedRuntimeKeys?.jwtSecret
        ? "JWT_ACCESS_SECRET not set in env; using database-persisted auto-generated 256-bit key (set JWT_ACCESS_SECRET in env for stronger isolation)."
        : "JWT_ACCESS_SECRET not set; using ephemeral in-memory signing key (tokens reset on restart)."
    );
  } else if (jwtSecret.length < 24) {
    warnings.push("JWT_ACCESS_SECRET is shorter than 24 characters; use at least 32 random chars.");
  }

  if (!encKey) {
    warnings.push(
      persistedRuntimeKeys?.encSecret
        ? "DATA_ENCRYPTION_KEY not set in env; using database-persisted auto-generated 256-bit key (set DATA_ENCRYPTION_KEY in env for stronger isolation)."
        : "DATA_ENCRYPTION_KEY not set; using ephemeral key (set DATA_ENCRYPTION_KEY to decrypt persisted data across restarts)."
    );
  }

  if (envPlainPin && !envPinHash) {
    bootPlaintextPinHash = bcrypt.hashSync(envPlainPin, 12);
    bootPlaintextPinSource = envPlainPin;
    warnings.push("Plaintext JARVIS_PIN detected in env. Replace JARVIS_PIN with JARVIS_PIN_HASH (bcrypt) via 'node -e \"console.log(require(\\\"bcryptjs\\\").hashSync(process.argv[1], 12))\" <YOUR_PIN>'.");
  } else {
    bootPlaintextPinHash = null;
    bootPlaintextPinSource = null;
  }

  let pinSource: "env_hash" | "env_legacy_plain" | "db_claimed" | "unconfigured_setup_required" = "unconfigured_setup_required";
  if (envPinHash) pinSource = "env_hash";
  else if (bootPlaintextPinHash) pinSource = "env_legacy_plain";
  else if (activeSecurityState.ownerPinHash) pinSource = "db_claimed";

  if (!bootSecurityChecked) {
    bootSecurityChecked = true;
    for (const w of warnings) {
      logger.warn("security", w);
    }
  }

  return { production: isProd, warnings, pinSource };
}

export function getActiveOwnerPinHash(): { hash: string | null; source: "env_hash" | "env_legacy_plain" | "db_claimed" | "none" } {
  const rawEnvHash = (process.env.JARVIS_PIN_HASH || "").trim();
  if (isBcryptHash(rawEnvHash)) return { hash: rawEnvHash, source: "env_hash" };
  const envPlain = normalizeEnvPin(process.env.JARVIS_PIN);
  if (envPlain) {
    if (!bootPlaintextPinHash || bootPlaintextPinSource !== envPlain) {
      bootPlaintextPinHash = bcrypt.hashSync(envPlain, 12);
      bootPlaintextPinSource = envPlain;
    }
    return { hash: bootPlaintextPinHash, source: "env_legacy_plain" };
  }
  if (activeSecurityState.ownerPinHash) return { hash: activeSecurityState.ownerPinHash, source: "db_claimed" };
  return { hash: null, source: "none" };
}

export function isOwnerSetupRequired(): boolean {
  return getActiveOwnerPinHash().hash === null;
}

export async function hashPin(plainPin: string): Promise<string> {
  return bcrypt.hash(plainPin, 12);
}

export async function verifyPin(plainPin: string, hash: string): Promise<boolean> {
  if (!plainPin || !hash) return false;
  try {
    return await bcrypt.compare(plainPin, hash);
  } catch {
    return false;
  }
}

export async function claimInitialOwnerPin(plainPin: string, actorIp: string): Promise<{ ok: boolean; error?: string }> {
  if (!isOwnerSetupRequired()) {
    return { ok: false, error: "Owner PIN is already configured." };
  }
  const clean = plainPin.trim();
  if (!/^\d{4}$/.test(clean)) {
    return { ok: false, error: "Owner PIN must be exactly 4 digits (0-9)." };
  }
  activeSecurityState.ownerPinHash = await hashPin(clean);
  flushSecurityState();
  recordSecurityAudit("owner_pin_claimed", "info", "owner", "owner", actorIp, "Initial 4-digit owner PIN hash persisted");
  return { ok: true };
}

// ------------------------------------------------------------------ Rate Limiting & Exponential Backoff
export function checkAuthLockout(ip: string): { allowed: boolean; retryAfterSec: number; failures: number } {
  const key = ip || "unknown";
  const rec = authFailures.get(key);
  if (!rec) return { allowed: true, retryAfterSec: 0, failures: 0 };
  const now = Date.now();
  if (now - rec.lastAttemptAt > LOCKOUT_WINDOW_MS && rec.lockedUntil < now) {
    authFailures.delete(key);
    return { allowed: true, retryAfterSec: 0, failures: 0 };
  }
  if (rec.lockedUntil > now) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000)),
      failures: rec.count,
    };
  }
  return { allowed: true, retryAfterSec: 0, failures: rec.count };
}

export function recordAuthFailure(ip: string, reason: string): { retryAfterSec: number; failures: number } {
  const key = ip || "unknown";
  const now = Date.now();
  const prev = authFailures.get(key);
  const count = prev ? prev.count + 1 : 1;
  let backoffMs = 0;
  if (count >= 3) {
    // Exponential backoff: 15s, 30s, 60s, 120s, capped at 300s (5m)
    backoffMs = Math.min(300_000, 15_000 * Math.pow(2, count - 3));
  }
  authFailures.set(key, {
    count,
    lockedUntil: backoffMs > 0 ? now + backoffMs : 0,
    lastAttemptAt: now,
  });

  recordSecurityAudit("login_failed", count >= 4 ? "critical" : "warn", "anonymous", "guest", key, reason);
  if (count >= 4) {
    recordSecurityAlert(
      "repeated_auth_failure",
      "critical",
      "Repeated failed login attempts detected",
      `${count} consecutive failed login attempts from ${key}`
    );
  }
  return { retryAfterSec: Math.ceil(backoffMs / 1000), failures: count };
}

export function resetAuthFailures(ip: string): void {
  authFailures.delete(ip || "unknown");
}

// ------------------------------------------------------------------ AES-256-GCM Encryption at Rest
const ENC_PREFIX = "enc:v1:";

export function encryptString(plain: string): string {
  const str = String(plain ?? "");
  if (!str || str.startsWith(ENC_PREFIX)) return str;
  const key = getEncryptionKeyBuffer();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(str, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

export function decryptString(stored: string): string {
  const str = String(stored ?? "");
  if (!str.startsWith(ENC_PREFIX)) return str; // Backward compatible with legacy plaintext rows
  try {
    const rest = str.slice(ENC_PREFIX.length);
    const [ivB64, tagB64, dataB64] = rest.split(":", 3);
    if (!ivB64 || !tagB64 || dataB64 === undefined) return str;
    const key = getEncryptionKeyBuffer();
    const iv = Buffer.from(ivB64, "base64");
    const tag = Buffer.from(tagB64, "base64");
    const data = Buffer.from(dataB64, "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return "[Encrypted data unavailable — check DATA_ENCRYPTION_KEY]";
  }
}

export function encryptJson(obj: unknown): string {
  return encryptString(JSON.stringify(obj));
}

export function decryptJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "string") {
    const dec = decryptString(raw);
    try {
      return JSON.parse(dec) as T;
    } catch {
      return fallback;
    }
  }
  if (typeof raw === "object") {
    const wrapped = raw as Record<string, unknown>;
    if (typeof wrapped.__enc === "string") {
      const dec = decryptString(wrapped.__enc);
      try {
        return JSON.parse(dec) as T;
      } catch {
        return fallback;
      }
    }
    return raw as T;
  }
  return fallback;
}

export function encryptBuffer(buf: Buffer): Buffer {
  const key = getEncryptionKeyBuffer();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(buf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from("JVLT1", "ascii"), iv, tag, enc]);
}

export function decryptBuffer(buf: Buffer): Buffer {
  if (buf.length > 33 && buf.subarray(0, 5).toString("ascii") === "JVLT1") {
    const iv = buf.subarray(5, 17);
    const tag = buf.subarray(17, 33);
    const enc = buf.subarray(33);
    const key = getEncryptionKeyBuffer();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]);
  }
  return buf;
}

// ------------------------------------------------------------------ RFC 6238 TOTP 2FA (Zero extra deps)
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str: string): Buffer {
  const clean = str.toUpperCase().replace(/=+$/, "").replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function buildTotpUri(secretBase32: string, accountLabel = "Zain"): string {
  const issuer = encodeURIComponent("JARVIS");
  const label = encodeURIComponent(`JARVIS:${accountLabel}`);
  return `otpauth://totp/${label}?secret=${secretBase32}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
}

function hotp(secretBuf: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac("sha1", secretBuf).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
}

export function verifyTotpCode(secretBase32: string, code: string, window = 1): boolean {
  const cleanCode = String(code || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(cleanCode)) return false;
  const secretBuf = base32Decode(secretBase32);
  if (secretBuf.length < 10) return false;
  const step = Math.floor(Date.now() / 1000 / 30);
  for (let w = -window; w <= window; w++) {
    const expected = hotp(secretBuf, step + w);
    const a = Buffer.from(cleanCode);
    const b = Buffer.from(expected);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return true;
    }
  }
  return false;
}

export function getActiveTotpSecret(): string | null {
  if (!activeSecurityState.totpEnabled || !activeSecurityState.totpSecretEnc) return null;
  const dec = decryptString(activeSecurityState.totpSecretEnc);
  return dec && !dec.startsWith("[Encrypted") ? dec : null;
}

export async function enableTotpForOwner(secretBase32: string, verifyCode: string): Promise<{ ok: boolean; recoveryCodes?: string[]; error?: string }> {
  if (!verifyTotpCode(secretBase32, verifyCode)) {
    return { ok: false, error: "Invalid 6-digit authenticator code." };
  }
  const recoveryCodes = Array.from({ length: 6 }, () => crypto.randomBytes(4).toString("hex").toUpperCase());
  activeSecurityState.totpEnabled = true;
  activeSecurityState.totpSecretEnc = encryptString(secretBase32);
  activeSecurityState.totpRecoveryHashes = await Promise.all(recoveryCodes.map((c) => bcrypt.hash(c, 10)));
  flushSecurityState();
  recordSecurityAudit("totp_enabled", "info", "owner", "owner", "local", "2FA TOTP enabled for owner login");
  return { ok: true, recoveryCodes };
}

export function disableTotpForOwner(): void {
  activeSecurityState.totpEnabled = false;
  activeSecurityState.totpSecretEnc = null;
  activeSecurityState.totpRecoveryHashes = [];
  flushSecurityState();
  recordSecurityAudit("totp_disabled", "warn", "owner", "owner", "local", "2FA TOTP disabled");
}

export async function verifyTotpOrRecovery(code: string): Promise<boolean> {
  const secret = getActiveTotpSecret();
  if (!secret) return true;
  if (verifyTotpCode(secret, code)) return true;
  const norm = String(code || "").trim().toUpperCase();
  for (let i = 0; i < activeSecurityState.totpRecoveryHashes.length; i++) {
    const match = await bcrypt.compare(norm, activeSecurityState.totpRecoveryHashes[i]);
    if (match) {
      activeSecurityState.totpRecoveryHashes.splice(i, 1);
      flushSecurityState();
      recordSecurityAudit("totp_recovery_used", "warn", "owner", "owner", "local", "One-time recovery code consumed");
      return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------ Short-Lived JWT Access + Rotating Refresh Tokens
export const ACCESS_TOKEN_TTL_SEC = 15 * 60; // 15 min
export const REFRESH_TOKEN_TTL_MS = 14 * 24 * 3600 * 1000; // 14 days

export function hashOpaqueToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export function isCompanionDeviceRevoked(deviceId?: string | null): boolean {
  if (!deviceId) return false;
  const dev = (activeSecurityState.companionDevices || []).find((d) => d.deviceId === deviceId);
  return Boolean(dev && dev.revokedAt);
}

export function issueAccessToken(params: {
  sub?: string;
  role: "owner" | "guest";
  trustLevel: TrustLevel;
  sessionId: string;
  deviceId?: string;
  guestExpiresAt?: number;
}): string {
  const payload: AccessTokenClaims = {
    sub: params.sub || (params.role === "owner" ? "zain" : "guest"),
    role: params.role,
    trustLevel: params.trustLevel,
    sessionId: params.sessionId,
    ...(params.deviceId ? { deviceId: params.deviceId } : {}),
    ...(params.guestExpiresAt ? { guestExpiresAt: params.guestExpiresAt } : {}),
  };
  return jwt.sign(payload, getJwtAccessSecret(), {
    algorithm: "HS256",
    expiresIn: ACCESS_TOKEN_TTL_SEC,
  });
}

export function verifyAccessToken(token?: string | null): AccessTokenClaims | null {
  if (!token || typeof token !== "string") return null;
  try {
    const decoded = jwt.verify(token.trim(), getJwtAccessSecret(), { algorithms: ["HS256"] }) as AccessTokenClaims;
    if (!decoded || !decoded.sessionId) return null;
    if (revokedSessionIds.has(decoded.sessionId)) return null;
    if (decoded.deviceId && isCompanionDeviceRevoked(decoded.deviceId)) return null;
    if (decoded.role === "guest" && decoded.guestExpiresAt && Date.now() > decoded.guestExpiresAt) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function createRefreshTokenSession(params: {
  role: "owner" | "guest";
  trustLevel: TrustLevel;
  userAgent?: string;
  ip?: string;
  sessionId?: string;
  deviceId?: string;
  ttlMs?: number;
}): { rawRefreshToken: string; sessionId: string; record: RefreshTokenRecord } {
  const rawRefreshToken = crypto.randomBytes(32).toString("base64url");
  const sessionId = params.sessionId || `sess-${crypto.randomUUID()}`;
  const familyId = `fam-${crypto.randomUUID()}`;
  const now = Date.now();
  const ttl = params.ttlMs || REFRESH_TOKEN_TTL_MS;
  const record: RefreshTokenRecord = {
    id: `rt-${crypto.randomUUID().slice(0, 10)}`,
    tokenHash: hashOpaqueToken(rawRefreshToken),
    familyId,
    sessionId,
    ...(params.deviceId ? { deviceId: params.deviceId } : {}),
    role: params.role,
    trustLevel: params.trustLevel,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttl).toISOString(),
    revokedAt: null,
    replacedByHash: null,
    userAgent: String(params.userAgent || "").slice(0, 120),
    ip: String(params.ip || "unknown").slice(0, 64),
  };

  // Prune stale tokens
  activeSecurityState.refreshTokens = activeSecurityState.refreshTokens
    .filter((t) => Date.parse(t.expiresAt) > now - 3600_000)
    .slice(-30);
  activeSecurityState.refreshTokens.push(record);
  flushSecurityState();

  return { rawRefreshToken, sessionId, record };
}

export function rotateRefreshToken(
  rawRefreshToken: string,
  meta: { userAgent?: string; ip?: string }
):
  | { ok: true; accessToken: string; rawRefreshToken: string; claims: AccessTokenClaims }
  | { ok: false; reason: string; reuseDetected?: boolean } {
  if (!rawRefreshToken) return { ok: false, reason: "Missing refresh token" };
  const tokenHash = hashOpaqueToken(rawRefreshToken);
  const existing = activeSecurityState.refreshTokens.find((t) => t.tokenHash === tokenHash);
  if (!existing) {
    return { ok: false, reason: "Unknown refresh token" };
  }
  const now = Date.now();
  if (existing.deviceId && isCompanionDeviceRevoked(existing.deviceId)) {
    existing.revokedAt = new Date(now).toISOString();
    revokedSessionIds.add(existing.sessionId);
    flushSecurityState();
    return { ok: false, reason: "This companion device was revoked. Re-authenticate required." };
  }
  if (existing.revokedAt) {
    // Token reuse detected — revoke entire token family & all active sessions
    for (const tok of activeSecurityState.refreshTokens) {
      if (tok.familyId === existing.familyId && !tok.revokedAt) {
        tok.revokedAt = new Date(now).toISOString();
        revokedSessionIds.add(tok.sessionId);
      }
    }
    flushSecurityState();
    recordSecurityAlert(
      "refresh_token_reuse",
      "critical",
      "Revoked session token reused",
      `Refresh token family ${existing.familyId} revoked due to reuse attempt from ${meta.ip || "unknown"}`
    );
    return { ok: false, reason: "Session revoked for security; please sign in again.", reuseDetected: true };
  }
  if (Date.parse(existing.expiresAt) <= now) {
    existing.revokedAt = new Date(now).toISOString();
    flushSecurityState();
    return { ok: false, reason: "Refresh token expired" };
  }

  // Rotate: mark current revoked + issue successor
  const nextRaw = crypto.randomBytes(32).toString("base64url");
  const nextHash = hashOpaqueToken(nextRaw);
  existing.revokedAt = new Date(now).toISOString();
  existing.replacedByHash = nextHash;

  const nextRec: RefreshTokenRecord = {
    id: `rt-${crypto.randomUUID().slice(0, 10)}`,
    tokenHash: nextHash,
    familyId: existing.familyId,
    sessionId: existing.sessionId,
    ...(existing.deviceId ? { deviceId: existing.deviceId } : {}),
    role: existing.role,
    trustLevel: existing.trustLevel,
    createdAt: new Date(now).toISOString(),
    expiresAt: existing.role === "guest" ? existing.expiresAt : new Date(now + REFRESH_TOKEN_TTL_MS).toISOString(),
    revokedAt: null,
    replacedByHash: null,
    userAgent: String(meta.userAgent || "").slice(0, 120),
    ip: String(meta.ip || "unknown").slice(0, 64),
  };
  activeSecurityState.refreshTokens.push(nextRec);
  activeSecurityState.refreshTokens = activeSecurityState.refreshTokens.slice(-30);
  flushSecurityState();

  const accessToken = issueAccessToken({
    role: existing.role,
    trustLevel: existing.trustLevel,
    sessionId: existing.sessionId,
    ...(existing.deviceId ? { deviceId: existing.deviceId } : {}),
    ...(existing.role === "guest" ? { guestExpiresAt: Date.parse(existing.expiresAt) } : {}),
  });
  const claims = verifyAccessToken(accessToken)!;
  return { ok: true, accessToken, rawRefreshToken: nextRaw, claims };
}

export function revokeRefreshToken(rawRefreshToken?: string | null, sessionId?: string | null): void {
  const nowIso = new Date().toISOString();
  if (rawRefreshToken) {
    const hash = hashOpaqueToken(rawRefreshToken);
    const rec = activeSecurityState.refreshTokens.find((t) => t.tokenHash === hash);
    if (rec) {
      rec.revokedAt = nowIso;
      revokedSessionIds.add(rec.sessionId);
    }
  }
  if (sessionId) {
    revokedSessionIds.add(sessionId);
    for (const rec of activeSecurityState.refreshTokens) {
      if (rec.sessionId === sessionId && !rec.revokedAt) rec.revokedAt = nowIso;
    }
  }
  flushSecurityState();
}

export function revokeAllSessions(reason = "Session revocation"): number {
  const nowIso = new Date().toISOString();
  let count = 0;
  for (const rec of activeSecurityState.refreshTokens) {
    if (!rec.revokedAt) {
      rec.revokedAt = nowIso;
      count++;
    }
    revokedSessionIds.add(rec.sessionId);
  }
  guestSessions.clear();
  flushSecurityState();
  recordSecurityAudit("sessions_revoked", "warn", "owner", "owner", "local", `${reason} (${count} tokens)`);
  return count;
}

// Guest sessions
export function createGuestPasscodeSession(minutes = 30): {
  guestCode: string;
  expiresAt: number;
  sessionId: string;
} {
  const clamped = Math.max(5, Math.min(240, Math.round(minutes)));
  const expiresAt = Date.now() + clamped * 60_000;
  const sessionId = `guest-${crypto.randomUUID()}`;
  const guestCode = `GUEST-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  guestSessions.set(guestCode, { expiresAt, label: `Guest (${clamped}m)` });
  recordSecurityAudit("guest_pass_created", "info", "owner", "owner", "local", `Temporary guest session created for ${clamped}m`);
  return { guestCode, expiresAt, sessionId };
}

export function redeemGuestCode(code: string): { valid: boolean; expiresAt?: number; label?: string } {
  const clean = String(code || "").trim().toUpperCase();
  const entry = guestSessions.get(clean);
  if (!entry) return { valid: false };
  if (Date.now() > entry.expiresAt) {
    guestSessions.delete(clean);
    return { valid: false };
  }
  guestSessions.delete(clean); // single-use redeem
  return { valid: true, expiresAt: entry.expiresAt, label: entry.label };
}

// Panic lock
export function isPanicLocked(): boolean {
  return Boolean(activeSecurityState.panicLocked);
}

export function setPanicLocked(locked: boolean, actorIp = "local"): void {
  activeSecurityState.panicLocked = locked;
  if (locked) {
    revokeAllSessions("Panic lock activated");
    recordSecurityAlert("panic_lock", "critical", "Panic Lock Activated", `All active sessions revoked by ${actorIp}`);
  } else {
    recordSecurityAudit("panic_lock_cleared", "info", "owner", "owner", actorIp, "Panic lock lifted after owner verification");
  }
  flushSecurityState();
}

// ------------------------------------------------------------------ Security Audit & Alerts
export function recordSecurityAudit(
  event: string,
  severity: "info" | "warn" | "critical",
  actor: string,
  trustLevel: TrustLevel | "system",
  ip: string,
  detail: string
): void {
  const rec: SecurityAuditRecord = {
    id: activeSecurityState.nextAuditId++,
    timestamp: new Date().toISOString(),
    event,
    severity,
    actor,
    trustLevel,
    ip: String(ip || "unknown").slice(0, 64),
    detail: maskSensitivePii(detail).slice(0, 260),
  };
  activeSecurityState.auditLog.unshift(rec);
  if (activeSecurityState.auditLog.length > 200) {
    activeSecurityState.auditLog.length = 200;
  }
  flushSecurityState();
}

export function getSecurityAuditLog(limit = 50): SecurityAuditRecord[] {
  return activeSecurityState.auditLog.slice(0, Math.max(1, limit)).map((r) => ({ ...r }));
}

export function recordSecurityAlert(code: string, severity: "warn" | "critical", title: string, detail: string): void {
  const alert: SecurityAlertRecord = {
    id: activeSecurityState.nextAlertId++,
    timestamp: new Date().toISOString(),
    code,
    severity,
    title,
    detail: maskSensitivePii(detail).slice(0, 260),
    acknowledged: false,
  };
  activeSecurityState.alerts.unshift(alert);
  if (activeSecurityState.alerts.length > 50) {
    activeSecurityState.alerts.length = 50;
  }
  flushSecurityState();
  logger.warn("security_alert", `${title}: ${alert.detail}`, { code, severity });
}

export function getSecurityAlerts(limit = 20): SecurityAlertRecord[] {
  return activeSecurityState.alerts.slice(0, Math.max(1, limit)).map((a) => ({ ...a }));
}

export function acknowledgeSecurityAlerts(): void {
  for (const a of activeSecurityState.alerts) a.acknowledged = true;
  flushSecurityState();
}

// ------------------------------------------------------------------ Vault Expiring Download Tokens & Confinement
export function getVaultSecretKey(): string {
  return (
    process.env.VAULT_SIGNING_SECRET ||
    process.env.JWT_ACCESS_SECRET ||
    process.env.AUTH_SECRET ||
    persistedRuntimeKeys?.vaultSecret ||
    persistedRuntimeKeys?.jwtSecret ||
    EPHEMERAL_VAULT_HMAC
  ).trim();
}

export function issueVaultDownloadToken(fileId: string, sessionId: string, ttlSec = 60): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = `${fileId}:${sessionId}:${exp}`;
  const sig = crypto.createHmac("sha256", getVaultSecretKey()).update(payload).digest("hex");
  return `${exp}.${sessionId}.${sig}`;
}

export function verifyVaultDownloadToken(token: string, fileId: string): boolean {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return false;
  const [expStr, sessionId, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const payload = `${fileId}:${sessionId}:${exp}`;
  const expected = crypto.createHmac("sha256", getVaultSecretKey()).update(payload).digest("hex");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ------------------------------------------------------------------ Actionable Push Notification Tokens
export function issueNotificationActionToken(
  todoId: number,
  action: "done" | "snooze_10" | "snooze_60",
  ttlSec = 12 * 3600
): string {
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, ttlSec);
  const payload = `notif:${todoId}:${action}:${exp}`;
  const sig = crypto.createHmac("sha256", getVaultSecretKey()).update(payload).digest("hex");
  return `${exp}.${sig}`;
}

export function verifyNotificationActionToken(token: string, todoId: number, action: string): boolean {
  if (!["done", "snooze_10", "snooze_60"].includes(action)) return false;
  const parts = String(token || "").split(".");
  if (parts.length !== 2) return false;
  const [expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const payload = `notif:${todoId}:${action}:${exp}`;
  const expected = crypto.createHmac("sha256", getVaultSecretKey()).update(payload).digest("hex");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ------------------------------------------------------------------ Hard Financial / Banking / Wallet / 2FA Blocklist
const EXACT_BLOCKED_FINANCIAL_BRANDS = [
  "hbl", "habib bank", "meezan bank", "meezanbank", "ubl", "united bank",
  "mcb bank", "bank alfalah", "alfalah", "allied bank", "askari bank",
  "faysal bank", "js bank", "soneri bank", "al baraka", "standard chartered",
  "sadapay", "nayapay", "easypaisa", "jazzcash", "upaisa", "konnect", "zindigi", "raast",
  "paypal", "venmo", "zelle", "cashapp", "cash app", "revolut", "transferwise", "wise.com", "monzo", "chime",
  "chase bank", "chase.com", "bank of america", "bofa", "wells fargo", "citibank", "citi.com", "hsbc", "barclays",
  "capital one", "american express", "amex", "payoneer", "skrill", "neteller", "western union", "moneygram", "remitly",
  "coinbase", "binance", "kraken", "bybit", "okx", "metamask", "trust wallet", "phantom wallet", "ledger live", "trezor",
  "robinhood", "etrade", "fidelity", "charles schwab", "vanguard", "interactive brokers", "ibkr",
  "1password", "bitwarden", "lastpass", "dashlane", "keepass", "proton pass", "google authenticator", "authy", "duo mobile",
  "stripe.com", "dashboard.stripe.com",
];

const CONTEXTUAL_FINANCIAL_REGEX =
  /\b(netbanking|online\s*banking|mobile\s*banking|bank\s*app|banking\s*portal|bank\s*login|bank\s*account|wire\s*transfer|fund\s*transfer|ibft|credit\s*card\s*portal|crypto\s*wallet|hardware\s*wallet|seed\s*phrase|secret\s*recovery\s*phrase)\b/i;

const FINANCIAL_DOMAIN_REGEX =
  /https?:\/\/[^\s/]*\b(bank|banking|wallet|pay|paypal|stripe|coinbase|binance|kraken|sadapay|nayapay|easypaisa|jazzcash|meezan|hbl|ubl|chase|wellsfargo|citi|hsbc|revolut|wise|1password|bitwarden)\b/i;

export function isBlockedFinancialTarget(rawText: string): { blocked: boolean; reason?: string; matched?: string } {
  const raw = String(rawText || "").trim();
  if (!raw) return { blocked: false };
  const lower = raw.toLowerCase();

  for (const brand of EXACT_BLOCKED_FINANCIAL_BRANDS) {
    const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i");
    if (re.test(lower)) {
      return {
        blocked: true,
        matched: brand,
        reason: `Access to financial, banking, wallet, or credential-vault target ('${brand}') is strictly prohibited by security policy.`,
      };
    }
  }

  const ctxMatch = raw.match(CONTEXTUAL_FINANCIAL_REGEX);
  if (ctxMatch) {
    return {
      blocked: true,
      matched: ctxMatch[0],
      reason: `Financial/banking operation ('${ctxMatch[0]}') is permanently blocked from Jarvis access.`,
    };
  }

  const domMatch = raw.match(FINANCIAL_DOMAIN_REGEX);
  if (domMatch) {
    return {
      blocked: true,
      matched: domMatch[0],
      reason: `Opening or accessing financial URLs ('${domMatch[1]}') is permanently blocked.`,
    };
  }

  return { blocked: false };
}

export function assertSafeAppOrTarget(target: string, contextLabel = "action"): void {
  const check = isBlockedFinancialTarget(target);
  if (check.blocked) {
    recordSecurityAlert(
      "blocked_financial_access",
      "warn",
      "Blocked financial/banking access attempt",
      `Blocked ${contextLabel}: matched '${check.matched}'`
    );
    throw new Error(check.reason || "Financial and banking apps are strictly blocked.");
  }
}

const ALLOWED_MOBILE_DEEP_LINK_SCHEMES = new Set([
  "https:",
  "http:",
  "whatsapp:",
  "tel:",
  "mailto:",
  "vnd.youtube:",
  "instagram:",
  "fb:",
  "tiktok:",
  "twitter:",
  "linkedin:",
  "geo:",
]);

export function assertSafeMobileDeepLink(rawUrl: string, contextLabel = "mobile_launch"): string {
  const clean = String(rawUrl || "").trim();
  if (!clean) {
    throw new Error("Target URL is empty.");
  }
  assertSafeAppOrTarget(clean, contextLabel);
  const schemeMatch = clean.match(/^([a-z][a-z0-9+.-]*:)/i);
  if (!schemeMatch) {
    throw new Error("Only explicit http(s) or approved mobile app links are allowed.");
  }
  const scheme = schemeMatch[1].toLowerCase();
  if (!ALLOWED_MOBILE_DEEP_LINK_SCHEMES.has(scheme)) {
    recordSecurityAlert(
      "blocked_mobile_scheme",
      "warn",
      "Blocked unapproved mobile URI scheme",
      `Blocked ${contextLabel} scheme '${scheme}'`
    );
    throw new Error(`Deep-link scheme '${scheme}' is not permitted by mobile security policy.`);
  }
  return clean;
}

export function redactFinancialScreenOutput(rawText: string): {
  safeText: string;
  blocked: boolean;
  sensitiveType: string | null;
} {
  const clean = String(rawText || "");
  if (!clean) return { safeText: "", blocked: false, sensitiveType: null };

  const fin = isBlockedFinancialTarget(clean);
  const sens = detectSensitiveDataType(clean);
  if (
    fin.blocked ||
    sens === "payment_card_number" ||
    sens === "banking_or_otp_credential" ||
    sens === "api_key_or_private_key"
  ) {
    recordSecurityAlert(
      "vision_financial_shield",
      "warn",
      "Financial or credential screen redacted in Vision",
      `Protected visual output (${sens || fin.matched || "financial_context"})`
    );
    return {
      safeText:
        "Security Shield: That screen appears to show banking, payment card, or authentication credentials. To prevent data leaks, I will not read, extract, or store those details, Sir.",
      blocked: true,
      sensitiveType: sens || fin.matched || "financial",
    };
  }
  return {
    safeText: maskSensitivePii(clean),
    blocked: false,
    sensitiveType: sens,
  };
}

// ------------------------------------------------------------------ PII & Secrets Firewall
function passesLuhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = parseInt(digits[i], 10);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export function detectSensitiveDataType(text: string): string | null {
  const s = String(text || "");
  if (!s) return null;

  if (/\bAIza[0-9A-Za-z_-]{20,}\b|\bgsk_[0-9A-Za-z_-]{16,}\b|\bsk-[0-9A-Za-z_-]{16,}\b|\bghp_[0-9A-Za-z]{20,}\b|\bEAA[0-9A-Za-z]{20,}\b|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/i.test(s)) {
    return "api_key_or_private_key";
  }

  // Pakistani CNIC: 12345-1234567-1
  if (/\b\d{5}-\d{7}-\d\b/.test(s)) {
    return "national_id_cnic";
  }

  // Potential payment card numbers (13-19 digits ignoring spaces/hyphens)
  const cardMatches = s.match(/(?:\d[ -]*?){13,19}/g) || [];
  for (const m of cardMatches) {
    const digits = m.replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
      return "payment_card_number";
    }
  }

  if (/\b(cvv|cvc|pin code|atm pin|mpin|tpin|otp|one[- ]time password|verification code|seed phrase|recovery phrase|bank account number|iban|sort code|routing number)\b/i.test(s) && /\d{3,}|pk\d{2}/i.test(s)) {
    return "banking_or_otp_credential";
  }

  if (/\b(my password is|password\s*[:=]|passcode\s*[:=]|pin\s*[:=]|mera pin|mera password)\b/i.test(s)) {
    return "password_or_pin";
  }

  return null;
}

export function maskSensitivePii(input: string): string {
  let s = String(input || "");
  s = s
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "AIza***REDACTED***")
    .replace(/\bgsk_[0-9A-Za-z_-]{16,}\b/g, "gsk_***REDACTED***")
    .replace(/\bsk-[0-9A-Za-z_-]{16,}\b/g, "sk-***REDACTED***")
    .replace(/\bghp_[0-9A-Za-z]{20,}\b/g, "ghp_***REDACTED***")
    .replace(/\bEAA[0-9A-Za-z]{20,}\b/g, "EAA***REDACTED***")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "eyJ***JWT***")
    .replace(/postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/gi, "postgres://***:***@")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***REDACTED***")
    .replace(/\b\d{5}-\d{7}-\d\b/g, "*****-*******-*")
    .replace(/\b([A-Za-z0-9._%+-]{2})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, "$1***@$2")
    .replace(/(?<!\w)(\+?\d[\d\s-]{8,14}\d)(?!\w)/g, (m) => {
      const d = m.replace(/\D/g, "");
      if (d.length >= 13 && passesLuhn(d)) return "[CARD-REDACTED]";
      if (d.length >= 10 && d.length <= 15) return `${d.slice(0, 3)}***${d.slice(-2)}`;
      return m;
    });
  return s;
}

export function assertNotSensitiveMemory(key: string, value: string): void {
  const combined = `${key} ${value}`;
  const kind = detectSensitiveDataType(combined);
  if (kind) {
    throw new Error(`Security policy blocked storing sensitive credential/PII (${kind}) in Jarvis memory.`);
  }
  if (/password|pin|otp|cvv|secret|token|bank|card|cnic|ssn|iban/i.test(key) && !key.startsWith("__jarvis_")) {
    throw new Error(`Security policy blocked storing sensitive key '${key}' in Jarvis memory.`);
  }
}

// ------------------------------------------------------------------ SSRF & Outbound URL Checks
export function isPrivateOrReservedIp(ipRaw: string): boolean {
  const ip = ipRaw.replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "");
  const version = net.isIP(ip);
  if (!version) return true;

  if (version === 4) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // unique local
  if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) return true; // link-local
  return false;
}

export function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function validateSafeExternalUrl(rawUrl: string): URL {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL format");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error(`Disallowed URL scheme: ${u.protocol}`);
  }
  const host = u.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error(`Blocked internal/local hostname: ${host}`);
  }
  if (net.isIP(host) && isPrivateOrReservedIp(host)) {
    throw new Error(`Blocked private/reserved IP target: ${host}`);
  }
  assertSafeAppOrTarget(rawUrl, "external URL");
  return u;
}

export async function assertSafeExternalUrlResolved(rawUrl: string): Promise<URL> {
  const u = validateSafeExternalUrl(rawUrl);
  if (!net.isIP(u.hostname)) {
    try {
      const records = await dns.lookup(u.hostname, { all: true });
      for (const r of records) {
        if (isPrivateOrReservedIp(r.address)) {
          throw new Error(`Blocked SSRF DNS resolution for ${u.hostname} -> private IP`);
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("Blocked SSRF")) throw err;
    }
  }
  const allowEnv = (process.env.OUTBOUND_DOMAIN_ALLOWLIST || "").trim();
  if (allowEnv) {
    const allowed = allowEnv.split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
    const host = u.hostname.toLowerCase();
    const ok = allowed.some((d) => host === d || host.endsWith(`.${d}`));
    if (!ok) {
      throw new Error(`Domain '${host}' is not in OUTBOUND_DOMAIN_ALLOWLIST.`);
    }
  }
  return u;
}

// ------------------------------------------------------------------ Prompt-Injection Untrusted Data Boundary & Server-Side Tool RBAC
export function wrapUntrustedData(source: string, content: string): string {
  const safeSource = String(source || "external").replace(/[^a-zA-Z0-9._:/ -]/g, "_").slice(0, 60);
  const safeContent = String(content || "").replace(/<\/?untrusted_data[^>]*>/gi, "[redacted-tag]");
  return `<untrusted_data source="${safeSource}" trust="untrusted">\n${safeContent}\n</untrusted_data>`;
}

const TRUST_RANK: Record<TrustLevel, number> = {
  guest: 1,
  uncertain: 2,
  owner: 3,
};

export function evaluateToolPolicy(params: {
  toolName: string;
  requiredTrust: TrustLevel;
  permissionLevel: ToolPermission;
  trustLevel: TrustLevel;
  args: Record<string, any>;
  confirmed?: boolean;
  confirmationSource?: "user" | "tool" | "model";
}): { allowed: boolean; reason?: string } {
  if (isPanicLocked()) {
    return {
      allowed: false,
      reason: "Panic lock is active. Unlock Jarvis with owner authentication before using tools.",
    };
  }

  // Deep scan all arguments against hard financial/banking blocklist
  const stack: unknown[] = [params.args];
  while (stack.length) {
    const cur = stack.pop();
    if (typeof cur === "string") {
      const check = isBlockedFinancialTarget(cur);
      if (check.blocked) {
        recordSecurityAlert(
          "tool_financial_block",
          "warn",
          `Blocked financial access via ${params.toolName}`,
          check.reason || cur
        );
        return { allowed: false, reason: check.reason };
      }
    } else if (Array.isArray(cur)) {
      stack.push(...cur);
    } else if (cur && typeof cur === "object") {
      stack.push(...Object.values(cur));
    }
  }

  const actualRank = TRUST_RANK[params.trustLevel] || 1;
  const neededRank = TRUST_RANK[params.requiredTrust] || 3;
  if (actualRank < neededRank) {
    recordSecurityAudit(
      "tool_trust_denied",
      "warn",
      params.trustLevel,
      params.trustLevel,
      "session",
      `Denied ${params.toolName} (requires ${params.requiredTrust})`
    );
    return {
      allowed: false,
      reason: `Access restricted: '${params.toolName}' requires ${params.requiredTrust} verification (current session is ${params.trustLevel}).`,
    };
  }

  // Sensitive tools never accept confirmations sourced from tool outputs / external text
  if (params.permissionLevel === "sensitive" && params.confirmed && params.confirmationSource && params.confirmationSource !== "user") {
    return {
      allowed: false,
      reason: "Sensitive action confirmation can only come directly from the verified user.",
    };
  }

  return { allowed: true };
}
