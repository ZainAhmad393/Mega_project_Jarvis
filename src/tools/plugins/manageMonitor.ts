import { ToolPlugin } from "../types.js";
import { memory } from "../../memory.js";
import { proactiveEngine } from "../../proactiveEngine.js";

export const manageMonitorPlugin: ToolPlugin = {
  name: "manage_monitor",
  description: "Add, list, check, remove proactive watchers/monitors (websites, news topics, weather alerts, schedule watch) or inspect user habit patterns.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "list", "check", "delete", "patterns"] },
      label: { type: "string", description: "Short name of what to watch (e.g. 'AI News', 'Server Status')" },
      kind: { type: "string", enum: ["url", "news", "weather", "schedule"] },
      target: { type: "string", description: "URL, news topic, city, or task keyword to monitor" },
      condition: { type: "string", description: "Optional alert keyword or threshold (e.g. 'rain', 'outage')" },
      interval_mins: { type: "integer", description: "Check frequency in minutes (default 30)" },
      monitor_id: { type: "integer", description: "Monitor ID when action is check or delete" },
    },
    required: ["action"],
  },
  handler: async (args) => {
    const action = String(args.action || "list").toLowerCase();
    if (action === "patterns") {
      const patterns = memory.analyzeUserPatterns();
      const top = patterns.suggestions[0]
        ? `${patterns.suggestions[0].title}: ${patterns.suggestions[0].detail}`
        : "Your schedule patterns look balanced, Sir.";
      return {
        status: "success",
        patterns,
        message: `Analyzed your activity (${patterns.pending_count} pending, ${patterns.overdue_count} overdue, ${patterns.completed_7d} completed this week). ${top}`,
      };
    }

    if (action === "list") {
      const list = memory.listMonitors();
      return {
        status: "success",
        count: list.length,
        monitors: list,
        message: list.length
          ? `Active watchers (${list.length}): ${list.map((m) => `#${m.id} ${m.label} [${m.kind}]`).join("; ")}.`
          : "You have no active watchers configured yet, Sir.",
      };
    }

    if (action === "check") {
      const id = Number(args.monitor_id);
      if (!Number.isFinite(id)) {
        const list = memory.listMonitors();
        if (!list.length) return { status: "empty", message: "No monitors to check, Sir." };
        return proactiveEngine.checkMonitorRule(list[0].id);
      }
      return proactiveEngine.checkMonitorRule(id);
    }

    if (action === "delete") {
      const id = Number(args.monitor_id);
      const ok = Number.isFinite(id) ? memory.deleteMonitor(id) : false;
      return {
        status: ok ? "success" : "not_found",
        deleted: ok,
        message: ok ? `Stopped and deleted monitor #${id}, Sir.` : `Monitor #${id} was not found.`,
      };
    }

    const kindRaw = String(args.kind || "news").toLowerCase();
    const kind: "url" | "news" | "weather" | "schedule" =
      kindRaw === "url" || kindRaw === "weather" || kindRaw === "schedule" ? kindRaw : "news";
    const target = String(args.target || args.label || "").trim();
    if (!target) {
      return { status: "error", message: "Please specify what URL, topic, city, or task you want me to monitor, Sir." };
    }
    const label = String(args.label || target).trim();
    const created = memory.addMonitor({
      label,
      kind,
      target,
      condition: args.condition ? String(args.condition) : "",
      interval_mins: args.interval_mins ? Number(args.interval_mins) : 30,
    });
    const firstCheck = await proactiveEngine.checkMonitorRule(created.id);
    return {
      status: "success",
      monitor: firstCheck.monitor || created,
      message: `Watcher '${created.label}' activated (every ${created.interval_mins} mins). Initial check: ${firstCheck.message}`,
    };
  },
};
