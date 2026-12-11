import { ToolPlugin } from "../types.js";
import { workspaceService } from "../../workspaceService.js";

export const workspaceCalendarPlugin: ToolPlugin = {
  name: "workspace_calendar",
  description: "Read Google Calendar upcoming events or propose creating/deleting an event (creation/deletion pauses for explicit Sir confirmation).",
  permissionLevel: "sensitive",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "create_event", "delete_event"] },
      days_ahead: { type: "integer", description: "How many days ahead to check when listing events (default 7)" },
      query: { type: "string", description: "Optional event filter query" },
      summary: { type: "string", description: "Event title for create_event" },
      start_iso: { type: "string", description: "ISO 8601 start date/time for create_event (e.g. 2026-12-12T15:00:00+05:00)" },
      end_iso: { type: "string", description: "Optional ISO 8601 end date/time" },
      description: { type: "string" },
      location: { type: "string" },
      event_id: { type: "string", description: "Google Calendar event ID when deleting" },
    },
    required: ["action"],
  },
  handler: async (args, ctx) => {
    const action = String(args.action || "list").toLowerCase();
    if (action === "create_event") {
      return workspaceService.prepareCreateCalendarEvent({
        summary: String(args.summary || "Jarvis Scheduled Event"),
        start_iso: String(args.start_iso || ""),
        end_iso: args.end_iso ? String(args.end_iso) : undefined,
        description: args.description ? String(args.description) : undefined,
        location: args.location ? String(args.location) : undefined,
      });
    }
    if (action === "delete_event") {
      return workspaceService.prepareDeleteCalendarEvent({
        event_id: String(args.event_id || ""),
        summary: args.summary ? String(args.summary) : undefined,
      });
    }
    return workspaceService.listCalendarEvents(ctx?.workspaceToken, {
      daysAhead: args.days_ahead ? Number(args.days_ahead) : 7,
      query: args.query ? String(args.query) : undefined,
      maxResults: 10,
    });
  },
};
