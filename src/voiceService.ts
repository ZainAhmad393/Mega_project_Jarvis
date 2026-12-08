import {
  getGeminiClientForKey,
  getGeminiTtsClientForKey,
  GEMINI_TTS_MODEL,
  GEMINI_TRANSCRIBE_MODEL,
} from "./geminiClient.js";
import { keyManager } from "./keyManager.js";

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

const ROMAN_TO_URDU_WORDS: Record<string, string> = {
  assalamualaikum: "السلام علیکم",
  salam: "سلام",
  walaikum: "وعلیکم",
  aap: "آپ",
  kaise: "کیسے",
  kese: "کیسے",
  kaisa: "کیسا",
  kaisi: "کیسی",
  theek: "ٹھیک",
  thk: "ٹھیک",
  hoon: "ہوں",
  hun: "ہوں",
  hai: "ہے",
  hei: "ہے",
  hain: "ہیں",
  mein: "میں",
  mujhe: "مجھے",
  mujy: "مجھے",
  mera: "میرا",
  meri: "میری",
  mere: "میرے",
  tum: "تم",
  tumhara: "تمہارا",
  hum: "ہم",
  kya: "کیا",
  kia: "کیا",
  kyun: "کیوں",
  kab: "کب",
  kahan: "کہاں",
  kaun: "کون",
  koun: "کون",
  haan: "ہاں",
  nahi: "نہیں",
  nahin: "نہیں",
  acha: "اچھا",
  accha: "اچھا",
  bohat: "بہت",
  bahut: "بہت",
  bht: "بہت",
  bhai: "بھائی",
  yaar: "یار",
  karo: "کرو",
  kro: "کرو",
  karna: "کرنا",
  krna: "کرنا",
  kardo: "کر دو",
  krdo: "کر دو",
  batao: "بتاؤ",
  btao: "بتاؤ",
  bolo: "بولو",
  kaho: "کہو",
  bhejo: "بھیجو",
  likho: "لکھو",
  kholo: "کھولو",
  chahiye: "چاہیے",
  madad: "مدد",
  shukriya: "شکریہ",
  baat: "بات",
  abhi: "ابھی",
  aur: "اور",
  bhi: "بھی",
  sab: "سب",
  kuch: "کچھ",
  yaad: "یاد",
  waqt: "وقت",
  mausam: "موسم",
  raha: "رہا",
  rahi: "رہی",
  gaya: "گیا",
  gayi: "گئی",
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

function isUrduChar(ch: string): boolean {
  return /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(ch);
}

function containsRomanUrdu(text: string): boolean {
  const words = text.toLowerCase().match(/\b[a-z]+\b/g) || [];
  if (!words.length) return false;
  const hits = words.filter((w) => w in ROMAN_TO_URDU_WORDS).length;
  return hits >= 2;
}

function transliterateRomanUrdu(text: string): string {
  const allKeys = [...Object.keys(ROMAN_TO_URDU_WORDS), ...Object.keys(URDU_ABBREVIATIONS)].map((k) =>
    k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  );
  const re = new RegExp(`\\b(${allKeys.join("|")})\\b`, "gi");
  return text.replace(re, (m) => {
    const lower = m.toLowerCase();
    return ROMAN_TO_URDU_WORDS[lower] || URDU_ABBREVIATIONS[lower] || m;
  });
}

export function detectLanguage(text: string): string {
  let urduChars = 0;
  let latinChars = 0;
  for (const c of text) {
    if (isUrduChar(c)) urduChars++;
    else if (/[A-Za-z]/.test(c)) latinChars++;
  }
  if (urduChars > 0 && latinChars > 0) {
    return urduChars >= 3 && latinChars >= 6 ? "mix" : urduChars >= latinChars ? "ur" : "en";
  }
  if (urduChars > 0) return "ur";
  if (containsRomanUrdu(text)) return "ur";
  return "en";
}

export function cleanForTts(text: string, language?: string | null): string {
  if (!text) return "";
  let cleaned = text
    .replace(/https?:\/\/\S+|www\.\S+/gi, " link ")
    .replace(/\bj\s*\.\s*a\s*\.\s*r\s*\.\s*v\s*\.\s*i\s*\.\s*s\.?/gi, "Jarvis")
    .replace(/[\u2010-\u2015\-_*>#`~]+/g, " ")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "");

  const hasUrdu = Array.from(cleaned).some(isUrduChar);
  const lang = language || (hasUrdu || containsRomanUrdu(cleaned) ? "ur" : "en");
  if (lang === "ur" || lang === "mix") {
    cleaned = transliterateRomanUrdu(cleaned);
  } else {
    cleaned = cleaned.replace(/\bzain ahmad\b/gi, "Zayn Ahmad");
  }
  return cleaned.replace(/\s+/g, " ").trim();
}

export interface GeneratedTts {
  audio: Buffer;
  mimeType: string;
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

  const detected =
    language === "en" || language === "ur" || language === "mix"
      ? language
      : detectLanguage(cleanText);
  const spoken = cleanForTts(cleanText, detected);
  if (!spoken) return null;

  // 1. Primary: Gemini 3.8 Flash Lite TTS using ready Gemini keys with fast 7.5s timeout
  // Always lock to male 'Charon' voice so voice gender/persona never switches mid-session.
  const geminiSlots = keyManager
    .getOrderedCandidates()
    .filter((s) => s.provider === "gemini" && s.status === "ready")
    .slice(0, 4);

  const style =
    detected === "ur" || detected === "mix"
      ? "Calm, warm, authoritative Pakistani male AI assistant speaking clear Urdu"
      : "Calm, refined, authoritative British male AI assistant speaking clear English";

  for (const slot of geminiSlots) {
    const ttsAi = getGeminiTtsClientForKey(slot.apiKey);
    if (!ttsAi) continue;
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
        return { audio: Buffer.from(base64Audio, "base64"), mimeType: "audio/wav" };
      }
    } catch (err) {
      const es = String(err);
      if (es.includes("RESOURCE_EXHAUSTED") || es.includes("429") || es.includes("401") || es.includes("403")) {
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
    try {
      const modelId = (process.env.ELEVENLABS_MODEL_ID || "eleven_multilingual_v2").trim();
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
        return { audio: Buffer.from(await res.arrayBuffer()), mimeType: "audio/mpeg" };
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
      if (transcript && !WHISPER_HALLUCINATIONS.has(transcript.toLowerCase())) {
        return transcript;
      }
    } catch (err) {
      const es = String(err);
      if (es.includes("RESOURCE_EXHAUSTED") || es.includes("429") || es.includes("401") || es.includes("403")) {
        keyManager.markKeyFailure(slot.id, es);
      }
      console.error("Gemini transcribe failed:", err);
    }
  }

  // 2. Optional Groq Whisper fallback
  const groqKey = keyManager.getActiveGroqKey();
  if (!groqKey) return "";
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

    if (!res.ok) return "";
    const text = (await res.text()).trim();
    if (!text || WHISPER_HALLUCINATIONS.has(text.toLowerCase())) return "";
    return text;
  } catch (err) {
    console.error("Groq Whisper STT failed:", err);
    return "";
  }
}
