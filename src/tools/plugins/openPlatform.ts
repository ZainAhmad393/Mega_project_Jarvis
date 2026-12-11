import { ToolPlugin } from "../types.js";
import { openPlatform } from "../helpers.js";

export const openPlatformPlugin: ToolPlugin = {
  name: "open_platform",
  description:
    "Open WhatsApp, Instagram, YouTube, Facebook, TikTok, LinkedIn, X, Gmail, Google Sheets/Docs/Drive, Maps, or Google. Uses native app on mobile and Chrome Web App on PC/laptop.",
  permissionLevel: "safe",
  parameters: {
    type: "object",
    properties: { platform: { type: "string" }, query: { type: "string" } },
    required: ["platform"],
  },
  handler: (args, ctx) => openPlatform(args.platform, args.query, Boolean(ctx?.isMobile)),
};
