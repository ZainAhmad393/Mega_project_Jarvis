import { ToolPlugin } from "../types.js";
import { playMusic } from "../helpers.js";

export const playMusicPlugin: ToolPlugin = {
  name: "play_music",
  description: "Play a song or search YouTube.",
  permissionLevel: "safe",
  parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  handler: (args, ctx) => playMusic(args.name, Boolean(ctx?.isMobile)),
};
