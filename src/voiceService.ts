import {
  getGeminiClientForKey,
  getGeminiTtsClientForKey,
  GEMINI_TTS_MODEL,
  GEMINI_TRANSCRIBE_MODEL,
} from "./geminiClient.js";
import { keyManager } from "./keyManager.js";
import {
  containsUrduScript,
  detectInputLanguage,
  looksLikeRomanUrdu,
  transliterateRomanUrduForTts,
} from "./core/language.js";

const URDU_ABBREVIATIONS: Record<string, string> = {
  email: "ای میل",
  whatsapp: "واٹس ایپ",
  youtube: "یوٹیوب",
  ai: "اے آئی",
  api: "اے پی آئی",
  todo: "کام",
  task: "ٹاسک",
  tasks: "ٹاسک",
  "ٹاسکس": "ٹاسک",
  message: "میسج",
  call: "کال",
  meeting: "میٹنگ",
  reminder: "ریمائنڈر",
  schedule: "شیڈول",
  online: "آن لائن",
  offline: "آف لائن",
  ready: "تیار",
  sir: "سر",
  jarvis: "جاروس",
  ok: "اوکے",
  okay: "اوکے",
  sorry: "سوری",
  hello: "ہیلو",
  hi: "ہائے",
  thanks: "شکریہ",
  "thank you": "شکریہ",
  zain: "زین",
  ahmad: "احمد",
};

const WHISPER_HALLUCINATIONS = new Set([
  "transcribe accurately in english, urdu, or roman urdu for jarvis assistant.",
  "transcribe in english, urdu, or roman urdu.",
  "thank you.",
  "thanks for watching.",
  "the the",
  "you",
  "okay.",
  "bye.",
  ".",
]);

function transliterateForUrduTts(text: string): string {
  // First convert Roman Urdu vocabulary into Urdu script for authentic Urdu TTS pronunciation
  let out = transliterateRomanUrduForTts(text);
  const abbrKeys = Object.keys(URDU_ABBREVIATIONS).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`\\b(${abbrKeys.join("|")})\\b`, "gi");
  out = out.replace(re, (m) => URDU_ABBREVIATIONS[m.toLowerCase()] || m);
  return out;
}

export function detectLanguage(text: string): string {
  return detectInputLanguage(text);
}

