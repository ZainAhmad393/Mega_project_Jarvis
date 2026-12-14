import { GoogleGenAI } from "@google/genai";

export type KeyProvider = "gemini" | "groq";
export type KeyHealth = "ready" | "cooldown" | "invalid";
export type QuotaFeature =
  | "chat"
  | "learn"
  | "mood"
  | "tts"
  | "stt"
  | "briefing"
  | "vision"
  | "virtual_life"
  | "rag_embed"
  | "workspace"
  | "planner"
  | "probe";

export type CallOutcome = "ok" | "rate_limit" | "error" | "skipped" | "cached" | "local";

export interface ApiKeySlot {
  id: string;
  label: string;
  provider: KeyProvider;
  apiKey: string;
  status: KeyHealth;
  cooldownUntil: number;
  lastError: string;
  backgroundOnly?: boolean;
}

export interface KeyUsageCounters {
  totalCalls: number;
  successCalls: number;
  rateLimitHits: number;
  errorCalls: number;
  lastUsedAt: string | null;
  byFeature: Partial<Record<QuotaFeature, number>>;
}

export interface FeatureQuotaSummary {
  feature: QuotaFeature;
  apiCalls: number;
  savedCalls: number;
  rateLimits: number;
  errors: number;
  lastOutcome: CallOutcome | null;
  lastAt: string | null;
}

export interface ApiCallLogEntry {
  id: number;
  timestamp: string;
  feature: QuotaFeature;
  provider: KeyProvider | "local";
  keyId: string | null;
  keyLabel: string;
  model: string;
  outcome: CallOutcome;
  durationMs: number;
  detail?: string;
}

export interface PublicKeySlot {
  id: string;
  label: string;
  provider: KeyProvider;
  status: KeyHealth;
  cooldownRemainingSec: number;
  backgroundOnly?: boolean;
  usage: KeyUsageCounters;
}

export interface PublicKeyStatus {
  selectedId: string;
  activeId: string | null;
  activeLabel: string;
  keys: PublicKeySlot[];
}

export interface QuotaTelemetryReport {
  keys: PublicKeySlot[];
  featureTotals: FeatureQuotaSummary[];
  recentCalls: ApiCallLogEntry[];
  summary: {
    totalApiCalls: number;
    totalSavedCalls: number;
    totalRateLimits: number;
    primaryKeyId: string | null;
    primaryKeyLabel: string;
    backgroundStrategy: string;
    batchedLearnPending: number;
  };
}

const CORE_FEATURES: QuotaFeature[] = [
  "chat",
  "learn",
  "mood",
  "tts",
  "stt",
  "briefing",
  "vision",
  "virtual_life",
  "rag_embed",
  "workspace",
  "planner",
  "probe",
];

const MAX_CALL_LOG = 80;

function cleanEnvKey(val?: string): string {
  const k = (val || "").trim();
  if (!k || k.includes("your_")) return "";
  return k;
}

function emptyKeyUsage(): KeyUsageCounters {
  return {
    totalCalls: 0,
    successCalls: 0,
    rateLimitHits: 0,
    errorCalls: 0,
    lastUsedAt: null,
    byFeature: {},
  };
}

class ApiKeyManager {
  private slots: ApiKeySlot[] = [];
  private selectedId = "auto";
  private lastActiveId: string | null = null;
  private lastFingerprint = "";
  private usageByKeyId = new Map<string, KeyUsageCounters>();
  private featureStats = new Map<QuotaFeature, FeatureQuotaSummary>();
  private callLog: ApiCallLogEntry[] = [];
  private nextLogId = 1;
  private batchedLearnPendingCount = 0;

  constructor() {
    for (const f of CORE_FEATURES) {
      this.featureStats.set(f, {
        feature: f,
        apiCalls: 0,
        savedCalls: 0,
        rateLimits: 0,
        errors: 0,
        lastOutcome: null,
        lastAt: null,
      });
    }
  }

  setBatchedLearnPending(count: number): void {
    this.batchedLearnPendingCount = Math.max(0, count);
  }

  private getOrCreateKeyUsage(id: string): KeyUsageCounters {
    let u = this.usageByKeyId.get(id);
    if (!u) {
      u = emptyKeyUsage();
      this.usageByKeyId.set(id, u);
    }
    return u;
  }

  private getOrCreateFeatureStat(feature: QuotaFeature): FeatureQuotaSummary {
    let st = this.featureStats.get(feature);
    if (!st) {
      st = {
        feature,
        apiCalls: 0,
        savedCalls: 0,
        rateLimits: 0,
        errors: 0,
        lastOutcome: null,
        lastAt: null,
      };
      this.featureStats.set(feature, st);
    }
    return st;
  }

