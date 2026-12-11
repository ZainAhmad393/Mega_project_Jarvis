import { ToolPlugin } from "../types.js";
import { sendWhatsapp } from "../helpers.js";

export const sendWhatsappPlugin: ToolPlugin = {
  name: "send_whatsapp",
  description: "Prepare a WhatsApp or SIM SMS message (waits for confirmation).",
  permissionLevel: "sensitive",
  parameters: {
    type: "object",
    properties: {
      contact: { type: "string" },
      message: { type: "string" },
      channel: { type: "string", enum: ["whatsapp", "sim"] },
    },
    required: ["contact", "message"],
  },
  handler: (args) => sendWhatsapp(args),
};
