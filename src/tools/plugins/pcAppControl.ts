import { ToolPlugin } from "../types.js";
import { desktopAgentHub } from "../../desktopAgentHub.js";

export const pcAppControlPlugin: ToolPlugin = {
  name: "pc_app_control",
  description:
    "Open or close whitelisted applications on the user's connected local PC (chrome, vscode, notepad, excel, word, calculator, explorer, terminal, spotify, whatsapp, vlc, edge). Closing an app requires user confirmation.",
  permissionLevel: "sensitive",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["open", "close"], description: "Open or close the desktop application" },
      app: { type: "string", description: "Application name e.g. chrome, notepad, vscode, excel, calculator, whatsapp, spotify" },
    },
    required: ["action", "app"],
  },
  handler: async (args) => {
    const act = String(args.action || "open").toLowerCase() === "close" ? "close_app" : "open_app";
    return desktopAgentHub.executeAction(act, { app: String(args.app || "").trim() }, { source: "ai" });
  },
};