  private syncFromEnv(): void {
    const geminiVars: Array<{ env: string; id: string; label: string; backgroundOnly?: boolean }> = [
      { env: "GOOGLE_AI_API_KEY", id: "gemini:1", label: "Gemini Key 1" },
      { env: "GOOGLE_AI_API_KEY_1", id: "gemini:1", label: "Gemini Key 1" },
      { env: "GOOGLE_AI_API_KEY_2", id: "gemini:2", label: "Gemini Key 2" },
      { env: "GOOGLE_AI_API_KEY_3", id: "gemini:3", label: "Gemini Key 3" },
      { env: "GOOGLE_AI_API_KEY_4", id: "gemini:4", label: "Gemini Key 4" },
      { env: "GOOGLE_AI_API_KEY_5", id: "gemini:5", label: "Gemini Key 5" },
      { env: "GEMINI_API_KEY", id: "gemini:default", label: "Gemini Default" },
      { env: "JARVIS_BG_GEMINI_KEY", id: "gemini:bg", label: "Gemini Background", backgroundOnly: true },
    ];

    const groqVars: Array<{ env: string; id: string; label: string }> = [
      { env: "GROQ_API_KEY", id: "groq:1", label: "Groq Backup 1" },
      { env: "GROQ_API_KEY_1", id: "groq:1", label: "Groq Backup 1" },
      { env: "GROQ_API_KEY_2", id: "groq:2", label: "Groq Backup 2" },
      { env: "GROQ_API_KEY_3", id: "groq:3", label: "Groq Backup 3" },
      { env: "GROQ_API_KEY_4", id: "groq:4", label: "Groq Backup 4" },
      { env: "GROQ_API_KEY_5", id: "groq:5", label: "Groq Backup 5" },
    ];

    const fingerprint = [...geminiVars, ...groqVars]
      .map((v) => `${v.env}:${cleanEnvKey(process.env[v.env]).slice(-6)}`)
      .join("|");

    if (fingerprint === this.lastFingerprint && this.slots.length > 0) {
      return;
    }
    this.lastFingerprint = fingerprint;

    const prevMap = new Map(this.slots.map((s) => [s.id, s]));
    const nextSlots: ApiKeySlot[] = [];
    const seenKeys = new Set<string>();

    for (const def of [...geminiVars, ...groqVars]) {
      const apiKey = cleanEnvKey(process.env[def.env]);
      if (!apiKey || seenKeys.has(apiKey)) continue;
      if (nextSlots.some((s) => s.id === def.id)) continue;
      seenKeys.add(apiKey);

      const provider: KeyProvider = def.id.startsWith("groq") ? "groq" : "gemini";
      const prev = prevMap.get(def.id);
      nextSlots.push({
        id: def.id,
        label: def.label,
        provider,
        apiKey,
        status: prev && prev.apiKey === apiKey ? prev.status : "ready",
        cooldownUntil: prev && prev.apiKey === apiKey ? prev.cooldownUntil : 0,
        lastError: prev && prev.apiKey === apiKey ? prev.lastError : "",
        backgroundOnly: "backgroundOnly" in def ? Boolean(def.backgroundOnly) : false,
      });
    }

    this.slots = nextSlots;
    if (this.selectedId !== "auto" && !this.slots.some((s) => s.id === this.selectedId)) {
      this.selectedId = "auto";
    }
  }

  private refreshHealthStates(): void {
    const now = Date.now();
    for (const s of this.slots) {
      if (s.status === "cooldown" && s.cooldownUntil > 0 && now >= s.cooldownUntil) {
        s.status = "ready";
        s.cooldownUntil = 0;
        s.lastError = "";
      }
    }
  }

  getOrderedCandidates(): ApiKeySlot[] {
    this.syncFromEnv();
    this.refreshHealthStates();

    const now = Date.now();
    const isAvailable = (s: ApiKeySlot) =>
      s.status === "ready" || (s.status === "cooldown" && now >= s.cooldownUntil);

    if (this.selectedId !== "auto") {
      const chosen = this.slots.find((s) => s.id === this.selectedId);
      const others = this.slots.filter((s) => s.id !== this.selectedId && isAvailable(s));
      const cooldownOthers = this.slots.filter(
        (s) => s.id !== this.selectedId && !isAvailable(s) && s.status !== "invalid"
      );
      return [...(chosen ? [chosen] : []), ...others, ...cooldownOthers];
    }

    const primaryGemini = this.slots.filter((s) => s.provider === "gemini" && !s.backgroundOnly && isAvailable(s));
    const bgGemini = this.slots.filter((s) => s.provider === "gemini" && s.backgroundOnly && isAvailable(s));
    const readyGroq = this.slots.filter((s) => s.provider === "groq" && isAvailable(s));
    const coolingGemini = this.slots.filter((s) => s.provider === "gemini" && !isAvailable(s) && s.status !== "invalid");
    const coolingGroq = this.slots.filter((s) => s.provider === "groq" && !isAvailable(s) && s.status !== "invalid");
    return [...primaryGemini, ...readyGroq, ...bgGemini, ...coolingGemini, ...coolingGroq];
  }

