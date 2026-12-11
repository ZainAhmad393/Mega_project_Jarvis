import { ToolPlugin } from "../types.js";
import { dailyPlan } from "../helpers.js";

export const dailyPlanPlugin: ToolPlugin = {
  name: "daily_plan",
  description: "Summarize today's pending tasks.",
  permissionLevel: "safe",
  parameters: { type: "object", properties: {} },
  handler: () => dailyPlan(),
};
