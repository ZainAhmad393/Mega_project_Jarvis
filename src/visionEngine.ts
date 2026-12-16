import { ThinkingLevel } from "@google/genai";
import { getGeminiClientForKey, GEMINI_TEXT_MODEL, GEMINI_LITE_MODEL } from "./geminiClient.js";
import { keyManager, ApiKeySlot } from "./keyManager.js";
import { memory } from "./memory.js";
import { desktopAgentHub } from "./desktopAgentHub.js";
import { logger } from "./core/logger.js";
import { isBlockedFinancialTarget, redactFinancialScreenOutput } from "./core/security.js";

export type VisionMode = "auto" | "screen_summary" | "ocr" | "document" | "debug" | "objects" | "general";

export interface VisionAnalyzeInput {
  imageBase64: string;
  prompt?: string;
  mode?: VisionMode;
  language?: string | null;
  systemPrompt?: string;
  signal?: AbortSignal;
}

export interface VisionAnalyzeResult {
  ok: boolean;
  blockedFinancial?: boolean;
  reply: string;
  extractedText?: string | null;
  detectedMode: Exclude<VisionMode, "auto">;
  sentiment: string;
  activeKey: string | null;
  firstFailedLabel?: string | null;
  errStr?: string;
}

const ALLOWED_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const MAX_BASE64_CHARS = 16 * 1024 * 1024; // ~12 MB raw binary limit

