import type { AppConfig } from "./config.js";
import type { CodexBridgeStore } from "./db.js";

export const SESSION_MCP_FLAG = "session_mcp_enabled";
export const LOCAL_APPROVAL_FLAG = "local_approval_required";

export function effectiveSessionMcpEnabled(config: AppConfig, store: CodexBridgeStore): boolean {
  // These tools act on the machine the server runs on, which a relay shares between users.
  if (config.bridgeMode === "relay") return false;
  const override = store.getSecurityFlag(SESSION_MCP_FLAG);
  if (override === "1") return true;
  if (override === "0") return false;
  return config.sessionMcpEnabled;
}

export function effectiveRequireLocalApproval(config: AppConfig, store: CodexBridgeStore): boolean {
  const override = store.getSecurityFlag(LOCAL_APPROVAL_FLAG);
  if (override === "1") return true;
  if (override === "0") return false;
  return config.requireLocalApproval;
}
