import { ToolPlugin } from "../types.js";
import { listMissedReminders, snoozeTodo, updateTodoItem } from "../helpers.js";

export const manageReminderPlugin: ToolPlugin = {
  name: "manage_reminder",
  description:
    "Snooze an existing reminder (e.g. for 10, 15, or 60 minutes), reschedule/update a task, or list unread/missed reminders.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["snooze", "update", "list_missed"] },
      todo_id: { type: "integer" },
      task_number: { type: "integer" },
      task_name: { type: "string" },
      minutes: { type: "integer", description: "Snooze duration in minutes (default 15)" },
      new_task: { type: "string" },
      due_time: { type: "string", description: "New due time (e.g. 'tomorrow 4pm', 'in 30 minutes')" },
      recurrence: { type: "string", enum: ["once", "daily", "weekdays", "weekly", "monthly"] },
      remind_before_mins: { type: "integer" },
      priority: { type: "string", enum: ["normal", "high"] },
    },
    required: ["action"],
  },
  handler: (args) => {
    const action = String(args.action || "").toLowerCase();
    if (action === "list_missed") {
      return listMissedReminders();
    }
    if (action === "update") {
      return updateTodoItem(args);
    }
    return snoozeTodo(args);
  },
};
