import { ToolPlugin } from "../types.js";
import { contextManager } from "../../core/contextManager.js";

export const setLocationPlugin: ToolPlugin = {
  name: "set_location",
  description:
    "Set or clear the user's current city/location when they say e.g. 'I'm in Lahore', 'I'm travelling to Dubai', or 'reset my location to auto'.",
  permissionLevel: "write",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["set", "clear"],
        description: "Use 'set' when user states a city/country, or 'clear' to return to automatic GPS/IP location.",
      },
      city: {
        type: "string",
        description: "City name (e.g. 'Lahore', 'Dubai', 'London') when action is 'set'.",
      },
    },
    required: ["action"],
  },
  handler: async (args) => {
    const action = String(args.action || "set").trim().toLowerCase();
    if (action === "clear" || action === "auto" || action === "reset") {
      const loc = contextManager.clearManualLocation();
      return {
        status: "success",
        location: loc,
        message: `Manual location cleared, Sir. Returned to automatic detection (${loc.city}, ${loc.timezone}).`,
      };
    }

    const city = String(args.city || "").trim();
    if (!city) {
      return {
        status: "error",
        message: "Please tell me which city you are in, Sir.",
      };
    }

    const loc = await contextManager.setManualLocation(city);
    const wx = await contextManager.getWeatherForLocation();
    return {
      status: "success",
      location: loc,
      weather: wx.status === "success" ? wx : undefined,
      message: `Location updated to ${loc.city}${loc.country ? `, ${loc.country}` : ""} (${loc.tzAbbrev}, ${loc.utcOffsetLabel}).`,
    };
  },
};
