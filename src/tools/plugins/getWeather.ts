import { ToolPlugin } from "../types.js";
import { getWeather } from "../helpers.js";

export const getWeatherPlugin: ToolPlugin = {
  name: "get_weather",
  description: "Get live weather for any city.",
  permissionLevel: "safe",
  parameters: { type: "object", properties: { city: { type: "string" } } },
  handler: (args) => getWeather(args.city),
};
