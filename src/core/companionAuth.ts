import crypto from "node:crypto";
import QRCode from "qrcode";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import {
  type CompanionDeviceRecord,
  type StoredPasskeyRecord,
  getSecurityStateSnapshot,
  hashOpaqueToken,
  isPanicLocked,
  markSessionRevoked,
  persistSecurityState,
  recordSecurityAlert,
  recordSecurityAudit,
} from "./security.js";

export type CompanionPlatform = "android" | "ios" | "desktop" | "unknown";

export const DEFAULT_COMPANION_SCOPES = [
  "chat",
  "voice",
  "tasks",
  "push",
  "briefing",
  "safe_open",
] as const;

interface PendingPairing {
  pairId: string;
  codeHash: string;
  labelHint: string;
  createdByIp: string;
  createdAt: number;
  expiresAt: number;
}

interface PendingWebAuthnChallenge {
  challenge: string;
  mode: "register" | "authenticate";
  deviceId?: string;
  label?: string;
  rpID: string;
  origin: string;
  expiresAt: number;
}

const PAIRING_TTL_MS = 3 * 60_000; // 3 minutes
const WEBAUTHN_TTL_MS = 2 * 60_000; // 2 minutes
const pendingPairings = new Map<string, PendingPairing>();
const pendingChallenges = new Map<string, PendingWebAuthnChallenge>();

const PAIR_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // avoids ambiguous 0/O/1/I

function pruneExpiredEphemeral(): void {
  const now = Date.now();
  for (const [k, v] of pendingPairings.entries()) {
    if (v.expiresAt <= now) pendingPairings.delete(k);
  }
  for (const [k, v] of pendingChallenges.entries()) {
    if (v.expiresAt <= now) pendingChallenges.delete(k);
  }
}

