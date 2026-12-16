import { FunctionDeclaration, Type } from "@google/genai";
import { logger } from "../core/logger.js";
import { memory } from "../memory.js";
import { ToolContext, ToolPlugin, PermissionLevel } from "./types.js";

import { getWeatherPlugin } from "./plugins/getWeather.js";
import { morningBriefingPlugin } from "./plugins/morningBriefing.js";
import { playMusicPlugin } from "./plugins/playMusic.js";
import { openPlatformPlugin } from "./plugins/openPlatform.js";
import { callContactPlugin } from "./plugins/callContact.js";
import { sendSocialMessagePlugin } from "./plugins/sendSocialMessage.js";
import { createExcelFilePlugin } from "./plugins/createExcelFile.js";
import { createDocumentFilePlugin } from "./plugins/createDocumentFile.js";
import { virtualLifeActionPlugin } from "./plugins/virtualLifeAction.js";
import { getPcEnvironmentPlugin } from "./plugins/getPcEnvironment.js";
import { addTodoPlugin } from "./plugins/addTodo.js";
import { getTodoPlugin } from "./plugins/getTodo.js";
import { completeTodoPlugin } from "./plugins/completeTodo.js";
import { manageReminderPlugin } from "./plugins/manageReminder.js";
import { dailyPlanPlugin } from "./plugins/dailyPlan.js";
import { getTaskReportPlugin } from "./plugins/getTaskReport.js";
import { getJarvisReportPlugin } from "./plugins/getJarvisReport.js";
import { saveContactPlugin } from "./plugins/saveContact.js";
import { getContactPlugin } from "./plugins/getContact.js";
import { rememberPlugin } from "./plugins/remember.js";
import { recallPlugin } from "./plugins/recall.js";
import { searchMemoryPlugin } from "./plugins/searchMemory.js";
import { learnSkillPlugin } from "./plugins/learnSkill.js";
import { sendEmailPlugin } from "./plugins/sendEmail.js";
import { sendWhatsappPlugin } from "./plugins/sendWhatsapp.js";
import { webSearchPlugin } from "./plugins/webSearch.js";
import { pcAppControlPlugin } from "./plugins/pcAppControl.js";
import { pcFileActionPlugin } from "./plugins/pcFileAction.js";
import { pcRunShellPlugin } from "./plugins/pcRunShell.js";
import { pcSystemControlPlugin } from "./plugins/pcSystemControl.js";
import { pcInputAutomatePlugin } from "./plugins/pcInputAutomate.js";
import { analyzeScreenVisionPlugin } from "./plugins/analyzeScreenVision.js";
import { manageMonitorPlugin } from "./plugins/manageMonitor.js";
import { workspaceCalendarPlugin } from "./plugins/workspaceCalendar.js";
import { workspaceGmailPlugin } from "./plugins/workspaceGmail.js";
import { workspaceDrivePlugin } from "./plugins/workspaceDrive.js";
import { runAgentPlanPlugin } from "./plugins/runAgentPlan.js";
import { setLocationPlugin } from "./plugins/setLocation.js";

import { evaluateToolPolicy, recordSecurityAudit, type TrustLevel } from "../core/security.js";

const TOOL_REQUIRED_TRUST: Record<string, TrustLevel> = {
  get_weather: "guest",
  play_music: "guest",
  web_search: "guest",
  virtual_life_action: "uncertain",
  morning_briefing: "owner",
  open_platform: "owner",
  call_contact: "owner",
  send_social_message: "owner",
  create_excel_file: "owner",
  create_document_file: "owner",
  get_pc_environment: "owner",
  add_todo: "owner",
  get_todo: "owner",
  complete_todo: "owner",
  manage_reminder: "owner",
  daily_plan: "owner",
  get_task_report: "owner",
  get_jarvis_report: "owner",
  save_contact: "owner",
  get_contact: "owner",
  remember: "owner",
  recall: "owner",
  search_memory: "owner",
  learn_skill: "owner",
  send_email: "owner",
  send_whatsapp: "owner",
  pc_app_control: "owner",
  pc_file_action: "owner",
  pc_run_shell: "owner",
  pc_system_control: "owner",
  pc_input_automate: "owner",
  analyze_screen_vision: "owner",
  manage_monitor: "owner",
  workspace_calendar: "owner",
  workspace_gmail: "owner",
  workspace_drive: "owner",
  run_agent_plan: "owner",
  set_location: "owner",
};

function mapSchemaType(t: string): Type {
  switch ((t || "").toLowerCase()) {
    case "integer":
      return Type.INTEGER;
    case "number":
      return Type.NUMBER;
    case "boolean":
      return Type.BOOLEAN;
    case "array":
      return Type.ARRAY;
    case "object":
      return Type.OBJECT;
    default:
      return Type.STRING;
  }
}

export class ToolRegistry {
  private plugins = new Map<string, ToolPlugin>();

  register(plugin: ToolPlugin): void {
    if (this.plugins.has(plugin.name)) {
      throw new Error(`Duplicate tool plugin registration: ${plugin.name}`);
    }
    this.plugins.set(plugin.name, plugin);
  }

  get(name: string): ToolPlugin | undefined {
    return this.plugins.get(name);
  }

  getAll(): ToolPlugin[] {
    return Array.from(this.plugins.values());
  }

