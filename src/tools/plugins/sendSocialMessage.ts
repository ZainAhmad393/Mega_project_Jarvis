import { ToolPlugin } from "../types.js";
import { sendSocialMessage } from "../helpers.js";

export const sendSocialMessagePlugin: ToolPlugin = {
  name: "send_social_message",
  description:
    "Prepare a message for a contact on Instagram, Facebook, TikTok, X/Twitter, or LinkedIn (asks confirmation first).",
  permissionLevel: "sensitive",
  parameters: {
    type: "object",
    properties: {
      contact: { type: "string" },
      platform: { type: "string", enum: ["instagram", "facebook", "tiktok", "twitter", "linkedin"] },
      message: { type: "string" },
    },
    required: ["contact", "platform", "message"],
  },
  handler: (args) => sendSocialMessage(args.contact, args.platform, args.message),
};