function generatePairingCode(): string {
  const bytes = crypto.randomBytes(12);
  let raw = "";
  for (let i = 0; i < 12; i++) {
    raw += PAIR_ALPHABET[bytes[i] % PAIR_ALPHABET.length];
  }
  return `JRV-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

export function normalizePairingCode(raw: string): string {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
}

export function detectCompanionPlatform(userAgent?: string, explicit?: string): CompanionPlatform {
  const exp = String(explicit || "").trim().toLowerCase();
  if (exp === "android" || exp === "ios" || exp === "desktop") return exp;
  const ua = String(userAgent || "");
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  if (/windows|macintosh|linux|x11/i.test(ua)) return "desktop";
  return "unknown";
}

export function deriveCompanionDeviceId(params: {
  explicitDeviceId?: string | null;
  userAgent?: string;
  platform?: string;
}): string {
  const clean = String(params.explicitDeviceId || "").trim();
  if (/^dev-[a-zA-Z0-9_-]{8,48}$/.test(clean)) return clean;
  return `dev-${crypto.randomUUID().slice(0, 14)}`;
}

export function upsertCompanionDevice(params: {
  deviceId: string;
  label?: string;
  platform?: string;
  userAgent?: string;
  ip?: string;
  biometricEnabled?: boolean;
}): CompanionDeviceRecord {
  const sec = getSecurityStateSnapshot();
  if (!Array.isArray(sec.companionDevices)) sec.companionDevices = [];
  const nowIso = new Date().toISOString();
  const existing = sec.companionDevices.find((d) => d.deviceId === params.deviceId);
  const cleanPlatform = detectCompanionPlatform(params.userAgent, params.platform);
  const defaultLabel =
    cleanPlatform === "ios"
      ? "iPhone / iPad Companion"
      : cleanPlatform === "android"
        ? "Android Phone Companion"
        : cleanPlatform === "desktop"
          ? "Desktop HUD"
          : "Companion Device";
  const cleanLabel = String(params.label || "").trim().slice(0, 64) || defaultLabel;

  if (existing && !existing.revokedAt) {
    if (params.label && params.label.trim()) existing.label = cleanLabel;
    if (cleanPlatform !== "unknown") existing.platform = cleanPlatform;
    existing.lastActiveAt = nowIso;
    if (params.ip) existing.lastIp = String(params.ip).slice(0, 64);
    if (params.userAgent) existing.userAgent = String(params.userAgent).slice(0, 140);
    if (typeof params.biometricEnabled === "boolean") {
      existing.biometricEnabled = params.biometricEnabled || existing.biometricEnabled;
    }
    persistSecurityState();
    return existing;
  }

  const nextRec: CompanionDeviceRecord = {
    deviceId: params.deviceId,
    label: cleanLabel,
    platform: cleanPlatform,
    pairedAt: nowIso,
    lastActiveAt: nowIso,
    lastIp: String(params.ip || "unknown").slice(0, 64),
    userAgent: String(params.userAgent || "").slice(0, 140),
    revokedAt: null,
    biometricEnabled: Boolean(params.biometricEnabled),
    scopes: [...DEFAULT_COMPANION_SCOPES],
  };

  sec.companionDevices = [
    nextRec,
    ...sec.companionDevices.filter((d) => d.deviceId !== params.deviceId),
  ].slice(0, 25);
  persistSecurityState();
  return nextRec;
}

export function touchCompanionDevice(deviceId?: string | null, ip?: string): void {
  if (!deviceId) return;
  const sec = getSecurityStateSnapshot();
  const found = (sec.companionDevices || []).find((d) => d.deviceId === deviceId && !d.revokedAt);
  if (!found) return;
  const prevMs = Date.parse(found.lastActiveAt || "");
  if (Number.isFinite(prevMs) && Date.now() - prevMs < 60_000) return;
  found.lastActiveAt = new Date().toISOString();
  if (ip) found.lastIp = String(ip).slice(0, 64);
  persistSecurityState();
}

export function listCompanionDevices(): Array<{
  deviceId: string;
  label: string;
  platform: string;
  pairedAt: string;
  lastActiveAt: string;
  lastIp: string;
  revokedAt: string | null;
  biometricEnabled: boolean;
  passkeyCount: number;
  scopes: string[];
}> {
  const sec = getSecurityStateSnapshot();
  const creds = sec.webauthnCredentials || [];
  return (sec.companionDevices || []).map((d) => ({
    deviceId: d.deviceId,
    label: d.label,
    platform: d.platform,
    pairedAt: d.pairedAt,
    lastActiveAt: d.lastActiveAt,
    lastIp: d.lastIp,
    revokedAt: d.revokedAt,
    biometricEnabled: Boolean(d.biometricEnabled),
    passkeyCount: creds.filter((c) => c.deviceId === d.deviceId).length,
    scopes: Array.isArray(d.scopes) ? [...d.scopes] : [...DEFAULT_COMPANION_SCOPES],
  }));
}

export function getPasskeySummary(): { enabled: boolean; count: number; items: Array<{ id: string; label: string; deviceId: string; createdAt: string; lastUsedAt: string | null }> } {
  const sec = getSecurityStateSnapshot();
  const activeDevices = new Set((sec.companionDevices || []).filter((d) => !d.revokedAt).map((d) => d.deviceId));
  const items = (sec.webauthnCredentials || [])
    .filter((c) => !c.deviceId || activeDevices.has(c.deviceId) || !(sec.companionDevices || []).some((d) => d.deviceId === c.deviceId))
    .map((c) => ({
      id: c.id,
      label: c.label,
      deviceId: c.deviceId,
      createdAt: c.createdAt,
      lastUsedAt: c.lastUsedAt,
    }));
  return {
    enabled: items.length > 0,
    count: items.length,
    items,
  };
}

export function revokeCompanionDevice(
  deviceId: string,
  actorIp = "local"
): { ok: boolean; revokedSessionIds: string[]; deviceLabel?: string } {
  const sec = getSecurityStateSnapshot();
  const dev = (sec.companionDevices || []).find((d) => d.deviceId === deviceId);
  if (!dev) return { ok: false, revokedSessionIds: [] };

  const nowIso = new Date().toISOString();
  dev.revokedAt = nowIso;

  const revokedSessions: string[] = [];
  for (const rt of sec.refreshTokens || []) {
    if (rt.deviceId === deviceId && !rt.revokedAt) {
      rt.revokedAt = nowIso;
      markSessionRevoked(rt.sessionId);
      revokedSessions.push(rt.sessionId);
    }
  }
  sec.webauthnCredentials = (sec.webauthnCredentials || []).filter((c) => c.deviceId !== deviceId);
  persistSecurityState();

  recordSecurityAudit(
    "companion_device_revoked",
    "warn",
    "owner",
    "owner",
    actorIp,
    `Revoked companion device '${dev.label}' (${deviceId})`
  );
  return { ok: true, revokedSessionIds: revokedSessions, deviceLabel: dev.label };
}

export async function createCompanionPairing(params: {
  origin: string;
  createdByIp: string;
  labelHint?: string;
}): Promise<{
  pairId: string;
  pairCode: string;
  pairUrl: string;
  qrDataUrl: string;
  expiresAt: number;
  ttlSec: number;
}> {
  pruneExpiredEphemeral();
  if (isPanicLocked()) {
    throw new Error("Panic lock is active. Unlock Jarvis first.");
  }
  const pairId = `pair-${crypto.randomUUID().slice(0, 10)}`;
  const pairCode = generatePairingCode();
  const codeHash = hashOpaqueToken(normalizePairingCode(pairCode));
  const expiresAt = Date.now() + PAIRING_TTL_MS;

  pendingPairings.set(pairId, {
    pairId,
    codeHash,
    labelHint: String(params.labelHint || "").trim().slice(0, 64),
    createdByIp: params.createdByIp,
    createdAt: Date.now(),
    expiresAt,
  });

  // Cap active unused pairing codes to 5
  if (pendingPairings.size > 5) {
    const oldestKey = pendingPairings.keys().next().value;
    if (oldestKey) pendingPairings.delete(oldestKey);
  }

  const cleanOrigin = params.origin.replace(/\/+$/, "");
  const pairUrl = `${cleanOrigin}/?pair=${encodeURIComponent(pairCode)}`;
  const qrDataUrl = await QRCode.toDataURL(pairUrl, {
    errorCorrectionLevel: "M",
    margin: 2,
    width: 240,
    color: { dark: "#091024", light: "#F8FAFC" },
  });

  recordSecurityAudit(
    "companion_pair_created",
    "info",
    "owner",
    "owner",
    params.createdByIp,
    `Generated 3m mobile pairing code (${pairId})`
  );

  return {
    pairId,
    pairCode,
    pairUrl,
    qrDataUrl,
    expiresAt,
    ttlSec: Math.floor(PAIRING_TTL_MS / 1000),
  };
}

export function claimCompanionPairing(params: {
  pairCode: string;
  label?: string;
  platform?: string;
  userAgent?: string;
  ip: string;
  deviceIdHint?: string;
}): { ok: true; device: CompanionDeviceRecord } | { ok: false; error: string } {
  pruneExpiredEphemeral();
  if (isPanicLocked()) {
    return { ok: false, error: "Panic lock is active. Companion pairing is disabled until owner unlocks." };
  }
  const normalized = normalizePairingCode(params.pairCode);
  if (normalized.length < 10) {
    return { ok: false, error: "Invalid pairing code format." };
  }
  const candidateHash = hashOpaqueToken(normalized);
  const candBuf = Buffer.from(candidateHash, "hex");

  let matched: PendingPairing | null = null;
  for (const entry of pendingPairings.values()) {
    const targetBuf = Buffer.from(entry.codeHash, "hex");
    if (candBuf.length === targetBuf.length && crypto.timingSafeEqual(candBuf, targetBuf)) {
      matched = entry;
      break;
    }
  }
  if (!matched) {
    recordSecurityAudit("companion_pair_failed", "warn", "anonymous", "guest", params.ip, "Invalid or expired pairing code");
    return { ok: false, error: "Pairing code is invalid or expired. Generate a fresh code on your main device." };
  }

  // Single-use consume
  pendingPairings.delete(matched.pairId);
  if (Date.now() > matched.expiresAt) {
    return { ok: false, error: "Pairing code expired. Generate a fresh code." };
  }

  const deviceId = deriveCompanionDeviceId({
    explicitDeviceId: params.deviceIdHint,
    userAgent: params.userAgent,
    platform: params.platform,
  });
  const device = upsertCompanionDevice({
    deviceId,
    label: params.label || matched.labelHint || undefined,
    platform: params.platform,
    userAgent: params.userAgent,
    ip: params.ip,
  });

  recordSecurityAudit(
    "companion_device_paired",
    "info",
    "owner",
    "owner",
    params.ip,
    `Paired mobile companion '${device.label}' (${device.deviceId})`
  );

  return { ok: true, device };
}

export async function beginPasskeyRegistration(params: {
  rpID: string;
  origin: string;
  deviceId: string;
  label?: string;
}): Promise<{ challengeId: string; options: Awaited<ReturnType<typeof generateRegistrationOptions>> }> {
  pruneExpiredEphemeral();
  if (isPanicLocked()) {
    throw new Error("Panic lock is active.");
  }
  const sec = getSecurityStateSnapshot();
  const existingCreds = (sec.webauthnCredentials || []).map((c) => ({
    id: c.id,
    transports: c.transports as AuthenticatorTransportFuture[],
  }));

  const options = await generateRegistrationOptions({
    rpName: "J.A.R.V.I.S Companion",
    rpID: params.rpID,
    userName: "zain@jarvis.local",
    userDisplayName: "Zain (Owner)",
    userID: new TextEncoder().encode("jarvis-owner-zain"),
    attestationType: "none",
    excludeCredentials: existingCreds,
    authenticatorSelection: {
      authenticatorAttachment: "platform",
      residentKey: "preferred",
      userVerification: "required",
    },
    timeout: 90_000,
  });

  const challengeId = `wreg-${crypto.randomUUID()}`;
  pendingChallenges.set(challengeId, {
    challenge: options.challenge,
    mode: "register",
    deviceId: params.deviceId,
    label: String(params.label || "Phone Biometrics").trim().slice(0, 64),
    rpID: params.rpID,
    origin: params.origin,
    expiresAt: Date.now() + WEBAUTHN_TTL_MS,
  });

  return { challengeId, options };
}

export async function finishPasskeyRegistration(params: {
  challengeId: string;
  response: RegistrationResponseJSON;
  expectedOrigin: string;
  expectedRPID: string;
  ip: string;
  userAgent?: string;
  platform?: string;
}): Promise<{ ok: true; passkey: { id: string; label: string; deviceId: string } } | { ok: false; error: string }> {
  pruneExpiredEphemeral();
  const pending = pendingChallenges.get(params.challengeId);
  if (!pending || pending.mode !== "register") {
    return { ok: false, error: "Biometric registration session expired. Please try again." };
  }
  pendingChallenges.delete(params.challengeId);
  if (Date.now() > pending.expiresAt) {
    return { ok: false, error: "Biometric registration challenge timed out." };
  }

  try {
    const verification = await verifyRegistrationResponse({
      response: params.response,
      expectedChallenge: pending.challenge,
      expectedOrigin: params.expectedOrigin,
      expectedRPID: params.expectedRPID,
      requireUserVerification: true,
    });

    if (!verification.verified || !verification.registrationInfo) {
      return { ok: false, error: "Biometric verification failed." };
    }

    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    const deviceId = pending.deviceId || deriveCompanionDeviceId({ userAgent: params.userAgent, platform: params.platform });
    const dev = upsertCompanionDevice({
      deviceId,
      label: pending.label,
      platform: params.platform,
      userAgent: params.userAgent,
      ip: params.ip,
      biometricEnabled: true,
    });

    const sec = getSecurityStateSnapshot();
    const record: StoredPasskeyRecord = {
      id: credential.id,
      publicKeyB64Url: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      transports: Array.isArray(credential.transports) ? credential.transports.map(String) : ["internal"],
      deviceType: String(credentialDeviceType || "singleDevice"),
      backedUp: Boolean(credentialBackedUp),
      deviceId: dev.deviceId,
      label: pending.label || dev.label,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    };

    sec.webauthnCredentials = [
      record,
      ...(sec.webauthnCredentials || []).filter((c) => c.id !== record.id),
    ].slice(0, 12);
    persistSecurityState();

    recordSecurityAudit(
      "passkey_enrolled",
      "info",
      "owner",
      "owner",
      params.ip,
      `Biometric passkey enrolled for '${dev.label}' (${dev.deviceId})`
    );

    return {
      ok: true,
      passkey: { id: record.id, label: record.label, deviceId: dev.deviceId },
    };
  } catch (err) {
    recordSecurityAudit("passkey_enroll_failed", "warn", "owner", "owner", params.ip, String(err).slice(0, 140));
    return { ok: false, error: err instanceof Error ? err.message : "Could not verify biometric passkey." };
  }
}

export async function beginPasskeyAuthentication(params: {
  rpID: string;
  origin: string;
}): Promise<{ challengeId: string; options: Awaited<ReturnType<typeof generateAuthenticationOptions>> } | null> {
  pruneExpiredEphemeral();
  if (isPanicLocked()) return null;
  const sec = getSecurityStateSnapshot();
  const revokedDevs = new Set((sec.companionDevices || []).filter((d) => d.revokedAt).map((d) => d.deviceId));
  const activeCreds = (sec.webauthnCredentials || []).filter((c) => !revokedDevs.has(c.deviceId));
  if (!activeCreds.length) return null;

  const options = await generateAuthenticationOptions({
    rpID: params.rpID,
    userVerification: "required",
    allowCredentials: activeCreds.map((c) => ({
      id: c.id,
      transports: c.transports as AuthenticatorTransportFuture[],
    })),
    timeout: 90_000,
  });

  const challengeId = `wauth-${crypto.randomUUID()}`;
  pendingChallenges.set(challengeId, {
    challenge: options.challenge,
    mode: "authenticate",
    rpID: params.rpID,
    origin: params.origin,
    expiresAt: Date.now() + WEBAUTHN_TTL_MS,
  });

  return { challengeId, options };
}

export async function finishPasskeyAuthentication(params: {
  challengeId: string;
  response: AuthenticationResponseJSON;
  expectedOrigin: string;
  expectedRPID: string;
  ip: string;
  userAgent?: string;
}): Promise<
  | { ok: true; deviceId: string; label: string }
  | { ok: false; error: string }
> {
  pruneExpiredEphemeral();
  if (isPanicLocked()) {
    return { ok: false, error: "Panic lock is active. Unlock with your Owner passphrase and 2FA." };
  }
  const pending = pendingChallenges.get(params.challengeId);
  if (!pending || pending.mode !== "authenticate") {
    return { ok: false, error: "Biometric unlock challenge expired. Please try again." };
  }
  pendingChallenges.delete(params.challengeId);
  if (Date.now() > pending.expiresAt) {
    return { ok: false, error: "Biometric unlock challenge timed out." };
  }

  const sec = getSecurityStateSnapshot();
  const credRec = (sec.webauthnCredentials || []).find((c) => c.id === params.response?.id);
  if (!credRec) {
    recordSecurityAudit("passkey_auth_failed", "warn", "anonymous", "guest", params.ip, "Unknown passkey credential ID");
    return { ok: false, error: "Passkey is not registered or was revoked." };
  }

  const dev = (sec.companionDevices || []).find((d) => d.deviceId === credRec.deviceId);
  if (dev && dev.revokedAt) {
    return { ok: false, error: "This companion device was revoked. Re-pair or sign in with owner passphrase." };
  }

  try {
    const verification = await verifyAuthenticationResponse({
      response: params.response,
      expectedChallenge: pending.challenge,
      expectedOrigin: params.expectedOrigin,
      expectedRPID: params.expectedRPID,
      requireUserVerification: true,
      credential: {
        id: credRec.id,
        publicKey: new Uint8Array(Buffer.from(credRec.publicKeyB64Url, "base64url")),
        counter: credRec.counter,
        transports: credRec.transports as AuthenticatorTransportFuture[],
      },
    });

    if (!verification.verified) {
      return { ok: false, error: "Biometric authentication could not be verified." };
    }

    credRec.counter = verification.authenticationInfo.newCounter;
    credRec.lastUsedAt = new Date().toISOString();
    if (dev) {
      dev.lastActiveAt = credRec.lastUsedAt;
      dev.lastIp = String(params.ip || "unknown").slice(0, 64);
      dev.biometricEnabled = true;
    }
    persistSecurityState();

    recordSecurityAudit(
      "passkey_login",
      "info",
      "owner",
      "owner",
      params.ip,
      `Biometric passkey unlock succeeded (${credRec.label})`
    );
    return { ok: true, deviceId: credRec.deviceId, label: credRec.label };
  } catch (err) {
    recordSecurityAlert(
      "passkey_auth_failed",
      "warn",
      "Failed biometric unlock attempt",
      `IP ${params.ip}: ${String(err).slice(0, 120)}`
    );
    return { ok: false, error: "Biometric verification failed." };
  }
}

export function deletePasskeyById(passkeyId: string, actorIp = "local"): boolean {
  const sec = getSecurityStateSnapshot();
  const prevLen = (sec.webauthnCredentials || []).length;
  sec.webauthnCredentials = (sec.webauthnCredentials || []).filter((c) => c.id !== passkeyId);
  if (sec.webauthnCredentials.length < prevLen) {
    persistSecurityState();
    recordSecurityAudit("passkey_removed", "warn", "owner", "owner", actorIp, `Removed biometric passkey ${passkeyId.slice(0, 12)}...`);
    return true;
  }
  return false;
}
