import { ToolPlugin } from "../types.js";
import { proactiveEngine } from "../../proactiveEngine.js";

export const morningBriefingPlugin: ToolPlugin = {
  name: "morning_briefing",
  description:
    "Grounded daily intelligence briefing fetched in parallel: local time greeting, real Open-Meteo weather, real pending tasks, real Google Calendar events, and live RSS news with named sources. Returns partial data or 'nothing new' instead of fabricating.",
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
