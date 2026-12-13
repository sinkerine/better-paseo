import React, { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaseoApi } from "@getpaseo/client";
import { registerHostRpc, getHostRpc, useHostRpc, resetHostRpcForTests, type HostRpcBridge } from "../../client/tasks/host-rpc";
import { useArchiveControl, useReadControl, useStopControl, useUnarchiveControl, useUnreadControl, respondToPermission } from "../../client/tasks/actions";
import { useTitleUpdateControl } from "../../client/tasks/actions/title-update";
import { useTaskAvailability } from "../../client/tasks/availability";
import { TaskDetailCards } from "../../client/tasks/cards/detail-cards";
import { TaskRenameDialog } from "../../client/tasks/cards/rename-dialog";
import { BOARD_STRINGS } from "../../client/tasks/board/strings";
import { createConversationSearch } from "../../client/tasks/data/search-conversations";
import { useMultiHostTasks } from "../../client/tasks/data/multi-host";
import { useSessionTokens } from "../../client/tasks/data/session-tokens";
import { useSubagentTimeline } from "../../client/tasks/data/subagent-timeline";
import { encodeHostEntityId, rawAgentId } from "../../client/tasks/host-id";
import { createFakePaseo, makeAgent } from "./helpers/fake-paseo";
import type { TaskCard } from "../../client/tasks/model";

const rpcMocks = vi.hoisted(() => ({
  primaryRpcCall: vi.fn(async () => ({ ok: true, results: [], entries: [], capabilities: { stop: true, read: true }, stops: [] })),
}));

vi.mock("react-native", () => import("./helpers/rn-mock"));
vi.mock("@getpaseo/plugin/client", async () => {
  const actual = await vi.importActual<typeof import("@getpaseo/plugin/client")>("@getpaseo/plugin/client");
  return {
    ...actual,
    usePaseo: () => (globalThis as Record<string, unknown>).__routingTestPrimaryPaseo,
    useRpc: () => rpcMocks.primaryRpcCall,
  };
});
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
  copyText: vi.fn(async () => {}),
  Icon: (props: Record<string, unknown>) => React.createElement("Icon", props),
  Modal: Object.assign(
    (props: Record<string, unknown> & { children?: React.ReactNode }) => React.createElement("Modal", props, props.children),
    { Content: (props: Record<string, unknown> & { children?: React.ReactNode }) => React.createElement("ModalContent", props, props.children) },
  ),
  ScrollView: (props: Record<string, unknown> & { children?: React.ReactNode }) => React.createElement("ScrollView", props, props.children),
  TextInput: (props: Record<string, unknown>) => React.createElement("TextInput", props),
}));

const theme = {
  colors: {
    surface0: "#fff",
    surface1: "#f5f5f5",
    surface2: "#eee",
    border: "#ddd",
    foreground: "#111",
    foregroundMuted: "#666",
    accent: "#06f",
    accentForeground: "#fff",
    statusDanger: "#d00",
    statusSuccess: "#0a0",
    statusWarning: "#f90",
  },
} as unknown as Parameters<typeof TaskRenameDialog>[0]["theme"];

function makeHostCard(hostId: string, rawId: string, overrides: Partial<TaskCard> = {}): TaskCard {
  return {
    id: encodeHostEntityId(hostId, rawId),
    agentId: rawId,
    hostId,
    hostLabel: hostId === "host-a" ? "Alpha" : "Beta",
    title: `Task ${rawId}`,
    lane: "running",
    status: "running",
    provider: "claude",
    providerLabel: "Claude",
    providerMark: null,
    model: null,
    modelLabel: null,
    thinkingLabel: null,
    modeLabel: null,
    location: {
      projectId: encodeHostEntityId(hostId, "proj-1"),
      rawProjectId: "proj-1",
      projectKey: null,
      projectName: "Project",
      projectIcon: null,
      workspaceId: encodeHostEntityId(hostId, "ws-1"),
      rawWorkspaceId: "ws-1",
      workspaceName: "main",
      workspaceTitle: "main",
      workspaceKind: "local_checkout",
      branch: "main",
      git: null,
      folder: "repo",
      folderName: "repo",
      cwd: "/repo",
      pullRequest: null,
    },
    labels: [],
    timing: { createdAt: "2026-10-20T08:00:00.000Z", updatedAt: "2026-10-20T08:05:00.000Z", turnStartedAt: "2026-10-20T08:01:00.000Z", attentionAt: null, lastUserMessageAt: null, lastTurnMs: null, lastTurnEndedAt: null },
    context: null,
    usage: null,
    error: null,
    permission: null,
    parent: null,
    children: [],
    openTab: false,
    stoppable: true,
    readable: true,
    ...overrides,
  };
}

