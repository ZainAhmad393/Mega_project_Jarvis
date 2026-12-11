import { ToolPlugin } from "../types.js";
import { desktopAgentHub } from "../../desktopAgentHub.js";

export const pcInputAutomatePlugin: ToolPlugin = {
  name: "pc_input_automate",
  description:
    "Type text or click at screen coordinates on the connected local PC. Always requires explicit user confirmation first.",
  permissionLevel: "sensitive",
  parameters: {
    type: "object",
    properties: {
      operation: { type: "string", enum: ["type_text", "mouse_click"] },
      text: { type: "string", description: "Text to type on active PC window" },
      x: { type: "number", description: "Screen X coordinate for mouse_click" },
      y: { type: "number", description: "Screen Y coordinate for mouse_click" },
    },
    required: ["operation"],
  },
  handler: async (args) => {
    return desktopAgentHub.executeAction(
      "gui_automate",
      {
        operation: String(args.operation || "type_text"),
        text: args.text ? String(args.text) : undefined,
        x: args.x !== undefined ? Number(args.x) : undefined,
        y: args.y !== undefined ? Number(args.y) : undefined,
      },
      { source: "ai" }
    );
  },
};
