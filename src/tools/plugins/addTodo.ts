import { ToolPlugin } from "../types.js";
import { addTodo } from "../helpers.js";

export const addTodoPlugin: ToolPlugin = {
  name: "add_todo",
  description:
    "Add a task or timed reminder with push + voice alerts. Supports relative times ('in 15 minutes', '10 min baad'), natural times ('shaam 6 baje', 'tomorrow 5pm', 'next Monday 9am'), or ISO date-time, plus recurrences (once, daily, weekdays, weekly, monthly).",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      task: { type: "string" },
      due_time: { type: "string", description: "e.g. 'in 15 minutes', 'tomorrow 5pm', 'shaam 6 baje', 'next Monday 9am', or ISO date-time" },
      recurrence: { type: "string", enum: ["once", "daily", "weekdays", "weekly", "monthly"] },
      remind_before_mins: { type: "integer", description: "Minutes before due time for early alert (0-1440)" },
      priority: { type: "string", enum: ["normal", "high"], description: "High priority bypasses quiet hours" },
    },
    required: ["task"],
  },
  handler: (args) =>
    addTodo(
      args.task,
      args.due_time ?? null,
      args.recurrence ?? "once",
      args.remind_before_mins !== undefined ? Number(args.remind_before_mins) : undefined,
      args.priority === "high" ? "high" : "normal"
    ),
};
