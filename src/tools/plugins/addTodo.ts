import { ToolPlugin } from "../types.js";
import { addTodo } from "../helpers.js";

export const addTodoPlugin: ToolPlugin = {
  name: "add_todo",
  description:
    "Add a task or timed reminder (notifies 30 minutes before, 5 minutes before, and at due time). Convert times like '5 baje' to '17:00' or ISO date-time.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      task: { type: "string" },
      due_time: { type: "string", description: "e.g. '2026-11-25T17:30', 'tomorrow 5pm', or '5:30 PM'" },
      recurrence: { type: "string", enum: ["once", "daily"] },
      remind_before_mins: { type: "integer", description: "Default 30" },
    },
    required: ["task"],
  },
  handler: (args) => addTodo(args.task, args.due_time ?? null, args.recurrence ?? "once", args.remind_before_mins ?? 30),
};
