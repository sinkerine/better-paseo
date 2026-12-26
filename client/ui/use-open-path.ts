import { useCallback, useRef } from "react";
import * as pluginClient from "@getpaseo/plugin/client";
import { useAgent, useRpc, useWorkspace } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { locatePathRpc, revealPathRpc } from "../../shared/file-rpc";
import { pathWithin } from "../paths/format-path";

interface WorkspaceLayout {
  open(target: { panelId: string; params?: Record<string, string | number | undefined> }): unknown;
}

function useNoLayout(_workspaceId: string): WorkspaceLayout | null {
  return null;
}

// Newer than the SDK this plugin builds against, and absent on older hosts.
// Chosen once at load, so every render calls the same hook.
const hostHook: unknown = "useWorkspaceLayout" in pluginClient ? pluginClient.useWorkspaceLayout : undefined;
const useHostLayout = typeof hostHook === "function" ? (hostHook as typeof useNoLayout) : useNoLayout;

/**
 * Opens a path pressed in an agent's chat: a file in a Paseo tab, a workspace
 * folder in the Files panel. A folder outside the workspace, and any path on a
 * host without the layout API, opens on the daemon's machine (`file.reveal`).
 * The callback stays the same across renders.
 */
export function useOpenPath(agentId: string): (path: string) => void {
  const cwd = useAgent(agentId, (agent) => agent.cwd) ?? "";
  const workspaceId = useAgent(agentId, (agent) => agent.workspaceId) ?? "";
  const directory = useWorkspace(workspaceId, (workspace) => workspace.directory) ?? cwd;
  const layout = useHostLayout(workspaceId);
  const locate = useRpc(locatePathRpc);
  const reveal = useRpc(revealPathRpc);
  const toast = useToast();
  const latest = useRef({ cwd, directory, layout, locate, reveal, toast });
  latest.current = { cwd, directory, layout, locate, reveal, toast };

  return useCallback((path: string) => {
    const { cwd, directory, layout, locate, reveal, toast } = latest.current;
    const revealOnHost = async (target: string) => {
      const { error } = await reveal({ cwd, path: target });
      if (error) throw new Error(error);
    };
    const open = async () => {
      if (!layout) return revealOnHost(path);
      const found = await locate({ cwd, path });
      if (found.path === null) throw new Error(found.error ?? path);
      // Paseo names workspace files relative to the workspace; the same name reuses an open tab.
      const inside = directory ? pathWithin(found.path, directory) : null;
      if (!found.directory) {
        const { lineStart, lineEnd } = found;
        layout.open({ panelId: "paseo/file", params: { path: inside || found.path, lineStart, lineEnd } });
      } else if (inside === null) {
        await revealOnHost(found.path);
      } else {
        layout.open({ panelId: "paseo/files", params: inside ? { reveal: inside } : {} });
      }
    };
    open().catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
  }, []);
}
