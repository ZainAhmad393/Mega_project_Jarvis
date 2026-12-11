import { ToolPlugin } from "../types.js";
import { saveContact } from "../helpers.js";

export const saveContactPlugin: ToolPlugin = {
  name: "save_contact",
  description: "Save a contact with phone, email, or social handles.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string" },
      phone: { type: "string" },
      email: { type: "string" },
      instagram: { type: "string" },
      facebook: { type: "string" },
      tiktok: { type: "string" },
      twitter: { type: "string" },
      linkedin: { type: "string" },
    },
    required: ["name"],
  },
  handler: (args) => saveContact(args as any),
};
