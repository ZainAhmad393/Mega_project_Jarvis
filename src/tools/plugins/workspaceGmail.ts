import { ToolPlugin } from "../types.js";
import { workspaceService } from "../../workspaceService.js";

export const workspaceGmailPlugin: ToolPlugin = {
  name: "workspace_gmail",
  description: "Read and summarize recent, unread, or searched Gmail inbox emails.",
  permissionLevel: "safe",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Optional Gmail search query (e.g. 'is:unread', 'from:boss', 'invoice')" },
      max_results: { type: "integer", description: "Number of recent emails to inspect (1-10, default 5)" },
      summarize: { type: "boolean", description: "Whether to generate an AI executive digest" },
    },
  },
  handler: (args, ctx) =>
    workspaceService.listAndSummarizeGmail(ctx?.workspaceToken, {
      query: args.query ? String(args.query) : undefined,
      maxResults: args.max_results ? Number(args.max_results) : 5,
      summarize: args.summarize !== false,
    }),
};
