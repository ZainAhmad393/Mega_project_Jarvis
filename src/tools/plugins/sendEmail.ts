import { ToolPlugin } from "../types.js";
import { sendEmail } from "../helpers.js";

export const sendEmailPlugin: ToolPlugin = {
  name: "send_email",
  description: "Prepare an email (waits for confirmation).",
  permissionLevel: "sensitive",
  parameters: {
    type: "object",
    properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } },
    required: ["to", "subject", "body"],
  },
  handler: (args) => sendEmail(args.to, args.subject, args.body),
};