  /**
   * Returns key candidates ordered specifically to protect the primary chat key:
   * 1) Ready Groq keys (when preferGroq is true)
   * 2) Dedicated background Gemini key (JARVIS_BG_GEMINI_KEY)
   * 3) Secondary ready Gemini keys (non-primary, sorted by lowest usage)
   * 4) Primary chat Gemini key only if allowPrimaryFallback !== false and no secondary key exists
   */
  getBackgroundCandidates(opts: { preferGroq?: boolean; allowPrimaryFallback?: boolean } = {}): ApiKeySlot[] {
    this.syncFromEnv();
    this.refreshHealthStates();

    const preferGroq = opts.preferGroq !== false;
    const allowPrimaryFallback = opts.allowPrimaryFallback !== false;
    const now = Date.now();
    const isAvailable = (s: ApiKeySlot) =>
      s.status === "ready" || (s.status === "cooldown" && now >= s.cooldownUntil);

    const primaryChatId = this.getPublicStatus().activeId;
    const readyGroq = this.slots.filter((s) => s.provider === "groq" && isAvailable(s));
    const dedicatedBg = this.slots.filter((s) => s.backgroundOnly && isAvailable(s));
    const secondaryGemini = this.slots
      .filter((s) => s.provider === "gemini" && !s.backgroundOnly && s.id !== primaryChatId && isAvailable(s))
      .sort((a, b) => this.getOrCreateKeyUsage(a.id).totalCalls - this.getOrCreateKeyUsage(b.id).totalCalls);
    const primaryGemini =
      allowPrimaryFallback && primaryChatId
        ? this.slots.filter((s) => s.provider === "gemini" && s.id === primaryChatId && isAvailable(s))
        : [];

    if (preferGroq) {
      return [...readyGroq, ...dedicatedBg, ...secondaryGemini, ...primaryGemini];
    }
    return [...dedicatedBg, ...secondaryGemini, ...readyGroq, ...primaryGemini];
  }

  getActiveGeminiKey(): string {
    const candidates = this.getOrderedCandidates().filter((s) => s.provider === "gemini" && s.status !== "invalid");
    if (!candidates.length) return "";
    const ready = candidates.find((s) => s.status === "ready");
    return (ready || candidates[0]).apiKey;
  }

  getActiveGroqKey(): string {
    const candidates = this.getOrderedCandidates().filter((s) => s.provider === "groq" && s.status !== "invalid");
    if (!candidates.length) return "";
    const ready = candidates.find((s) => s.status === "ready");
    return (ready || candidates[0]).apiKey;
  }

  recordApiCall(params: {
    feature: QuotaFeature;
    slot?: ApiKeySlot | null;
    provider?: KeyProvider | "local";
    model: string;
    outcome: Exclude<CallOutcome, "skipped" | "cached" | "local">;
    durationMs?: number;
    detail?: string;
  }): void {
    const nowIso = new Date().toISOString();
    const slot = params.slot || null;
    const keyId = slot?.id || null;
    const keyLabel = slot?.label || (params.provider === "groq" ? "Groq" : params.provider === "gemini" ? "Gemini" : "External");
    const provider: KeyProvider | "local" = slot?.provider || params.provider || "gemini";

    if (keyId) {
      const u = this.getOrCreateKeyUsage(keyId);
      u.totalCalls += 1;
      u.lastUsedAt = nowIso;
      u.byFeature[params.feature] = (u.byFeature[params.feature] || 0) + 1;
      if (params.outcome === "ok") u.successCalls += 1;
      else if (params.outcome === "rate_limit") u.rateLimitHits += 1;
      else u.errorCalls += 1;
    }

    const fs = this.getOrCreateFeatureStat(params.feature);
    fs.apiCalls += 1;
    fs.lastOutcome = params.outcome;
    fs.lastAt = nowIso;
    if (params.outcome === "rate_limit") fs.rateLimits += 1;
    else if (params.outcome === "error") fs.errors += 1;

    this.pushCallLog({
      id: this.nextLogId++,
      timestamp: nowIso,
      feature: params.feature,
      provider,
      keyId,
      keyLabel,
      model: params.model,
      outcome: params.outcome,
      durationMs: Math.max(0, Math.round(params.durationMs || 0)),
      detail: params.detail ? params.detail.slice(0, 120) : undefined,
    });
  }

