import type { PluginHostSummary } from "@getpaseo/plugin/client";

const HOST_ID_SEP = "\u001f";

export function encodeHostEntityId(hostId: string, rawId: string): string {
  return `${hostId}${HOST_ID_SEP}${rawId}`;
}

export function decodeHostEntityId(scopedId: string): { hostId: string; rawId: string } | null {
  const index = scopedId.indexOf(HOST_ID_SEP);
  if (index <= 0) return null;
  return {
    hostId: scopedId.slice(0, index),
    rawId: scopedId.slice(index + 1),
  };
}

export function rawAgentId(card: { id: string; agentId?: string }): string {
  return card.agentId ?? decodeHostEntityId(card.id)?.rawId ?? card.id;
}

type LocationLike = {
  workspaceId: string | null;
  rawWorkspaceId?: string | null;
  projectId: string | null;
  rawProjectId?: string | null;
};

function unwrapLocation(input: LocationLike | { location: LocationLike }): LocationLike {
  return "location" in input ? input.location : input;
}

export function rawWorkspaceId(input: LocationLike | { location: LocationLike }): string | null {
  const location = unwrapLocation(input);
  if (location.rawWorkspaceId !== undefined) return location.rawWorkspaceId;
  if (location.workspaceId === null) return null;
  return decodeHostEntityId(location.workspaceId)?.rawId ?? location.workspaceId;
}

export function rawProjectId(input: LocationLike | { location: LocationLike }): string | null {
  const location = unwrapLocation(input);
  if (location.rawProjectId !== undefined) return location.rawProjectId;
  if (location.projectId === null) return null;
  return decodeHostEntityId(location.projectId)?.rawId ?? location.projectId;
}

export function cardHostId(card: { id: string; hostId?: string }, fallback: string): string;
export function cardHostId(card: { id: string; hostId?: string }, fallback?: string): string | undefined;
export function cardHostId(card: { id: string; hostId?: string }, fallback?: string): string | undefined {
  return card.hostId ?? decodeHostEntityId(card.id)?.hostId ?? fallback;
}

/**
 * Deduplicate `useHosts()` by `serverId` while preserving order and ensuring
 * `primaryHost` (`props.host`) is included exactly once.
 */
export function normalizeHosts(
  primaryHost: { id: string; label: string },
  configuredHosts?: readonly PluginHostSummary[] | null,
): PluginHostSummary[] {
  const seen = new Set<string>();
  const result: PluginHostSummary[] = [];
  if (configuredHosts) {
    for (const host of configuredHosts) {
      if (!host?.serverId || seen.has(host.serverId)) continue;
      seen.add(host.serverId);
      result.push(host);
    }
  }
  if (primaryHost.id && !seen.has(primaryHost.id)) {
    result.push({
      serverId: primaryHost.id,
      label: primaryHost.label,
      status: "online",
    });
  }
  return result;
}

export function sameHostScope(left: "all" | readonly string[], right: "all" | readonly string[]): boolean {
  if (left === right) return true;
  if (left === "all" || right === "all") return false;
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * Resolve a persisted `hostScope` against the live configured hosts list.
 * - Offline hosts remain in `hosts`, so selecting an offline host preserves it.
 * - Hosts removed from `useHosts()` are pruned; if none remain, falls back to `"all"`.
 */
export function resolveHostScope(
  hostScope: "all" | readonly string[],
  hosts: readonly PluginHostSummary[],
): { scope: "all" | string[]; selectedIds: string[] } {
  const allIds = hosts.map((h) => h.serverId);
  if (hostScope === "all" || hosts.length === 0) {
    return { scope: "all", selectedIds: allIds };
  }
  const available = new Set(allIds);
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const id of hostScope) {
    if (available.has(id) && !seen.has(id)) {
      seen.add(id);
      valid.push(id);
    }
  }
  if (valid.length === 0 || valid.length === allIds.length) {
    return { scope: "all", selectedIds: allIds };
  }
  return { scope: valid, selectedIds: valid };
}
