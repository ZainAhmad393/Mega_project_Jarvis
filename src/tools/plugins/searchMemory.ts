import { ToolPlugin } from "../types.js";
import { memory } from "../../memory.js";

export const searchMemoryPlugin: ToolPlugin = {
  name: "search_memory",
  description: "Semantically search past conversations, facts, skills, and episodes using vector RAG.",
  permissionLevel: "safe",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Topic or question to search in past conversations & memory" },
      limit: { type: "integer", description: "Max results (default 5)" },
    },
    required: ["query"],
  },
  handler: async (args) => {
    const query = String(args.query || "").trim();
    const limit = Math.min(10, Math.max(1, Number(args.limit || 5)));
    const matches = await memory.searchSemanticMemory(query, limit);
    if (!matches.length) {
      return { status: "empty", matches: [], message: `No relevant past conversations matched '${query}', Sir.` };
    }
    const summary = matches
      .slice(0, 3)
      .map((m) => `${m.content} (${Math.round(m.score * 100)}% match)`)
      .join(" | ");
    return { status: "success", matches, message: `Found ${matches.length} relevant memories: ${summary}` };
  },
};
