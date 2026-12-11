import { ToolPlugin } from "../types.js";
import { recall } from "../helpers.js";

export const recallPlugin: ToolPlugin = {
  name: "recall",
  description: "Retrieve saved facts.",
  permissionLevel: "safe",
  parameters: { type: "object", properties: { key: { type: "string" } } },
  handler: (args) => recall(args.key),
};
