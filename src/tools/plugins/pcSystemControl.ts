import { ToolPlugin } from "../types.js";
import { desktopAgentHub } from "../../desktopAgentHub.js";

export const pcSystemControlPlugin: ToolPlugin = {
  name: "pc_system_control",
  description:
    "Control or inspect the connected local PC: adjust volume (up/down/mute/set), set display brightness, capture a desktop screenshot, read/write the PC clipboard, or inspect PC system info.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["volume_up", "volume_down", "mute", "volume_set", "brightness_set", "screenshot", "clipboard_get", "clipboard_set", "system_info"],
      },
      level: { type: "number", description: "0-100 percentage for volume_set or brightness_set" },
      text: { type: "string", description: "Text to place on PC clipboard for clipboard_set" },
    },
    required: ["action"],
  },
  handler: async (args) => {
    const act = String(args.action || "system_info").toLowerCase();
    if (act === "volume_up") return desktopAgentHub.executeAction("set_volume", { mode: "up" }, { source: "ai" });
    if (act === "volume_down") return desktopAgentHub.executeAction("set_volume", { mode: "down" }, { source: "ai" });
    if (act === "mute") return desktopAgentHub.executeAction("set_volume", { mode: "mute" }, { source: "ai" });
    if (act === "volume_set") return desktopAgentHub.executeAction("set_volume", { mode: "set", level: Number(args.level ?? 50) }, { source: "ai" });
    if (act === "brightness_set") return desktopAgentHub.executeAction("set_brightness", { level: Number(args.level ?? 70) }, { source: "ai" });
    if (act === "screenshot") return desktopAgentHub.executeAction("screenshot", {}, { source: "ai" });
    if (act === "clipboard_get") return desktopAgentHub.executeAction("clipboard_get", {}, { source: "ai" });
    if (act === "clipboard_set") return desktopAgentHub.executeAction("clipboard_set", { text: String(args.text || "") }, { source: "ai" });
    return desktopAgentHub.executeAction("get_system_info", {}, { source: "ai" });
  },
};
