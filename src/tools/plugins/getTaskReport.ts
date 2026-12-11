import { ToolPlugin } from "../types.js";
import { getTaskReport } from "../helpers.js";

export const getTaskReportPlugin: ToolPlugin = {
  name: "get_task_report",
  description: "Get a daily or weekly report of completed and pending tasks.",
  permissionLevel: "safe",
  parameters: { type: "object", properties: { period: { type: "string", enum: ["daily", "weekly"] } } },
  handler: (args) => getTaskReport(args.period),
};
