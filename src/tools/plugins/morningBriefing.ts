import { ToolPlugin } from "../types.js";
import { proactiveEngine } from "../../proactiveEngine.js";

export const morningBriefingPlugin: ToolPlugin = {
  name: "morning_briefing",
  description: "Proactive daily intelligence briefing with current local time, weather, pending tasks, live news, Google Calendar schedule, and smart insights.",
  permissionLevel: "safe",
  parameters: {
    type: "object",
    properties: {
      city: { type: "string" },
      news_topic: { type: "string" },
    },
  },
  handler: (args, ctx) =>
    proactiveEngine.generateProactiveBriefing({
      city: args.city,
      newsTopic: args.news_topic,
      workspaceToken: ctx?.workspaceToken,
    }),
};
