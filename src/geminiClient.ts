import { GoogleGenAI } from "@google/genai";
import { keyManager } from "./keyManager.js";

export const GEMINI_TEXT_MODEL = "gemini-4-hydrogen";
export const GEMINI_LITE_MODEL = "gemini-3.5-flash-lite";
export const GEMINI_TTS_MODEL = "gemini-3.8-flash-lite-tts";
export const GEMINI_TRANSCRIBE_MODEL = "gemini-3.5-transcribe";
export const GEMINI_LIVE_MODEL = "gemini-4-live";

const clientCache = new Map<string, GoogleGenAI>();
const ttsClientCache = new Map<string, GoogleGenAI>();

export function getGeminiApiKey(): string {
  return keyManager.getActiveGeminiKey();
}

export function getGeminiClientForKey(apiKey: string): GoogleGenAI | null {
  const key = (apiKey || "").trim();
  if (!key) return null;
  let client = clientCache.get(key);
  if (!client) {
    client = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
    clientCache.set(key, client);
  }
  return client;
}

export function getGeminiTtsClientForKey(apiKey: string): GoogleGenAI | null {
  const key = (apiKey || "").trim();
  if (!key) return null;
  let client = ttsClientCache.get(key);
  if (!client) {
    client = new GoogleGenAI({
      apiKey: key,
      apiVersion: "v1beta",
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
    ttsClientCache.set(key, client);
  }
  return client;
}

export function getGeminiClient(): GoogleGenAI | null {
  return getGeminiClientForKey(getGeminiApiKey());
}

export function getGeminiTtsClient(): GoogleGenAI | null {
  return getGeminiTtsClientForKey(getGeminiApiKey());
}

export function getGeminiLiveClientForKey(apiKey: string): GoogleGenAI | null {
  return getGeminiTtsClientForKey(apiKey);
}

