import React, { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TASKS_SETTINGS } from "../../shared/tasks-settings";
import { createFakePaseo, makeAgent, makePlacement, makeWorkspace, at } from "./helpers/fake-paseo";
import { TasksBoardScreen } from "../../client/tasks/board/board-screen";
import { deviceTasksStore } from "../../client/tasks/device-preferences";
import { deviceBoardPreferences } from "../../client/tasks/device-store";
import { registerHostRpc, resetHostRpcForTests, type HostRpcBridge } from "../../client/tasks/host-rpc";
import { forgetCarried } from "../../client/tasks/board/carry";
import { lastBoardParams } from "../../client/tasks/board/params";

const mockEnv = vi.hoisted(() => ({
  hosts: [] as Array<{ serverId: string; label: string; status: "online" | "offline" | "connecting" | "error" | "idle" }>,
  primaryPaseo: null as unknown,
  clients: new Map<string, unknown>(),
  throwClient: new Set<string>(),
  primaryRpc: vi.fn(async (_def: unknown, _input: unknown) => ({ ok: true, results: [], entries: [], capabilities: { stop: true, read: true }, stops: [], turns: [], version: "1", subagents: [], reads: [], unreads: [], origins: [], labels: null, icons: [] })),
  settingsUpdate: vi.fn(),
  toastError: vi.fn(),
  toastShow: vi.fn(),
  openAgent: vi.fn(),
}));

vi.mock("react-native", async () => {
  const actual = await import("./helpers/rn-mock");
  return {
    ...actual,
    AppState: {
      currentState: "active",
      addEventListener: () => ({ remove: () => {} }),
    },
  };
});
vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => mockEnv.primaryPaseo,
  useHosts: () => mockEnv.hosts,
  getPaseoClient: (id: string) => {
    if (mockEnv.throwClient.has(id)) throw new Error(`Host ${id} unavailable`);
    const client = mockEnv.clients.get(id);
    if (!client) throw new Error(`Missing client ${id}`);
    return client;
  },
  useSettings: () => ({ status: "ready", values: DEFAULT_TASKS_SETTINGS, update: mockEnv.settingsUpdate }),
  useRpc: () => (input: unknown) => mockEnv.primaryRpc(undefined, input),
}));
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Icon: (props: Record<string, unknown>) => React.createElement("Icon", props),
  useToast: () => ({ show: mockEnv.toastShow, error: mockEnv.toastError }),
  copyText: vi.fn(async () => {}),
  FlatList: (props: Record<string, unknown>) => {
    const data = (props.data as unknown[] | undefined) ?? [];
    const render = props.renderItem as ((info: { item: unknown; index: number }) => React.ReactNode) | undefined;
    const keyExtractor = props.keyExtractor as ((item: unknown, index: number) => string) | undefined;
    return React.createElement(
      "FlatList",
      props,
      data.length > 0 && render
        ? data.map((item, index) => React.createElement(React.Fragment, { key: keyExtractor ? keyExtractor(item, index) : String(index) }, render({ item, index })))
        : (props.ListEmptyComponent as React.ReactNode),
      props.ListFooterComponent as React.ReactNode,
    );
  },
  ScrollView: (props: Record<string, unknown> & { children?: React.ReactNode }) => React.createElement("ScrollView", props, props.children),
  TextInput: (props: Record<string, unknown>) => React.createElement("TextInput", props),
  Modal: Object.assign(
    (props: Record<string, unknown> & { children?: React.ReactNode }) => React.createElement("Modal", props, props.children),
    { Content: (props: Record<string, unknown> & { children?: React.ReactNode }) => React.createElement("ModalContent", props, props.children) },
  ),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SidebarRow: (props: Record<string, unknown>) => React.createElement("SidebarRow", props),
}));

const theme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f5f5f5",
    surface2: "#eeeeee",
    border: "#dddddd",
    foreground: "#111111",
    foregroundMuted: "#666666",
    accent: "#0066ff",
    accentForeground: "#ffffff",
    statusDanger: "#cc0000",
    statusSuccess: "#00aa00",
    statusWarning: "#ff9900",
  },
} as unknown as Parameters<typeof TasksBoardScreen>[0]["theme"];

function textOf(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" || typeof child === "number" ? String(child) : textOf(child)))
    .join(" ");
}

