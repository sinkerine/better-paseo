import React, { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TASKS_SETTINGS } from "../../shared/tasks-settings";
import { createFakePaseo, makeAgent } from "./helpers/fake-paseo";
import { deviceTasksStore } from "../../client/tasks/device-preferences";
import { deviceBoardPreferences } from "../../client/tasks/device-store";
import { TasksSidebarEntry } from "../../client/tasks/board/sidebar-entry";
import { lastBoardParams, rememberBoardParams } from "../../client/tasks/board/params";
import { hasTasksHold } from "../../client/tasks/data";
import { resetBoardPrefetch } from "../../client/tasks/board/prefetch";

const mockState = vi.hoisted(() => ({
  hosts: [] as Array<{ serverId: string; label: string; status: "online" | "offline" | "connecting" | "error" | "idle" }>,
  primaryPaseo: null as unknown,
  clients: new Map<string, unknown>(),
  getClientCalls: [] as string[],
}));

vi.mock("react-native", () => import("./helpers/rn-mock"));
vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => mockState.primaryPaseo,
  useHosts: () => mockState.hosts,
  getPaseoClient: (id: string) => {
    mockState.getClientCalls.push(id);
    const client = mockState.clients.get(id);
    if (!client) throw new Error(`Missing client ${id}`);
    return client;
  },
  useSettings: () => ({ status: "ready", values: DEFAULT_TASKS_SETTINGS }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SidebarRow: (props: Record<string, unknown> & { trailing?: React.ReactNode }) =>
    React.createElement("SidebarRow", props, props.trailing),
}));
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Icon: (props: Record<string, unknown>) => React.createElement("Icon", props),
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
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
} as unknown as Parameters<typeof TasksSidebarEntry>[0]["theme"];

function textOf(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" || typeof child === "number" ? String(child) : textOf(child)))
    .join(" ");
}

