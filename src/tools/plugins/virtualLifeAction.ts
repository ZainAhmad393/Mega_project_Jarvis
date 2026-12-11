import { ToolPlugin } from "../types.js";
import { virtualLife } from "../../virtualLife.js";

export const virtualLifeActionPlugin: ToolPlugin = {
  name: "virtual_life_action",
  description:
    "Control or update Jarvis's Islamabad Home & Tech Office live virtual life (go to office/kitchen/bedroom/terrace, brew coffee, cook meal, sleep, wake, sync world news, or auto-learn a new skill).",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["work", "home", "cook", "coffee", "sleep", "wake", "observe", "auto", "news_sync", "auto_skill"],
      },
      topic: { type: "string", description: "Optional topic or office focus goal" },
    },
    required: ["action"],
  },
  handler: async (args) => {
    const res = await virtualLife.performAction(String(args.action || "auto"), args.topic);
    return {
      status: "success",
      room: res.snapshot.roomLabel,
      activity: res.snapshot.activity,
      message: res.message,
    };
  },
};
