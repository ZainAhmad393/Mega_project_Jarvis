import { ToolPlugin } from "../types.js";
import { desktopAgentHub } from "../../desktopAgentHub.js";

export const pcRunShellPlugin: ToolPlugin = {
  name: "pc_run_shell",
  description:
    "Run a strictly whitelisted read/diagnostic shell command on the user's connected PC (e.g. 'git status', 'ipconfig', 'whoami', 'dir', 'ls', 'ping -n 2 8.8.8.8', 'systeminfo', 'node --version'). Always asks confirmation first.",
  permissionLevel: "sensitive",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Whitelisted diagnostic command string without chaining operators" },
    },
    required: ["command"],
  },
  handler: async (args) => {
    return desktopAgentHub.executeAction("run_shell", { command: String(args.command || "").trim() }, { source: "ai" });
  },
};
