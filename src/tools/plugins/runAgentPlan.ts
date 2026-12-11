import { ToolPlugin } from "../types.js";
import { runAgentPlan } from "../../agentPlanner.js";

export const runAgentPlanPlugin: ToolPlugin = {
  name: "run_agent_plan",
  description: "Execute a complex multi-step user goal autonomously using Plan -> Execute Tools -> Verify -> Report workflow.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      goal: {
        type: "string",
        description: "The complete multi-step objective to plan, execute, verify, and report.",
      },
    },
    required: ["goal"],
  },
  handler: (args, ctx) => runAgentPlan(String(args.goal || ""), ctx),
};