describe("TasksBoardScreen -> useBoard multi-host entry paths (AC1-AC7, AC10)", () => {
  let root: ReactTestRenderer | null = null;
  const holder = globalThis as Record<string, unknown>;

  afterEach(() => {
    act(() => { root?.unmount(); });
    root = null;
    resetHostRpcForTests();
    forgetCarried();
    delete holder.__betterPaseoDeviceTasksV3;
    delete holder.__betterPaseoDeviceTasksStorageForTests;
    delete holder.__rnMockOS;
    mockEnv.throwClient.clear();
    mockEnv.primaryRpc.mockClear();
    mockEnv.settingsUpdate.mockClear();
    mockEnv.toastError.mockClear();
    mockEnv.toastShow.mockClear();
    mockEnv.openAgent.mockClear();
  });

  function setupStorage(initialScope: "all" | string[] = "all", os: "web" | "ios" = "web") {
    holder.__rnMockOS = os;
    const prefs = { ...deviceBoardPreferences(DEFAULT_TASKS_SETTINGS.board), hostScope: initialScope };
    let stored = JSON.stringify(prefs);
    holder.__betterPaseoDeviceTasksStorageForTests = {
      read: () => stored,
      write: (value: string) => { stored = value; },
    };
    deviceTasksStore().load(prefs);
  }

  function wrapPaseo(fake: ReturnType<typeof createFakePaseo>) {
    const origRef = fake.paseo.agents.ref.bind(fake.paseo.agents);
    (fake.paseo.agents as { ref: (id: string) => unknown }).ref = (id: string) => {
      const ref = origRef(id) as unknown as Record<string, unknown>;
      const timeline = (ref.timeline as Record<string, unknown>) ?? {};
      return {
        ...ref,
        timeline: {
          ...timeline,
          subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
          refetch: async (opts?: unknown) => {
            fake.calls.push({ method: "agents.ref.timeline.refetch", input: { agentId: id, ...(opts as object) } });
            return { items: [] };
          },
        },
      };
    };
    return fake;
  }

  function renderScreen(compact = false, params: Record<string, string> = {}) {
    return React.createElement(TasksBoardScreen, {
      host: { id: "host-a", label: "Alpha" },
      theme,
      layout: { compact, platform: compact ? "ios" : "web" },
      params,
      navigation: {
        openAgent: mockEnv.openAgent,
        openWorkspace: vi.fn(),
      },
    });
  }

  function layOut(width: number) {
    const laidOut = new Set<unknown>();
    for (let pass = 0; pass < 4; pass++) {
      const views = root!.root.findAll(
        (node) =>
          (node.type as unknown) === "View" &&
          node.props.testID !== "lane-width-measure" &&
          node.props.testID !== "filter-bar" &&
          typeof node.props.onLayout === "function" &&
          !laidOut.has(node.props.onLayout),
      );
      if (!views.length) break;
      act(() => {
        for (const view of views) {
          laidOut.add(view.props.onLayout);
          view.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width, height: 900 } } });
        }
      });
    }
  }

  function renderedCardTitles(): string[] {
    return root!.root
      .findAll((n) => typeof n.props.testID === "string" && n.props.testID === "task-card-title")
      .map((n) => textOf(n).trim());
  }

  it("renders default merged view (AC1), desktop Host menu selection & clear (AC2), no TASKS_SETTINGS write (AC3), badges & host search (AC4), openAgent/loadMoreDone/refresh (AC5), and offline empty state (AC7)", async () => {
    setupStorage("all", "web");
    const nowMs = Date.now();
    const doneA = Array.from({ length: 55 }, (_, i) => makeAgent({ id: `done-a-${i}`, title: `Done A ${i}`, status: "idle", updatedAt: new Date(nowMs - (i + 1) * 60_000).toISOString() }));
    const doneB = Array.from({ length: 55 }, (_, i) => makeAgent({ id: `done-b-${i}`, title: `Done B ${i}`, status: "idle", updatedAt: new Date(nowMs - (i + 1) * 60_000).toISOString() }));
    const a1 = makeAgent({ id: "a1", title: "First Task", status: "running", updatedAt: at(10) });
    const b1 = makeAgent({ id: "b1", title: "Second Task", status: "running", updatedAt: at(11) });
    const fakeA = wrapPaseo(createFakePaseo({
      withLabelsAndIcons: true,
      agents: [a1, ...doneA],
      workspaces: [makeWorkspace({ id: "ws-a1", projectId: "proj-a" })],
      projects: [{ id: "proj-a", projectKey: "project-a1", displayName: "Proj A", rootPath: "/Users/dev/code/project-a1", icon: null } as never],
      projectIcons: { "proj-a": { data: "iVBOR", mimeType: "image/png" } },
    }));
    const fakeB = wrapPaseo(createFakePaseo({
      withLabelsAndIcons: true,
      agents: [b1, ...doneB],
      workspaces: [makeWorkspace({ id: "ws-b1", projectId: "proj-b" })],
      projects: [{ id: "proj-b", projectKey: "project-b1", displayName: "Proj B", rootPath: "/Users/dev/code/project-b1", icon: null } as never],
      projectIcons: { "proj-b": { data: "iVBOR", mimeType: "image/png" } },
    }));
    mockEnv.primaryPaseo = fakeA.paseo;
    mockEnv.clients = new Map([["host-a", fakeA.paseo], ["host-b", fakeB.paseo]]);
    mockEnv.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
    ];

    await act(async () => { root = create(renderScreen(false)); });
    await act(async () => { await Promise.resolve(); });
    layOut(2400);

    // AC1: Default "All hosts" merged view shows both hosts' tasks
    expect(renderedCardTitles()).toContain("First Task");
    expect(renderedCardTitles()).toContain("Second Task");

    // AC4: Per-card host badges are rendered when >1 host is visible
    expect(root!.root.findAll((n) => n.props.testID === "task-card-host-badge").length).toBeGreaterThanOrEqual(2);

    // AC4: Host-label search matches Beta's card and hides Alpha's
    const searchGroup = root!.root.findByProps({ testID: "desktop-toolbar-search" });
    const searchInput = searchGroup.findAll((n) => typeof n.props.onChangeText === "function")[0]!;
    act(() => { searchInput.props.onChangeText("Beta"); });
    expect(renderedCardTitles()).toContain("Second Task");
    expect(renderedCardTitles()).not.toContain("First Task");
    act(() => { searchInput.props.onChangeText(""); });
    expect(renderedCardTitles()).toContain("First Task");

    // AC5: Project icon request for Beta's card reaches fakeB with raw projectId "proj-b" and never fakeA
    expect(fakeB.calls.some((c) => c.method === "projects.icon" && (c.input as { projectId?: string }).projectId === "proj-b")).toBe(true);
    expect(fakeA.calls.some((c) => c.method === "projects.icon" && (c.input as { projectId?: string }).projectId === "proj-b")).toBe(false);

    // AC4: Invoking filter-host from a card's context menu scopes the board to that host and updates lanes
    const betaCardForMenu = root!.root.findAll((n) => n.props.card?.title === "Second Task" && typeof n.props.onDetails === "function")[0]!;
    await act(async () => { betaCardForMenu.props.onDetails(betaCardForMenu.props.card); });
    await act(async () => { await Promise.resolve(); });
    // AC5: First-prompt head read (direction: "after") and tail read (direction: "tail") for Beta's card reach fakeB with raw agentId "b1" and never fakeA
    expect(
      fakeB.calls.some((c) => {
        const input = c.input as { agentId?: string; direction?: string; projection?: string } | undefined;
        return c.method === "agents.ref.timeline.refetch" && input?.agentId === "b1" && input?.direction === "after" && input?.projection === "projected";
      }),
    ).toBe(true);
    expect(
      fakeB.calls.some((c) => {
        const input = c.input as { agentId?: string; direction?: string; projection?: string } | undefined;
        return c.method === "agents.ref.timeline.refetch" && input?.agentId === "b1" && input?.direction === "tail" && input?.projection === "projected";
      }),
    ).toBe(true);
    expect(fakeA.calls.some((c) => c.method === "agents.ref.timeline.refetch" && (c.input as { agentId?: string }).agentId === "b1")).toBe(false);
    const detailWithMenu = root!.root.findAll((n) => typeof n.props.onMenu === "function")[0]!;
    act(() => { detailWithMenu.props.onMenu(betaCardForMenu.props.card.id, { x: 100, y: 100 }); });
    const cardMenu = root!.root.findByProps({ testID: "task-card-menu" });
    const filterParentItem = cardMenu.findByProps({ accessibilityRole: "menuitem", accessibilityLabel: "Filter" });
    act(() => { filterParentItem.props.onPress(); });
    const filterHostItem = cardMenu.findByProps({ accessibilityRole: "menuitem", accessibilityLabel: "Only this host" });
    await act(async () => { filterHostItem.props.onPress(); });
    expect(deviceTasksStore().snapshot().values?.hostScope).toEqual(["host-b"]);
    expect(renderedCardTitles()).toContain("Second Task");
    expect(renderedCardTitles()).not.toContain("First Task");
    // Toggle filter-host again to restore both hosts
    const detailAfterFilter = root!.root.findAll((n) => typeof n.props.onMenu === "function")[0]!;
    act(() => { detailAfterFilter.props.onMenu(betaCardForMenu.props.card.id, { x: 100, y: 100 }); });
    const cardMenu2 = root!.root.findByProps({ testID: "task-card-menu" });
    const unfilterParentItem = cardMenu2.findByProps({ accessibilityRole: "menuitem", accessibilityLabel: "Filter" });
    act(() => { unfilterParentItem.props.onPress(); });
    const unfilterHostItem = cardMenu2.findByProps({ accessibilityRole: "menuitem", accessibilityLabel: "Only this host" });
    await act(async () => { unfilterHostItem.props.onPress(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(deviceTasksStore().snapshot().values?.hostScope).toBe("all");
    expect(renderedCardTitles()).toContain("First Task");
    expect(renderedCardTitles()).toContain("Second Task");

    // AC5: Clicking Open on Beta's card calls openAgent({ agentId: "b1", serverId: "host-b" })
    const betaCard = root!.root.findAll((n) => n.props.card?.title === "Second Task" && typeof n.props.onOpen === "function")[0]!;
    act(() => { betaCard.props.onOpen(betaCard.props.card.id); });
    expect(mockEnv.openAgent).toHaveBeenCalledWith({ agentId: "b1", serverId: "host-b" });

    // AC5: loadMoreDone fans out unconditionally to both hosts with hasMore
    const loadMoreBtn = root!.root.findAll((n) => n.props.testID === "load-more-button")[0]!;
    expect(loadMoreBtn).toBeDefined();
    const aListBefore = fakeA.calls.filter((c) => c.method === "agents.list").length;
    const bListBefore = fakeB.calls.filter((c) => c.method === "agents.list").length;
    await act(async () => { loadMoreBtn.props.onPress(); });
    expect(fakeA.calls.filter((c) => c.method === "agents.list").length).toBeGreaterThan(aListBefore);
    expect(fakeB.calls.filter((c) => c.method === "agents.list").length).toBeGreaterThan(bListBefore);

    // AC5: Refresh fans out to both stores
    const aRefreshBefore = fakeA.calls.filter((c) => c.method === "agents.list").length;
    const bRefreshBefore = fakeB.calls.filter((c) => c.method === "agents.list").length;
    const moreBtn = root!.root.findByProps({ testID: "desktop-toolbar-more" });
    act(() => { moreBtn.props.onPress(); });
    const refreshItem = root!.root.findByProps({ accessibilityRole: "menuitem", accessibilityLabel: "Refresh tasks" });
    await act(async () => { refreshItem.props.onPress(); });
    expect(fakeA.calls.filter((c) => c.method === "agents.list").length).toBeGreaterThan(aRefreshBefore);
    expect(fakeB.calls.filter((c) => c.method === "agents.list").length).toBeGreaterThan(bRefreshBefore);

    // AC2 & AC3: Open desktop Host menu and click Alpha's row -> selects ["host-a"], hides badges, shows B's live count, never writes TASKS_SETTINGS
    const hostBtn = root!.root.findByProps({ testID: "filter-bar-host" });
    act(() => { hostBtn.props.onPress(); });
    const hostMenu = root!.root.findByProps({ testID: "host-filter-menu" });
    const alphaRow = hostMenu.findAll((n) => typeof n.props.onPress === "function" && textOf(n).includes("Alpha")).at(-1)!;
    await act(async () => { alphaRow.props.onPress(); });
    expect(deviceTasksStore().snapshot().values?.hostScope).toEqual(["host-a"]);
    expect(mockEnv.settingsUpdate).not.toHaveBeenCalled();
    expect(renderedCardTitles()).toContain("First Task");
    expect(renderedCardTitles()).not.toContain("Second Task");
    // AC4: Badge is hidden when scoped to the single primary host
    expect(root!.root.findAll((n) => n.props.testID === "task-card-host-badge")).toHaveLength(0);
    // AC2: Out-of-scope online Beta row in host-filter-menu still shows its live count (not "…")
    const betaRow = root!.root.findByProps({ testID: "host-filter-menu" }).findAll((n) => typeof n.props.onPress === "function" && textOf(n).includes("Beta")).at(-1)!;
    expect(textOf(betaRow)).not.toContain("…");
    expect(textOf(betaRow)).toContain("1");
    act(() => { root!.root.findByProps({ testID: "filter-bar-host" }).props.onPress(); });

    // AC2: Click Clear filters button unconditionally -> restores "all" and both hosts
    const clearBtn = root!.root.findAll((n) => typeof n.props.onPress === "function" && textOf(n).trim() === "Clear filters").at(-1)!;
    await act(async () => { clearBtn.props.onPress(); });
    expect(deviceTasksStore().snapshot().values?.hostScope).toBe("all");
    expect(renderedCardTitles()).toContain("First Task");
    expect(renderedCardTitles()).toContain("Second Task");

    // Select Beta via menu, then disconnect Beta -> offline empty state renders
    act(() => { root!.root.findByProps({ testID: "filter-bar-host" }).props.onPress(); });
    const betaPick = root!.root.findByProps({ testID: "host-filter-menu" }).findAll((n) => typeof n.props.onPress === "function" && textOf(n).includes("Beta")).at(-1)!;
    await act(async () => { betaPick.props.onPress(); });
    expect(renderedCardTitles()).not.toContain("First Task");
    expect(renderedCardTitles()).toContain("Second Task");

    mockEnv.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "offline" },
    ];
    await act(async () => { root!.update(renderScreen(false)); });
    expect(renderedCardTitles()).not.toContain("Second Task");
    expect(root!.root.findAll((n) => n.props.testID === "board-offline-retry").length).toBeGreaterThan(0);

    // AC2: With <= 1 host, Host selector is absent
    mockEnv.hosts = [{ serverId: "host-a", label: "Alpha", status: "online" }];
    await act(async () => { root!.update(renderScreen(false)); });
    expect(root!.root.findAll((n) => n.props.testID === "filter-bar-host")).toHaveLength(0);
  });

  it("renders FilterSheet Hosts section on mobile, supports subset selection & reset, keeps stickyHeaderIndices, and hides Hosts with <= 1 host (AC2, AC10)", async () => {
    setupStorage("all", "ios");
    const fakeA = wrapPaseo(createFakePaseo({ agents: [makeAgent({ id: "a1", title: "Alpha Mobile", status: "running", updatedAt: at(10) })] }));
    const fakeB = wrapPaseo(createFakePaseo({ agents: [makeAgent({ id: "b1", title: "Beta Mobile", status: "running", updatedAt: at(11) })] }));
    mockEnv.primaryPaseo = fakeA.paseo;
    mockEnv.clients = new Map([["host-a", fakeA.paseo], ["host-b", fakeB.paseo]]);
    mockEnv.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
    ];

    await act(async () => { root = create(renderScreen(true)); });
    await act(async () => { await Promise.resolve(); });

    act(() => { root!.root.findByProps({ testID: "phone-more" }).props.onPress(); });
    expect(root!.root.findByProps({ testID: "filter-sheet-hosts" })).toBeDefined();
    expect(root!.root.findByProps({ testID: "filter-sheet-scroll" }).props.stickyHeaderIndices).toEqual([1, 3, 5]);

    // Select Beta in FilterSheet -> phone lanes show Beta Mobile and hide Alpha Mobile
    await act(async () => { root!.root.findByProps({ testID: "filter-sheet-host-host-b" }).props.onPress(); });
    expect(deviceTasksStore().snapshot().values?.hostScope).toEqual(["host-b"]);
    expect(renderedCardTitles()).toContain("Beta Mobile");
    expect(renderedCardTitles()).not.toContain("Alpha Mobile");

    // Reset in FilterSheet restores "all" -> phone lanes show both Alpha Mobile and Beta Mobile
    await act(async () => { root!.root.findByProps({ testID: "filter-sheet-reset" }).props.onPress(); });
    expect(deviceTasksStore().snapshot().values?.hostScope).toBe("all");
    expect(renderedCardTitles()).toContain("Alpha Mobile");
    expect(renderedCardTitles()).toContain("Beta Mobile");

    // With <= 1 host, FilterSheet hides Hosts section
    mockEnv.hosts = [{ serverId: "host-a", label: "Alpha", status: "online" }];
    await act(async () => { root!.update(renderScreen(true)); });
    expect(root!.root.findAll((n) => n.props.testID === "filter-sheet-hosts")).toHaveLength(0);
  });

  it("persists pruned hostScope to deviceTasksStore when a selected host is removed from useHosts() (AC3)", async () => {
    setupStorage(["host-removed"]);
    const fakeA = wrapPaseo(createFakePaseo({ agents: [makeAgent({ id: "a1", title: "Task A", status: "running", updatedAt: at(10) })] }));
    const fakeB = wrapPaseo(createFakePaseo({ agents: [makeAgent({ id: "b1", title: "Task B", status: "running", updatedAt: at(9) })] }));
    mockEnv.primaryPaseo = fakeA.paseo;
    mockEnv.clients = new Map([["host-a", fakeA.paseo], ["host-b", fakeB.paseo]]);
    mockEnv.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
    ];

    await act(async () => { root = create(renderScreen(false)); });
    await act(async () => { await Promise.resolve(); });

    expect(deviceTasksStore().snapshot().values?.hostScope).toBe("all");
    mockEnv.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
      { serverId: "host-removed", label: "Removed", status: "online" },
    ];
    await act(async () => { root!.update(renderScreen(false)); });
    expect(deviceTasksStore().snapshot().values?.hostScope).toBe("all");
  });

  it("routes permission and question submission to Host B and never falls back to primaryPaseo when Host B is unavailable (AC5)", async () => {
    setupStorage("all");
    const perm = {
      id: "req-b",
      kind: "tool" as const,
      name: "Bash",
      title: "Run command",
      actions: [{ id: "allow", label: "Allow", behavior: "allow" as const, variant: "primary" as const }],
    };
    const qPerm = {
      id: "req-q",
      kind: "question" as const,
      name: "AskUserQuestion",
      title: "Pick one",
      input: { questions: [{ id: "q1", header: "Choice", question: "Pick one?", options: [{ label: "Yes", description: "Confirm" }] }] },
      actions: [],
    };
    const fakeA = wrapPaseo(createFakePaseo({ agents: [makeAgent({ id: "a1", title: "Task A", status: "running", updatedAt: at(10) })] }));
    const fakeB = wrapPaseo(createFakePaseo({
      agents: [
        makeAgent({ id: "b-perm", title: "Perm B", status: "idle", requiresAttention: true, pendingPermissions: [perm] as never, updatedAt: at(11) }),
        makeAgent({ id: "b-q", title: "Question B", status: "idle", requiresAttention: true, pendingPermissions: [qPerm] as never, updatedAt: at(12) }),
      ],
    }));
    mockEnv.primaryPaseo = fakeA.paseo;
    mockEnv.clients = new Map([["host-a", fakeA.paseo], ["host-b", fakeB.paseo]]);
    mockEnv.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
    ];

    await act(async () => { root = create(renderScreen(false)); });
    await act(async () => { await Promise.resolve(); });
    layOut(2400);

    const permCard = root!.root.findAll((n) => n.props.card?.title === "Perm B" && typeof n.props.onPermission === "function")[0]!;
    const allowBtn = permCard.props.permissionButtons[0];
    await act(async () => { permCard.props.onPermission(permCard.props.card, allowBtn); });
    await vi.waitFor(() => {
      expect(fakeB.calls.some((c) => c.method === "agents.ref.respondToPermission" && (c.input as { agentId: string }).agentId === "b-perm")).toBe(true);
    });
    expect(fakeA.calls.some((c) => c.method === "agents.ref.respondToPermission")).toBe(false);

    // Question submission through TaskQuestionDialog -> submitQuestions routes to fakeB with rawAgentId "b-q"
    const qCard = root!.root.findAll((n) => n.props.card?.title === "Question B" && typeof n.props.onPermission === "function")[0]!;
    const qBtn = qCard.props.permissionButtons[0];
    act(() => { qCard.props.onPermission(qCard.props.card, qBtn); });
    const qDialog = root!.root.find((n) => typeof n.props.submit === "function" && n.props.store !== undefined);
    const qState = qDialog.props.store.get();
    expect(qState).toBeTruthy();
    await act(async () => {
      await qDialog.props.submit({
        ...qState,
        draft: { ...qState.draft, selections: { 0: [0] } },
      });
    });
    expect(fakeB.calls.some((c) => c.method === "agents.ref.respondToPermission" && (c.input as { agentId: string }).agentId === "b-q")).toBe(true);
    expect(fakeA.calls.some((c) => c.method === "agents.ref.respondToPermission")).toBe(false);

    // Now drop host-b offline so apiFor("host-b") === null, and invoke onPermission -> zero calls to fakeA, toast error shown
    const capturedCard = permCard.props.card;
    const capturedOnPermission = permCard.props.onPermission as (card: unknown, button: unknown) => void;
    mockEnv.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "offline" },
    ];
    await act(async () => { root!.update(renderScreen(false)); });
    await act(async () => { capturedOnPermission(capturedCard, allowBtn); });
    await act(async () => { await Promise.resolve(); });

    expect(fakeA.calls.some((c) => c.method === "agents.ref.respondToPermission")).toBe(false);
    expect(mockEnv.toastError).toHaveBeenCalled();
  });

  it("hides RPC-only controls on Host B when unregistered and dispatches exact Stop RPC to Host B when registered (AC6), plus renders connecting/error states & deduped error toasts (AC7)", async () => {
    setupStorage("all");
    const callA = vi.fn(async (_def: { name?: string }, _input?: unknown) => ({ ok: true, stop: true, read: true, stops: [], results: [{ agentId: "a1", ok: true }], turns: [], version: "1", subagents: [], reads: [], unreads: [], origins: [], labels: null, icons: [] }));
    const callB = vi.fn(async (def: { name?: string }, _input?: unknown) => {
      if (def?.name?.includes("capabilities")) return { stop: true, read: true };
      if (def?.name?.includes("stopped")) return { stops: [] };
      if (def?.name?.includes("stop")) return { results: [{ agentId: "b1", ok: true }] };
      return { ok: true, turns: [], version: "1", subagents: [], reads: [], unreads: [], origins: [], labels: null, icons: [] };
    });
    registerHostRpc("host-a", { call: callA as unknown as HostRpcBridge["call"] });

    const fakeA = wrapPaseo(createFakePaseo({ agents: [makeAgent({ id: "a1", title: "Alpha Run", status: "running", updatedAt: at(10) })] }));
    const fakeB = wrapPaseo(createFakePaseo({ agents: [makeAgent({ id: "b1", title: "Beta Run", status: "running", updatedAt: at(11) })] }));
    mockEnv.primaryPaseo = fakeA.paseo;
    mockEnv.clients = new Map([["host-a", fakeA.paseo], ["host-b", fakeB.paseo]]);
    mockEnv.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
      { serverId: "host-c", label: "Gamma", status: "connecting" },
      { serverId: "host-d", label: "Delta", status: "error" },
    ];

    await act(async () => { root = create(renderScreen(false)); });
    await act(async () => { await Promise.resolve(); });
    layOut(2400);

    // AC7: Selector renders Connecting and Error statuses
    act(() => { root!.root.findByProps({ testID: "filter-bar-host" }).props.onPress(); });
    const menuText = textOf(root!.root.findByProps({ testID: "host-filter-menu" }));
    expect(menuText).toContain("Connecting");
    expect(menuText).toContain("Error");
    act(() => { root!.root.findByProps({ testID: "filter-bar-host" }).props.onPress(); });

    // AC6: Without Host B registered: onStop is undefined on Beta's card, and callA/primaryRpc never received b1
    const betaUnreg = root!.root.findAll((n) => n.props.card?.title === "Beta Run" && typeof n.props.onReveal === "function")[0]!;
    expect(betaUnreg.props.onStop).toBeUndefined();
    expect(callA.mock.calls.some(([, input]) => JSON.stringify(input ?? {}).includes("b1"))).toBe(false);
    expect(mockEnv.primaryRpc.mock.calls.some(([, input]) => JSON.stringify(input ?? {}).includes("b1"))).toBe(false);

    // Register Host B's bridge -> invoke Stop twice (arm + confirm on web) and assert exact B RPC call & zero A/primary calls
    await act(async () => {
      registerHostRpc("host-b", { call: callB as unknown as HostRpcBridge["call"] });
    });
    await act(async () => { await Promise.resolve(); });
    const betaReg = root!.root.findAll((n) => n.props.card?.title === "Beta Run" && typeof n.props.onReveal === "function")[0]!;
    expect(typeof betaReg.props.onStop).toBe("function");

    await act(async () => { betaReg.props.onStop(betaReg.props.card); });
    await act(async () => { betaReg.props.onStop(betaReg.props.card); });
    await act(async () => { await Promise.resolve(); });

    expect(callB.mock.calls.some(([def, input]) => def?.name === "tasks.stop" && JSON.stringify(input) === JSON.stringify({ agentIds: ["b1"] }))).toBe(true);
    expect(callA.mock.calls.some(([, input]) => JSON.stringify(input ?? {}).includes("b1"))).toBe(false);
    expect(mockEnv.primaryRpc.mock.calls.some(([, input]) => JSON.stringify(input ?? {}).includes("b1"))).toBe(false);

    // AC7: Toast error deduplication on repeated host client error
    mockEnv.throwClient.add("host-b");
    mockEnv.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
    ];
    await act(async () => { root!.update(renderScreen(false)); });
    await act(async () => { root!.update(renderScreen(false)); });
    const betaToasts = mockEnv.toastError.mock.calls.filter(([msg]) => String(msg).includes("Beta:"));
    expect(betaToasts).toHaveLength(1);
  });

  it("applies transient hosts route override without persisting to deviceTasksStore or TASKS_SETTINGS (rv1-3)", async () => {
    setupStorage(["host-a"], "web");
    const fakeA = wrapPaseo(createFakePaseo({ agents: [makeAgent({ id: "a1", title: "Alpha Route Task", status: "running", updatedAt: at(10) })] }));
    const fakeB = wrapPaseo(createFakePaseo({ agents: [makeAgent({ id: "b1", title: "Beta Route Task", status: "running", updatedAt: at(11) })] }));
    mockEnv.primaryPaseo = fakeA.paseo;
    mockEnv.clients = new Map([["host-a", fakeA.paseo], ["host-b", fakeB.paseo]]);
    mockEnv.hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
    ];

    // Open route with hosts: "host-b,unknown-host" -> validates against configured hosts, shows Beta only, does NOT overwrite deviceTasksStore(["host-a"]) or TASKS_SETTINGS
    await act(async () => { root = create(renderScreen(false, { hosts: "host-b,unknown-host" })); });
    await act(async () => { await Promise.resolve(); });
    layOut(2400);

    expect(renderedCardTitles()).toContain("Beta Route Task");
    expect(renderedCardTitles()).not.toContain("Alpha Route Task");
    expect(deviceTasksStore().snapshot().values?.hostScope).toEqual(["host-a"]);
    expect(mockEnv.settingsUpdate).not.toHaveBeenCalled();

    // Unmount and reopen without hosts override -> restores deviceTasksStore(["host-a"])
    act(() => { root!.unmount(); });
    root = null;
    await act(async () => { root = create(renderScreen(false, {})); });
    await act(async () => { await Promise.resolve(); });
    layOut(2400);

    expect(renderedCardTitles()).toContain("Alpha Route Task");
    expect(renderedCardTitles()).not.toContain("Beta Route Task");
    expect(deviceTasksStore().snapshot().values?.hostScope).toEqual(["host-a"]);
    expect(mockEnv.settingsUpdate).not.toHaveBeenCalled();

    // Mounted root.update from { hosts: "host-b", win: "7d" } to {} clears hosts override while preserving doneWindow and device scope
    act(() => { root!.unmount(); });
    root = null;
    await act(async () => { root = create(renderScreen(false, { hosts: "host-b", win: "7d" })); });
    await act(async () => { await Promise.resolve(); });
    layOut(2400);
    expect(renderedCardTitles()).toContain("Beta Route Task");
    expect(renderedCardTitles()).not.toContain("Alpha Route Task");
    expect(lastBoardParams("host-a").doneWindow).toBe("7d");

    await act(async () => { root!.update(renderScreen(false, {})); });
    await act(async () => { await Promise.resolve(); });
    expect(renderedCardTitles()).toContain("Alpha Route Task");
    expect(renderedCardTitles()).not.toContain("Beta Route Task");
    expect(lastBoardParams("host-a").doneWindow).toBe("7d");
    expect(deviceTasksStore().snapshot().values?.hostScope).toEqual(["host-a"]);
    expect(mockEnv.settingsUpdate).not.toHaveBeenCalled();
  });
});
