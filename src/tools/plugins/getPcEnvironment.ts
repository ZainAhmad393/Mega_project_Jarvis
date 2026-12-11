import { ToolPlugin } from "../types.js";
import { getPcEnvironmentInfo } from "../../pcAutomation.js";

export const getPcEnvironmentPlugin: ToolPlugin = {
  name: "get_pc_environment",
  description: "Check the host PC operating system and Documents folder availability.",
  permissionLevel: "safe",
  parameters: { type: "object", properties: {} },
  handler: () => getPcEnvironmentInfo(),
};
