import { ToolPlugin } from "../types.js";
import { callContact } from "../helpers.js";

export const callContactPlugin: ToolPlugin = {
  name: "call_contact",
  description: "Check Contacts and call someone via SIM or WhatsApp.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: { name: { type: "string" }, via: { type: "string", enum: ["ask", "sim", "whatsapp"] } },
    required: ["name"],
  },
  handler: (args, ctx) => callContact(args.name, args.via, Boolean(ctx?.isMobile)),
};
