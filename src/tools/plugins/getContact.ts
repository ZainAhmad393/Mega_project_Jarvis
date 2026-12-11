import { ToolPlugin } from "../types.js";
import { getContact } from "../helpers.js";

export const getContactPlugin: ToolPlugin = {
  name: "get_contact",
  description: "Look up a contact.",
  permissionLevel: "safe",
  parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  handler: (args) => getContact(args.name),
};