export function inferVisionMode(prompt: string, requestedMode?: string): Exclude<VisionMode, "auto"> {
  const m = String(requestedMode || "auto").toLowerCase();
  if (m === "screen_summary" || m === "ocr" || m === "document" || m === "debug" || m === "objects" || m === "general") {
    return m;
  }
  const p = (prompt || "").toLowerCase();
  if (/\b(debug|error|exception|stack\s*trace|traceback|bug|fix this|crash|failed|warning|syntax|compile|undefined|nullpointer|typeerror|status\s*code|404|500)\b/.test(p)) {
    return "debug";
  }
  if (/\b(ocr|extract text|transcribe|copy text|all the text|read text|what does it say)\b/.test(p)) {
    return "ocr";
  }
  if (/\b(document|invoice|receipt|bill|pdf|form|contract|certificate|id card|passport|page|letter|table|report|read this)\b/.test(p)) {
    return "document";
  }
  if (/\b(screen|desktop|window|tab|screenshot|what'?s on my screen|whats on my screen|summarize|overview|monitor|display)\b/.test(p)) {
    return "screen_summary";
  }
  if (/\b(object|identify|holding|what is this|what brand|product|device|item|recognize|camera)\b/.test(p)) {
    return "objects";
  }
  return "general";
}

function buildModePrompt(mode: Exclude<VisionMode, "auto">, userPrompt: string, lang: string): string {
  const cleanPrompt = (userPrompt || "").trim();
  const baseLangNote =
    lang === "ur" || lang === "mix"
      ? "Reply in warm natural Pakistani Urdu (اردو), addressing the user as Sir (سر)."
      : "Reply in crisp British English prose like Jarvis, addressing the user as Sir.";

  switch (mode) {
    case "debug":
      return [
        `TASK (CODE & ERROR DEBUGGING): ${cleanPrompt || "Debug the error or issue shown on screen."}`,
        "Inspect code, terminal output, logs, stack traces, or UI state carefully.",
        "State: (1) Exact error or issue visible, (2) Root cause including filename/line if readable, (3) Clear step-by-step fix.",
        "Speak cleanly without markdown formatting symbols like ** or ``` unless inside the Extracted Text block.",
        baseLangNote,
      ].join("\n");

    case "ocr":
      return [
        `TASK (OCR TEXT EXTRACTION): ${cleanPrompt || "Extract all readable text accurately."}`,
        "First provide a concise 1-2 sentence spoken summary of what the text is.",
        "Then append the exact marker `---EXTRACTED_TEXT---` on its own line followed by the clean transcribed text preserving numbers, dates, and labels verbatim.",
        baseLangNote,
      ].join("\n");

    case "document":
      return [
        `TASK (DOCUMENT READING & ANALYSIS): ${cleanPrompt || "Read and summarize this document."}`,
        "Identify the document type, key entities (names, dates, totals, headings, action items), and give a clear concise summary.",
        "Also append `---EXTRACTED_TEXT---` followed by the key verbatim text/fields extracted from the document so the user can copy it.",
        baseLangNote,
      ].join("\n");

    case "screen_summary":
      return [
        `TASK (SCREEN AWARENESS SUMMARY): ${cleanPrompt || "Summarize what is currently on the user's screen."}`,
        "Identify the active app/website, what the user is working on, important headings, metrics, errors, or notifications visible.",
        "Be accurate and helpful in 2-4 crisp spoken sentences without guessing hidden details.",
        baseLangNote,
      ].join("\n");

    case "objects":
      return [
        `TASK (OBJECT & SCENE RECOGNITION): ${cleanPrompt || "Identify objects, text labels, and context visible in this image."}`,
        "Identify key objects, devices, labels, colors, or actions clearly in 2-3 concise spoken sentences.",
        baseLangNote,
      ].join("\n");

    default:
      return [
        cleanPrompt || "Describe what you see clearly, accurately, and concisely.",
        baseLangNote,
      ].join("\n");
  }
}

function cleanSpokenOutput(text: string): string {
  return text
    .replace(/\bj\s*\.\s*a\s*\.\s*r\s*\.\s*v\s*\.\s*i\s*\.\s*s\.?/gi, "Jarvis")
    .replace(/[-=_*~#`]{2,}/g, " ")
    .replace(/[*_`#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function splitSpokenAndExtracted(raw: string): { reply: string; extractedText: string | null } {
  const marker = "---EXTRACTED_TEXT---";
  const idx = raw.indexOf(marker);
  if (idx === -1) {
    return { reply: cleanSpokenOutput(raw), extractedText: null };
  }
  const spokenPart = cleanSpokenOutput(raw.slice(0, idx));
  const extracted = raw.slice(idx + marker.length).trim();
  return {
    reply: spokenPart || "I have read and extracted the text for you, Sir.",
    extractedText: extracted || null,
  };
}

function detectVisionSentiment(text: string): string {
  const lower = text.toLowerCase();
  if (["fixed", "ready", "clean", "solved", "success", "clear"].some((w) => lower.includes(w))) return "joy";
  if (["error", "exception", "failed", "crash", "warning", "bug"].some((w) => lower.includes(w))) return "sorrow";
  return "neutral";
}

function parseImagePayload(raw: string): { mimeType: string; data: string } {
  const trimmed = String(raw || "").trim();
  if (!trimmed) {
    throw new Error("Image payload is empty.");
  }
  if (trimmed.length > MAX_BASE64_CHARS) {
    throw new Error("Image payload exceeds the 12 MB limit.");
  }
  let mimeType = "image/jpeg";
  let data = trimmed;
  if (trimmed.startsWith("data:")) {
    const commaIdx = trimmed.indexOf(",");
    if (commaIdx === -1) throw new Error("Malformed image data URL.");
    const header = trimmed.slice(0, commaIdx);
    data = trimmed.slice(commaIdx + 1).replace(/\s+/g, "");
    const m = header.match(/^data:([\w./+-]+);base64/i);
    if (!m) throw new Error("Only base64 image data URLs are supported.");
    mimeType = m[1].toLowerCase();
  } else {
    data = trimmed.replace(/\s+/g, "");
  }
  if (mimeType === "image/jpg") mimeType = "image/jpeg";
  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
    throw new Error(`Unsupported image format '${mimeType}'. Use JPEG, PNG, WebP, or GIF.`);
  }
  return { mimeType, data };
}

function isFailoverWorthy(errStr: string): boolean {
  return (
    errStr.includes("RESOURCE_EXHAUSTED") ||
    errStr.includes("PERMISSION_DENIED") ||
    errStr.includes("API_KEY_INVALID") ||
    errStr.includes("API key not valid") ||
    errStr.includes("UNAUTHENTICATED") ||
    errStr.includes("429") ||
    errStr.includes("401") ||
    errStr.includes("403")
  );
}

class VisionEngine {
  private async tryGeminiSlot(
    slot: ApiKeySlot,
    mimeType: string,
    b64Data: string,
    modePrompt: string,
    systemPrompt: string,
    signal?: AbortSignal
  ): Promise<{ ok: true; rawText: string } | { ok: false; failover: boolean; errStr: string }> {
    const ai = getGeminiClientForKey(slot.apiKey);
    if (!ai) return { ok: false, failover: true, errStr: "Empty Gemini key" };

    const models = [
      { model: GEMINI_TEXT_MODEL, level: ThinkingLevel.LOW },
      { model: GEMINI_LITE_MODEL, level: ThinkingLevel.MINIMAL },
    ];
    let lastErr: unknown = null;

    for (const vm of models) {
      if (signal?.aborted) return { ok: false, failover: false, errStr: "aborted" };
      const started = performance.now();
      try {
        const resp = await ai.models.generateContent({
          model: vm.model,
          contents: {
            parts: [
              { inlineData: { mimeType, data: b64Data } },
              { text: modePrompt },
            ],
          },
          config: {
            systemInstruction: systemPrompt,
            thinkingConfig: { thinkingLevel: vm.level },
          },
        });
        keyManager.recordApiCall({
          feature: "vision",
          slot,
          model: vm.model,
          outcome: "ok",
          durationMs: performance.now() - started,
        });
        return { ok: true, rawText: resp.text || "" };
      } catch (err) {
        if (signal?.aborted) return { ok: false, failover: false, errStr: "aborted" };
        lastErr = err;
        const es = String(err);
        const isRl = es.includes("RESOURCE_EXHAUSTED") || es.includes("429");
        keyManager.recordApiCall({
          feature: "vision",
          slot,
          model: vm.model,
          outcome: isRl ? "rate_limit" : "error",
          durationMs: performance.now() - started,
          detail: es,
        });
        if (!isRl) break;
      }
    }
    const errStr = String(lastErr || "Gemini vision error");
    return { ok: false, failover: isFailoverWorthy(errStr), errStr };
  }

  private async tryGroqSlot(
    slot: ApiKeySlot,
    mimeType: string,
    b64Data: string,
    modePrompt: string,
    systemPrompt: string,
    signal?: AbortSignal
  ): Promise<{ ok: true; rawText: string } | { ok: false; failover: boolean; errStr: string }> {
    const visionModel = (process.env.GROQ_VISION_MODEL || "meta-llama/llama-4-scout-17b-16e-instruct").trim();
    const started = performance.now();
    try {
      const dataUrl = `data:${mimeType};base64,${b64Data}`;
      const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${slot.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: visionModel,
          messages: [
            { role: "system", content: systemPrompt },
            {
              role: "user",
              content: [
                { type: "text", text: modePrompt },
                { type: "image_url", image_url: { url: dataUrl } },
              ],
            },
          ],
          temperature: 0.25,
          max_tokens: 700,
        }),
        signal,
      });
      if (!res.ok) throw new Error(`Groq vision ${res.status}`);
      const json = (await res.json()) as any;
      keyManager.recordApiCall({
        feature: "vision",
        slot,
        model: visionModel,
        outcome: "ok",
        durationMs: performance.now() - started,
      });
      return { ok: true, rawText: String(json?.choices?.[0]?.message?.content || "") };
    } catch (err) {
      if (signal?.aborted) return { ok: false, failover: false, errStr: "aborted" };
      const errStr = String(err);
      const isRl = errStr.includes("RESOURCE_EXHAUSTED") || errStr.includes("429");
      keyManager.recordApiCall({
        feature: "vision",
        slot,
        model: visionModel,
        outcome: isRl ? "rate_limit" : "error",
        durationMs: performance.now() - started,
        detail: errStr,
      });
      return { ok: false, failover: isFailoverWorthy(errStr), errStr };
    }
  }

  async analyzeImage(input: VisionAnalyzeInput): Promise<VisionAnalyzeResult> {
    const lang = input.language === "ur" || input.language === "mix" ? input.language : "en";
    const detectedMode = inferVisionMode(input.prompt || "", input.mode);
    const promptBlock = isBlockedFinancialTarget(input.prompt || "");
    if (promptBlock.blocked) {
      return {
        ok: false,
        blockedFinancial: true,
        reply: "Security Shield: Banking, wallet, card, and credential-manager targets are permanently blocked, Sir.",
        extractedText: null,
        detectedMode,
        sentiment: "neutral",
        activeKey: null,
      };
    }

    const { mimeType, data } = parseImagePayload(input.imageBase64);
    const modePrompt = buildModePrompt(detectedMode, input.prompt || "", lang);
    const sysPrompt =
      input.systemPrompt ||
      "You are Jarvis, an ultra-sharp Iron Man AI multimodal vision analyst. Be precise, concise, and factual about everything visible in the image or screenshot. Never output markdown bullets or asterisks in the spoken summary.";

    const candidates = keyManager.getOrderedCandidates();
    if (!candidates.length) {
      return {
        ok: false,
        reply: "No AI API keys are configured to inspect that image, Sir.",
        detectedMode,
        sentiment: "sorrow",
        activeKey: null,
        errStr: "No configured API keys",
      };
    }

    let firstFailedLabel: string | null = null;
    let lastErrStr = "";

    for (const slot of candidates) {
      if (input.signal?.aborted) {
        return {
          ok: false,
          reply: "",
          detectedMode,
          sentiment: "neutral",
          activeKey: slot.label,
          errStr: "aborted",
        };
      }

      const res =
        slot.provider === "gemini"
          ? await this.tryGeminiSlot(slot, mimeType, data, modePrompt, sysPrompt, input.signal)
          : await this.tryGroqSlot(slot, mimeType, data, modePrompt, sysPrompt, input.signal);

      if (res.ok) {
        keyManager.markKeySuccess(slot.id);
        const { reply, extractedText } = splitSpokenAndExtracted(res.rawText);
        const redReply = redactFinancialScreenOutput(reply || "");
        const redExt = extractedText
          ? redactFinancialScreenOutput(extractedText)
          : { safeText: "", blocked: false, sensitiveType: null };

        if (redReply.blocked || redExt.blocked) {
          return {
            ok: true,
            blockedFinancial: true,
            reply: redReply.blocked ? redReply.safeText : redExt.safeText,
            extractedText: null,
            detectedMode,
            sentiment: "neutral",
            activeKey: slot.label,
            firstFailedLabel,
          };
        }

        const finalReply =
          redReply.safeText ||
          (lang === "ur" || lang === "mix"
            ? "معذرت سر، اس تصویر میں مجھے کچھ واضح نظر نہیں آیا۔"
            : "I could not make out clear details in that image, Sir.");
        const safeExtracted = extractedText ? redExt.safeText || null : null;
        logger.info("vision", "Analyzed visual frame", {
          mode: detectedMode,
          provider: slot.provider,
          hasExtractedText: Boolean(safeExtracted),
        });
        return {
          ok: true,
          reply: finalReply,
          extractedText: safeExtracted,
          detectedMode,
          sentiment: detectVisionSentiment(finalReply),
          activeKey: slot.label,
          firstFailedLabel,
        };
      }

      lastErrStr = res.errStr;
      if (input.signal?.aborted) {
        return { ok: false, reply: "", detectedMode, sentiment: "neutral", activeKey: slot.label, errStr: "aborted" };
      }
      keyManager.markKeyFailure(slot.id, res.errStr);
      if (!firstFailedLabel) firstFailedLabel = slot.label;
    }

    memory.logIssue("vision_error", "vision_engine", lastErrStr || "All vision keys failed");
    return {
      ok: false,
      reply: "All configured AI keys could not process that image right now, Sir.",
      detectedMode,
      sentiment: "sorrow",
      activeKey: keyManager.getPublicStatus().activeLabel,
      firstFailedLabel,
      errStr: lastErrStr,
    };
  }

  async captureAndAnalyzePcScreen(
    prompt: string,
    mode: VisionMode = "auto",
    language?: string | null
  ): Promise<{
    status: string;
    message: string;
    blocked_financial?: boolean;
    extracted_text?: string | null;
    detected_mode: Exclude<VisionMode, "auto">;
    screenshot_base64?: string;
    mime_type?: string;
  }> {
    const inferred = inferVisionMode(prompt, mode);
    if (isBlockedFinancialTarget(prompt || "").blocked) {
      return {
        status: "blocked",
        detected_mode: inferred,
        blocked_financial: true,
        message: "Security Shield: Banking, wallet, card, and credential-manager targets are permanently blocked, Sir.",
      };
    }
    if (!desktopAgentHub.isConnected()) {
      return {
        status: "agent_offline",
        detected_mode: inferred,
        message:
          "Your PC Desktop Agent is offline, Sir. Click Screen Share in the HUD to share your browser/window live, paste a screenshot with Ctrl+V, or connect desktop-agent/jarvis-agent.mjs.",
      };
    }

    const shot = await desktopAgentHub.executeAction("screenshot", {}, { source: "ai" });
    if (shot.status !== "success" || !shot.screenshot_base64) {
      return {
        status: shot.status || "error",
        detected_mode: inferred,
        message: shot.message || "Could not capture a desktop screenshot right now, Sir.",
      };
    }

    const analysis = await this.analyzeImage({
      imageBase64: `data:${shot.mime_type || "image/png"};base64,${shot.screenshot_base64}`,
      prompt: prompt || "Summarize what is on my PC screen right now.",
      mode: inferred,
      language,
    });

    if (analysis.blockedFinancial) {
      memory.logEpisode("PC Screen Vision redacted by Security Shield", 1);
      return {
        status: "success",
        blocked_financial: true,
        message: analysis.reply,
        extracted_text: null,
        detected_mode: analysis.detectedMode,
      };
    }

    memory.logEpisode(`PC Screen Vision (${analysis.detectedMode}): ${analysis.reply.slice(0, 120)}`, 1);

    return {
      status: analysis.ok ? "success" : "error",
      message: analysis.reply,
      extracted_text: analysis.extractedText || null,
      detected_mode: analysis.detectedMode,
      screenshot_base64: String(shot.screenshot_base64),
      mime_type: String(shot.mime_type || "image/png"),
    };
  }
}

export const visionEngine = new VisionEngine();
