import React, { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TASKS_SETTINGS, effectiveCard } from "../../shared/tasks-settings";
import { resolveHostScope, encodeHostEntityId } from "../../client/tasks/host-id";
import { TaskCardView } from "../../client/tasks/cards/task-card";
import { TaskDetailCards } from "../../client/tasks/cards/detail-cards";
import { cardMenuSections } from "../../client/tasks/cards/card-menu";
import { cardStrings } from "../../client/tasks/cards/strings";
import { taskSearchText } from "../../client/tasks/data/search";
import { BOARD_STRINGS } from "../../client/tasks/board/strings";
import { hostMenuSections, toggleHostSelection } from "../../client/tasks/board/board-menus";
import { offlineHostLabels } from "../../client/tasks/board/empty-state";
import type { HostBoardStatus } from "../../client/tasks/data/multi-host";
import type { TaskCard } from "../../client/tasks/model";

vi.mock("react-native", () => import("./helpers/rn-mock"));
vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({}),
  useRpc: () => vi.fn(async () => ({ error: null })),
  useSettings: () => ({ status: "ready", values: DEFAULT_TASKS_SETTINGS, update: vi.fn() }),
}));
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Icon: (props: Record<string, unknown>) => React.createElement("Icon", props),
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
  copyText: vi.fn(async () => {}),
  ScrollView: (props: Record<string, unknown> & { children?: React.ReactNode }) => React.createElement("ScrollView", props, props.children),
  TextInput: (props: Record<string, unknown>) => React.createElement("TextInput", props),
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
} as unknown as Parameters<typeof TaskCardView>[0]["theme"];

function makeMultiCard(hostId: string, hostLabel: string, rawId: string): TaskCard {
  return {
    id: encodeHostEntityId(hostId, rawId),
    agentId: rawId,
    hostId,
    hostLabel,
    title: "Multi-host task",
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
      projectId: encodeHostEntityId(hostId, "p1"),
      rawProjectId: "p1",
      projectKey: null,
      projectName: "Repo",
      projectIcon: null,
      workspaceId: encodeHostEntityId(hostId, "w1"),
      rawWorkspaceId: "w1",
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
  };
}

function textOf(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" || typeof child === "number" ? String(child) : textOf(child)))
    .join(" ");
}

