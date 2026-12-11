import { ToolPlugin } from "../types.js";
import { getTodo } from "../helpers.js";

export const getTodoPlugin: ToolPlugin = {
  name: "get_todo",
  description: "Show the count and numbered list of pending tasks.",
  permissionLevel: "safe",
  parameters: { type: "object", properties: {} },
  handler: () => getTodo(),
};
