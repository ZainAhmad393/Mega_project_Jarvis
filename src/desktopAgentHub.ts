import crypto from "node:crypto";
import { WebSocket } from "ws";
import { logger } from "./core/logger.js";
import { memory } from "./memory.js";
import { getActiveTimezone, getZonedParts } from "./core/time.js";
import { isBlockedFinancialTarget, isPanicLocked, recordSecurityAlert } from "./core/security.js";
import type { PermissionLevel } from "./tools/types.js";

export type DesktopCommandType =
  | "get_system_info"
  | "open_app"
  | "close_app"
  | "list_dir"
  | "search_files"
  | "create_file"
  | "move_file"
  | "write_documents"
  | "run_shell"
  | "set_volume"
  | "set_brightness"
  | "screenshot"
  | "clipboard_get"
  | "clipboard_set"
  | "gui_automate";

export interface ConnectedAgentInfo {
  agentId: string;
  deviceName: string;
  hostname: string;
  platform: string;
  arch: string;
  documentsDir: string;
  capabilities: string[];
  connectedAt: string;
  lastSeenAt: string;
}

export interface DesktopAuditEntry {
  id: number;
  timestamp: string;
  action: DesktopCommandType;
  permissionLevel: PermissionLevel;
  status: "executed" | "pending_confirmation" | "denied" | "cancelled" | "failed";
  deviceName: string;
  argsSummary: string;
  resultSummary: string;
  source: "ai" | "user" | "confirmation";
}

interface PendingRpc {
  resolve: (val: Record<string, any>) => void;
  timer: NodeJS.Timeout;
}

const COMMAND_PERMISSION_MAP: Record<DesktopCommandType, PermissionLevel> = {
  get_system_info: "safe",
  list_dir: "safe",
  search_files: "safe",
  clipboard_get: "safe",
  screenshot: "safe",
  open_app: "write",
  create_file: "write",
  write_documents: "write",
  set_volume: "write",
  set_brightness: "write",
  clipboard_set: "write",
  close_app: "sensitive",
  move_file: "sensitive",
  run_shell: "sensitive",
  gui_automate: "sensitive",
};

const SENSITIVE_ARG_KEYS = new Set(["content_base64", "text", "content"]);

function summarizeArgs(payload: Record<string, any>): string {
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload || {})) {
    if (SENSITIVE_ARG_KEYS.has(k) && typeof v === "string" && v.length > 60) {
      clean[k] = `${v.slice(0, 48)}... (${v.length} chars)`;
    } else {
      clean[k] = v;
    }
  }
  const s = JSON.stringify(clean);
  return s.length > 220 ? `${s.slice(0, 217)}...` : s;
}

class DesktopAgentHub {
  private agentWs: WebSocket | null = null;
  private agentInfo: ConnectedAgentInfo | null = null;
  private pendingRpcs = new Map<string, PendingRpc>();
  private auditLog: DesktopAuditEntry[] = [];
  private nextAuditId = 1;
  private runtimeFallbackToken = crypto.randomBytes(24).toString("hex");
  private statusListeners = new Set<() => void>();

  getExpectedAgentToken(): string {
    const envToken = (process.env.JARVIS_AGENT_TOKEN || "").trim();
    return envToken || this.runtimeFallbackToken;
  }

  isUsingEnvToken(): boolean {
    return Boolean((process.env.JARVIS_AGENT_TOKEN || "").trim());
  }

