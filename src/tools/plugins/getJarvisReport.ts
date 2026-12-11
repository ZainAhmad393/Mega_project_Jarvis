import { ToolPlugin } from "../types.js";
import { getJarvisReport } from "../helpers.js";

export const getJarvisReportPlugin: ToolPlugin = {
  name: "get_jarvis_report",
  description: "Get Jarvis' weekly or monthly self-analysis report of issues faced.",
  permissionLevel: "safe",
  parameters: { type: "object", properties: { period: { type: "string", enum: ["weekly", "monthly"] } } },
  handler: (args) => getJarvisReport(args.period),
};