  recordSkippedFeature(
    feature: QuotaFeature,
    outcome: "skipped" | "cached" | "local",
    detail?: string,
    model: string = "local"
  ): void {
    const nowIso = new Date().toISOString();
    const fs = this.getOrCreateFeatureStat(feature);
    fs.savedCalls += 1;
    fs.lastOutcome = outcome;
    fs.lastAt = nowIso;

    this.pushCallLog({
      id: this.nextLogId++,
      timestamp: nowIso,
      feature,
      provider: "local",
      keyId: null,
      keyLabel: "0-Quota Local",
      model,
      outcome,
      durationMs: 0,
      detail: detail ? detail.slice(0, 120) : undefined,
    });
  }

  private pushCallLog(entry: ApiCallLogEntry): void {
    this.callLog.unshift(entry);
    if (this.callLog.length > MAX_CALL_LOG) {
      this.callLog.length = MAX_CALL_LOG;
    }
  }

  markKeySuccess(id: string): void {
    const slot = this.slots.find((s) => s.id === id);
    if (slot) {
      slot.status = "ready";
      slot.cooldownUntil = 0;
      slot.lastError = "";
      if (!slot.backgroundOnly) {
        this.lastActiveId = slot.id;
      }
    }
  }

  markKeyFailure(id: string, errStr: string): void {
    const slot = this.slots.find((s) => s.id === id);
    if (!slot) return;
    slot.lastError = errStr.slice(0, 180);

    const isAuth =
      errStr.includes("PERMISSION_DENIED") ||
      errStr.includes("API_KEY_INVALID") ||
      errStr.includes("API key not valid") ||
      errStr.includes("UNAUTHENTICATED") ||
      errStr.includes("401") ||
      errStr.includes("403");

    if (isAuth) {
      slot.status = "invalid";
      slot.cooldownUntil = 0;
      return;
    }

    const isDailyZero = errStr.includes("limit: 0") || errStr.includes("PerDay");
    slot.status = "cooldown";
    slot.cooldownUntil = Date.now() + (isDailyZero ? 15 * 60_000 : 65_000);
  }

  setSelectedKey(id: string): { ok: boolean; status: PublicKeyStatus } {
    this.syncFromEnv();
    if (id === "auto") {
      this.selectedId = "auto";
      return { ok: true, status: this.getPublicStatus() };
    }
    const found = this.slots.find((s) => s.id === id);
    if (!found) {
      return { ok: false, status: this.getPublicStatus() };
    }
    // Allow user to retry a manually selected key immediately
    found.status = "ready";
    found.cooldownUntil = 0;
    this.selectedId = id;
    this.lastActiveId = id;
    return { ok: true, status: this.getPublicStatus() };
  }

  getLastActiveId(): string | null {
    return this.lastActiveId;
  }

  private serializeSlot(s: ApiKeySlot, now: number): PublicKeySlot {
    const u = this.getOrCreateKeyUsage(s.id);
    return {
      id: s.id,
      label: s.label,
      provider: s.provider,
      status: s.status,
      cooldownRemainingSec:
        s.status === "cooldown" && s.cooldownUntil > now
          ? Math.max(1, Math.ceil((s.cooldownUntil - now) / 1000))
          : 0,
      backgroundOnly: Boolean(s.backgroundOnly),
      usage: {
        totalCalls: u.totalCalls,
        successCalls: u.successCalls,
        rateLimitHits: u.rateLimitHits,
        errorCalls: u.errorCalls,
        lastUsedAt: u.lastUsedAt,
        byFeature: { ...u.byFeature },
      },
    };
  }

  getPublicStatus(): PublicKeyStatus {
    this.syncFromEnv();
    this.refreshHealthStates();
    const now = Date.now();
    const activeSlot =
      (this.selectedId !== "auto" && this.slots.find((s) => s.id === this.selectedId)) ||
      (this.lastActiveId && this.slots.find((s) => s.id === this.lastActiveId && s.status === "ready")) ||
      this.slots.find((s) => s.provider === "gemini" && !s.backgroundOnly && s.status === "ready") ||
      this.slots.find((s) => s.status === "ready") ||
      this.slots[0] ||
      null;

    return {
      selectedId: this.selectedId,
      activeId: activeSlot?.id || null,
      activeLabel: activeSlot ? activeSlot.label : "No Key Configured",
      keys: this.slots.map((s) => this.serializeSlot(s, now)),
    };
  }

