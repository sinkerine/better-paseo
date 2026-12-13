import { useSyncExternalStore } from "react";
import type { PluginClientContext } from "@getpaseo/plugin/client";

export interface HostRpcBridge {
  readonly call: PluginClientContext["rpc"];
}

interface HostRpcRegistry {
  readonly entries: Map<string, HostRpcBridge>;
  readonly listeners: Set<() => void>;
}

const REGISTRY_KEY = "__betterPaseoTasksHostRpcV1";

function registry(): HostRpcRegistry {
  const holder = globalThis as Record<string, unknown>;
  if (!holder[REGISTRY_KEY]) {
    holder[REGISTRY_KEY] = {
      entries: new Map<string, HostRpcBridge>(),
      listeners: new Set<() => void>(),
    } satisfies HostRpcRegistry;
  }
  return holder[REGISTRY_KEY] as HostRpcRegistry;
}

function notify(): void {
  const { listeners } = registry();
  for (const listener of [...listeners]) listener();
}

export function createHostRpcBridge(client: Pick<PluginClientContext, "rpc">): HostRpcBridge {
  return {
    call: ((definition: Parameters<PluginClientContext["rpc"]>[0], input: Parameters<PluginClientContext["rpc"]>[1]) =>
      client.rpc(definition, input)) as PluginClientContext["rpc"],
  };
}

export function registerHostRpc(hostId: string, bridge: HostRpcBridge): () => void {
  if (!hostId) return () => {};
  const { entries } = registry();
  entries.set(hostId, bridge);
  notify();
  return () => {
    if (entries.get(hostId) === bridge) {
      entries.delete(hostId);
      notify();
    }
  };
}

export function getHostRpc(hostId?: string | null): HostRpcBridge | null {
  if (!hostId) return null;
  return registry().entries.get(hostId) ?? null;
}

export function subscribeHostRpc(listener: () => void): () => void {
  const { listeners } = registry();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useHostRpc(hostId?: string | null): HostRpcBridge | null {
  const getSnapshot = () => getHostRpc(hostId);
  return useSyncExternalStore(subscribeHostRpc, getSnapshot, getSnapshot);
}

export function resetHostRpcForTests(): void {
  const reg = registry();
  reg.entries.clear();
  notify();
}