describe("multi-host board UI, host selector, card badges, and stale pruning (AC2, AC3, AC4, AC7)", () => {
  let root: ReactTestRenderer | null = null;
  afterEach(() => {
    act(() => { root?.unmount(); });
    root = null;
  });

  it("prunes removed hosts while keeping offline hosts selected (AC3)", () => {
    const hosts = [
      { serverId: "host-a", label: "Alpha", status: "online" as const },
      { serverId: "host-b", label: "Beta", status: "offline" as const },
    ];
    expect(resolveHostScope(["host-b"], hosts)).toEqual({ scope: ["host-b"], selectedIds: ["host-b"] });
    expect(resolveHostScope(["host-removed", "host-b"], hosts)).toEqual({ scope: ["host-b"], selectedIds: ["host-b"] });
    expect(resolveHostScope(["host-removed"], hosts)).toEqual({ scope: "all", selectedIds: ["host-a", "host-b"] });
    expect(resolveHostScope(["host-a", "host-b"], hosts)).toEqual({ scope: "all", selectedIds: ["host-a", "host-b"] });
  });

  it("builds host menu sections with status, task counts, and toggles back to 'all' (AC2)", () => {
    const states: HostBoardStatus[] = [
      { serverId: "host-a", label: "Alpha", connectionStatus: "online", ready: true, loading: false, error: null, historyError: null, taskCount: 3 },
      { serverId: "host-b", label: "Beta", connectionStatus: "offline", ready: false, loading: false, error: null, historyError: null, taskCount: 0 },
    ];
    const setHostScope = vi.fn();
    const sections = hostMenuSections(states, "all", ["host-a", "host-b"], theme, BOARD_STRINGS.en, setHostScope);
    expect(sections[0]!.items[0]!.checked).toBe(true);
    expect(sections[1]!.items.map((i) => i.hint)).toEqual(["3", "Offline"]);

    expect(toggleHostSelection("all", "host-a", ["host-a", "host-b"])).toEqual(["host-a"]);
    expect(toggleHostSelection(["host-a"], "host-a", ["host-a", "host-b"])).toBe("all");
    expect(toggleHostSelection(["host-a"], "host-b", ["host-a", "host-b"])).toBe("all");
  });

  it("renders per-card host badge in metaRow (including compactCards) when showHostBadge=true, and hides when false (AC4)", () => {
    const card = makeMultiCard("host-b", "Beta Server", "raw-agent-42");
    const fields = effectiveCard(DEFAULT_TASKS_SETTINGS, true);

    act(() => {
      root = create(
        React.createElement(TaskCardView, {
          card,
          fields,
          theme,
          compact: true,
          language: "en",
          hostId: "host-b",
          showHostBadge: true,
          permissionButtons: [],
          stopPhase: "idle",
          focused: false,
          highlighted: false,
          onReveal: vi.fn(),
        }),
      );
    });

    const badge = root!.root.findAll((node) => node.props.testID === "task-card-host-badge");
    expect(badge.length).toBeGreaterThan(0);
    expect(textOf(badge[0]!)).toContain("Beta Server");

    act(() => {
      root!.update(
        React.createElement(TaskCardView, {
          card,
          fields,
          theme,
          compact: true,
          language: "en",
          hostId: "host-b",
          showHostBadge: false,
          permissionButtons: [],
          stopPhase: "idle",
          focused: false,
          highlighted: false,
          onReveal: vi.fn(),
        }),
      );
    });
    expect(root!.root.findAll((node) => node.props.testID === "task-card-host-badge")).toHaveLength(0);
  });

  it("renders Host property row in details, matches hostLabel/rawAgentId in search, and copies rawAgentId in card menu (AC4)", () => {
    const card = makeMultiCard("host-b", "Beta Server", "raw-agent-42");
    expect(taskSearchText(card)).toContain("beta server");
    expect(taskSearchText(card)).toContain("raw-agent-42");

    const copySpy = vi.fn();
    const sections = cardMenuSections(card, cardStrings("en"), {
      copy: copySpy,
      children: 0,
      filterHost: { checked: false, onSelect: vi.fn() },
    });
    const copySection = sections.find((s) => s.key === "copy");
    const filterSection = sections.find((s) => s.key === "filter");
    const filterSubItems = filterSection?.items.flatMap((i) => i.submenu?.flatMap((g) => g.items) ?? [i]) ?? [];
    expect(filterSubItems.some((i) => i.key === "filter-host")).toBe(true);
    const copyIdItem = copySection?.items.find((i) => i.key === "copy-id");
    expect(copyIdItem).toBeDefined();
    copyIdItem?.onSelect?.();
    expect(copySpy).toHaveBeenCalledWith("raw-agent-42", "Copy session ID");

    act(() => {
      root = create(
        React.createElement(TaskDetailCards, {
          card,
          showHost: true,
          primaryHostId: "host-a",
          theme,
          language: "en",
          strings: BOARD_STRINGS.en.sidebar,
          now: Date.now(),
        }),
      );
    });
    const hostRow = root!.root.findAll((node) => node.props.testID === "detail-host");
    expect(hostRow.length).toBeGreaterThan(0);
    expect(textOf(hostRow[0]!)).toContain("Beta Server");
  });

  it("detects when all hosts in scope are offline for dedicated offline empty state (AC7)", () => {
    const offline = offlineHostLabels({
      hosts: [
        { serverId: "host-a", label: "Alpha", status: "offline" },
        { serverId: "host-b", label: "Beta", status: "error" },
      ],
      selectedHostIds: ["host-a", "host-b"],
      hostStates: [
        { serverId: "host-a", label: "Alpha", connectionStatus: "offline", ready: false, loading: false, error: null, historyError: null, taskCount: 0 },
        { serverId: "host-b", label: "Beta", connectionStatus: "error", ready: false, loading: false, error: "Down", historyError: null, taskCount: 0 },
      ],
    });
    expect(offline).toBe("Alpha, Beta");
  });
});