  verifyAgentToken(token?: string | null): boolean {
    const provided = String(token || "").trim();
    const expected = this.getExpectedAgentToken();
    if (!provided || !expected) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  onStatusChange(fn: () => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  private emitStatusChange(): void {
    for (const fn of this.statusListeners) {
      try {
        fn();
      } catch {
        // ignore listener failure
      }
    }
  }

  isConnected(): boolean {
    return Boolean(this.agentWs && this.agentWs.readyState === WebSocket.OPEN && this.agentInfo);
  }

  getAgentInfo(): ConnectedAgentInfo | null {
    return this.agentInfo ? { ...this.agentInfo } : null;
  }

  getAuditLog(limit: number = 40): DesktopAuditEntry[] {
    return this.auditLog.slice(0, Math.max(1, limit)).map((e) => ({ ...e }));
  }

  recordAudit(entry: Omit<DesktopAuditEntry, "id" | "timestamp">): DesktopAuditEntry {
    const z = getZonedParts(getActiveTimezone());
    const item: DesktopAuditEntry = {
      id: this.nextAuditId++,
      timestamp: `${z.shortDate} ${z.localTime} ${z.tzAbbrev}`,
      ...entry,
    };
    this.auditLog.unshift(item);
    if (this.auditLog.length > 200) {
      this.auditLog.length = 200;
    }
    logger.info("desktop_audit", `${entry.action} -> ${entry.status}`, {
      permission: entry.permissionLevel,
      device: entry.deviceName,
      source: entry.source,
    });
    return item;
  }

  getPermissionLevel(action: DesktopCommandType): PermissionLevel {
    return COMMAND_PERMISSION_MAP[action] || "sensitive";
  }

  attachAgent(ws: WebSocket, initialInfo: Partial<ConnectedAgentInfo> = {}): void {
    if (this.agentWs && this.agentWs !== ws && this.agentWs.readyState <= WebSocket.OPEN) {
      try {
        this.agentWs.close(4000, "Superseded by newer agent session");
      } catch {
        // ignore
      }
    }

    const z = getZonedParts(getActiveTimezone());
    const nowStr = `${z.shortDate} ${z.localTime} ${z.tzAbbrev}`;
    this.agentWs = ws;
    this.agentInfo = {
      agentId: String(initialInfo.agentId || crypto.randomUUID().slice(0, 8)),
      deviceName: String(initialInfo.deviceName || initialInfo.hostname || "Desktop PC"),
      hostname: String(initialInfo.hostname || "unknown"),
      platform: String(initialInfo.platform || "unknown"),
      arch: String(initialInfo.arch || "x64"),
      documentsDir: String(initialInfo.documentsDir || ""),
      capabilities: Array.isArray(initialInfo.capabilities) ? initialInfo.capabilities.map(String) : [],
      connectedAt: nowStr,
      lastSeenAt: nowStr,
    };

    logger.info("desktop_agent", "Local Desktop Agent connected", {
      device: this.agentInfo.deviceName,
      platform: this.agentInfo.platform,
    });
    memory.logEpisode(`Local PC connected: ${this.agentInfo.deviceName} (${this.agentInfo.platform})`, 2);
    this.emitStatusChange();
  }

  handleAgentMessage(ws: WebSocket, rawText: string): void {
    if (this.agentWs !== ws) return;
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }

    const z = getZonedParts(getActiveTimezone());
    if (this.agentInfo) {
      this.agentInfo.lastSeenAt = `${z.shortDate} ${z.localTime} ${z.tzAbbrev}`;
    }

    if (msg.type === "register") {
      this.attachAgent(ws, msg);
      return;
    }

    if (msg.type === "heartbeat") {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "heartbeat_ack", ts: Date.now() }));
      }
      return;
    }

    if (msg.type === "command_result" && msg.id) {
      const pending = this.pendingRpcs.get(String(msg.id));
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(String(msg.id));
        pending.resolve(msg.result || { status: "error", message: "Empty response from desktop agent" });
      }
    }
  }

  detachAgent(ws: WebSocket): void {
    if (this.agentWs !== ws) return;
    const prevName = this.agentInfo?.deviceName || "Desktop PC";
    this.agentWs = null;
    this.agentInfo = null;
    for (const [id, pending] of this.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({ status: "error", message: "Desktop Agent disconnected before completing command." });
      this.pendingRpcs.delete(id);
    }
    logger.info("desktop_agent", "Local Desktop Agent disconnected", { device: prevName });
    this.emitStatusChange();
  }

  disconnectAgent(reason = "Disconnected remotely by owner"): boolean {
    const ws = this.agentWs;
    if (!ws) return false;
    try {
      ws.close(4401, reason);
    } catch {
      // ignore
    }
    this.detachAgent(ws);
    return true;
  }

  async executeAction(
    action: DesktopCommandType,
    payload: Record<string, any>,
    options: { confirmed?: boolean; source?: "ai" | "user" | "confirmation"; timeoutMs?: number } = {}
  ): Promise<Record<string, any>> {
    const permission = this.getPermissionLevel(action);
    const source = options.source || "ai";
    const deviceName = this.agentInfo?.deviceName || "offline-pc";

    if (isPanicLocked()) {
      return {
        status: "blocked",
        message: "Panic lock is active; desktop control commands are suspended.",
      };
    }

    const serializedPayload = JSON.stringify(payload || {});
    const finCheck = isBlockedFinancialTarget(serializedPayload);
    if (finCheck.blocked) {
      this.recordAudit({
        action,
        permissionLevel: permission,
        status: "denied",
        deviceName,
        argsSummary: summarizeArgs(payload),
        resultSummary: `Blocked financial target: ${finCheck.matched}`,
        source,
      });
      recordSecurityAlert(
        "desktop_financial_block",
        "warn",
        `Desktop command '${action}' blocked`,
        finCheck.reason || serializedPayload
      );
      return {
        status: "denied",
        message: finCheck.reason || "Financial and banking applications are permanently blocked.",
      };
    }

    if (!this.isConnected() || !this.agentWs) {
      this.recordAudit({
        action,
        permissionLevel: permission,
        status: "failed",
        deviceName,
        argsSummary: summarizeArgs(payload),
        resultSummary: "Desktop Agent offline",
        source,
      });
      return {
        status: "agent_offline",
        message:
          "Your PC Desktop Agent is not connected right now, Sir. Start desktop-agent/jarvis-agent.mjs on your PC (open the PC Agent panel in the HUD for the one-line connect command).",
      };
    }

    if (permission === "sensitive" && !options.confirmed) {
      const desc = `PC Action '${action}': ${summarizeArgs(payload)}`;
      const actionId = memory.createPendingAction("desktop_command", { action, payload }, desc);
      this.recordAudit({
        action,
        permissionLevel: permission,
        status: "pending_confirmation",
        deviceName,
        argsSummary: summarizeArgs(payload),
        resultSummary: `Awaiting confirmation (#${actionId})`,
        source,
      });
      return {
        status: "pending_confirmation",
        action_id: actionId,
        permission_level: permission,
        message: `Confirmation required before executing on your PC (${action}: ${summarizeArgs(payload)}). Should I proceed, Sir? Say yes or cancel.`,
      };
    }

    const reqId = `pc-${crypto.randomUUID().slice(0, 10)}`;
    const timeoutMs = options.timeoutMs || 18_000;

    const result = await new Promise<Record<string, any>>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(reqId);
        resolve({ status: "timeout", message: `Desktop command '${action}' timed out after ${timeoutMs / 1000}s.` });
      }, timeoutMs);

      this.pendingRpcs.set(reqId, { resolve, timer });
      try {
        this.agentWs!.send(
          JSON.stringify({
            type: "command",
            id: reqId,
            action,
            payload,
          })
        );
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(reqId);
        resolve({ status: "error", message: `Could not reach desktop agent: ${String(err)}` });
      }
    });

    const auditStatus =
      result?.status === "denied"
        ? "denied"
        : result?.status === "error" || result?.status === "timeout"
          ? "failed"
          : "executed";

    this.recordAudit({
      action,
      permissionLevel: permission,
      status: auditStatus,
      deviceName,
      argsSummary: summarizeArgs(payload),
      resultSummary: String(result?.message || result?.status || "ok").slice(0, 200),
      source,
    });

    if (auditStatus === "executed") {
      memory.logEpisode(`PC (${deviceName}): ${action} — ${String(result?.message || "done").slice(0, 100)}`, 1);
    }

    return {
      ...result,
      permission_level: permission,
      device_name: deviceName,
    };
  }
}

export const desktopAgentHub = new DesktopAgentHub();
