import type { TrustLevel } from "../core/security.js";

export type PermissionLevel = "safe" | "write" | "sensitive";

export interface ToolContext {
  isMobile?: boolean;
  requestId?: string;
  workspaceToken?: string | null;
  trustLevel?: TrustLevel;
  sessionId?: string;
  confirmationSource?: "user" | "tool" | "model";
  onPlanUpdate?: (plan: Record<string, any>) => void;
}

export interface ToolPlugin {
  name: string;
  description: string;
  permissionLevel: PermissionLevel;
  requiredTrust?: TrustLevel;
  parameters: Record<string, any>;
  handler: (args: Record<string, any>, ctx?: ToolContext) => Promise<Record<string, any>> | Record<string, any>;
}
