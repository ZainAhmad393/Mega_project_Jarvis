import { ToolPlugin } from "../types.js";
import { workspaceService } from "../../workspaceService.js";

export const workspaceDrivePlugin: ToolPlugin = {
  name: "workspace_drive",
  description: "Search, list, and read text/doc previews from Google Drive.",
  permissionLevel: "safe",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "search", "read"] },
      query: { type: "string", description: "Filename search term in Google Drive" },
      file_id: { type: "string", description: "Drive file ID when action='read'" },
      max_results: { type: "integer", description: "Max files to list (default 8)" },
    },
  },
  handler: (args, ctx) =>
    workspaceService.searchDriveFiles(ctx?.workspaceToken, {
      query: args.query ? String(args.query) : undefined,
      maxResults: args.max_results ? Number(args.max_results) : 8,
      fileIdToRead: String(args.action || "").toLowerCase() === "read" && args.file_id ? String(args.file_id) : undefined,
    }),
};
