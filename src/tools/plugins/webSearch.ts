import { ToolPlugin } from "../types.js";
import { webSearch } from "../helpers.js";

export const webSearchPlugin: ToolPlugin = {
  name: "web_search",
  description: "Search the web.",
  permissionLevel: "safe",
  parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  handler: (args) => webSearch(args.query),
};
