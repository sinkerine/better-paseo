import React, { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePaseo, makeAgent, makePlacement, makeWorkspace, at } from "./helpers/fake-paseo";
import { encodeHostEntityId, decodeHostEntityId, normalizeHosts, rawAgentId, rawProjectId, rawWorkspaceId, cardHostId } from "../../client/tasks/host-id";
import { useMultiHostTasks, useMultiHostTaskCounts, type MultiHostTasksHandle } from "../../client/tasks/data/multi-host";
import { registerHostRpc, resetHostRpcForTests, type HostRpcBridge } from "../../client/tasks/host-rpc";
import { sortLaneCards } from "../../client/tasks/board/sort";
import { getStore, type TasksOptions } from "../../client/tasks/data";

vi.mock("react-native", () => import("./helpers/rn-mock"));

const options: TasksOptions = { doneWindow: "24h", includeDone: true, includeArchived: true };

describe("host-id helpers", () => {
  it("encodes and decodes scoped IDs without ambiguity", () => {
    const scoped = encodeHostEntityId("host-b", "agent-1");
    expect(scoped).not.toBe("agent-1");
    expect(decodeHostEntityId(scoped)).toEqual({ hostId: "host-b", rawId: "agent-1" });
    expect(decodeHostEntityId("plain-id")).toBeNull();
  });

  it("deduplicates useHosts() by serverId and ensures props.host is included once", () => {
    const list = normalizeHosts(
      { id: "host-a", label: "Host A" },
      [
        { serverId: "host-b", label: "Host B", status: "online" },
        { serverId: "host-a", label: "Host A (live)", status: "online" },
        { serverId: "host-b", label: "Host B dup", status: "offline" },
      ],
    );
    expect(list.map((h) => h.serverId)).toEqual(["host-b", "host-a"]);
    expect(list[1]).toEqual({ serverId: "host-a", label: "Host A (live)", status: "online" });
  });
});

