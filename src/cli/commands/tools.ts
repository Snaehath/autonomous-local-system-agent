import type { SlashCommandPlugin, CommandContext } from "./types.ts";
import { executeToolsAvailable, toolRegistry } from "../../../app/tool-discovery.ts";
import { setupToolRegistry } from "../../../app/tool-dispatcher.ts";

export const toolsCommand: SlashCommandPlugin = {
  name: "tools",
  aliases: ["tools-available"],
  description: "View active kernel tools and discoverable on-demand tools",
  usage: "/tools [category]",
  execute: async (args: string[], ctx: CommandContext) => {
    if (toolRegistry.getActiveSchemas().length === 0) {
      setupToolRegistry();
    }
    const category = args[0]?.trim();
    ctx.stdout("\n" + executeToolsAvailable(category) + "\n\n");
  },
};
