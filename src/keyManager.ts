import { GoogleGenAI } from "@google/genai";

export type KeyProvider = "gemini" | "groq";
export type KeyHealth = "ready" | "cooldown" | "invalid";

export interface ApiKeySlot {
  id: string;
  label: string;
  provider: KeyProvider;
  apiKey: string;
  status: KeyHealth;
  cooldownUntil: number;
  lastError: string;
}

export interface PublicKeySlot {
  id: string;
  label: string;
  provider: KeyProvider;
  status: KeyHealth;
  cooldownRemainingSec: number;
}

export interface PublicKeyStatus {
  selectedId: string;
  activeId: string | null;
  activeLabel: string;
  keys: PublicKeySlot[];
}

function cleanEnvKey(val?: string): string {
  const k = (val || "").trim();
  if (!k || k.includes("your_")) return "";
  return k;
}

class ApiKeyManager {
  private slots: ApiKeySlot[] = [];
  private selectedId = "auto";
  private lastActiveId: string | null = null;
  private lastFingerprint = "";

  private syncFromEnv(): void {
    const geminiVars: Array<{ env: string; id: string; label: string }> = [
      { env: "GOOGLE_AI_API_KEY", id: "gemini:1", label: "Gemini Key 1" },
      { env: "GOOGLE_AI_API_KEY_1", id: "gemini:1", label: "Gemini Key 1" },
      { env: "GOOGLE_AI_API_KEY_2", id: "gemini:2", label: "Gemini Key 2" },
      { env: "GOOGLE_AI_API_KEY_3", id: "gemini:3", label: "Gemini Key 3" },
      { env: "GOOGLE_AI_API_KEY_4", id: "gemini:4", label: "Gemini Key 4" },
      { env: "GOOGLE_AI_API_KEY_5", id: "gemini:5", label: "Gemini Key 5" },
      { env: "GEMINI_API_KEY", id: "gemini:default", label: "Gemini Default" },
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

    const readyGemini = this.slots.filter((s) => s.provider === "gemini" && isAvailable(s));
    const readyGroq = this.slots.filter((s) => s.provider === "groq" && isAvailable(s));
    const coolingGemini = this.slots.filter((s) => s.provider === "gemini" && !isAvailable(s) && s.status !== "invalid");
    const coolingGroq = this.slots.filter((s) => s.provider === "groq" && !isAvailable(s) && s.status !== "invalid");
    return [...readyGemini, ...readyGroq, ...coolingGemini, ...coolingGroq];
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

  markKeySuccess(id: string): void {
    const slot = this.slots.find((s) => s.id === id);
    if (slot) {
      slot.status = "ready";
      slot.cooldownUntil = 0;
      slot.lastError = "";
      this.lastActiveId = slot.id;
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

  getPublicStatus(): PublicKeyStatus {
    this.syncFromEnv();
    this.refreshHealthStates();
    const now = Date.now();
    const activeSlot =
      (this.selectedId !== "auto" && this.slots.find((s) => s.id === this.selectedId)) ||
      (this.lastActiveId && this.slots.find((s) => s.id === this.lastActiveId && s.status === "ready")) ||
      this.getOrderedCandidates().find((s) => s.status === "ready") ||
      this.slots[0] ||
      null;

    return {
      selectedId: this.selectedId,
      activeId: activeSlot?.id || null,
      activeLabel: activeSlot ? activeSlot.label : "No Key Configured",
      keys: this.slots.map((s) => ({
        id: s.id,
        label: s.label,
        provider: s.provider,
        status: s.status,
        cooldownRemainingSec:
          s.status === "cooldown" && s.cooldownUntil > now
            ? Math.max(1, Math.ceil((s.cooldownUntil - now) / 1000))
            : 0,
      })),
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

    // Put Gemini keys before Groq keys when probing for an active free key
    const ordered = [
      ...this.slots.filter((s) => s.provider === "gemini"),
      ...this.slots.filter((s) => s.provider === "groq"),
    ];

    for (const slot of ordered) {
      try {
        if (slot.provider === "gemini") {
          const ai = new GoogleGenAI({
            apiKey: slot.apiKey,
            httpOptions: { headers: { "User-Agent": "aistudio-build" } },
          });
          await ai.models.generateContent({
            model: "gemini-3.1-flash-lite",
            contents: "ok",
          });
        } else {
          const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${slot.apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: (process.env.GROQ_FAST_MODEL || "llama-3.1-8b-instant").trim(),
              messages: [{ role: "user", content: "ok" }],
              max_tokens: 5,
            }),
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`Groq ${res.status}`);
        }

        this.markKeySuccess(slot.id);
        this.selectedId = "auto";
        return {
          found: true,
          message: `Found free working key: ${slot.label}`,
          status: this.getPublicStatus(),
        };
      } catch (err) {
        this.markKeyFailure(slot.id, String(err));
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
