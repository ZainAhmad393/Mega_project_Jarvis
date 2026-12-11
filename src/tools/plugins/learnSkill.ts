import { ToolPlugin } from "../types.js";
import { learnSkill } from "../helpers.js";

export const learnSkillPlugin: ToolPlugin = {
  name: "learn_skill",
  description: "Teach Jarvis a new routine or skill.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string" },
      trigger_phrase: { type: "string" },
      instructions: { type: "string" },
    },
    required: ["name", "trigger_phrase", "instructions"],
  },
  handler: (args) => learnSkill(args.name, args.trigger_phrase, args.instructions),
};
