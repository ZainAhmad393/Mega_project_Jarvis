import { ToolPlugin } from "../types.js";
import { completeTodo } from "../helpers.js";

export const completeTodoPlugin: ToolPlugin = {
  name: "complete_todo",
  description: "Mark a task completed. Use task_number or task_name.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: { task_number: { type: "integer" }, task_name: { type: "string" } },
  },
  handler: (args) => completeTodo(args),
};