describe("host-rpc registry and cross-host routing (AC5, AC6)", () => {
  let root: ReactTestRenderer | null = null;
  afterEach(() => {
    act(() => { root?.unmount(); });
    root = null;
    delete (globalThis as Record<string, unknown>).__rnMockOS;
    resetHostRpcForTests();
    rpcMocks.primaryRpcCall.mockClear();
  });

  it("registers, reads, and unregisters per-host RPC bridges without cross-host fallback", () => {
    const rpcA = { call: vi.fn() } as unknown as HostRpcBridge;
    const unregisterA = registerHostRpc("host-a", rpcA);

    expect(getHostRpc("host-a")).toBe(rpcA);
    expect(getHostRpc("host-b")).toBeNull();

    let observedB: HostRpcBridge | null = rpcA;
    function Probe() {
      observedB = useHostRpc("host-b");
      return null;
    }
    act(() => { root = create(React.createElement(Probe)); });
    expect(observedB).toBeNull();

    const rpcB = { call: vi.fn() } as unknown as HostRpcBridge;
    let unregisterB: () => void = () => {};
    act(() => { unregisterB = registerHostRpc("host-b", rpcB); });
    expect(observedB).toBe(rpcB);

    act(() => { unregisterB(); });
    expect(observedB).toBeNull();
    expect(getHostRpc("host-a")).toBe(rpcA);

    unregisterA();
    expect(getHostRpc("host-a")).toBeNull();
  });

  it("routes SDK actions (archive, permission) and RPC actions (stop, read, unread, unarchive, sessionTokens, conversationSearch) to Host B with rawAgentId", async () => {
    (globalThis as Record<string, unknown>).__rnMockOS = "web";
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "task-1" })] });
    const fakeB = createFakePaseo({ agents: [makeAgent({ id: "task-1" })] });
    const archiveA = vi.fn(async (_id: string) => {});
    const archiveB = vi.fn(async (_id: string) => {});
    const origRefA = fakeA.paseo.agents.ref.bind(fakeA.paseo.agents);
    const origRefB = fakeB.paseo.agents.ref.bind(fakeB.paseo.agents);
    (fakeA.paseo.agents as { ref: (id: string) => unknown }).ref = (id: string) => ({ ...origRefA(id), archive: () => archiveA(id) });
    (fakeB.paseo.agents as { ref: (id: string) => unknown }).ref = (id: string) => ({ ...origRefB(id), archive: () => archiveB(id) });
    (globalThis as Record<string, unknown>).__routingTestPrimaryPaseo = fakeA.paseo;

    const callA = vi.fn(async (_def: { name?: string }, _input?: unknown) => ({ stop: true, read: true, stops: [], results: [{ agentId: "task-1", ok: true }], ok: true, tokens: null }));
    const callB = vi.fn(async (def: { name?: string }, _input?: unknown) => {
      if (def?.name?.includes("capabilities")) return { stop: true, read: true };
      if (def?.name?.includes("stopped")) return { stops: [] };
      if (def?.name?.includes("stop")) return { results: [{ agentId: "task-1", ok: true }] };
      if (def?.name?.includes("session-tokens")) return { tokens: { total: 420, cached: 100 } };
      if (def?.name?.includes("conversation-search")) return { match: "found on B", error: null };
      return { ok: true };
    });
    registerHostRpc("host-a", { call: callA as unknown as HostRpcBridge["call"] });
    registerHostRpc("host-b", { call: callB as unknown as HostRpcBridge["call"] });

    const cardBRunning = makeHostCard("host-b", "task-1", { lane: "running", status: "running" });
    const cardBReview = makeHostCard("host-b", "task-1", { lane: "review", status: "unread", readable: true });
    const cardBDone = makeHostCard("host-b", "task-1", { lane: "done", status: "done", stoppable: false });

    const apiFor = (id?: string): PaseoApi => (id === "host-b" ? fakeB.paseo : fakeA.paseo);
    let stopCtrl!: ReturnType<typeof useStopControl>;
    let readCtrl!: ReturnType<typeof useReadControl>;
    let unreadCtrl!: ReturnType<typeof useUnreadControl>;
    let unarchiveCtrl!: ReturnType<typeof useUnarchiveControl>;
    let archiveCtrl!: ReturnType<typeof useArchiveControl>;
    let tokensB: ReturnType<typeof useSessionTokens> = null;

    rpcMocks.primaryRpcCall.mockClear();

    function Probe() {
      stopCtrl = useStopControl({ cardById: () => cardBRunning, primaryHostId: "host-a", hostIds: ["host-a", "host-b"] });
      readCtrl = useReadControl({ primaryHostId: "host-a", hostIds: ["host-a", "host-b"] });
      unreadCtrl = useUnreadControl({ primaryHostId: "host-a" });
      unarchiveCtrl = useUnarchiveControl({ available: true, verify: async () => false, primaryHostId: "host-a" });
      archiveCtrl = useArchiveControl({ paseo: fakeA.paseo, apiFor, primaryHostId: "host-a" });
      tokensB = useSessionTokens("task-1", true, "host-b");
      return React.createElement(TaskRenameDialog, {
        agentId: rawAgentId(cardBRunning),
        hostId: "host-b",
        primaryHostId: "host-a",
        paseo: fakeB.paseo,
        title: cardBRunning.title,
        strings: { renameTitle: "Edit title", titleLabel: "Title", generateTitle: "Generate", cancelTitle: "Cancel", saveTitle: "Save", renameFailed: (e: string) => e, autoTitleFailed: (e: string) => e } as never,
        theme,
        onClose: vi.fn(),
      });
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    await act(async () => { await Promise.resolve(); });

    expect(stopCtrl.canStop?.(cardBRunning)).toBe(true);
    expect(readCtrl.canRead?.(cardBReview)).toBe(true);
    expect(unreadCtrl.canUnread?.(cardBDone)).toBe(true);
    expect(tokensB).toEqual({ total: 420, cached: 100 });

    await act(async () => {
      stopCtrl.press(cardBRunning);
      stopCtrl.press(cardBRunning);
      readCtrl.press(cardBReview);
      unreadCtrl.press(cardBDone);
      unarchiveCtrl.press(cardBDone.id);
      archiveCtrl.press(cardBDone.id);
    });
    const renameInput = root!.root.findByProps({ testID: "task-rename-input" });
    act(() => { renameInput.props.onChangeText("Renamed on B"); });
    const renameSave = root!.root.findByProps({ testID: "task-rename-save" });
    await act(async () => { renameSave.props.onPress(); });
    await act(async () => { await Promise.resolve(); });

    // Host A's RPC and primaryRpcCall must NEVER receive Host B's task-1 actions
    const aInputCalls = callA.mock.calls.filter(([, input]) => JSON.stringify(input ?? {}).includes("task-1"));
    expect(aInputCalls).toHaveLength(0);
    expect(rpcMocks.primaryRpcCall).not.toHaveBeenCalled();

    // Host B's RPC received exact method + argument pairs with rawAgentId("task-1")
    const bPairs = callB.mock.calls.map(([def, input]) => [def?.name, input]);
    expect(bPairs).toContainEqual(["tasks.stop", { agentIds: ["task-1"] }]);
    expect(bPairs).toContainEqual(["tasks.read", { agentIds: ["task-1"] }]);
    expect(bPairs).toContainEqual(["tasks.unread", { agentIds: ["task-1"] }]);
    expect(bPairs).toContainEqual(["tasks.unarchive", { agentId: "task-1" }]);
    expect(bPairs).toContainEqual(["tasks.rename", { agentId: "task-1", title: "Renamed on B" }]);

    // Archive and permission went to fakeB, never fakeA
    expect(archiveB).toHaveBeenCalledWith("task-1");
    expect(archiveA).not.toHaveBeenCalled();

    await respondToPermission(fakeB.paseo, rawAgentId(cardBRunning), { key: "allow", label: "Allow", variant: "primary", kind: "respond", action: { id: "a1", label: "Allow", behavior: "allow", variant: "primary" } }, "req-1");
    expect(fakeB.calls.some((c) => c.method === "agents.ref.respondToPermission" && (c.input as { agentId: string }).agentId === "task-1")).toBe(true);
    expect(fakeA.calls.some((c) => c.method === "agents.ref.respondToPermission")).toBe(false);

    // Conversation search routes to Host B's RPC
    const conv = createConversationSearch(vi.fn());
    conv.configure([cardBDone], "found");
    await vi.waitFor(() => expect(conv.messages().get(cardBDone.id)).toBe("found on B"));
  });

  it("degrades gracefully when Host B has no better-paseo registered and never leaks to Host A's RPC", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "task-1" })] });
    const fakeB = createFakePaseo({ agents: [makeAgent({ id: "b-only-task" })] });
    const archiveB = vi.fn(async (_id: string) => {});
    const origRefB = fakeB.paseo.agents.ref.bind(fakeB.paseo.agents);
    (fakeB.paseo.agents as { ref: (id: string) => unknown }).ref = (id: string) => ({ ...origRefB(id), archive: () => archiveB(id) });
    (globalThis as Record<string, unknown>).__routingTestPrimaryPaseo = fakeA.paseo;

    const callA = vi.fn(async (_def: { name?: string }, _input?: unknown) => ({ stop: true, read: true, stops: [], results: [], ok: true }));
    registerHostRpc("host-a", { call: callA as unknown as HostRpcBridge["call"] });
    // Note: host-b is intentionally NOT registered!
    rpcMocks.primaryRpcCall.mockClear();

    const cardB = makeHostCard("host-b", "b-only-task", { lane: "review", status: "unread", readable: true });
    const cardBDone = makeHostCard("host-b", "b-only-task", { lane: "done", status: "done", stoppable: false });

    let stopCtrl!: ReturnType<typeof useStopControl>;
    let readCtrl!: ReturnType<typeof useReadControl>;
    let unreadCtrl!: ReturnType<typeof useUnreadControl>;
    let unarchiveCtrl!: ReturnType<typeof useUnarchiveControl>;
    let titleCtrl: ReturnType<typeof useTitleUpdateControl> | undefined;
    let archiveCtrl!: ReturnType<typeof useArchiveControl>;

    function Probe() {
      stopCtrl = useStopControl({ cardById: () => cardB, primaryHostId: "host-a", hostIds: ["host-a", "host-b"] });
      readCtrl = useReadControl({ primaryHostId: "host-a", hostIds: ["host-a", "host-b"] });
      unreadCtrl = useUnreadControl({ primaryHostId: "host-a" });
      unarchiveCtrl = useUnarchiveControl({ available: true, verify: async () => false, primaryHostId: "host-a" });
      titleCtrl = useTitleUpdateControl(fakeB.paseo, "apply", "host-b", "host-a");
      archiveCtrl = useArchiveControl({ paseo: fakeA.paseo, apiFor: (id) => (id === "host-b" ? fakeB.paseo : fakeA.paseo), primaryHostId: "host-a" });
      useSubagentTimeline({ id: "b-only-sub", parentId: encodeHostEntityId("host-b", "b-only-task"), running: false, version: "1", hostId: "host-b" }, true);
      return React.createElement(TaskRenameDialog, {
        agentId: rawAgentId(cardB),
        hostId: "host-b",
        primaryHostId: "host-a",
        paseo: fakeB.paseo,
        title: cardB.title,
        strings: { renameTitle: "Edit title", titleLabel: "Title", generateTitle: "Generate", cancelTitle: "Cancel", saveTitle: "Save", renameFailed: (e: string) => e, autoTitleFailed: (e: string) => e } as never,
        theme,
        onClose: vi.fn(),
      });
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    await act(async () => { await Promise.resolve(); });

    expect(stopCtrl.canStop?.(cardB)).toBe(false);
    expect(readCtrl.canRead?.(cardB)).toBe(false);
    expect(unreadCtrl.canUnread?.(cardBDone)).toBe(false);
    expect(unarchiveCtrl.canUnarchive?.(cardBDone.id)).toBe(false);
    expect(titleCtrl).toBeUndefined();

    // Even if invoked programmatically, Host A's RPC and primaryRpcCall never receive B's raw ID in any payload shape
    await act(async () => {
      stopCtrl.press(cardB);
      readCtrl.press(cardB);
      unreadCtrl.press(cardBDone);
      unarchiveCtrl.press(cardBDone.id);
    });
    expect(JSON.stringify(callA.mock.calls)).not.toContain("b-only-task");
    expect(JSON.stringify(callA.mock.calls)).not.toContain("b-only-sub");
    expect(JSON.stringify(rpcMocks.primaryRpcCall.mock.calls)).not.toContain("b-only-task");
    expect(JSON.stringify(rpcMocks.primaryRpcCall.mock.calls)).not.toContain("b-only-sub");

    // SDK archive still works on Host B without better-paseo
    await act(async () => { archiveCtrl.press(cardBDone.id); });
    await act(async () => { await Promise.resolve(); });
    expect(archiveB).toHaveBeenCalledWith("b-only-task");
  });

  it("routes title-update, availability, revealPath, subagents, lastTurns, parentOrigins, and subagentTimeline to Host B with raw IDs (AC6)", async () => {
    (globalThis as Record<string, unknown>).__rnMockOS = "web";
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a-rpc-1" })] });
    const fakeB = createFakePaseo({
      agents: [
        makeAgent({ id: "b-rpc-1", status: "running" }),
        makeAgent({ id: "b-child-1", status: "running", parentAgentId: "b-missing-parent" } as never),
      ],
    });
    (globalThis as Record<string, unknown>).__routingTestPrimaryPaseo = fakeA.paseo;

    const callA = vi.fn(async (_def: { name?: string }, _input?: unknown) => ({ ok: true, capabilities: { stop: true, read: true }, subagents: [], turns: [], origins: [], items: [] }));
    const callB = vi.fn(async (def: { name?: string }, _input?: unknown) => {
      if (def?.name === "tasks.capabilities") return { stop: true, read: true };
      if (def?.name === "tasks.subagents") return { subagents: [{ id: "b-sub-1", parentAgentId: "b-rpc-1", status: "running", title: "Sub B", createdAt: "2026-10-20T08:00:00.000Z" }] };
      if (def?.name === "turns.last") return { turns: [] };
      if (def?.name === "tasks.parent-origins") return { origins: [] };
      if (def?.name === "tasks.subagent-timeline") return { rows: [], error: null };
      if (def?.name === "tasks.title-update") return { title: "Updated Title", applied: true };
      if (def?.name === "file.reveal") return { revealed: "/Users/dev/code/b", error: null };
      return { ok: true };
    });
    registerHostRpc("host-a", { call: callA as unknown as HostRpcBridge["call"] });
    registerHostRpc("host-b", { call: callB as unknown as HostRpcBridge["call"] });
    rpcMocks.primaryRpcCall.mockClear();

    const baseCardB = makeHostCard("host-b", "b-rpc-1");
    const cardB = makeHostCard("host-b", "b-rpc-1", {
      location: { ...baseCardB.location, cwd: "/Users/dev/code/b" },
    });
    let titleCtrl: ReturnType<typeof useTitleUpdateControl> | undefined;
    let tasksHandle!: ReturnType<typeof useMultiHostTasks>;
    let subTimeline!: ReturnType<typeof useSubagentTimeline>;

    function Probe() {
      tasksHandle = useMultiHostTasks({
        hosts: [
          { serverId: "host-a", label: "Alpha", status: "online" },
          { serverId: "host-b", label: "Beta", status: "online" },
        ],
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: (id) => (id === "host-a" ? fakeA.paseo : fakeB.paseo),
        options: { doneWindow: "24h", includeDone: false, includeArchived: false },
      });
      useTaskAvailability(tasksHandle, true, "host-a");
      titleCtrl = useTitleUpdateControl(fakeB.paseo, "apply", "host-b", "host-a");
      subTimeline = useSubagentTimeline({ id: "b-sub-1", parentId: encodeHostEntityId("host-b", "b-rpc-1"), running: false, version: "1", hostId: "host-b" }, true);
      return React.createElement(TaskDetailCards, {
        card: cardB,
        theme,
        now: Date.now(),
        language: "en",
        strings: BOARD_STRINGS.en.sidebar,
        primaryHostId: "host-a",
        firstPrompt: { prompt: { state: "ready", text: "See src/app.ts" }, load: () => {} } as never,
      });
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    await act(async () => { titleCtrl?.start("b-rpc-1"); });
    await act(async () => { subTimeline.firstPrompt.load(); });
    const mdWithReveal = root!.root.findAll((n) => typeof n.props.onRevealPath === "function")[0]!;
    await act(async () => { mdWithReveal.props.onRevealPath("/Users/dev/code/b/src/app.ts"); });
    await act(async () => { await Promise.resolve(); });

    const bMethods = callB.mock.calls.map(([def]) => def?.name);
    expect(bMethods).toContain("tasks.availability");
    expect(bMethods).toContain("tasks.subagents");
    expect(bMethods).toContain("turns.last");
    expect(bMethods).toContain("tasks.parent-origins");
    expect(callB.mock.calls.some(([def, input]) => def?.name === "tasks.availability" && Array.isArray((input as { agentIds?: string[] })?.agentIds) && (input as { agentIds: string[] }).agentIds.includes("b-rpc-1"))).toBe(true);
    expect(callB.mock.calls.some(([def, input]) => def?.name === "tasks.title-update" && (input as { agentId?: string })?.agentId === "b-rpc-1")).toBe(true);
    expect(callB.mock.calls.some(([def, input]) => def?.name === "file.reveal" && (input as { cwd?: string; path?: string })?.cwd === "/Users/dev/code/b" && (input as { path?: string })?.path === "/Users/dev/code/b/src/app.ts")).toBe(true);
    expect(callB.mock.calls.some(([def, input]) => def?.name === "tasks.subagent-timeline" && (input as { parentAgentId?: string; subagentId?: string })?.parentAgentId === "b-rpc-1" && (input as { subagentId?: string })?.subagentId === "b-sub-1")).toBe(true);
    expect(callB.mock.calls.some(([def, input]) => def?.name === "tasks.parent-origins" && typeof input === "object" && input !== null)).toBe(true);
    expect(callB.mock.calls.some(([def, input]) => def?.name === "turns.last" && Array.isArray((input as { agentIds?: string[] })?.agentIds) && (input as { agentIds: string[] }).agentIds.includes("b-rpc-1"))).toBe(true);

    // Zero Host A or primaryRpcCall leakage of Host B's IDs/paths
    expect(JSON.stringify(callA.mock.calls)).not.toContain("b-rpc-1");
    expect(JSON.stringify(callA.mock.calls)).not.toContain("b-child-1");
    expect(JSON.stringify(callA.mock.calls)).not.toContain("b-sub-1");
    expect(JSON.stringify(callA.mock.calls)).not.toContain("/Users/dev/code/b");
    expect(JSON.stringify(rpcMocks.primaryRpcCall.mock.calls)).not.toContain("b-rpc-1");
    expect(JSON.stringify(rpcMocks.primaryRpcCall.mock.calls)).not.toContain("b-child-1");
    expect(JSON.stringify(rpcMocks.primaryRpcCall.mock.calls)).not.toContain("b-sub-1");
    expect(JSON.stringify(rpcMocks.primaryRpcCall.mock.calls)).not.toContain("/Users/dev/code/b");
  });
});