  getRequiredTrust(plugin: ToolPlugin): TrustLevel {
    return plugin.requiredTrust || TOOL_REQUIRED_TRUST[plugin.name] || "owner";
  }

  listManifest(): Array<{ name: string; description: string; permissionLevel: PermissionLevel; requiredTrust: TrustLevel }> {
    return this.getAll().map((p) => ({
      name: p.name,
      description: p.description,
      permissionLevel: p.permissionLevel,
      requiredTrust: this.getRequiredTrust(p),
    }));
  }

  async execute(name: string, args: Record<string, any>, ctx?: ToolContext): Promise<Record<string, any>> {
    const plugin = this.plugins.get(name);
    if (!plugin) {
      return { status: "error", message: `Unknown tool: ${name}` };
    }

    const requiredTrust = this.getRequiredTrust(plugin);
    const trustLevel: TrustLevel = ctx?.trustLevel || "owner";
    const policy = evaluateToolPolicy({
      toolName: plugin.name,
      requiredTrust,
      permissionLevel: plugin.permissionLevel,
      trustLevel,
      args: args || {},
      confirmationSource: ctx?.confirmationSource,
    });
    if (!policy.allowed) {
      return {
        status: "blocked",
        message: policy.reason || "Tool execution blocked by security policy.",
      };
    }

    const start = performance.now();
    try {
      const result = await plugin.handler(args || {}, ctx);
      const ms = Math.round(performance.now() - start);
      logger.info("tool", `Executed ${plugin.name}`, {
        permission: plugin.permissionLevel,
        trust: trustLevel,
        status: result?.status || "ok",
        durationMs: ms,
      });
      if (plugin.permissionLevel !== "safe") {
        recordSecurityAudit(
          `tool:${plugin.name}`,
          plugin.permissionLevel === "sensitive" ? "warn" : "info",
          trustLevel,
          trustLevel,
          "session",
          `Executed ${plugin.name} (${result?.status || "ok"})`
        );
      }
      return result;
    } catch (err) {
      const ms = Math.round(performance.now() - start);
      const errMsg = err instanceof Error ? err.message : String(err);
      memory.logIssue("tool_error", plugin.name, errMsg, ms);
      logger.error("tool", `Tool ${plugin.name} threw error`, {
        permission: plugin.permissionLevel,
        durationMs: ms,
        error: errMsg,
      });
      return { status: "error", message: `Tool ${plugin.name} blocked or failed: ${errMsg}` };
    }
  }
}

export const toolRegistry = new ToolRegistry();

const DEFAULT_PLUGINS: ToolPlugin[] = [
  getWeatherPlugin,
  morningBriefingPlugin,
  playMusicPlugin,
  openPlatformPlugin,
  callContactPlugin,
  sendSocialMessagePlugin,
  createExcelFilePlugin,
  createDocumentFilePlugin,
  virtualLifeActionPlugin,
  getPcEnvironmentPlugin,
  addTodoPlugin,
  getTodoPlugin,
  completeTodoPlugin,
  manageReminderPlugin,
  dailyPlanPlugin,
  getTaskReportPlugin,
  getJarvisReportPlugin,
  saveContactPlugin,
  getContactPlugin,
  rememberPlugin,
  recallPlugin,
  searchMemoryPlugin,
  learnSkillPlugin,
  sendEmailPlugin,
  sendWhatsappPlugin,
  webSearchPlugin,
  pcAppControlPlugin,
  pcFileActionPlugin,
  pcRunShellPlugin,
  pcSystemControlPlugin,
  pcInputAutomatePlugin,
  analyzeScreenVisionPlugin,
  manageMonitorPlugin,
  workspaceCalendarPlugin,
  workspaceGmailPlugin,
  workspaceDrivePlugin,
  runAgentPlanPlugin,
  setLocationPlugin,
];

for (const plugin of DEFAULT_PLUGINS) {
  toolRegistry.register(plugin);
}

export const TOOLS = toolRegistry.getAll();

export const FUNCS: Record<string, ToolPlugin["handler"]> = Object.fromEntries(
  TOOLS.map((p) => [p.name, (args: Record<string, any>, ctx?: ToolContext) => toolRegistry.execute(p.name, args, ctx)])
);

export const TOOL_DEFINITIONS = TOOLS.map((t) => ({
  type: "function",
  function: {
    name: t.name,
    description: t.description,
    parameters: t.parameters || { type: "object", properties: {} },
  },
}));

export const GEMINI_TOOL_DECLARATIONS: FunctionDeclaration[] = TOOLS.map((t) => {
  const props: Record<string, any> = {};
  const rawProps = t.parameters?.properties || {};
  for (const [k, v] of Object.entries<any>(rawProps)) {
    props[k] = {
      type: mapSchemaType(v.type),
      ...(v.description ? { description: v.description } : {}),
      ...(Array.isArray(v.enum) ? { enum: v.enum } : {}),
    };
  }
  const decl: FunctionDeclaration = {
    name: t.name,
    description: t.description,
  };
  if (Object.keys(props).length > 0) {
    decl.parameters = {
      type: Type.OBJECT,
      properties: props,
      ...(Array.isArray(t.parameters?.required) ? { required: t.parameters.required } : {}),
    };
  }
  return decl;
});
