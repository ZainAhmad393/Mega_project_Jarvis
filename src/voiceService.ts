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

export interface GeneratedTts {
  audio: Buffer;
  mimeType: string;
}

const SHORT_TTS_CACHE = new Map<string, { audio: Buffer; mimeType: string; expiresAt: number }>();
const TTS_CACHE_TTL_MS = 30 * 60_000;
const TTS_CACHE_MAX_CHARS = 85;
const TTS_CACHE_MAX_ENTRIES = 40;

function getCachedShortTts(cacheKey: string): GeneratedTts | null {
  const hit = SHORT_TTS_CACHE.get(cacheKey);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    SHORT_TTS_CACHE.delete(cacheKey);
    return null;
  }
  return { audio: hit.audio, mimeType: hit.mimeType };
}

function setCachedShortTts(cacheKey: string, val: GeneratedTts): void {
  if (SHORT_TTS_CACHE.size >= TTS_CACHE_MAX_ENTRIES) {
    const oldest = SHORT_TTS_CACHE.keys().next().value;
    if (oldest) SHORT_TTS_CACHE.delete(oldest);
  }
  SHORT_TTS_CACHE.set(cacheKey, {
    audio: val.audio,
    mimeType: val.mimeType,
    expiresAt: Date.now() + TTS_CACHE_TTL_MS,
  });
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

export async function generateTtsAudio(text: string, language?: string | null): Promise<GeneratedTts | null> {
  const cleanText = (text || "").trim();
  if (!cleanText) return null;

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

  const cacheKey = spoken.length <= TTS_CACHE_MAX_CHARS ? `${effectiveLang}:${spoken}` : "";
  if (cacheKey) {
    const cached = getCachedShortTts(cacheKey);
    if (cached) {
      keyManager.recordSkippedFeature("tts", "cached", `Cached short phrase (${spoken.length}c)`, GEMINI_TTS_MODEL);
      return cached;
    }
  }

  // 1. Primary: Gemini 3.8 Flash Lite TTS using ready Gemini keys with fast 7.5s timeout
  // Always lock to male 'Charon' voice so voice gender/persona never switches mid-session.
  const geminiSlots = keyManager
    .getOrderedCandidates()
    .filter((s) => s.provider === "gemini" && s.status === "ready")
    .slice(0, 4);

  const style = useUrduVoice
    ? "Calm, warm, authoritative Pakistani male AI assistant speaking natural Urdu with clear Pakistani pronunciation"
    : "Calm, refined, authoritative British male AI assistant speaking clear English";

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
                prebuiltVoiceConfig: { voiceName: "Charon" },
              },
            },
          },
        }),
        7500,
        "Gemini TTS"
      );

      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (base64Audio) {
        keyManager.markKeySuccess(slot.id);
        keyManager.recordApiCall({
          feature: "tts",
          slot,
          model: GEMINI_TTS_MODEL,
          outcome: "ok",
          durationMs: performance.now() - started,
        });
        const generated = { audio: Buffer.from(base64Audio, "base64"), mimeType: "audio/wav" };
        if (cacheKey) setCachedShortTts(cacheKey, generated);
        return generated;
      }
      keyManager.recordApiCall({
        feature: "tts",
        slot,
        model: GEMINI_TTS_MODEL,
        outcome: "error",
        durationMs: performance.now() - started,
        detail: "Empty TTS audio payload",
      });
    } catch (err) {
      const es = String(err);
      const isRl = es.includes("RESOURCE_EXHAUSTED") || es.includes("429");
      keyManager.recordApiCall({
        feature: "tts",
        slot,
        model: GEMINI_TTS_MODEL,
        outcome: isRl ? "rate_limit" : "error",
        durationMs: performance.now() - started,
        detail: es,
      });
      if (isRl || es.includes("401") || es.includes("403")) {
        keyManager.markKeyFailure(slot.id, es);
        continue;
      }
      // Try next ready key if timeout/transient, otherwise fall back
      if (es.includes("timeout")) continue;
      break;
    }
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
        keyManager.recordApiCall({
          feature: "tts",
          provider: "local",
          model: modelId,
          outcome: "ok",
          durationMs: performance.now() - started,
          detail: "ElevenLabs fallback",
        });
        const generated = { audio: Buffer.from(await res.arrayBuffer()), mimeType: "audio/mpeg" };
        if (cacheKey) setCachedShortTts(cacheKey, generated);
        return generated;
      }
    } catch {
      // Fall back to browser SpeechSynthesis (male voice enforced in client)
    }
  }

  return null;
}

export async function generateTtsBytes(text: string, language?: string | null): Promise<Buffer | null> {
  const res = await generateTtsAudio(text, language);
  return res ? res.audio : null;
}

export async function generateTtsSegments(
  text: string,
  languageHint?: string | null
): Promise<Array<{ text: string; audio: Buffer; mimeType: string }>> {
  const res = await generateTtsAudio(text, languageHint);
  if (!res) return [];
  return [{ text: cleanForTts(text, languageHint), audio: res.audio, mimeType: res.mimeType }];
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
