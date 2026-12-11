import { ToolPlugin } from "../types.js";
import { createTextOrCsvDocument } from "../../pcAutomation.js";

export const createDocumentFilePlugin: ToolPlugin = {
  name: "create_document_file",
  description: "Create a CSV, Markdown, Text, or JSON document and save it for Documents / Workspace Vault.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      filename: { type: "string" },
      content: { type: "string" },
      format: { type: "string", enum: ["csv", "md", "txt", "json"] },
      folder: { type: "string", enum: ["documents", "desktop", "downloads"] },
    },
    required: ["filename", "content"],
  },
  handler: (args) => {
    const res = createTextOrCsvDocument({
      filename: String(args.filename || "Jarvis_Notes"),
      content: String(args.content || ""),
      format: args.format || "md",
      folder: args.folder || "documents",
    });
    return {
      status: res.status,
      file_created: res.file,
      open_url: res.file.download_url,
      message: res.message,
    };
  },
};
