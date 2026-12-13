import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import type { PaseoApi } from "@getpaseo/client";
import * as pluginClient from "@getpaseo/plugin/client";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import { decodeHostEntityId, encodeHostEntityId, rawAgentId } from "../host-id";
import { LANE_ORDER, type BoardCounts, type LaneId, type LaneModel, type TaskCard, type TaskLabel } from "../model";
import {
  getStore,
  laneCompare,
  useTaskCounts,
  useTasks,
  type CountScope,
  type SidebarCounts,
  type TasksHandle,
  type TasksOptions,
  type TasksRefreshResult,
  type WorkspaceOption,
} from "./index";

const EMPTY_CONFIGURED_HOSTS: readonly PluginHostSummary[] = [];

export function useConfiguredHosts(): readonly PluginHostSummary[] {
  try {
    const fn = (pluginClient as { useHosts?: () => readonly PluginHostSummary[] }).useHosts;
    return typeof fn === "function" ? fn() : EMPTY_CONFIGURED_HOSTS;
  } catch {
    return EMPTY_CONFIGURED_HOSTS;
  }
}

export function borrowPaseoClient(serverId: string): PaseoApi {
  let getter: ((id: string) => PaseoApi) | undefined;
  try {
    getter = (pluginClient as { getPaseoClient?: (id: string) => PaseoApi }).getPaseoClient;
  } catch {
    getter = undefined;
  }
  if (typeof getter !== "function") {
    throw new Error("Multi-host client lookup is unavailable");
  }
  return getter(serverId);
}

export interface HostBoardStatus {
  serverId: string;
  label: string;
  connectionStatus: PluginHostSummary["status"];
  ready: boolean;
  loading: boolean;
  error: string | null;
  historyError: string | null;
  taskCount: number;
}

export interface MultiHostTasksHandle extends TasksHandle {
  hostStates: readonly HostBoardStatus[];
  apiFor(hostId?: string): PaseoApi | null;
}

export interface MultiHostCountsHandle extends SidebarCounts {
  hostStates: readonly HostBoardStatus[];
}

export interface UseMultiHostTasksInput {
  hosts: readonly PluginHostSummary[];
  selectedHostIds: "all" | readonly string[];
  primaryHostId: string;
  primaryPaseo: PaseoApi;
  getClient: (serverId: string) => PaseoApi;
  options: TasksOptions;
  beforeRelease?: (paseo: PaseoApi) => void;
  visible?: boolean;
  probeExcluded?: boolean;
}

export interface UseMultiHostCountsInput {
  hosts: readonly PluginHostSummary[];
  selectedHostIds: "all" | readonly string[];
  primaryHostId: string;
  primaryPaseo: PaseoApi;
  getClient: (serverId: string) => PaseoApi;
  review: boolean;
  scope?: CountScope;
  active?: boolean;
}

interface ResolvedHostClient {
  host: PluginHostSummary;
  api: PaseoApi | null;
  store: ReturnType<typeof getStore> | null;
  clientError: string | null;
}