describe("multi-host sidebar counts & prefetch (AC9)", () => {
  let root: ReactTestRenderer | null = null;
  const holder = globalThis as Record<string, unknown>;

  afterEach(() => {
    act(() => { root?.unmount(); });
    root = null;
    resetBoardPrefetch();
    mockState.getClientCalls = [];
    rememberBoardParams("host-a", { ...lastBoardParams("host-a"), providers: [] });
    delete holder.__betterPaseoDeviceTasksV3;
    delete holder.__betterPaseoDeviceTasksStorageForTests;
    delete holder.__rnMockOS;
  });

  it("aggregates sidebar counts across online hosts in hostScope and warms online hosts on intent", async () => {
    holder.__rnMockOS = "web";
    let stored = JSON.stringify(deviceBoardPreferences(DEFAULT_TASKS_SETTINGS.board));
    holder.__betterPaseoDeviceTasksStorageForTests = {
      read: () => stored,
      write: (value: string) => { stored = value; },
    };
    deviceTasksStore().load(deviceBoardPreferences(DEFAULT_TASKS_SETTINGS.board));

    const fakeA = createFakePaseo({
      agents: [makeAgent({ id: "a1", status: "running" })],
    });
    const fakeB = createFakePaseo({
      agents: [
        makeAgent({ id: "b1", status: "running" }),
        makeAgent({ id: "b2", status: "idle", requiresAttention: true }),
        makeAgent({ id: "b3", status: "idle", requiresAttention: true, pendingPermissions: [{ requestId: "p1", kind: "tool", title: "Allow?", summary: null, actions: [] }] as never }),
      ],
    });
    mockState.primaryPaseo = fakeA.paseo;
    mockState.clients = new Map([["host-a", fakeA.paseo], ["host-b", fakeB.paseo]]);
    mockState.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
    ];

    const renderEntry = () =>
      React.createElement(TasksSidebarEntry, {
        host: { id: "host-a", label: "Alpha" },
        theme,
        layout: { compact: false, platform: "web" },
        openScreen: vi.fn(),
        openPopover: vi.fn(),
        currentScreen: null,
      });

    await act(async () => { root = create(renderEntry()); });
    await act(async () => { await Promise.resolve(); });

    const needsInputCount = root!.root.findAll((node) => node.props.testID === "sidebar-count-needs_input");
    const runningCount = root!.root.findAll((node) => node.props.testID === "sidebar-count-running");
    const reviewCount = root!.root.findAll((node) => node.props.testID === "sidebar-count-review");
    expect(textOf(needsInputCount[0]!).trim()).toBe("1");
    expect(textOf(runningCount[0]!).trim()).toBe("2");
    expect(textOf(reviewCount[0]!).trim()).toBe("1");

    // Scope down to host-a only -> counts update live and host-b is NOT warmed on hover/focus
    await act(async () => { await deviceTasksStore().update({ hostScope: ["host-a"] }); });
    expect(textOf(root!.root.findAll((node) => node.props.testID === "sidebar-count-running")[0]!).trim()).toBe("1");
    expect(root!.root.findAll((node) => node.props.testID === "sidebar-count-review")).toHaveLength(0);
    expect(root!.root.findAll((node) => node.props.testID === "sidebar-count-needs_input")).toHaveLength(0);

    const rowWrapper = root!.root.find((node) => typeof node.props.onFocus === "function");
    act(() => { rowWrapper.props.onFocus(); });
    expect(hasTasksHold(fakeA.paseo, "intent", "host-a")).toBe(true);
    expect(hasTasksHold(fakeB.paseo, "intent", "host-b")).toBe(false);

    // Restore "all" and trigger focus intent -> warms both host-a and host-b
    await act(async () => { await deviceTasksStore().update({ hostScope: "all" }); });
    act(() => { rowWrapper.props.onFocus(); });
    expect(hasTasksHold(fakeA.paseo, "intent", "host-a")).toBe(true);
    expect(hasTasksHold(fakeB.paseo, "intent", "host-b")).toBe(true);

    // Host B disconnects -> counts drop live to host-a only
    mockState.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "offline" },
    ];
    await act(async () => { root!.update(renderEntry()); });
    expect(textOf(root!.root.findAll((node) => node.props.testID === "sidebar-count-running")[0]!).trim()).toBe("1");
    expect(root!.root.findAll((node) => node.props.testID === "sidebar-count-needs_input")).toHaveLength(0);

    // Host B reconnects -> counts update live back to merged totals
    mockState.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
    ];
    await act(async () => { root!.update(renderEntry()); });
    await act(async () => { await Promise.resolve(); });
    expect(textOf(root!.root.findAll((node) => node.props.testID === "sidebar-count-needs_input")[0]!).trim()).toBe("1");
    expect(textOf(root!.root.findAll((node) => node.props.testID === "sidebar-count-running")[0]!).trim()).toBe("2");
    expect(textOf(root!.root.findAll((node) => node.props.testID === "sidebar-count-review")[0]!).trim()).toBe("1");
  });

  it("tracks hidden tasks across both hosts under an active filter and does not warm an offline host in scope (AC9)", async () => {
    holder.__rnMockOS = "web";
    let stored = JSON.stringify(deviceBoardPreferences(DEFAULT_TASKS_SETTINGS.board));
    holder.__betterPaseoDeviceTasksStorageForTests = {
      read: () => stored,
      write: (value: string) => { stored = value; },
    };
    deviceTasksStore().load(deviceBoardPreferences(DEFAULT_TASKS_SETTINGS.board));
    rememberBoardParams("host-a", { ...lastBoardParams("host-a"), providers: ["codex"] });

    const fakeA = createFakePaseo({
      agents: [makeAgent({ id: "a-claude", provider: "claude", status: "running" })],
    });
    const fakeB = createFakePaseo({
      agents: [makeAgent({ id: "b-claude", provider: "claude", status: "running" })],
    });
    const fakeC = createFakePaseo({
      agents: [makeAgent({ id: "c-claude", provider: "claude", status: "running" })],
    });
    mockState.primaryPaseo = fakeA.paseo;
    mockState.clients = new Map([
      ["host-a", fakeA.paseo],
      ["host-b", fakeB.paseo],
      ["host-c", fakeC.paseo],
    ]);
    mockState.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
      { serverId: "host-c", label: "Gamma", status: "offline" },
    ];

    await act(async () => {
      root = create(
        React.createElement(TasksSidebarEntry, {
          host: { id: "host-a", label: "Alpha" },
          theme,
          layout: { compact: false, platform: "web" },
          openScreen: vi.fn(),
          openPopover: vi.fn(),
          currentScreen: null,
        }),
      );
    });
    await act(async () => { await Promise.resolve(); });

    // Hidden list includes filtered tasks from both online hosts
    const hiddenComp = root!.root.find((node) => Array.isArray(node.props.tasks) && node.props.tasks.length > 0 && typeof node.props.onClearFilters === "function");
    expect(hiddenComp.props.tasks.map((t: { hostId?: string }) => t.hostId).sort()).toEqual(["host-a", "host-b"]);
    expect(root!.root.findAll((node) => node.props.testID === "sidebar-count-running")).toHaveLength(0);

    // Triggering intent warms online hosts A & B, but does NOT warm offline host C even though hostScope is "all"
    mockState.getClientCalls = [];
    const rowWrapper = root!.root.find((node) => typeof node.props.onFocus === "function");
    act(() => { rowWrapper.props.onFocus(); });
    expect(hasTasksHold(fakeA.paseo, "intent", "host-a")).toBe(true);
    expect(hasTasksHold(fakeB.paseo, "intent", "host-b")).toBe(true);
    expect(hasTasksHold(fakeC.paseo, "intent", "host-c")).toBe(false);
    expect(mockState.getClientCalls).not.toContain("host-c");
  });
});
