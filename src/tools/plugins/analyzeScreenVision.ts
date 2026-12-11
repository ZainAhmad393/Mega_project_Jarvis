import { ToolPlugin } from "../types.js";
import { visionEngine, VisionMode } from "../../visionEngine.js";

export const analyzeScreenVisionPlugin: ToolPlugin = {
  name: "analyze_screen_vision",
  description:
    "Capture the connected PC screen and run Gemini multimodal vision analysis: summarize what's on screen, read documents / OCR text, debug code/error stack traces, or identify objects.",
  permissionLevel: "safe",
  parameters: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description: "What the user asked about the screen/document/error (e.g. 'What is on my screen?', 'Debug this error', 'Read this document')",
      },
      mode: {
        type: "string",
        enum: ["auto", "screen_summary", "ocr", "document", "debug", "objects"],
        description: "Optional specialization mode for screen/document/error analysis",
      },
    },
    required: ["prompt"],
  },
  handler: async (args) => {
    const prompt = String(args.prompt || "What is on my screen right now?").trim();
    const mode = String(args.mode || "auto").toLowerCase() as VisionMode;
    const result = await visionEngine.captureAndAnalyzePcScreen(prompt, mode);

    // Return concise text & extracted OCR so Gemini functionResponse stays lean (no huge base64 blob)
    return {
      status: result.status,
      detected_mode: result.detected_mode,
      message: result.message,
      ...(result.extracted_text ? { extracted_text: result.extracted_text } : {}),
    };
  },
};
