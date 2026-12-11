import { ToolPlugin } from "../types.js";
import { remember } from "../helpers.js";

export const rememberPlugin: ToolPlugin = {
  name: "remember",
  description: "Save a permanent memory/fact.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: { key: { type: "string" }, value: { type: "string" } },
    required: ["key", "value"],
  },
  handler: (args) => remember(args.key, args.value),
};