  getQuotaTelemetry(): QuotaTelemetryReport {
    const status = this.getPublicStatus();
    const featureTotals = CORE_FEATURES.map((f) => {
      const st = this.getOrCreateFeatureStat(f);
      return { ...st };
    });

    const totalApiCalls = featureTotals.reduce((acc, f) => acc + f.apiCalls, 0);
    const totalSavedCalls = featureTotals.reduce((acc, f) => acc + f.savedCalls, 0);
    const totalRateLimits = featureTotals.reduce((acc, f) => acc + f.rateLimits, 0);

    const hasGroq = status.keys.some((k) => k.provider === "groq" && k.status !== "invalid");
    const hasBgGemini = status.keys.some((k) => k.backgroundOnly && k.status !== "invalid");
    const hasSecondGemini = status.keys.filter((k) => k.provider === "gemini" && !k.backgroundOnly && k.status !== "invalid").length > 1;
    const backgroundStrategy = hasGroq
      ? "Groq Fast First -> Secondary/BG Gemini"
      : hasBgGemini
        ? "Dedicated Background Gemini Key"
        : hasSecondGemini
          ? "Secondary Gemini Key (Lowest Usage)"
          : "Primary Gemini (Batched + Skipped Casual)";

    return {
      keys: status.keys,
      featureTotals,
      recentCalls: this.callLog.slice(0, 40),
      summary: {
        totalApiCalls,
        totalSavedCalls,
        totalRateLimits,
        primaryKeyId: status.activeId,
        primaryKeyLabel: status.activeLabel,
        backgroundStrategy,
        batchedLearnPending: this.batchedLearnPendingCount,
      },
    };
  }

  async probeAndSelectBestFreeKey(): Promise<{
    found: boolean;
    message: string;
    status: PublicKeyStatus;
  }> {
    this.syncFromEnv();
    if (!this.slots.length) {
      return {
        found: false,
        message: "No API keys found in Settings > Secrets.",
        status: this.getPublicStatus(),
      };
    }

    const { GEMINI_LITE_MODEL } = await import("./geminiClient.js");

    // Put Gemini keys before Groq keys when probing for an active free key
    const ordered = [
      ...this.slots.filter((s) => s.provider === "gemini" && !s.backgroundOnly),
      ...this.slots.filter((s) => s.provider === "groq"),
      ...this.slots.filter((s) => s.backgroundOnly),
    ];

    for (const slot of ordered) {
      const started = performance.now();
      try {
        if (slot.provider === "gemini") {
          const ai = new GoogleGenAI({
            apiKey: slot.apiKey,
            httpOptions: { headers: { "User-Agent": "aistudio-build" } },
          });
          await ai.models.generateContent({
            model: GEMINI_LITE_MODEL,
            contents: "ok",
          });
          this.recordApiCall({
            feature: "probe",
            slot,
            model: GEMINI_LITE_MODEL,
            outcome: "ok",
            durationMs: performance.now() - started,
          });
        } else {
          const fastModel = (process.env.GROQ_FAST_MODEL || "llama-3.1-8b-instant").trim();
          const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${slot.apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: fastModel,
              messages: [{ role: "user", content: "ok" }],
              max_tokens: 5,
            }),
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`Groq ${res.status}`);
          this.recordApiCall({
            feature: "probe",
            slot,
            model: fastModel,
            outcome: "ok",
            durationMs: performance.now() - started,
          });
        }

        this.markKeySuccess(slot.id);
        this.selectedId = "auto";
        return {
          found: true,
          message: `Found free working key: ${slot.label}`,
          status: this.getPublicStatus(),
        };
      } catch (err) {
        const es = String(err);
        const isRl = es.includes("RESOURCE_EXHAUSTED") || es.includes("429");
        this.recordApiCall({
          feature: "probe",
          slot,
          model: slot.provider === "gemini" ? GEMINI_LITE_MODEL : (process.env.GROQ_FAST_MODEL || "llama-3.1-8b-instant"),
          outcome: isRl ? "rate_limit" : "error",
          durationMs: performance.now() - started,
          detail: es,
        });
        this.markKeyFailure(slot.id, es);
      }
    }

    return {
      found: false,
      message: "All configured keys are currently rate-limited or invalid.",
      status: this.getPublicStatus(),
    };
  }
}

export const keyManager = new ApiKeyManager();