export function cleanForTts(text: string, language?: string | null): string {
  if (!text) return "";
  let cleaned = text
    .replace(/https?:\/\/\S+|www\.\S+/gi, " link ")
    .replace(/\bj\s*\.\s*a\s*\.\s*r\s*\.\s*v\s*\.\s*i\s*\.\s*s\.?/gi, "Jarvis")
    .replace(/[\u2010-\u2015\-_*>#`~]+/g, " ")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "");

  const hasUrdu = containsUrduScript(cleaned);
  const hasRoman = looksLikeRomanUrdu(cleaned);
  const normHint = (language || "").trim().toLowerCase();
  const useUrduPhonetics =
    hasUrdu ||
    hasRoman ||
    normHint === "ur" ||
    normHint === "roman" ||
    normHint === "mix" ||
    normHint === "mixed";

  if (useUrduPhonetics) {
    cleaned = transliterateForUrduTts(cleaned);
  } else {
    cleaned = cleaned.replace(/\bzain ahmad\b/gi, "Zayn Ahmad");
  }
  return cleaned.replace(/\s+/g, " ").trim();
}

export const DEFAULT_VOICE_NAME = "Charon";

export interface VoicePreset {
  name: string;
  gender: "male" | "female" | "neutral";
  label: string;
}

export const VOICE_PRESETS: VoicePreset[] = [
  { name: "Charon", gender: "male", label: "Charon (Deep Male • Default)" },
  { name: "Fenrir", gender: "male", label: "Fenrir (Bold Male)" },
  { name: "Orus", gender: "male", label: "Orus (Crisp Male)" },
  { name: "Puck", gender: "male", label: "Puck (Upbeat Male)" },
  { name: "Zephyr", gender: "neutral", label: "Zephyr (Bright)" },
  { name: "Aoede", gender: "female", label: "Aoede (Soft Female)" },
  { name: "Kore", gender: "female", label: "Kore (Clear Female)" },
];

const VALID_VOICE_SET = new Set(VOICE_PRESETS.map((v) => v.name.toLowerCase()));

let configuredVoiceName: string = (() => {
  const envVoice = (process.env.JARVIS_VOICE_NAME || "").trim();
  const match = VOICE_PRESETS.find((v) => v.name.toLowerCase() === envVoice.toLowerCase());
  return match ? match.name : DEFAULT_VOICE_NAME;
})();

export function normalizeVoiceName(raw?: string | null): string {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean || !VALID_VOICE_SET.has(clean)) return DEFAULT_VOICE_NAME;
  return VOICE_PRESETS.find((v) => v.name.toLowerCase() === clean)?.name || DEFAULT_VOICE_NAME;
}

export function getConfiguredVoiceName(): string {
  return configuredVoiceName;
}

export function setConfiguredVoiceName(raw: string): string {
  const next = normalizeVoiceName(raw);
  if (next !== configuredVoiceName) {
    configuredVoiceName = next;
    SHORT_TTS_CACHE.clear();
    GREETING_TTS_CACHE.clear();
  }
  return configuredVoiceName;
}

export interface GeneratedTts {
  audio: Buffer;
  mimeType: string;
  source?: "gemini" | "elevenlabs";
  voiceName?: string;
  latencyMs?: number;
  cached?: boolean;
  retries?: number;
}

export interface VoiceDiagnosticsSnapshot {
  configuredVoice: string;
  lastVoiceUsed: string;
  lastSource: "gemini" | "elevenlabs" | "browser" | "none";
  lastLatencyMs: number;
  lastCached: boolean;
  lastRetries: number;
  lastUpdatedAt: string | null;
  lastError: string | null;
  cachedShortCount: number;
  cachedGreetingKeys: string[];
}

const voiceDiagState: VoiceDiagnosticsSnapshot = {
  configuredVoice: configuredVoiceName,
  lastVoiceUsed: configuredVoiceName,
  lastSource: "none",
  lastLatencyMs: 0,
  lastCached: false,
  lastRetries: 0,
  lastUpdatedAt: null,
  lastError: null,
  cachedShortCount: 0,
  cachedGreetingKeys: [],
};

export function getVoiceDiagnosticsSnapshot(): VoiceDiagnosticsSnapshot {
  return {
    ...voiceDiagState,
    configuredVoice: configuredVoiceName,
    cachedShortCount: SHORT_TTS_CACHE.size,
    cachedGreetingKeys: Array.from(GREETING_TTS_CACHE.keys()),
  };
}

const SHORT_TTS_CACHE = new Map<string, { audio: Buffer; mimeType: string; voiceName: string; source: "gemini" | "elevenlabs"; expiresAt: number }>();
const GREETING_TTS_CACHE = new Map<string, { text: string; audio: Buffer; mimeType: string; voiceName: string; source: "gemini" | "elevenlabs"; expiresAt: number }>();
const TTS_CACHE_TTL_MS = 30 * 60_000;
const GREETING_CACHE_TTL_MS = 6 * 60 * 60_000;
const TTS_CACHE_MAX_CHARS = 85;
const TTS_CACHE_MAX_ENTRIES = 40;

function getCachedShortTts(cacheKey: string): GeneratedTts | null {
  const hit = SHORT_TTS_CACHE.get(cacheKey);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    SHORT_TTS_CACHE.delete(cacheKey);
    return null;
  }
  return { audio: hit.audio, mimeType: hit.mimeType, voiceName: hit.voiceName, source: hit.source, latencyMs: 0, cached: true, retries: 0 };
}