function lexicalCompare(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareHostCards(lane: LaneId, left: TaskCard, right: TaskCard): number {
  const base = laneCompare(lane)(left, right);
  if (base !== 0) return base;
  const byHost = lexicalCompare(left.hostId ?? "", right.hostId ?? "");
  if (byHost !== 0) return byHost;
  return lexicalCompare(rawAgentId(left), rawAgentId(right));
}

export function scopeCardForHost(card: TaskCard, host: Pick<PluginHostSummary, "serverId" | "label">): TaskCard {
  const hostId = host.serverId;
  const hostLabel = host.label;
  return {
    ...card,
    id: encodeHostEntityId(hostId, card.id),
    agentId: card.agentId ?? card.id,
    hostId,
    hostLabel,
    location: {
      ...card.location,
      projectId: card.location.projectId ? encodeHostEntityId(hostId, card.location.projectId) : null,
      rawProjectId: card.location.rawProjectId !== undefined ? card.location.rawProjectId : card.location.projectId,
      workspaceId: card.location.workspaceId ? encodeHostEntityId(hostId, card.location.workspaceId) : null,
      rawWorkspaceId: card.location.rawWorkspaceId !== undefined ? card.location.rawWorkspaceId : card.location.workspaceId,
      hostId,
      hostLabel,
    },
    parent: card.parent
      ? {
          ...card.parent,
          id: encodeHostEntityId(hostId, card.parent.id),
        }
      : null,
    children: card.children.map((child) => ({
      ...child,
      id: encodeHostEntityId(hostId, child.id),
    })),
  };
}

function scopeWorkspaceForHost(workspace: WorkspaceOption, host: Pick<PluginHostSummary, "serverId" | "label">): WorkspaceOption {
  const hostId = host.serverId;
  return {
    ...workspace,
    id: encodeHostEntityId(hostId, workspace.id),
    rawId: workspace.rawId ?? workspace.id,
    projectId: encodeHostEntityId(hostId, workspace.projectId),
    rawProjectId: workspace.rawProjectId ?? workspace.projectId,
    hostId,
    hostLabel: host.label,
  };
}

function resolveHostsInScope(hosts: readonly PluginHostSummary[], selectedHostIds: "all" | readonly string[]): PluginHostSummary[] {
  if (selectedHostIds === "all") return [...hosts];
  const selected = new Set(selectedHostIds);
  return hosts.filter((host) => selected.has(host.serverId));
}

function resolveHostClients(
  hosts: readonly PluginHostSummary[],
  primaryHostId: string,
  primaryPaseo: PaseoApi,
  getClient: (serverId: string) => PaseoApi,
  multiHost: boolean,
): ResolvedHostClient[] {
  return hosts.map((host) => {
    if (host.status !== "online") {
      return { host, api: null, store: null, clientError: null };
    }
    try {
      const api = host.serverId === primaryHostId ? primaryPaseo : getClient(host.serverId);
      const store = getStore(api, multiHost ? host.serverId : undefined);
      return { host, api, store, clientError: null };
    } catch (error) {
      return {
        host,
        api: null,
        store: null,
        clientError: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;
function objectId(obj: object | null): number {
  if (!obj) return 0;
  let id = objectIds.get(obj);
  if (!id) {
    id = nextObjectId++;
    objectIds.set(obj, id);
  }
  return id;
}

function readAppActive(): boolean {
  if (Platform.OS === "web") {
    return typeof document === "undefined" ? true : document.visibilityState !== "hidden";
  }
  return AppState?.currentState === undefined || AppState.currentState === "active";
}

function useAppActive(override?: boolean): boolean {
  const [active, setActive] = useState(readAppActive);
  useEffect(() => {
    if (override !== undefined) return;
    if (Platform.OS === "web") {
      if (typeof document === "undefined") return;
      const update = () => setActive(document.visibilityState !== "hidden");
      document.addEventListener("visibilitychange", update);
      return () => document.removeEventListener("visibilitychange", update);
    }
    if (!AppState?.addEventListener) return;
    const subscription = AppState.addEventListener("change", (state) => setActive(state === "active"));
    return () => subscription.remove();
  }, [override]);
  return override ?? active;
}

function useClientProbe(
  entries: readonly ResolvedHostClient[],
  primaryHostId: string,
  getClientRef: { current: (serverId: string) => PaseoApi },
  enabled: boolean,
  onInvalidate: () => void,
): void {
  const signature = entries
    .map((e) => `${e.host.serverId}\u001f${e.host.status}\u001f${objectId(e.api)}\u001f${e.clientError ?? ""}`)
    .join("\u001e");
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const onInvalidateRef = useRef(onInvalidate);
  onInvalidateRef.current = onInvalidate;
  const wasEnabledRef = useRef(enabled);

  useEffect(() => {
    const wasEnabled = wasEnabledRef.current;
    wasEnabledRef.current = enabled;
    if (!enabled) return;
    const hasOnlineRemote = entriesRef.current.some((e) => e.host.status === "online" && e.host.serverId !== primaryHostId);
    if (!hasOnlineRemote) return;
    let cancelled = false;
    let delay = 40;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const checkOnce = () => {
      for (const entry of entriesRef.current) {
        if (entry.host.status !== "online" || entry.host.serverId === primaryHostId) continue;
        try {
          const nextApi = getClientRef.current(entry.host.serverId);
          if (entry.clientError !== null || nextApi !== entry.api) {
            return true;
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (entry.clientError === null || entry.clientError !== msg) {
            return true;
          }
        }
      }
      return false;
    };

    const tick = () => {
      if (cancelled) return;
      if (checkOnce()) {
        onInvalidateRef.current();
      }
      delay = Math.min(delay * 2, 2000);
      timer = setTimeout(tick, delay);
    };

    if (!wasEnabled && checkOnce()) {
      onInvalidateRef.current();
    }
    timer = setTimeout(tick, delay);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [enabled, primaryHostId, signature]);
}

function reuseStableResolved(
  prev: { multiHost: boolean; entries: ResolvedHostClient[] },
  next: ResolvedHostClient[],
  multiHost: boolean,
): ResolvedHostClient[] {
  if (prev.multiHost === multiHost && prev.entries.length === next.length) {
    let allSame = true;
    for (let i = 0; i < next.length; i += 1) {
      const a = prev.entries[i]!;
      const b = next[i]!;
      if (
        a.host.serverId !== b.host.serverId ||
        a.host.label !== b.host.label ||
        a.host.status !== b.host.status ||
        a.api !== b.api ||
        a.store !== b.store ||
        a.clientError !== b.clientError
      ) {
        allSame = false;
        break;
      }
    }
    if (allSame) return prev.entries;
  }
  prev.multiHost = multiHost;
  prev.entries = next;
  return next;
}

function emptyLanes(): Record<LaneId, LaneModel> {
  return {
    needs_input: { id: "needs_input", cards: [], hasMore: false, loading: false },
    running: { id: "running", cards: [], hasMore: false, loading: false },
    review: { id: "review", cards: [], hasMore: false, loading: false },
    done: { id: "done", cards: [], hasMore: false, loading: false },
    archived: { id: "archived", cards: [], hasMore: false, loading: false },
  };
}

function snapshotTaskCount(snapshot: TasksHandle): number {
  return snapshot.counts.needsInput + snapshot.counts.running + snapshot.counts.review;
}

export function mergeHostSnapshots(
  entries: readonly {
    host: PluginHostSummary;
    inScope?: boolean;
    snapshot: TasksHandle | null;
    outOfScopeCounts?: SidebarCounts | null;
    clientError: string | null;
  }[],
  allConfiguredHosts: readonly PluginHostSummary[],
  options: {
    multiHost: boolean;
    onRefresh: () => Promise<TasksRefreshResult>;
    onLoadMoreDone: () => void;
    onResolveParent: (agentId: string) => void;
    onRefreshParent: (agentId: string) => Promise<boolean | null>;
    onRefreshReads: () => void;
    onRefreshUnreads: () => void;
    onRequestProjectIcon: (projectId: string) => void;
    onClearHistoryError: () => void;
    apiFor: (hostId?: string) => PaseoApi | null;
  },
): MultiHostTasksHandle {
  const entryById = new Map(entries.map((entry) => [entry.host.serverId, entry] as const));
  const hostStates: HostBoardStatus[] = allConfiguredHosts.map((host) => {
    const entry = entryById.get(host.serverId);
    const snap = entry?.snapshot ?? null;
    const outCounts = entry?.outOfScopeCounts ?? null;
    const error = entry?.clientError ?? snap?.error ?? null;
    const ready = host.status === "online" ? Boolean(snap ? snap.ready : outCounts?.ready) : false;
    const loading =
      host.status === "online" &&
      !error &&
      (snap ? Boolean(!snap.ready || snap.lanes.done.loading || snap.lanes.archived.loading) : Boolean(!outCounts || !outCounts.ready));
    const taskCount = snap && snap.ready
      ? snapshotTaskCount(snap)
      : outCounts && outCounts.ready
        ? outCounts.needsInput + outCounts.running + outCounts.review
        : 0;
    return {
      serverId: host.serverId,
      label: host.label,
      connectionStatus: host.status,
      ready,
      loading,
      error,
      historyError: snap?.historyError ?? null,
      taskCount,
    };
  });

  const isInScope = (entry: (typeof entries)[number]) => entry.inScope ?? entry.outOfScopeCounts === undefined;
  const inScopeEntries = entries.filter(isInScope);
  if (!options.multiHost && inScopeEntries.length === 1 && inScopeEntries[0]?.snapshot) {
    const single = inScopeEntries[0].snapshot;
    return {
      ...single,
      hostStates,
      apiFor: options.apiFor,
    };
  }

  const lanes = emptyLanes();
  const byId = new Map<string, TaskCard>();
  const workspaces: WorkspaceOption[] = [];
  const providerMap = new Map<string, { id: string; label: string }>();
  const labelMap = new Map<string, TaskLabel>();
  const counts: BoardCounts = { needsInput: 0, running: 0, review: 0, done: 0, archived: 0 };

  let onlineCount = 0;
  let readyOnlineCount = 0;
  let clientErrorCount = 0;
  let firstError: string | null = null;
  let historyBlocked = false;
  let historyError: string | null = null;

  entries.forEach((entry) => {
    if (entry.host.status !== "online") return;
    if (!isInScope(entry)) return;
    onlineCount += 1;
    if (entry.clientError) {
      clientErrorCount += 1;
      if (!firstError) firstError = entry.clientError;
      return;
    }
    const snap = entry.snapshot;
    if (!snap) return;
    if (snap.ready) readyOnlineCount += 1;
    if (snap.error && !firstError) firstError = snap.error;
    if (snap.historyBlocked) historyBlocked = true;
    if (snap.historyError && !historyError) historyError = snap.historyError;

    counts.needsInput += snap.counts.needsInput;
    counts.running += snap.counts.running;
    counts.review += snap.counts.review;
    counts.done += snap.counts.done;
    counts.archived += snap.counts.archived;

    snap.workspaces.forEach((ws) => {
      workspaces.push(options.multiHost ? scopeWorkspaceForHost(ws, entry.host) : ws);
    });
    snap.providers.forEach((provider) => {
      if (!providerMap.has(provider.id)) providerMap.set(provider.id, provider);
    });
    snap.labels.forEach((label) => {
      const existing = labelMap.get(label.name);
      if (!existing || (!existing.color && label.color)) labelMap.set(label.name, label);
    });

    LANE_ORDER.forEach((laneId) => {
      const sourceLane = snap.lanes[laneId];
      const targetLane = lanes[laneId];
      if (sourceLane.hasMore) targetLane.hasMore = true;
      if (sourceLane.loading) targetLane.loading = true;
      sourceLane.cards.forEach((card) => {
        const scoped = options.multiHost ? scopeCardForHost(card, entry.host) : card;
        targetLane.cards.push(scoped);
        byId.set(scoped.id, scoped);
      });
    });
  });

  LANE_ORDER.forEach((laneId) => {
    lanes[laneId].cards.sort((left, right) => compareHostCards(laneId, left, right));
  });

  const ready = onlineCount === 0 ? true : readyOnlineCount > 0 || clientErrorCount === onlineCount;
  const error = readyOnlineCount > 0 ? null : firstError;

  return {
    lanes,
    counts,
    byId,
    workspaces,
    providers: [...providerMap.values()],
    labels: [...labelMap.values()],
    ready,
    error,
    historyBlocked,
    historyError,
    clearHistoryError: options.onClearHistoryError,
    refresh: options.onRefresh,
    loadMoreDone: options.onLoadMoreDone,
    resolveParent: options.onResolveParent,
    refreshParent: options.onRefreshParent,
    refreshReads: options.onRefreshReads,
    refreshUnreads: options.onRefreshUnreads,
    requestProjectIcon: options.onRequestProjectIcon,
    hostStates,
    apiFor: options.apiFor,
  };
}

function hasLivePaseoApi(api: PaseoApi | null | undefined): boolean {
  return typeof (api as { agents?: { subscribe?: unknown } } | null | undefined)?.agents?.subscribe === "function";
}

type MultiHostStore = ReturnType<typeof getStore>;

interface ActiveHostSub {
  hostId: string;
  api: PaseoApi;
  store: MultiHostStore;
  mode: "in_scope" | "out_of_scope";
  includeDone: boolean;
  release: () => void;
}

interface DesiredHostSub {
  hostId: string;
  api: PaseoApi;
  store: MultiHostStore;
  mode: "in_scope" | "out_of_scope";
  includeDone: boolean;
}

const REFRESH_LOAD_TIMEOUT_MS = 15_000;

export function useMultiHostTasks(input: UseMultiHostTasksInput): MultiHostTasksHandle {
  const { hosts, selectedHostIds, primaryHostId, primaryPaseo, getClient, options, beforeRelease, visible = true, probeExcluded = true } = input;
  const liveApi = hasLivePaseoApi(primaryPaseo);
  const single = liveApi ? null : useTasks(primaryPaseo, options, beforeRelease);
  const singleApiFor = useCallback(() => primaryPaseo, [primaryPaseo]);
  const singleHostStates = useMemo<HostBoardStatus[]>(
    () =>
      single
        ? hosts.map((host) => ({
            serverId: host.serverId,
            label: host.label,
            connectionStatus: host.status,
            ready: single.ready,
            loading: !single.ready,
            error: single.error,
            historyError: single.historyError ?? null,
            taskCount: single.ready ? snapshotTaskCount(single) : 0,
          }))
        : [],
    [single, hosts],
  );
  const singleHandle = useMemo<MultiHostTasksHandle | null>(() => {
    if (!single) return null;
    const target = single as MultiHostTasksHandle;
    if (!target.hostStates) target.hostStates = singleHostStates;
    if (!target.apiFor) target.apiFor = singleApiFor;
    return target;
  }, [single, singleHostStates, singleApiFor]);
  const [, setRefreshEpoch] = useState(0);
  const getClientRef = useRef(getClient);
  getClientRef.current = getClient;
  const beforeReleaseRef = useRef(beforeRelease);
  beforeReleaseRef.current = beforeRelease;
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const selectedRef = useRef(selectedHostIds);
  selectedRef.current = selectedHostIds;

  const hostsKey = hosts.map((host) => `${host.serverId}\u001f${host.label}\u001f${host.status}`).join("\u001e");
  const selectedKey = selectedHostIds === "all" ? "all" : selectedHostIds.join("\u001e");
  const stableHosts = useMemo(() => hostsRef.current, [hostsKey]);
  const multiHost = stableHosts.length > 1;
  const multiHostRef = useRef(multiHost);
  multiHostRef.current = multiHost;
  const archived = options.includeDone && options.includeArchived === true;
  const scopedHosts = useMemo(() => (liveApi ? resolveHostsInScope(stableHosts, selectedRef.current) : []), [liveApi, stableHosts, selectedKey]);
  const scopedHostsRef = useRef(scopedHosts);
  scopedHostsRef.current = scopedHosts;
  const inScopeSet = useMemo(() => new Set(scopedHosts.map((host) => host.serverId)), [scopedHosts]);

  const prevResolvedRef = useRef<{ multiHost: boolean; entries: ResolvedHostClient[] }>({ multiHost: false, entries: [] });
  const allResolved = liveApi
    ? reuseStableResolved(
        prevResolvedRef.current,
        resolveHostClients(stableHosts, primaryHostId, primaryPaseo, (id) => getClientRef.current(id), multiHost),
        multiHost,
      )
    : [];
  const resolved = useMemo(
    () => allResolved.filter((entry) => inScopeSet.has(entry.host.serverId)),
    [allResolved, inScopeSet],
  );
  const bumpRefresh = useCallback(() => setRefreshEpoch((value) => value + 1), []);
  useClientProbe(probeExcluded ? allResolved : resolved, primaryHostId, getClientRef, liveApi && visible, bumpRefresh);
  const resolvedRef = useRef(resolved);
  resolvedRef.current = resolved;

  useLayoutEffect(() => {
    resolved.forEach((entry) => {
      entry.store?.setArchivedLane(archived);
    });
  }, [resolved, archived]);

  const subManagerRef = useRef<{
    listener: (() => void) | null;
    boardVersion: number;
    countsVersion: number;
    active: Map<string, ActiveHostSub>;
    desired: DesiredHostSub[];
    reconcile: () => void;
  } | null>(null);
  if (!subManagerRef.current) {
    const state = {
      listener: null as (() => void) | null,
      boardVersion: 0,
      countsVersion: 0,
      active: new Map<string, ActiveHostSub>(),
      desired: [] as DesiredHostSub[],
      reconcile: () => {
        if (!state.listener) return;
        const desiredById = new Map(state.desired.map((item) => [item.hostId, item] as const));
        for (const [hostId, existing] of state.active) {
          const next = desiredById.get(hostId);
          const same =
            next &&
            existing.api === next.api &&
            existing.store === next.store &&
            existing.mode === next.mode &&
            (existing.mode === "out_of_scope" || existing.includeDone === next.includeDone);
          if (!same) {
            if (existing.mode === "in_scope") {
              beforeReleaseRef.current?.(existing.api);
            }
            existing.release();
            state.active.delete(hostId);
          }
        }
        for (const next of state.desired) {
          if (state.active.has(next.hostId)) continue;
          const onChange = () => {
            if (next.mode === "in_scope") state.boardVersion += 1;
            else state.countsVersion += 1;
            state.listener?.();
          };
          const release =
            next.mode === "in_scope"
              ? next.store.subscribe(onChange, { board: true, done: next.includeDone })
              : next.store.subscribe(onChange, { board: false, done: false, attention: true });
          state.active.set(next.hostId, { ...next, release });
        }
      },
    };
    subManagerRef.current = state;
  }

  subManagerRef.current.desired = liveApi
    ? allResolved.flatMap((entry) => {
        if (!entry.store || !entry.api) return [];
        return [{
          hostId: entry.host.serverId,
          api: entry.api,
          store: entry.store,
          mode: inScopeSet.has(entry.host.serverId) ? ("in_scope" as const) : ("out_of_scope" as const),
          includeDone: options.includeDone,
        }];
      })
    : [];

  useLayoutEffect(() => {
    subManagerRef.current?.reconcile();
  });

  const subscribe = useCallback((listener: () => void) => {
    const manager = subManagerRef.current!;
    manager.listener = listener;
    manager.reconcile();
    return () => {
      manager.listener = null;
      for (const existing of manager.active.values()) {
        if (existing.mode === "in_scope") {
          beforeReleaseRef.current?.(existing.api);
        }
        existing.release();
      }
      manager.active.clear();
    };
  }, []);

  const versions = useSyncExternalStore(
    subscribe,
    () => `${subManagerRef.current!.boardVersion}:${subManagerRef.current!.countsVersion}`,
    () => `${subManagerRef.current!.boardVersion}:${subManagerRef.current!.countsVersion}`,
  );
  const [boardVersion, countsVersion] = versions.split(":");

  const apiFor = useCallback(
    (hostId?: string): PaseoApi | null => {
      const targetId = hostId ?? primaryHostId;
      const match = resolvedRef.current.find((entry) => entry.host.serverId === targetId);
      if (match) return match.api;
      if (targetId === primaryHostId) return primaryPaseo;
      return null;
    },
    [primaryHostId, primaryPaseo],
  );

  const unmountedRef = useRef(false);
  const pendingRefreshRef = useRef(new Set<{ hostId: string; store: MultiHostStore; cancel: () => void }>());
  useEffect(() => {
    unmountedRef.current = false;
    const pending = pendingRefreshRef.current;
    return () => {
      unmountedRef.current = true;
      for (const item of pending) item.cancel();
      pending.clear();
    };
  }, []);
  useLayoutEffect(() => {
    const currentByHost = new Map(resolved.map((entry) => [entry.host.serverId, entry.store] as const));
    for (const item of pendingRefreshRef.current) {
      if (!inScopeSet.has(item.hostId) || currentByHost.get(item.hostId) !== item.store) {
        item.cancel();
      }
    }
  }, [resolved, inScopeSet]);

  const onRefresh = useCallback(async (): Promise<TasksRefreshResult> => {
    const retried = resolveHostClients(
      scopedHostsRef.current,
      primaryHostId,
      primaryPaseo,
      (id) => getClientRef.current(id),
      multiHostRef.current,
    );
    const lookupFailed = retried.some((entry) => entry.host.status === "online" && entry.clientError !== null);
    const changed =
      retried.length !== resolvedRef.current.length ||
      retried.some((entry, idx) => {
        const prev = resolvedRef.current[idx];
        return !prev || prev.api !== entry.api || prev.store !== entry.store || prev.clientError !== entry.clientError;
      });
    if (changed) {
      setRefreshEpoch((value) => value + 1);
    }

    const activeMap = subManagerRef.current?.active;
    const results = await Promise.all(
      retried.map(async (entry): Promise<TasksRefreshResult | null> => {
        if (!entry.store) return null;
        const store = entry.store;
        const hostId = entry.host.serverId;
        const alreadySubscribed = activeMap?.get(hostId)?.store === store;
        if (alreadySubscribed) {
          return store.refresh();
        }
        // Newly recovered store has no subscriber yet: attach bounded, cancellable demand while awaiting initial load / refresh.
        const tempSub: { release: (() => void) | null } = { release: null };
        let timer: ReturnType<typeof setTimeout> | null = null;
        let cancelled = false;
        let timedOut = false;
        let pendingItem: { hostId: string; store: MultiHostStore; cancel: () => void } | null = null;
        try {
          const initialSnap = store.getSnapshot(options);
          if (initialSnap.error) return "failed";
          let refreshResult: TasksRefreshResult | null = null;
          await new Promise<void>((resolve) => {
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              resolve();
            };
            pendingItem = {
              hostId,
              store,
              cancel: () => {
                cancelled = true;
                finish();
              },
            };
            pendingRefreshRef.current.add(pendingItem);
            if (!initialSnap.ready) {
              timer = setTimeout(() => {
                timedOut = true;
                finish();
              }, REFRESH_LOAD_TIMEOUT_MS);
              tempSub.release = store.subscribe(
                () => {
                  const snap = store.getSnapshot(options);
                  if (snap.ready || snap.error) finish();
                },
                { board: true, done: options.includeDone },
              );
              const current = store.getSnapshot(options);
              if (current.ready || current.error) finish();
              return;
            }
            tempSub.release = store.subscribe(() => {}, { board: true, done: options.includeDone });
            void store.refresh().then(
              (res) => {
                refreshResult = res;
                finish();
              },
              () => {
                refreshResult = "failed";
                finish();
              },
            );
          });
          if (cancelled) return "superseded";
          if (!initialSnap.ready) {
            if (timedOut || store.getSnapshot(options).error) return "failed";
            return "done";
          }
          return refreshResult ?? "failed";
        } finally {
          if (timer !== null) clearTimeout(timer);
          if (pendingItem) pendingRefreshRef.current.delete(pendingItem);
          tempSub.release?.();
        }
      }),
    );

    const storeResults = results.filter((r): r is TasksRefreshResult => r !== null);
    if (lookupFailed || storeResults.some((result) => result === "failed")) return "failed";
    if (unmountedRef.current || storeResults.some((result) => result === "superseded")) return "superseded";
    return "done";
  }, [primaryHostId, primaryPaseo, options]);

  const onLoadMoreDone = useCallback(() => {
    resolvedRef.current.forEach((entry) => {
      if (!entry.store) return;
      const snap = entry.store.getSnapshot(options);
      if (snap.lanes.done.hasMore || snap.lanes.archived.hasMore) {
        entry.store.loadMoreDone(options.doneWindow);
      }
    });
  }, [options]);

  const routeTarget = useCallback(
    (scopedId: string): { store: ReturnType<typeof getStore> | null; rawId: string } => {
      const decoded = multiHost ? decodeHostEntityId(scopedId) : null;
      const targetHostId = decoded?.hostId ?? primaryHostId;
      const rawId = decoded?.rawId ?? scopedId;
      const match = resolvedRef.current.find((entry) => entry.host.serverId === targetHostId);
      return { store: match?.store ?? null, rawId };
    },
    [multiHost, primaryHostId],
  );

  const onResolveParent = useCallback(
    (agentId: string) => {
      const target = routeTarget(agentId);
      target.store?.resolveParent(target.rawId);
    },
    [routeTarget],
  );

  const onRefreshParent = useCallback(
    (agentId: string): Promise<boolean | null> => {
      const target = routeTarget(agentId);
      return target.store ? target.store.refreshParent(target.rawId) : Promise.resolve(null);
    },
    [routeTarget],
  );

  const onRefreshReads = useCallback(() => {
    resolvedRef.current.forEach((entry) => entry.store?.refreshReads());
  }, []);

  const onRefreshUnreads = useCallback(() => {
    resolvedRef.current.forEach((entry) => entry.store?.refreshUnreads());
  }, []);

  const onRequestProjectIcon = useCallback(
    (projectId: string) => {
      const target = routeTarget(projectId);
      target.store?.requestProjectIcon(target.rawId);
    },
    [routeTarget],
  );

  const onClearHistoryError = useCallback(() => {
    resolvedRef.current.forEach((entry) => {
      if (!entry.store) return;
      entry.store.getSnapshot(options).clearHistoryError?.();
    });
  }, [options]);

  const inScopeSignature = resolved
    .map((e) => `${e.host.serverId}\u001f${e.host.label}\u001f${e.host.status}\u001f${objectId(e.api)}\u001f${objectId(e.store)}\u001f${e.clientError ?? ""}`)
    .join("\u001e");
  const inScopeDepsRef = useRef(resolved);
  inScopeDepsRef.current = resolved;

  const inScopeMerged = useMemo(
    () =>
      singleHandle
        ? singleHandle
        : mergeHostSnapshots(
            inScopeDepsRef.current.map((entry) => ({
              host: entry.host,
              inScope: true,
              snapshot: entry.store ? entry.store.getSnapshot(options) : null,
              clientError: entry.clientError,
            })),
            stableHosts,
            {
              multiHost,
              onRefresh,
              onLoadMoreDone,
              onResolveParent,
              onRefreshParent,
              onRefreshReads,
              onRefreshUnreads,
              onRequestProjectIcon,
              onClearHistoryError,
              apiFor,
            },
          ),
    [
      singleHandle,
      inScopeSignature,
      multiHost,
      options,
      boardVersion,
      onRefresh,
      onLoadMoreDone,
      onResolveParent,
      onRefreshParent,
      onRefreshReads,
      onRefreshUnreads,
      onRequestProjectIcon,
      onClearHistoryError,
      apiFor,
    ],
  );

  const hostStates = useMemo<HostBoardStatus[]>(() => {
    if (singleHandle) return singleHostStates;
    const entryById = new Map(allResolved.map((entry) => [entry.host.serverId, entry] as const));
    return stableHosts.map((host) => {
      const entry = entryById.get(host.serverId);
      const inScope = inScopeSet.has(host.serverId);
      const snap = inScope && entry?.store ? entry.store.getSnapshot(options) : null;
      const outCounts = !inScope && entry?.store ? entry.store.getCounts() : null;
      const error = entry?.clientError ?? snap?.error ?? null;
      const ready = host.status === "online" ? Boolean(snap ? snap.ready : outCounts?.ready) : false;
      const loading =
        host.status === "online" &&
        !error &&
        (snap ? Boolean(!snap.ready || snap.lanes.done.loading || snap.lanes.archived.loading) : Boolean(!outCounts || !outCounts.ready));
      const taskCount = snap && snap.ready
        ? snapshotTaskCount(snap)
        : outCounts && outCounts.ready
          ? outCounts.needsInput + outCounts.running + outCounts.review
          : 0;
      return {
        serverId: host.serverId,
        label: host.label,
        connectionStatus: host.status,
        ready,
        loading,
        error,
        historyError: snap?.historyError ?? null,
        taskCount,
      };
    });
  }, [singleHandle, singleHostStates, allResolved, stableHosts, inScopeSet, options, boardVersion, countsVersion]);

  return useMemo(() => {
    if (singleHandle) return singleHandle;
    return { ...inScopeMerged, hostStates };
  }, [singleHandle, inScopeMerged, hostStates]);
}

export function useMultiHostTaskCounts(input: UseMultiHostCountsInput): MultiHostCountsHandle {
  const { hosts, selectedHostIds, primaryHostId, primaryPaseo, getClient, review, scope, active } = input;
  const appActive = useAppActive(active);
  if (!hasLivePaseoApi(primaryPaseo)) {
    const single = useTaskCounts(primaryPaseo, review, scope);
    return {
      ...single,
      hostStates: hosts.map((host) => ({
        serverId: host.serverId,
        label: host.label,
        connectionStatus: host.status,
        ready: single.ready,
        loading: !single.ready,
        error: null,
        historyError: null,
        taskCount: single.needsInput + single.running + single.review,
      })),
    };
  }
  const getClientRef = useRef(getClient);
  getClientRef.current = getClient;
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const selectedRef = useRef(selectedHostIds);
  selectedRef.current = selectedHostIds;

  const [, setRetryEpoch] = useState(0);
  const hostsKey = hosts.map((host) => `${host.serverId}\u001f${host.label}\u001f${host.status}`).join("\u001e");
  const selectedKey = selectedHostIds === "all" ? "all" : selectedHostIds.join("\u001e");
  const stableHosts = useMemo(() => hostsRef.current, [hostsKey]);
  const multiHost = stableHosts.length > 1;
  const scopedHosts = useMemo(() => resolveHostsInScope(stableHosts, selectedRef.current), [stableHosts, selectedKey]);
  const prevResolvedRef = useRef<{ multiHost: boolean; entries: ResolvedHostClient[] }>({ multiHost: false, entries: [] });
  const resolved = reuseStableResolved(
    prevResolvedRef.current,
    resolveHostClients(scopedHosts, primaryHostId, primaryPaseo, (id) => getClientRef.current(id), multiHost),
    multiHost,
  );
  const bumpRetry = useCallback(() => setRetryEpoch((value) => value + 1), []);
  useClientProbe(resolved, primaryHostId, getClientRef, appActive, bumpRetry);

  const countsSubRef = useRef<{
    listener: (() => void) | null;
    version: number;
    active: Map<string, { hostId: string; api: PaseoApi; store: MultiHostStore; review: boolean; release: () => void }>;
    desired: Array<{ hostId: string; api: PaseoApi; store: MultiHostStore; review: boolean }>;
    reconcile: () => void;
  } | null>(null);
  if (!countsSubRef.current) {
    const state = {
      listener: null as (() => void) | null,
      version: 0,
      active: new Map<string, { hostId: string; api: PaseoApi; store: MultiHostStore; review: boolean; release: () => void }>(),
      desired: [] as Array<{ hostId: string; api: PaseoApi; store: MultiHostStore; review: boolean }>,
      reconcile: () => {
        if (!state.listener) return;
        const desiredById = new Map(state.desired.map((item) => [item.hostId, item] as const));
        for (const [hostId, existing] of state.active) {
          const next = desiredById.get(hostId);
          if (!next || existing.api !== next.api || existing.store !== next.store || existing.review !== next.review) {
            existing.release();
            state.active.delete(hostId);
          }
        }
        for (const next of state.desired) {
          if (state.active.has(next.hostId)) continue;
          const release = next.store.subscribe(
            () => {
              state.version += 1;
              state.listener?.();
            },
            { board: false, done: false, attention: next.review },
          );
          state.active.set(next.hostId, { ...next, release });
        }
      },
    };
    countsSubRef.current = state;
  }

  countsSubRef.current.desired = resolved.flatMap((entry) =>
    entry.store && entry.api ? [{ hostId: entry.host.serverId, api: entry.api, store: entry.store, review }] : [],
  );

  useLayoutEffect(() => {
    countsSubRef.current?.reconcile();
  });

  const subscribe = useCallback((listener: () => void) => {
    const manager = countsSubRef.current!;
    manager.listener = listener;
    manager.reconcile();
    return () => {
      manager.listener = null;
      for (const existing of manager.active.values()) existing.release();
      manager.active.clear();
    };
  }, []);

  const snapshotVersion = useSyncExternalStore(
    subscribe,
    () => countsSubRef.current!.version,
    () => countsSubRef.current!.version,
  );

  return useMemo(() => {
    let needsInput = 0;
    let running = 0;
    let reviewCount = 0;
    let onlineCount = 0;
    let readyOnlineCount = 0;
    let errorCount = 0;
    const hidden: TaskCard[] = [];
    const byId = new Map<string, SidebarCounts>();

    resolved.forEach((entry) => {
      if (entry.host.status !== "online") return;
      onlineCount += 1;
      if (entry.clientError || !entry.store) {
        errorCount += 1;
        return;
      }
      const counts = entry.store.getCounts(scope);
      byId.set(entry.host.serverId, counts);
      if (counts.ready) readyOnlineCount += 1;
      needsInput += counts.needsInput;
      running += counts.running;
      reviewCount += counts.review;
      if (counts.hidden) {
        counts.hidden.forEach((card) => {
          hidden.push(multiHost ? scopeCardForHost(card, entry.host) : card);
        });
      }
    });

    const hostStates: HostBoardStatus[] = hosts.map((host) => {
      const match = resolved.find((entry) => entry.host.serverId === host.serverId);
      const counts = byId.get(host.serverId);
      return {
        serverId: host.serverId,
        label: host.label,
        connectionStatus: host.status,
        ready: host.status === "online" ? Boolean(counts?.ready) : false,
        loading: host.status === "online" && !match?.clientError && Boolean(!counts || !counts.ready),
        error: match?.clientError ?? null,
        historyError: null,
        taskCount: counts ? counts.needsInput + counts.running + counts.review : 0,
      };
    });

    const ready = onlineCount === 0 ? true : readyOnlineCount > 0 || errorCount === onlineCount;
    return {
      needsInput,
      running,
      review: reviewCount,
      ready,
      ...(hidden.length > 0 ? { hidden } : null),
      hostStates,
    };
  }, [resolved, hosts, multiHost, scope, snapshotVersion]);
}
