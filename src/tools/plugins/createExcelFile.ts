import { ToolPlugin } from "../types.js";
import { createExcelWorkbook } from "../../pcAutomation.js";

export const createExcelFilePlugin: ToolPlugin = {
  name: "create_excel_file",
  description:
    "Create a real styled Microsoft Excel (.xlsx) workbook with headers and rows, save it to the PC Documents folder / Workspace Vault, and prepare immediate download/Save-to-Documents.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      filename: { type: "string", description: "File name e.g. Monthly_Expenses or Sales_Report" },
      sheet_name: { type: "string", description: "Worksheet tab name e.g. Summary" },
      title: { type: "string", description: "Optional title banner at top of sheet" },
      headers: {
        type: "string",
        description: "JSON array string or comma-separated column names e.g. '[\"Date\",\"Item\",\"Amount\"]'",
      },
      rows: {
        type: "string",
        description: "JSON 2D array string of row values e.g. '[[\"2026-12-08\",\"Hosting\",45]]'",
      },
      folder: { type: "string", enum: ["documents", "desktop", "downloads"] },
    },
    required: ["filename"],
  },
  handler: async (args) => {
    const res = await createExcelWorkbook({
      filename: String(args.filename || "Jarvis_Workbook"),
      sheet_name: args.sheet_name,
      title: args.title,
      headers: args.headers,
      rows: args.rows,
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