function setCachedShortTts(cacheKey: string, val: GeneratedTts): void {
  if (SHORT_TTS_CACHE.size >= TTS_CACHE_MAX_ENTRIES) {
    const oldest = SHORT_TTS_CACHE.keys().next().value;
    if (oldest) SHORT_TTS_CACHE.delete(oldest);
  }
  SHORT_TTS_CACHE.set(cacheKey, {
    audio: val.audio,
    mimeType: val.mimeType,
    voiceName: val.voiceName || configuredVoiceName,
    source: val.source || "gemini",
    expiresAt: Date.now() + TTS_CACHE_TTL_MS,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

function buildVoiceStyle(voiceName: string, useUrduVoice: boolean): string {
  const preset = VOICE_PRESETS.find((v) => v.name === voiceName);
  const genderWord = preset?.gender === "female" ? "female" : "male";
  return useUrduVoice
    ? `Calm, warm, authoritative Pakistani ${genderWord} AI assistant speaking natural Urdu with clear Pakistani pronunciation`
    : `Calm, refined, authoritative British ${genderWord} AI assistant speaking clear English`;
}

export async function generateTtsAudio(text: string, language?: string | null): Promise<GeneratedTts | null> {
  const cleanText = (text || "").trim();
  if (!cleanText) return null;

  const voiceName = configuredVoiceName;
  const normHint = (language || "").trim().toLowerCase();
  const detectedFromText = detectLanguage(cleanText);
  // Respect actual text language first so Roman Urdu / Urdu never gets English phonetics even if hint was stale
  const useUrduVoice =
    detectedFromText === "ur" ||
    detectedFromText === "roman" ||
    detectedFromText === "mixed" ||
    containsUrduScript(cleanText) ||
    looksLikeRomanUrdu(cleanText) ||
    normHint === "ur" ||
    normHint === "roman" ||
    normHint === "mix" ||
    normHint === "mixed";

  const effectiveLang = useUrduVoice ? "ur" : "en";
  const spoken = cleanForTts(cleanText, effectiveLang);
  if (!spoken) return null;

  const cacheKey = spoken.length <= TTS_CACHE_MAX_CHARS ? `${voiceName}:${effectiveLang}:${spoken}` : "";
  if (cacheKey) {
    const cached = getCachedShortTts(cacheKey);
    if (cached) {
      keyManager.recordSkippedFeature("tts", "cached", `Cached short phrase (${voiceName}, ${spoken.length}c)`, GEMINI_TTS_MODEL);
      voiceDiagState.configuredVoice = voiceName;
      voiceDiagState.lastVoiceUsed = voiceName;
      voiceDiagState.lastSource = cached.source || "gemini";
      voiceDiagState.lastLatencyMs = 0;
      voiceDiagState.lastCached = true;
      voiceDiagState.lastRetries = 0;
      voiceDiagState.lastUpdatedAt = new Date().toISOString();
      voiceDiagState.lastError = null;
      return cached;
    }
  }

  // 1. Primary: Gemini 3.8 Flash Lite TTS locked to configuredVoiceName (default Charon)
  // Build attempt sequence: iterate ready keys, plus one explicit retry pass so transient errors do not fall back mid-reply.
  const geminiSlots = keyManager
    .getOrderedCandidates()
    .filter((s) => s.provider === "gemini" && s.status === "ready")
    .slice(0, 4);

  const style = buildVoiceStyle(voiceName, useUrduVoice);
  const overallStarted = performance.now();
  let lastFailureMsg = "";
  let retryCount = 0;

  const attemptGeminiSlots = async (passIdx: number): Promise<GeneratedTts | null> => {
    for (const slot of geminiSlots) {
      const ttsAi = getGeminiTtsClientForKey(slot.apiKey);
      if (!ttsAi) continue;
      const started = performance.now();
      try {
        const response = await withTimeout(
          ttsAi.models.generateContent({
            model: GEMINI_TTS_MODEL,
            contents: [
              {
                role: "user",
                parts: [
                  {
                    text: spoken,
                    speechMetadata: { style },
                  } as any,
                ],
              },
            ],
            config: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName },
                },
              },
            },
          }),
          7500,
          "Gemini TTS"
        );

        const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
        const elapsedMs = Math.round(performance.now() - started);
        if (base64Audio) {
          keyManager.markKeySuccess(slot.id);
          keyManager.recordApiCall({
            feature: "tts",
            slot,
            model: GEMINI_TTS_MODEL,
            outcome: "ok",
            durationMs: elapsedMs,
          });
          const totalElapsed = Math.round(performance.now() - overallStarted);
          const generated: GeneratedTts = {
            audio: Buffer.from(base64Audio, "base64"),
            mimeType: "audio/wav",
            source: "gemini",
            voiceName,
            latencyMs: totalElapsed,
            cached: false,
            retries: retryCount,
          };
          if (cacheKey) setCachedShortTts(cacheKey, generated);
          voiceDiagState.configuredVoice = voiceName;
          voiceDiagState.lastVoiceUsed = voiceName;
          voiceDiagState.lastSource = "gemini";
          voiceDiagState.lastLatencyMs = totalElapsed;
          voiceDiagState.lastCached = false;
          voiceDiagState.lastRetries = retryCount;
          voiceDiagState.lastUpdatedAt = new Date().toISOString();
          voiceDiagState.lastError = null;
          return generated;
        }
        lastFailureMsg = "Empty TTS audio payload";
        keyManager.recordApiCall({
          feature: "tts",
          slot,
          model: GEMINI_TTS_MODEL,
          outcome: "error",
          durationMs: elapsedMs,
          detail: lastFailureMsg,
        });
      } catch (err) {
        const es = String(err);
        lastFailureMsg = es;
        const isRl = es.includes("RESOURCE_EXHAUSTED") || es.includes("429");
        keyManager.recordApiCall({
          feature: "tts",
          slot,
          model: GEMINI_TTS_MODEL,
          outcome: isRl ? "rate_limit" : "error",
          durationMs: performance.now() - started,
          detail: passIdx > 0 ? `Retry: ${es}` : es,
        });
        if (isRl || es.includes("401") || es.includes("403")) {
          keyManager.markKeyFailure(slot.id, es);
          continue;
        }
        if (es.includes("timeout")) continue;
        // Transient non-timeout error: break to retry pass once or try next key
        if (passIdx === 0) continue;
        break;
      }
    }
    return null;
  };

  if (geminiSlots.length > 0) {
    const firstTry = await attemptGeminiSlots(0);
    if (firstTry) return firstTry;

    // FIX 14: Retry once on ready slots before giving up to fallback
    const readyNow = keyManager.getOrderedCandidates().filter((s) => s.provider === "gemini" && s.status === "ready");
    if (readyNow.length > 0) {
      retryCount = 1;
      await sleep(180);
      const secondTry = await attemptGeminiSlots(1);
      if (secondTry) return secondTry;
    }
  } else {
    lastFailureMsg = "No ready Gemini API key for TTS";
  }

  // 2. Optional ElevenLabs fallback if configured
  const elevenKey = (process.env.ELEVENLABS_API_KEY || "").trim();
  const elevenVoice = (process.env.ELEVENLABS_VOICE_ID || "").trim();
  if (elevenKey && elevenVoice) {
    const started = performance.now();
    const modelId = (process.env.ELEVENLABS_MODEL_ID || "eleven_multilingual_v2").trim();
    try {
      const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(elevenVoice)}`, {
        method: "POST",
        headers: {
          "xi-api-key": elevenKey,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify({ text: spoken, model_id: modelId }),
        signal: AbortSignal.timeout(7_500),
      });
      if (res.ok) {
        const totalElapsed = Math.round(performance.now() - overallStarted);
        keyManager.recordApiCall({
          feature: "tts",
          provider: "local",
          model: modelId,
          outcome: "ok",
          durationMs: performance.now() - started,
          detail: "ElevenLabs fallback",
        });
        const generated: GeneratedTts = {
          audio: Buffer.from(await res.arrayBuffer()),
          mimeType: "audio/mpeg",
          source: "elevenlabs",
          voiceName: elevenVoice,
          latencyMs: totalElapsed,
          cached: false,
          retries: retryCount,
        };
        if (cacheKey) setCachedShortTts(cacheKey, generated);
        voiceDiagState.lastVoiceUsed = `ElevenLabs (${elevenVoice})`;
        voiceDiagState.lastSource = "elevenlabs";
        voiceDiagState.lastLatencyMs = totalElapsed;
        voiceDiagState.lastCached = false;
        voiceDiagState.lastRetries = retryCount;
        voiceDiagState.lastUpdatedAt = new Date().toISOString();
        voiceDiagState.lastError = null;
        return generated;
      }
    } catch {
      // Fall back cleanly to browser backup voice (male voice enforced in client)
    }
  }

  voiceDiagState.configuredVoice = voiceName;
  voiceDiagState.lastSource = "browser";
  voiceDiagState.lastRetries = retryCount;
  voiceDiagState.lastLatencyMs = Math.round(performance.now() - overallStarted);
  voiceDiagState.lastUpdatedAt = new Date().toISOString();
  voiceDiagState.lastError = lastFailureMsg || "Gemini TTS unavailable";
  return null;
}

export interface PrewarmedGreetingResult {
  text: string;
  audio: Buffer | null;
  mimeType: string | null;
  voiceName: string;
  source: "gemini" | "elevenlabs" | "browser";
  latencyMs: number;
  cached: boolean;
}

export async function prewarmGreetingTts(
  greetingText: string,
  language?: string | null,
  bucketKey: string = "default"
): Promise<PrewarmedGreetingResult> {
  const voiceName = configuredVoiceName;
  const normLang = (language || "en").trim().toLowerCase() || "en";
  const cacheKey = `${voiceName}:${normLang}:${bucketKey}`;
  const hit = GREETING_TTS_CACHE.get(cacheKey);
  if (hit && Date.now() <= hit.expiresAt) {
    keyManager.recordSkippedFeature("tts", "cached", `Cached greeting (${voiceName}:${normLang}:${bucketKey})`, GEMINI_TTS_MODEL);
    voiceDiagState.configuredVoice = voiceName;
    voiceDiagState.lastVoiceUsed = hit.voiceName;
    voiceDiagState.lastSource = hit.source;
    voiceDiagState.lastLatencyMs = 0;
    voiceDiagState.lastCached = true;
    voiceDiagState.lastUpdatedAt = new Date().toISOString();
    return {
      text: hit.text,
      audio: hit.audio,
      mimeType: hit.mimeType,
      voiceName: hit.voiceName,
      source: hit.source,
      latencyMs: 0,
      cached: true,
    };
  }

  const tts = await generateTtsAudio(greetingText, language);
  if (tts) {
    if (GREETING_TTS_CACHE.size >= 16) {
      const oldest = GREETING_TTS_CACHE.keys().next().value;
      if (oldest) GREETING_TTS_CACHE.delete(oldest);
    }
    GREETING_TTS_CACHE.set(cacheKey, {
      text: greetingText,
      audio: tts.audio,
      mimeType: tts.mimeType,
      voiceName: tts.voiceName || voiceName,
      source: tts.source || "gemini",
      expiresAt: Date.now() + GREETING_CACHE_TTL_MS,
    });
    return {
      text: greetingText,
      audio: tts.audio,
      mimeType: tts.mimeType,
      voiceName: tts.voiceName || voiceName,
      source: tts.source || "gemini",
      latencyMs: tts.latencyMs || 0,
      cached: Boolean(tts.cached),
    };
  }

  return {
    text: greetingText,
    audio: null,
    mimeType: null,
    voiceName,
    source: "browser",
    latencyMs: voiceDiagState.lastLatencyMs || 0,
    cached: false,
  };
}

export async function generateTtsBytes(text: string, language?: string | null): Promise<Buffer | null> {
  const res = await generateTtsAudio(text, language);
  return res ? res.audio : null;
}

export async function generateTtsSegments(
  text: string,
  languageHint?: string | null
): Promise<Array<{ text: string; audio: Buffer; mimeType: string; voiceName?: string; source?: "gemini" | "elevenlabs"; latencyMs?: number; cached?: boolean; retries?: number }>> {
  const res = await generateTtsAudio(text, languageHint);
  if (!res) return [];
  return [
    {
      text: cleanForTts(text, languageHint),
      audio: res.audio,
      mimeType: res.mimeType,
      voiceName: res.voiceName,
      source: res.source,
      latencyMs: res.latencyMs,
      cached: res.cached,
      retries: res.retries,
    },
  ];
}

export async function transcribeAudio(
  audioBytes: Buffer,
  mimeType: string = "audio/webm",
  language?: string | null
): Promise<string> {
  if (audioBytes.length < 1800) return "";

  // 1. Primary: Gemini 3.5 Transcribe across ready Gemini slots
  const geminiSlots = keyManager
    .getOrderedCandidates()
    .filter((s) => s.provider === "gemini" && s.status !== "invalid")
    .slice(0, 2);

  const langPrompt =
    language === "ur"
      ? "Transcribe the spoken Urdu/English audio verbatim. Return only the transcript text, nothing else."
      : "Transcribe the spoken audio verbatim in English (or Urdu if spoken in Urdu). Return only the transcript text, nothing else.";

  for (const slot of geminiSlots) {
    const ai = getGeminiClientForKey(slot.apiKey);
    if (!ai) continue;
    const started = performance.now();
    try {
      const response = await withTimeout(
        ai.models.generateContent({
          model: GEMINI_TRANSCRIBE_MODEL,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: mimeType.split(";")[0] || "audio/webm",
                  data: audioBytes.toString("base64"),
                },
              },
              { text: langPrompt },
            ],
          },
        }),
        8000,
        "Gemini STT"
      );
      const transcript = (response.text || "").trim();
      keyManager.markKeySuccess(slot.id);
      keyManager.recordApiCall({
        feature: "stt",
        slot,
        model: GEMINI_TRANSCRIBE_MODEL,
        outcome: "ok",
        durationMs: performance.now() - started,
      });
      if (transcript && !WHISPER_HALLUCINATIONS.has(transcript.toLowerCase())) {
        return transcript;
      }
    } catch (err) {
      const es = String(err);
      const isRl = es.includes("RESOURCE_EXHAUSTED") || es.includes("429");
      keyManager.recordApiCall({
        feature: "stt",
        slot,
        model: GEMINI_TRANSCRIBE_MODEL,
        outcome: isRl ? "rate_limit" : "error",
        durationMs: performance.now() - started,
        detail: es,
      });
      if (isRl || es.includes("401") || es.includes("403")) {
        keyManager.markKeyFailure(slot.id, es);
      }
      console.error("Gemini transcribe failed:", err);
    }
  }

  // 2. Optional Groq Whisper fallback
  const groqSlots = keyManager
    .getOrderedCandidates()
    .filter((s) => s.provider === "groq" && s.status !== "invalid");
  const groqSlot = groqSlots[0] || null;
  const groqKey = groqSlot?.apiKey || keyManager.getActiveGroqKey();
  if (!groqKey) return "";
  const startedGroq = performance.now();
  try {
    const form = new FormData();
    const ext = mimeType.includes("wav") ? "wav" : mimeType.includes("mp4") ? "mp4" : "webm";
    const blob = new Blob([new Uint8Array(audioBytes)], { type: mimeType });
    form.append("file", blob, `audio.${ext}`);
    form.append("model", "whisper-large-v3-turbo");
    form.append("response_format", "text");
    form.append("temperature", "0");
    if (language === "en" || language === "ur") {
      form.append("language", language);
    }

    const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${groqKey}` },
      body: form,
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      keyManager.recordApiCall({
        feature: "stt",
        slot: groqSlot,
        provider: "groq",
        model: "whisper-large-v3-turbo",
        outcome: res.status === 429 ? "rate_limit" : "error",
        durationMs: performance.now() - startedGroq,
        detail: `HTTP ${res.status}`,
      });
      return "";
    }
    const text = (await res.text()).trim();
    keyManager.recordApiCall({
      feature: "stt",
      slot: groqSlot,
      provider: "groq",
      model: "whisper-large-v3-turbo",
      outcome: "ok",
      durationMs: performance.now() - startedGroq,
    });
    if (!text || WHISPER_HALLUCINATIONS.has(text.toLowerCase())) return "";
    return text;
  } catch (err) {
    keyManager.recordApiCall({
      feature: "stt",
      slot: groqSlot,
      provider: "groq",
      model: "whisper-large-v3-turbo",
      outcome: "error",
      durationMs: performance.now() - startedGroq,
      detail: String(err),
    });
    console.error("Groq Whisper STT failed:", err);
    return "";
  }
}
