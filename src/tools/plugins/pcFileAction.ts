import { ToolPlugin } from "../types.js";
import { desktopAgentHub } from "../../desktopAgentHub.js";

export const pcFileActionPlugin: ToolPlugin = {
  name: "pc_file_action",
  description:
    "List, search, create, or move files inside the user's real PC Documents, Desktop, or Downloads folders when the Desktop Agent is connected. Moving files requires confirmation.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      operation: { type: "string", enum: ["list", "search", "create", "move"] },
      folder: { type: "string", enum: ["documents", "desktop", "downloads"], description: "Target base user folder" },
      path: { type: "string", description: "Relative filename or path inside the folder (or source path for move)" },
      destination: { type: "string", description: "Destination path inside user folder (for move operation)" },
      query: { type: "string", description: "Filename search query (for search operation)" },
      content: { type: "string", description: "Text content (for create operation)" },
    },
    required: ["operation"],
  },
  handler: async (args) => {
    const op = String(args.operation || "list").toLowerCase();
    const folder = String(args.folder || "documents").toLowerCase();
    if (op === "search") {
      return desktopAgentHub.executeAction("search_files", { query: String(args.query || args.path || ""), folder }, { source: "ai" });
    }
    if (op === "create") {
      return desktopAgentHub.executeAction(
        "create_file",
        { path: String(args.path || "Jarvis_Note.txt"), content: String(args.content || ""), folder },
        { source: "ai" }
      );
    }
    if (op === "move") {
      return desktopAgentHub.executeAction(
        "move_file",
        { source: String(args.path || ""), destination: String(args.destination || ""), folder },
        { source: "ai" }
      );
    }
    return desktopAgentHub.executeAction("list_dir", { path: args.path || "", folder }, { source: "ai" });
  },
};