describe("useMultiHostTasks (AC1, AC7, AC8)", () => {
  let root: ReactTestRenderer | null = null;
  afterEach(() => {
    vi.useRealTimers();
    act(() => { root?.unmount(); });
    resetHostRpcForTests();
    root = null;
  });

  it("merges tasks from multiple online hosts without colliding identical raw IDs or cross-linking parents", async () => {
    const wsA = makeWorkspace({ id: "ws-shared", projectId: "proj-shared", title: "Repo A" });
    const wsB = makeWorkspace({ id: "ws-shared", projectId: "proj-shared", title: "Repo B" });
    const parentA = makeAgent({ id: "agent-1", workspaceId: "ws-shared", title: "Parent on A", status: "running", updatedAt: at(10) });
    const childA = makeAgent({ id: "agent-2", workspaceId: "ws-shared", labels: { "paseo.parent-agent-id": "agent-1" }, title: "Child on A", status: "running", updatedAt: at(9) });
    const parentB = makeAgent({ id: "agent-1", workspaceId: "ws-shared", title: "Parent on B", status: "running", updatedAt: at(10) });
    const childB = makeAgent({ id: "agent-2", workspaceId: "ws-shared", labels: { "paseo.parent-agent-id": "agent-1" }, title: "Child on B", status: "idle", requiresAttention: true, updatedAt: at(12) });

    const fakeA = createFakePaseo({ agents: [parentA, childA], workspaces: [wsA], placements: { "agent-1": makePlacement(parentA), "agent-2": makePlacement(childA) } });
    const fakeB = createFakePaseo({ agents: [parentB, childB], workspaces: [wsB], placements: { "agent-1": makePlacement(parentB), "agent-2": makePlacement(childB) } });

    let latest: MultiHostTasksHandle | null = null;
    function Probe() {
      latest = useMultiHostTasks({
        hosts: [
          { serverId: "host-a", label: "Alpha", status: "online" },
          { serverId: "host-b", label: "Beta", status: "online" },
        ],
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: (id) => (id === "host-a" ? fakeA.paseo : fakeB.paseo),
        options,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    expect(latest!.ready).toBe(true);
    expect(latest!.byId.size).toBe(4);

    const aParentCard = [...latest!.byId.values()].find((c) => c.hostId === "host-a" && rawAgentId(c) === "agent-1")!;
    const bParentCard = [...latest!.byId.values()].find((c) => c.hostId === "host-b" && rawAgentId(c) === "agent-1")!;
    expect(aParentCard.id).not.toBe(bParentCard.id);
    expect(aParentCard.title).toBe("Parent on A");
    expect(bParentCard.title).toBe("Parent on B");
    expect(aParentCard.children.map((c) => c.id)).toEqual([encodeHostEntityId("host-a", "agent-2")]);
    expect(bParentCard.children.map((c) => c.id)).toEqual([encodeHostEntityId("host-b", "agent-2")]);
    expect(rawWorkspaceId(aParentCard)).toBe("ws-shared");
    expect(rawProjectId(aParentCard)).toBe("proj-shared");
    expect(cardHostId(bParentCard, "host-a")).toBe("host-b");

    // Deterministic tie-breaking by hostId/label when timestamps match
    const runningIds = latest!.lanes.running.cards.map((c) => `${c.hostId}:${rawAgentId(c)}`);
    expect(runningIds.indexOf("host-a:agent-1")).toBeLessThan(runningIds.indexOf("host-b:agent-1"));
  });

  it("isolates offline and errored hosts without blocking ready online hosts and recovers on refresh", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", title: "Healthy A", status: "running", updatedAt: at(5) })] });
    let shouldThrow = true;
    const fakeB = createFakePaseo({ agents: [makeAgent({ id: "b1", title: "Recovered B", status: "running", updatedAt: at(6) })] });

    let latest: MultiHostTasksHandle | null = null;
    function Probe({ hosts }: { hosts: { serverId: string; label: string; status: "online" | "offline" }[] }) {
      latest = useMultiHostTasks({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: (id) => {
          if (id === "host-b" && shouldThrow) throw new Error("Client B unavailable");
          return id === "host-a" ? fakeA.paseo : fakeB.paseo;
        },
        options,
      });
      return null;
    }

    await act(async () => {
      root = create(React.createElement(Probe, {
        hosts: [
          { serverId: "host-a", label: "Alpha", status: "online" },
          { serverId: "host-b", label: "Beta", status: "online" },
          { serverId: "host-c", label: "Gamma", status: "offline" },
        ],
      }));
    });

    expect(latest!.ready).toBe(true);
    expect(latest!.lanes.running.cards.map((c) => c.title)).toEqual(["Healthy A"]);
    expect(latest!.hostStates?.find((h) => h.serverId === "host-b")?.error).toContain("Client B unavailable");
    expect(latest!.hostStates?.find((h) => h.serverId === "host-c")?.connectionStatus).toBe("offline");

    shouldThrow = false;
    await act(async () => { await latest!.refresh(); });
    expect(latest!.lanes.running.cards.map((c) => c.title)).toEqual(["Healthy A", "Recovered B"]);
    expect(latest!.hostStates?.find((h) => h.serverId === "host-b")?.error).toBeNull();
  });

  it("aggregates sidebar counts across online hosts in scope", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const fakeB = createFakePaseo({ agents: [makeAgent({ id: "b1", status: "idle", requiresAttention: true }), makeAgent({ id: "b2", status: "running" })] });
    let counts: { needsInput: number; running: number; review: number; ready: boolean } | null = null;
    function Probe() {
      counts = useMultiHostTaskCounts({
        hosts: [
          { serverId: "host-a", label: "Alpha", status: "online" },
          { serverId: "host-b", label: "Beta", status: "online" },
        ],
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: (id) => (id === "host-a" ? fakeA.paseo : fakeB.paseo),
        review: true,
      });
      return null;
    }
    await act(async () => { root = create(React.createElement(Probe)); });
    expect(counts).toMatchObject({ ready: true, running: 2, review: 1 });
  });

  it("orders ties by (hostId, rawAgentId) rather than hostLabel, even with missing sort keys (AC8)", async () => {
    // host-z has label "Alpha" (lexically before "Zeta"), host-a has label "Zeta".
    // AC8 specifies (hostId, rawAgentId) tie-breaking, so host-a MUST come before host-z.
    // Both running agents have activeTurn: null (missing turnStartedAt -> POSITIVE_INFINITY sentinel).
    const fakeZ = createFakePaseo({
      agents: [
        makeAgent({ id: "t-1", title: "Z1", status: "running", activeTurn: null, updatedAt: at(10) }),
      ],
    });
    const fakeA = createFakePaseo({
      agents: [
        makeAgent({ id: "t-2", title: "A2", status: "running", activeTurn: null, updatedAt: at(10) }),
        makeAgent({ id: "t-1", title: "A1", status: "running", activeTurn: null, updatedAt: at(10) }),
      ],
    });

    let latest: MultiHostTasksHandle | null = null;
    function Probe() {
      latest = useMultiHostTasks({
        hosts: [
          { serverId: "host-z", label: "Alpha", status: "online" },
          { serverId: "host-a", label: "Zeta", status: "online" },
        ],
        selectedHostIds: "all",
        primaryHostId: "host-z",
        primaryPaseo: fakeZ.paseo,
        getClient: (id) => (id === "host-z" ? fakeZ.paseo : fakeA.paseo),
        options,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    expect(latest!.lanes.running.cards.map((c) => `${c.hostId}:${rawAgentId(c)}`)).toEqual([
      "host-a:t-1",
      "host-a:t-2",
      "host-z:t-1",
    ]);
  });

  it("breaks ties by (hostId, rawAgentId) when an active sort is applied to equal titles with differing timestamps (AC8)", async () => {
    const fakeZ = createFakePaseo({
      agents: [
        makeAgent({ id: "t-1", title: "Same Title", status: "running", activeTurn: { startedAt: at(1) } as never, updatedAt: at(1) }),
      ],
    });
    const fakeA = createFakePaseo({
      agents: [
        makeAgent({ id: "t-2", title: "Same Title", status: "running", activeTurn: { startedAt: at(5) } as never, updatedAt: at(5) }),
        makeAgent({ id: "t-1", title: "Same Title", status: "running", activeTurn: { startedAt: at(9) } as never, updatedAt: at(9) }),
      ],
    });

    let latest: MultiHostTasksHandle | null = null;
    function Probe() {
      latest = useMultiHostTasks({
        hosts: [
          { serverId: "host-z", label: "Alpha", status: "online" },
          { serverId: "host-a", label: "Zeta", status: "online" },
        ],
        selectedHostIds: "all",
        primaryHostId: "host-z",
        primaryPaseo: fakeZ.paseo,
        getClient: (id) => (id === "host-z" ? fakeZ.paseo : fakeA.paseo),
        options,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    const sorted = sortLaneCards(latest!.lanes, { key: "title", direction: "asc" }, Date.now());
    expect(sorted.running.cards.map((c) => `${c.hostId}:${rawAgentId(c)}`)).toEqual([
      "host-a:t-1",
      "host-a:t-2",
      "host-z:t-1",
    ]);
  });

  it("reports live ready and taskCount for online hosts outside the selected hostScope (AC2)", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const fakeB = createFakePaseo({
      agents: [
        makeAgent({ id: "b1", status: "running" }),
        makeAgent({ id: "b2", status: "idle", requiresAttention: true }),
      ],
    });

    let latest: MultiHostTasksHandle | null = null;
    function Probe() {
      latest = useMultiHostTasks({
        hosts: [
          { serverId: "host-a", label: "Alpha", status: "online" },
          { serverId: "host-b", label: "Beta", status: "online" },
        ],
        selectedHostIds: ["host-a"],
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: (id) => (id === "host-a" ? fakeA.paseo : fakeB.paseo),
        options,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    // Only A's cards are in the board lanes, but B's hostState has its real live count (2), not 0 / not-ready
    expect(latest!.byId.size).toBe(1);
    expect(latest!.hostStates.find((h) => h.serverId === "host-b")).toMatchObject({
      serverId: "host-b",
      connectionStatus: "online",
      ready: true,
      taskCount: 2,
    });
  });

  it("keeps colliding workspace/project grouping keys distinct across hosts and excludes provider subagents from counts (AC8)", async () => {
    const a1 = makeAgent({ id: "a1", workspaceId: "ws-1", status: "running" });
    const b1 = makeAgent({ id: "b1", workspaceId: "ws-1", status: "running" });
    const fakeA = createFakePaseo({
      agents: [a1],
      workspaces: [makeWorkspace({ id: "ws-1", projectId: "proj-1", projectDisplayName: "Proj Alpha" })],
      placements: { a1: makePlacement(a1, { projectKey: "proj-1", projectName: "Proj Alpha" }) },
    });
    const fakeB = createFakePaseo({
      agents: [b1],
      workspaces: [makeWorkspace({ id: "ws-1", projectId: "proj-1", projectDisplayName: "Proj Beta" })],
      placements: { b1: makePlacement(b1, { projectKey: "proj-1", projectName: "Proj Beta" }) },
    });

    registerHostRpc("host-a", {
      call: (async (def: { name?: string }) => {
        if (def?.name === "tasks.subagents") {
          return {
            subagents: [
              { id: "sub-a", parentAgentId: "a1", status: "running", title: "Sub A", createdAt: at(5), updatedAt: at(5) },
            ],
          };
        }
        return { ok: true };
      }) as unknown as HostRpcBridge["call"],
    });
    registerHostRpc("host-b", {
      call: (async (def: { name?: string }) => {
        if (def?.name === "tasks.subagents") {
          return {
            subagents: [
              { id: "sub-b", parentAgentId: "b1", status: "running", title: "Sub B", createdAt: at(6), updatedAt: at(6) },
            ],
          };
        }
        return { ok: true };
      }) as unknown as HostRpcBridge["call"],
    });

    let latest: MultiHostTasksHandle | null = null;
    let sidebarCounts: ReturnType<typeof useMultiHostTaskCounts> | null = null;
    const hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" as const },
      { serverId: "host-b", label: "Beta", status: "online" as const },
    ];
    function Probe() {
      latest = useMultiHostTasks({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: (id) => (id === "host-a" ? fakeA.paseo : fakeB.paseo),
        options,
      });
      sidebarCounts = useMultiHostTaskCounts({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: (id) => (id === "host-a" ? fakeA.paseo : fakeB.paseo),
        review: true,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    await act(async () => { await Promise.resolve(); });

    const wsKeyA = encodeHostEntityId("host-a", "ws-1");
    const wsKeyB = encodeHostEntityId("host-b", "ws-1");
    expect(latest!.workspaces).toHaveLength(2);
    const wsA = latest!.workspaces.find((w) => w.id === wsKeyA);
    const wsB = latest!.workspaces.find((w) => w.id === wsKeyB);
    expect(wsA?.projectId).toBe(encodeHostEntityId("host-a", "proj-1"));
    expect(wsB?.projectId).toBe(encodeHostEntityId("host-b", "proj-1"));

    // Provider subagents must not inflate running or total counts on board or sidebar
    expect(latest!.counts.running).toBe(2);
    expect(latest!.counts.needsInput).toBe(0);
    expect(latest!.counts.review).toBe(0);
    expect(sidebarCounts!.running).toBe(2);
    expect(sidebarCounts!.needsInput).toBe(0);
    expect(sidebarCounts!.review).toBe(0);
  });

  it("keeps host selector taskCount consistent (active only) whether a host is in scope or excluded when it has both active and Done tasks (AC2)", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const fakeB = createFakePaseo({
      agents: [
        makeAgent({ id: "b1", status: "running" }),
        makeAgent({ id: "b2", status: "idle", requiresAttention: true }),
        makeAgent({ id: "b-done-1", status: "idle", updatedAt: new Date(Date.now() - 60_000).toISOString() }),
        makeAgent({ id: "b-done-2", status: "idle", updatedAt: new Date(Date.now() - 120_000).toISOString() }),
      ],
    });

    const hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" as const },
      { serverId: "host-b", label: "Beta", status: "online" as const },
    ];
    let latest: MultiHostTasksHandle | null = null;
    function Probe({ selected }: { selected: "all" | string[] }) {
      latest = useMultiHostTasks({
        hosts,
        selectedHostIds: selected,
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: (id) => (id === "host-a" ? fakeA.paseo : fakeB.paseo),
        options: { ...options, doneWindow: "all" },
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe, { selected: "all" })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(latest!.lanes.done.cards).toHaveLength(2);
    const countInScope = latest!.hostStates.find((h) => h.serverId === "host-b")?.taskCount;

    await act(async () => { root!.update(React.createElement(Probe, { selected: ["host-a"] })); });
    await act(async () => { await Promise.resolve(); });
    const countOutOfScope = latest!.hostStates.find((h) => h.serverId === "host-b")?.taskCount;

    expect(countInScope).toBe(2);
    expect(countOutOfScope).toBe(2);
  });

  it("isolates a failed client lookup on an excluded online host so board error stays null while B's hostState carries the error (AC7)", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const hosts = [
      { serverId: "host-a", label: "Alpha", status: "offline" as const },
      { serverId: "host-b", label: "Beta", status: "online" as const },
    ];
    let latest: MultiHostTasksHandle | null = null;
    function Probe() {
      latest = useMultiHostTasks({
        hosts,
        selectedHostIds: ["host-a"],
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: (id) => {
          if (id === "host-b") throw new Error("Beta lookup failed");
          return fakeA.paseo;
        },
        options,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    await act(async () => { await Promise.resolve(); });

    expect(latest!.ready).toBe(true);
    expect(latest!.error).toBeNull();
    expect(latest!.byId.size).toBe(0);
    expect(latest!.hostStates.find((h) => h.serverId === "host-b")).toMatchObject({
      serverId: "host-b",
      connectionStatus: "online",
      ready: false,
      error: "Beta lookup failed",
    });
  });

  it("rebinds when a host's borrowed API is replaced without label/status change and recovers from transient lookup failures in board & sidebar (rv1-1)", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const fakeB1 = createFakePaseo({ agents: [makeAgent({ id: "b1", title: "Old B", status: "running" })] });
    const fakeB2 = createFakePaseo({
      agents: [
        makeAgent({ id: "b2", title: "New B", status: "running" }),
        makeAgent({ id: "b3", title: "New B 2", status: "running" }),
      ],
    });
    const disposeB1 = vi.fn();
    (fakeB1.paseo as unknown as { dispose?: () => void }).dispose = disposeB1;

    let currentB = fakeB1.paseo;
    const beforeRelease = vi.fn();
    const hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" as const },
      { serverId: "host-b", label: "Beta", status: "online" as const },
    ];

    let board: MultiHostTasksHandle | null = null;
    let sidebar: ReturnType<typeof useMultiHostTaskCounts> | null = null;
    function Probe({ tick }: { tick: number }) {
      void tick;
      board = useMultiHostTasks({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => currentB,
        options,
        beforeRelease,
      });
      sidebar = useMultiHostTaskCounts({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => currentB,
        review: true,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe, { tick: 0 })); });
    await act(async () => { await Promise.resolve(); });
    expect(board!.byId.get("host-b\u001fb1")?.title).toBe("Old B");
    expect(sidebar!.running).toBe(2);

    // Replace B's borrowed API without changing hosts summary -> rebinds, releases old sub without disposing API
    currentB = fakeB2.paseo;
    await act(async () => { root!.update(React.createElement(Probe, { tick: 1 })); });
    await act(async () => { await Promise.resolve(); });
    expect(beforeRelease).toHaveBeenCalledWith(fakeB1.paseo);
    expect(disposeB1).not.toHaveBeenCalled();
    expect(board!.byId.get("host-b\u001fb2")?.title).toBe("New B");
    expect(sidebar!.running).toBe(3);

    // Transient lookup failure on mount -> both board (on refresh) and sidebar (automatically) recover without label/status change
    act(() => { root!.unmount(); });
    let shouldThrow = true;
    function TransientProbe() {
      board = useMultiHostTasks({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => {
          if (shouldThrow) throw new Error("transient B failure");
          return fakeB2.paseo;
        },
        options,
      });
      sidebar = useMultiHostTaskCounts({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => {
          if (shouldThrow) throw new Error("transient B failure");
          return fakeB2.paseo;
        },
        review: true,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(TransientProbe)); });
    await act(async () => { await Promise.resolve(); });
    expect(sidebar!.running).toBe(1);

    shouldThrow = false;
    await act(async () => { await board!.refresh(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
    expect(board!.byId.get("host-b\u001fb2")?.title).toBe("New B");
    expect(sidebar!.running).toBe(3);
  });

  it("reports failed from onRefresh while an in-scope lookup fails and recovers to done when lookup succeeds (rv1-2)", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const fakeB = createFakePaseo({ agents: [makeAgent({ id: "b1", status: "running" })] });
    let failB = true;
    let failAll = false;
    const hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" as const },
      { serverId: "host-b", label: "Beta", status: "online" as const },
    ];
    let board: MultiHostTasksHandle | null = null;
    function Probe() {
      board = useMultiHostTasks({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => {
          if (failB || failAll) throw new Error("lookup failed");
          return fakeB.paseo;
        },
        options,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    await act(async () => { await Promise.resolve(); });

    const partialResult = await act(async () => board!.refresh());
    expect(partialResult).toBe("failed");
    expect(board!.byId.get("host-a\u001fa1")).toBeDefined();

    // All hosts failing lookup also returns "failed"
    failAll = true;
    function AllFailProbe() {
      board = useMultiHostTasks({
        hosts: [{ serverId: "host-a", label: "Alpha", status: "online" }, { serverId: "host-b", label: "Beta", status: "online" }],
        selectedHostIds: ["host-b"],
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => { throw new Error("all failed"); },
        options,
      });
      return null;
    }
    await act(async () => { root!.update(React.createElement(AllFailProbe)); });
    const allFailResult = await act(async () => board!.refresh());
    expect(allFailResult).toBe("failed");

    // Allow B to succeed and refresh -> returns "done" and recovers B
    failB = false;
    failAll = false;
    await act(async () => { root!.update(React.createElement(Probe)); });
    const recoveredResult = await act(async () => board!.refresh());
    await act(async () => { await Promise.resolve(); });
    expect(recoveredResult).toBe("done");
    expect(board!.byId.get("host-b\u001fb1")).toBeDefined();
  });

  it("reconciles subscriptions per host and isolates excluded-host count updates from in-scope lane cards (rv1-4)", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const fakeB = createFakePaseo({ agents: [makeAgent({ id: "b1", status: "running" })] });
    const beforeRelease = vi.fn();
    let aSubscribes = 0;
    const origSubA = fakeA.paseo.agents.subscribe.bind(fakeA.paseo.agents);
    fakeA.paseo.agents.subscribe = ((...args: Parameters<typeof origSubA>) => {
      aSubscribes += 1;
      return origSubA(...args);
    }) as typeof origSubA;

    let board: MultiHostTasksHandle | null = null;
    function Probe({ hosts, selected }: { hosts: Array<{ serverId: string; label: string; status: "online" | "offline" }>; selected: "all" | string[] }) {
      board = useMultiHostTasks({
        hosts,
        selectedHostIds: selected,
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => fakeB.paseo,
        options,
        beforeRelease,
      });
      return null;
    }

    const bothOnline = [
      { serverId: "host-a", label: "Alpha", status: "online" as const },
      { serverId: "host-b", label: "Beta", status: "online" as const },
    ];
    await act(async () => { root = create(React.createElement(Probe, { hosts: bothOnline, selected: "all" })); });
    await act(async () => { await Promise.resolve(); });
    const subCountAfterMount = aSubscribes;
    const releaseCountAfterMount = beforeRelease.mock.calls.filter(([api]) => api === fakeA.paseo).length;

    // Deselect B -> A must NOT be released or resubscribed
    await act(async () => { root!.update(React.createElement(Probe, { hosts: bothOnline, selected: ["host-a"] })); });
    await act(async () => { await Promise.resolve(); });
    expect(aSubscribes).toBe(subCountAfterMount);
    expect(beforeRelease.mock.calls.filter(([api]) => api === fakeA.paseo).length).toBe(releaseCountAfterMount);

    // Excluded B receives an attention update -> B's hostState taskCount updates, while A's lane cards keep exact object identity
    const cardsBefore = board!.lanes.running.cards;
    const cardABefore = cardsBefore[0];
    await act(async () => {
      fakeB.upsertAgent(makeAgent({ id: "b2", status: "idle", requiresAttention: true }));
    });
    await act(async () => { await Promise.resolve(); });
    expect(board!.hostStates.find((h) => h.serverId === "host-b")?.taskCount).toBe(2);
    expect(board!.lanes.running.cards).toBe(cardsBefore);
    expect(board!.lanes.running.cards[0]).toBe(cardABefore);

    // Disconnect B -> A must NOT be released or resubscribed
    await act(async () => {
      root!.update(React.createElement(Probe, {
        hosts: [
          { serverId: "host-a", label: "Alpha", status: "online" },
          { serverId: "host-b", label: "Beta", status: "offline" },
        ],
        selected: ["host-a"],
      }));
    });
    expect(aSubscribes).toBe(subCountAfterMount);
    expect(beforeRelease.mock.calls.filter(([api]) => api === fakeA.paseo).length).toBe(releaseCountAfterMount);

    // Single-host label-only update -> A must NOT be released or resubscribed
    await act(async () => {
      root!.update(React.createElement(Probe, {
        hosts: [{ serverId: "host-a", label: "Alpha", status: "online" }],
        selected: "all",
      }));
    });
    const singleSubCount = aSubscribes;
    const singleReleaseCount = beforeRelease.mock.calls.filter(([api]) => api === fakeA.paseo).length;
    await act(async () => {
      root!.update(React.createElement(Probe, {
        hosts: [{ serverId: "host-a", label: "Alpha Renamed", status: "online" }],
        selected: "all",
      }));
    });
    expect(aSubscribes).toBe(singleSubCount);
    expect(beforeRelease.mock.calls.filter(([api]) => api === fakeA.paseo).length).toBe(singleReleaseCount);
  });

  it("detects idle API replacement without a forced render and recovers an isolated sidebar after multiple failed retries (rv2-1)", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const fakeB1 = createFakePaseo({ agents: [makeAgent({ id: "b1", title: "Old Idle B", status: "running" })] });
    const fakeB2 = createFakePaseo({
      agents: [
        makeAgent({ id: "b2", title: "Failover B", status: "running" }),
        makeAgent({ id: "b3", title: "Failover B 2", status: "running" }),
      ],
    });

    let b1SubReleased = 0;
    const origListB1 = fakeB1.paseo.agents.list.bind(fakeB1.paseo.agents);
    fakeB1.paseo.agents.list = (async (...args: Parameters<typeof origListB1>) => {
      const res = await origListB1(...args);
      if (res.subscription) {
        const origRelease = res.subscription.release.bind(res.subscription);
        res.subscription.release = () => {
          b1SubReleased += 1;
          return origRelease();
        };
      }
      return res;
    }) as typeof origListB1;

    let currentB = fakeB1.paseo;
    const beforeRelease = vi.fn();
    const hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" as const },
      { serverId: "host-b", label: "Beta", status: "online" as const },
    ];
    let board: MultiHostTasksHandle | null = null;
    let sidebar: ReturnType<typeof useMultiHostTaskCounts> | null = null;
    function Probe() {
      board = useMultiHostTasks({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => currentB,
        options,
        beforeRelease,
      });
      sidebar = useMultiHostTaskCounts({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => currentB,
        review: true,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    await act(async () => { await Promise.resolve(); });
    expect(board!.byId.get("host-b\u001fb1")?.title).toBe("Old Idle B");
    expect(sidebar!.running).toBe(2);

    // Replace B's API WITHOUT calling root.update()
    currentB = fakeB2.paseo;
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await act(async () => { await Promise.resolve(); });
    expect(b1SubReleased).toBeGreaterThan(0);
    expect(beforeRelease).toHaveBeenCalledWith(fakeB1.paseo);
    expect(board!.byId.get("host-b\u001fb2")?.title).toBe("Failover B");
    expect(sidebar!.running).toBe(3);

    // Isolated sidebar: initial lookup fails AND first retry fails; later retry succeeds
    act(() => { root!.unmount(); });
    let bCalls = 0;
    function IsolatedSidebar() {
      sidebar = useMultiHostTaskCounts({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => {
          bCalls += 1;
          if (bCalls <= 2) throw new Error(`fail #${bCalls}`);
          return fakeB2.paseo;
        },
        review: true,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(IsolatedSidebar)); });
    await act(async () => { await Promise.resolve(); });
    expect(sidebar!.running).toBe(1);

    await vi.waitFor(() => {
      expect(sidebar!.running).toBe(3);
    });
  });

  it("awaits newly recovered store load during onRefresh on the same mounted board (rv2-2)", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const fakeB = createFakePaseo({ agents: [makeAgent({ id: "b1", title: "Recovered B", status: "running" })] });
    const releaseB = fakeB.holdReady();

    let failB = true;
    const hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" as const },
      { serverId: "host-b", label: "Beta", status: "online" as const },
    ];
    let board: MultiHostTasksHandle | null = null;
    function Probe() {
      board = useMultiHostTasks({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => {
          if (failB) throw new Error("B unavailable");
          return fakeB.paseo;
        },
        options,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    await act(async () => { await Promise.resolve(); });
    expect(board!.byId.get("host-b\u001fb1")).toBeUndefined();

    failB = false;
    let settled = false;
    let refreshPromise!: Promise<string>;
    act(() => {
      refreshPromise = board!.refresh().then((res) => {
        settled = true;
        return res;
      });
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(settled).toBe(false);

    await act(async () => {
      releaseB();
      await Promise.resolve();
    });
    const result = await act(async () => refreshPromise);
    expect(result).toBe("done");
    expect(board!.byId.get("host-b\u001fb1")?.title).toBe("Recovered B");
  });

  it("invalidates in-scope lane memo on silent ready store replacement and in-scope host label rename (rv2-4)", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const fakeB1 = createFakePaseo({ agents: [makeAgent({ id: "b1", title: "B1 Card", status: "running" })] });
    const fakeB2 = createFakePaseo({ agents: [makeAgent({ id: "b2", title: "Prewarmed B2 Card", status: "running" })] });

    // Pre-warm fakeB2 so its store is already ready and emits no new load event on swap
    let prewarm!: MultiHostTasksHandle;
    function Prewarm() {
      prewarm = useMultiHostTasks({
        hosts: [
          { serverId: "host-a", label: "Alpha", status: "online" },
          { serverId: "host-b", label: "Beta", status: "online" },
        ],
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => fakeB2.paseo,
        options,
      });
      return null;
    }
    let preRoot: ReactTestRenderer | null = null;
    await act(async () => { preRoot = create(React.createElement(Prewarm)); });
    await act(async () => { await Promise.resolve(); });
    expect(prewarm.byId.get("host-b\u001fb2")?.title).toBe("Prewarmed B2 Card");
    act(() => { preRoot?.unmount(); });

    let currentB = fakeB1.paseo;
    let board: MultiHostTasksHandle | null = null;
    function Probe({ label }: { label: string }) {
      board = useMultiHostTasks({
        hosts: [
          { serverId: "host-a", label: "Alpha", status: "online" },
          { serverId: "host-b", label, status: "online" },
        ],
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => currentB,
        options,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe, { label: "Beta" })); });
    await act(async () => { await Promise.resolve(); });
    expect(board!.lanes.running.cards.map((c) => c.title)).toContain("B1 Card");

    // Silent swap to already-ready fakeB2
    currentB = fakeB2.paseo;
    await act(async () => { root!.update(React.createElement(Probe, { label: "Beta" })); });
    expect(board!.lanes.running.cards.map((c) => c.title)).toContain("Prewarmed B2 Card");
    expect(board!.lanes.running.cards.map((c) => c.title)).not.toContain("B1 Card");

    // In-scope label rename updates hostLabel on cached cards
    await act(async () => { root!.update(React.createElement(Probe, { label: "Beta Renamed" })); });
    expect(board!.byId.get("host-b\u001fb2")?.hostLabel).toBe("Beta Renamed");
  });

  it("keeps probing after a one-shot discrepancy and across identical repeated errors (rv3-1)", async () => {
    vi.useFakeTimers();
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const fakeB1 = createFakePaseo({ agents: [makeAgent({ id: "b1", title: "B1", status: "running" })] });
    const fakeB2 = createFakePaseo({
      agents: [
        makeAgent({ id: "b2", title: "B2", status: "running" }),
        makeAgent({ id: "b3", title: "B3", status: "running" }),
      ],
    });

    let calls = 0;
    let mode: "stable-b1" | "one-shot-b2" | "stable-b2" = "stable-b1";
    const hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" as const },
      { serverId: "host-b", label: "Beta", status: "online" as const },
    ];
    let board: MultiHostTasksHandle | null = null;
    function Probe() {
      board = useMultiHostTasks({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => {
          calls += 1;
          if (mode === "one-shot-b2") {
            // Return fakeB2 once on the probe tick, then revert to fakeB1 for render
            mode = "stable-b1";
            return fakeB2.paseo;
          }
          return mode === "stable-b2" ? fakeB2.paseo : fakeB1.paseo;
        },
        options,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe)); });
    await act(async () => { await Promise.resolve(); });
    expect(board!.byId.get("host-b\u001fb1")?.title).toBe("B1");

    // One-shot discrepancy reverts before render -> probe must still schedule next tick
    mode = "one-shot-b2";
    await act(async () => { await vi.advanceTimersByTimeAsync(45); });
    expect(board!.byId.get("host-b\u001fb1")?.title).toBe("B1");

    // Now stably switch to fakeB2 without forcing a render -> next probe tick detects it
    mode = "stable-b2";
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    await act(async () => { await Promise.resolve(); });
    expect(calls).toBeGreaterThan(2);
    expect(board!.byId.get("host-b\u001fb2")?.title).toBe("B2");

    // Isolated sidebar with identical error strings on mount + first 2 retries, then recovery
    act(() => { root!.unmount(); });
    let sidebarCalls = 0;
    let sidebar: ReturnType<typeof useMultiHostTaskCounts> | null = null;
    function SidebarOnly() {
      sidebar = useMultiHostTaskCounts({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => {
          sidebarCalls += 1;
          if (sidebarCalls <= 3) throw new Error("identical error");
          return fakeB2.paseo;
        },
        review: true,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(SidebarOnly)); });
    await act(async () => { await Promise.resolve(); });
    expect(sidebar!.running).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    await act(async () => { await Promise.resolve(); });
    expect(sidebar!.running).toBe(3);
  });

  it("settles recovered-store Refresh on initial-load error and cancels/releases on unmount or deselection (rv3-2)", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" as const },
      { serverId: "host-b", label: "Beta", status: "online" as const },
    ];

    // Case A: initial-load error returns "failed" and releases temp subscription
    const fakeBErr = createFakePaseo({ agents: [makeAgent({ id: "b1", status: "running" })] });
    fakeBErr.failNextAgentList(() => true, "load boom");
    let bErrReleased = 0;
    const origListErr = fakeBErr.paseo.agents.list.bind(fakeBErr.paseo.agents);
    fakeBErr.paseo.agents.list = (async (...args: Parameters<typeof origListErr>) => {
      const res = await origListErr(...args);
      if (res.subscription) {
        const origRelease = res.subscription.release.bind(res.subscription);
        res.subscription.release = () => {
          bErrReleased += 1;
          return origRelease();
        };
      }
      return res;
    }) as typeof origListErr;

    let failB = true;
    let currentB = fakeBErr.paseo;
    let board: MultiHostTasksHandle | null = null;
    function Probe({ selected }: { selected: "all" | string[] }) {
      board = useMultiHostTasks({
        hosts,
        selectedHostIds: selected,
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => {
          if (failB) throw new Error("B unavailable");
          return currentB;
        },
        options,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(Probe, { selected: "all" })); });
    await act(async () => { await Promise.resolve(); });
    failB = false;
    const errRes = await act(async () => board!.refresh());
    expect(errRes).toBe("failed");
    expect(bErrReleased).toBeGreaterThan(0);

    // Case B: unmount while readiness is held -> resolves "superseded" and releases subscription
    act(() => { root!.unmount(); });
    const fakeBHold1 = createFakePaseo({ agents: [makeAgent({ id: "b1", status: "running" })] });
    const releaseHold1 = fakeBHold1.holdReady();
    let hold1Released = 0;
    const origListHold1 = fakeBHold1.paseo.agents.list.bind(fakeBHold1.paseo.agents);
    fakeBHold1.paseo.agents.list = (async (...args: Parameters<typeof origListHold1>) => {
      const res = await origListHold1(...args);
      if (res.subscription) {
        const origRelease = res.subscription.release.bind(res.subscription);
        res.subscription.release = () => {
          hold1Released += 1;
          return origRelease();
        };
      }
      return res;
    }) as typeof origListHold1;

    failB = true;
    currentB = fakeBHold1.paseo;
    await act(async () => { root = create(React.createElement(Probe, { selected: "all" })); });
    await act(async () => { await Promise.resolve(); });

    failB = false;
    let pUnmount!: Promise<string>;
    act(() => { pUnmount = board!.refresh(); });
    await act(async () => { await Promise.resolve(); });
    act(() => { root!.unmount(); });
    root = null;
    const unmountRes = await pUnmount;
    expect(unmountRes).toBe("superseded");
    expect(hold1Released).toBeGreaterThan(0);
    releaseHold1();

    // Case C: deselection while readiness is held -> resolves "superseded" and releases subscription
    const fakeBHold2 = createFakePaseo({ agents: [makeAgent({ id: "b1", status: "running" })] });
    const releaseHold2 = fakeBHold2.holdReady();
    let hold2Released = 0;
    const origListHold2 = fakeBHold2.paseo.agents.list.bind(fakeBHold2.paseo.agents);
    fakeBHold2.paseo.agents.list = (async (...args: Parameters<typeof origListHold2>) => {
      const res = await origListHold2(...args);
      if (res.subscription) {
        const origRelease = res.subscription.release.bind(res.subscription);
        res.subscription.release = () => {
          hold2Released += 1;
          return origRelease();
        };
      }
      return res;
    }) as typeof origListHold2;

    failB = true;
    currentB = fakeBHold2.paseo;
    await act(async () => { root = create(React.createElement(Probe, { selected: "all" })); });
    await act(async () => { await Promise.resolve(); });

    failB = false;
    let pDeselect!: Promise<string>;
    act(() => { pDeselect = board!.refresh(); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { root!.update(React.createElement(Probe, { selected: ["host-a"] })); });
    const deselectRes = await pDeselect;
    expect(deselectRes).toBe("superseded");
    expect(hold2Released).toBeGreaterThan(0);
    releaseHold2();
  });

  it("gates probing on visibility/activity, resumes immediately, and schedules no timer for primary-only or unmounted hooks (rv3-3)", async () => {
    vi.useFakeTimers();
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const fakeB1 = createFakePaseo({ agents: [makeAgent({ id: "b1", title: "B1", status: "running" })] });
    const fakeB2 = createFakePaseo({ agents: [makeAgent({ id: "b2", title: "B2 Resumed", status: "running" })] });

    const hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" as const },
      { serverId: "host-b", label: "Beta", status: "online" as const },
    ];
    let currentB = fakeB1.paseo;
    const getClientSpy = vi.fn(() => currentB);
    let board: MultiHostTasksHandle | null = null;
    function BoardProbe({ visible }: { visible: boolean }) {
      board = useMultiHostTasks({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: getClientSpy,
        options,
        visible,
      });
      return null;
    }

    // Hidden board: no probe lookups over 5s
    await act(async () => { root = create(React.createElement(BoardProbe, { visible: false })); });
    await act(async () => { await Promise.resolve(); });
    getClientSpy.mockClear();
    currentB = fakeB2.paseo;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(getClientSpy).not.toHaveBeenCalled();
    expect(board!.byId.get("host-b\u001fb2")).toBeUndefined();

    // Resume visible -> immediate lookup without waiting for timer
    await act(async () => { root!.update(React.createElement(BoardProbe, { visible: true })); });
    await act(async () => { await Promise.resolve(); });
    expect(getClientSpy).toHaveBeenCalled();
    expect(board!.byId.get("host-b\u001fb2")?.title).toBe("B2 Resumed");

    // Unmount -> no lookups over 5s
    act(() => { root!.unmount(); });
    root = null;
    getClientSpy.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(getClientSpy).not.toHaveBeenCalled();

    // Primary-only setup -> no timer scheduled and no remote lookups
    const primaryOnlySpy = vi.fn(() => fakeB1.paseo);
    function PrimaryOnly() {
      useMultiHostTasks({
        hosts: [{ serverId: "host-a", label: "Alpha", status: "online" }],
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: primaryOnlySpy,
        options,
        visible: true,
      });
      useMultiHostTaskCounts({
        hosts: [{ serverId: "host-a", label: "Alpha", status: "online" }],
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: primaryOnlySpy,
        review: true,
        active: true,
      });
      return null;
    }
    await act(async () => { root = create(React.createElement(PrimaryOnly)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(primaryOnlySpy).not.toHaveBeenCalled();

    // Sidebar inactive -> no retry lookups; resume active -> immediate recovery
    act(() => { root!.unmount(); });
    let failSidebarB = true;
    const sidebarSpy = vi.fn(() => {
      if (failSidebarB) throw new Error("offline");
      return fakeB2.paseo;
    });
    let sidebar: ReturnType<typeof useMultiHostTaskCounts> | null = null;
    function SidebarGate({ active }: { active: boolean }) {
      sidebar = useMultiHostTaskCounts({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: sidebarSpy,
        review: true,
        active,
      });
      return null;
    }
    await act(async () => { root = create(React.createElement(SidebarGate, { active: false })); });
    await act(async () => { await Promise.resolve(); });
    sidebarSpy.mockClear();
    failSidebarB = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(sidebarSpy).not.toHaveBeenCalled();
    expect(sidebar!.running).toBe(1);

    await act(async () => { root!.update(React.createElement(SidebarGate, { active: true })); });
    await act(async () => { await Promise.resolve(); });
    expect(sidebarSpy).toHaveBeenCalled();
    expect(sidebar!.running).toBe(2);
  });

  it("cancels and releases ready-replacement Refresh on deselection, client replacement, or unmount before held SDK op settles, and times out unready Refresh (rv4-1)", async () => {
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "a1", status: "running" })] });
    const hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" as const },
      { serverId: "host-b", label: "Beta", status: "online" as const },
    ];

    // Helper: prewarm fakeB via an independent sidebar, then start a held refresh on BoardProbe
    // before fakeB becomes BoardProbe's active subscription.
    async function setupHeldReadyRefresh() {
      const fakeB = createFakePaseo({ agents: [makeAgent({ id: "b1", title: "Warm B", status: "running" })] });
      const storeB = getStore(fakeB.paseo, "host-b");
      const origSubscribe = storeB.subscribe.bind(storeB);
      let tempSubReleased = 0;
      storeB.subscribe = ((listener, demand) => {
        const release = origSubscribe(listener, demand);
        if (!demand.board) return release;
        return () => {
          tempSubReleased += 1;
          release();
        };
      }) as typeof storeB.subscribe;

      const origList = fakeB.paseo.agents.list.bind(fakeB.paseo.agents);
      let holdNext = false;
      const heldResolvers: Array<() => void> = [];

      fakeB.paseo.agents.list = (async (...args: Parameters<typeof origList>) => {
        if (holdNext) {
          await new Promise<void>((resolve) => {
            heldResolvers.push(resolve);
          });
        }
        return origList(...args);
      }) as typeof origList;

      const releaseHeldOps = () => {
        holdNext = false;
        while (heldResolvers.length > 0) heldResolvers.shift()!();
      };

      // Prewarm fakeB in an isolated sidebar so its store is ready: true
      let warmRoot: ReactTestRenderer | null = null;
      function WarmSidebar() {
        useMultiHostTaskCounts({
          hosts,
          selectedHostIds: "all",
          primaryHostId: "host-a",
          primaryPaseo: fakeA.paseo,
          getClient: () => fakeB.paseo,
          review: true,
          active: false,
        });
        return null;
      }
      await act(async () => { warmRoot = create(React.createElement(WarmSidebar)); });
      await act(async () => { await Promise.resolve(); });

      let failB = true;
      let currentB = fakeB.paseo;
      let board: MultiHostTasksHandle | null = null;
      function BoardProbe({ selected, tick = 0 }: { selected: "all" | string[]; tick?: number }) {
        void tick;
        board = useMultiHostTasks({
          hosts,
          selectedHostIds: selected,
          primaryHostId: "host-a",
          primaryPaseo: fakeA.paseo,
          getClient: () => {
            if (failB) throw new Error("B unavailable");
            return currentB;
          },
          options,
          visible: false,
        });
        return null;
      }

      await act(async () => { root = create(React.createElement(BoardProbe, { selected: "all" })); });
      await act(async () => { await Promise.resolve(); });

      // Recover B and hold its refresh SDK op before B becomes BoardProbe's active subscription
      failB = false;
      holdNext = true;
      tempSubReleased = 0;
      let pRefresh!: Promise<string>;
      act(() => { pRefresh = board!.refresh(); });
      await Promise.resolve();

      return {
        pRefresh,
        BoardProbe,
        setCurrentB: (next: typeof fakeB.paseo) => { currentB = next; },
        getTempSubReleased: () => tempSubReleased,
        releaseHeldOps: releaseHeldOps!,
        cleanupWarm: () => { act(() => { warmRoot?.unmount(); }); },
      };
    }

    // (a) Deselect B while ready-replacement refresh is held
    {
      const ctx = await setupHeldReadyRefresh();
      await act(async () => { root!.update(React.createElement(ctx.BoardProbe, { selected: ["host-a"] })); });
      const res = await ctx.pRefresh;
      expect(res).toBe("superseded");
      expect(ctx.getTempSubReleased()).toBeGreaterThan(0);
      ctx.releaseHeldOps();
      ctx.cleanupWarm();
      act(() => { root?.unmount(); });
      root = null;
    }

    // (b) Replace B's client while ready-replacement refresh is held
    {
      const ctx = await setupHeldReadyRefresh();
      const fakeB2 = createFakePaseo({ agents: [makeAgent({ id: "b2", title: "B2", status: "running" })] });
      ctx.setCurrentB(fakeB2.paseo);
      await act(async () => { root!.update(React.createElement(ctx.BoardProbe, { selected: "all", tick: 1 })); });
      const res = await ctx.pRefresh;
      expect(res).toBe("superseded");
      expect(ctx.getTempSubReleased()).toBeGreaterThan(0);
      ctx.releaseHeldOps();
      ctx.cleanupWarm();
      act(() => { root?.unmount(); });
      root = null;
    }

    // (c) Unmount while ready-replacement refresh is held
    {
      const ctx = await setupHeldReadyRefresh();
      act(() => { root!.unmount(); });
      root = null;
      const res = await ctx.pRefresh;
      expect(res).toBe("superseded");
      expect(ctx.getTempSubReleased()).toBeGreaterThan(0);
      ctx.releaseHeldOps();
      ctx.cleanupWarm();
    }

    // (d) Direct timeout-path assertion for the not-ready branch using fake timers
    vi.useFakeTimers();
    const fakeBTimeout = createFakePaseo({ agents: [makeAgent({ id: "b1", status: "running" })] });
    const releaseHold = fakeBTimeout.holdReady();
    let timeoutReleased = 0;
    const origListTimeout = fakeBTimeout.paseo.agents.list.bind(fakeBTimeout.paseo.agents);
    fakeBTimeout.paseo.agents.list = (async (...args: Parameters<typeof origListTimeout>) => {
      const res = await origListTimeout(...args);
      if (res.subscription) {
        const origRelease = res.subscription.release.bind(res.subscription);
        res.subscription.release = () => {
          timeoutReleased += 1;
          return origRelease();
        };
      }
      return res;
    }) as typeof origListTimeout;

    let failTimeoutB = true;
    let boardTimeout: MultiHostTasksHandle | null = null;
    function TimeoutProbe() {
      boardTimeout = useMultiHostTasks({
        hosts,
        selectedHostIds: "all",
        primaryHostId: "host-a",
        primaryPaseo: fakeA.paseo,
        getClient: () => {
          if (failTimeoutB) throw new Error("B offline");
          return fakeBTimeout.paseo;
        },
        options,
        visible: false,
      });
      return null;
    }

    await act(async () => { root = create(React.createElement(TimeoutProbe)); });
    await act(async () => { await Promise.resolve(); });
    failTimeoutB = false;
    let pTimeout!: Promise<string>;
    act(() => { pTimeout = boardTimeout!.refresh(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    const timeoutRes = await pTimeout;
    expect(timeoutRes).toBe("failed");
    expect(timeoutReleased).toBeGreaterThan(0);
    releaseHold();
  });
});
