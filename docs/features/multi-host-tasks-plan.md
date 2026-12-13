# Plan: Multi-Host Tasks Board (`multi-host-tasks`)

## Problem

The Tasks board (`client/tasks/`) currently reads agents, workspaces, projects, sidebar counts, and actions exclusively from the single host selected in Paseo's top-right screen header host picker (`usePaseo()` / `props.host.id`). Users connected to multiple Paseo hosts (for example `kazuki` and `sachi`) must repeatedly switch Paseo's host picker to monitor running, needs-input, review, or finished tasks across machines.

Additionally, Paseo owns the screen header host picker itself ("When the same contribution exists on several connected hosts, Paseo shows one sidebar item and adds a host picker. The selected host supplies the bundle, Paseo API, RPC transport, and query cache."); plugins cannot inject an `"All hosts"` option into Paseo's native header picker. The Tasks board therefore needs first-class multi-host aggregation inside its own data layer, sidebar badge counts, toolbar/filter sheet, cards, details panel, and action routing using Paseo's client multi-host SDK (`useHosts()` and `getPaseoClient(serverId)`).

## Scope / Exclusions

### In scope
- Discover all app-configured hosts via `useHosts()` (`@getpaseo/plugin/client`) and borrow each online host's `PaseoApi` via `getPaseoClient(serverId)` (with `usePaseo()` for the current host `props.host.id`).
- Aggregate tasks, workspaces, projects, providers, labels, and history paging (`done`, `archived`) across all online hosts in the selected host scope.
- Add a board-level **Host** selector/filter (desktop toolbar + tablet/phone `FilterSheet`) when `hosts.length > 1`, defaulting to `"All hosts"` and persisted per device.
- Aggregate sidebar `Tasks` badge counts (`sidebar-entry.tsx`) and hover/touch prefetch holds across the active online hosts in the board's host scope.
- Display a per-card host badge in multi-host mode (hidden when only 1 host is configured or filtered to 1 host) and a Host row in task details; support searching and card-menu filtering by host.
- Route every card navigation, SDK read/mutation, and plugin-server RPC to the card's owning host (`serverId`), including a per-host client RPC bridge (`globalThis` registry) when `better-paseo` is installed on other hosts, and graceful degradation to SDK-only capabilities when a remote host lacks `better-paseo`.
- Handle offline/disconnected/connecting/errored hosts and per-host loading/error states without blocking healthy hosts.
- Update user-facing documentation (`docs/tasks-board.md`, `OVERVIEW.md`).

### Exclusions
- Modifying Paseo app's native top-right screen-header host picker (outside plugin control).
- Cross-host parent/child agent linking (parent↔child relationships remain strictly within a single host).
- Merging or migrating host-scoped daemon settings (`TASKS_SETTINGS`, `TITLE_GENERATION_SETTINGS`); settings stay scoped to the selected host in Paseo's header picker, while host scope selection is persisted per device.
- Keeping stale read-only cards for offline hosts (user explicitly chose to omit offline hosts' cards and show status in the Host selector instead).
- Real-stack multi-daemon E2E automation (explicitly exempted by user; see `## E2E`).

## Behavior & Design Decisions

### 1. Host selector & scope ("All hosts" default vs. Paseo's header picker)
- Because Paseo's top-right host picker selects which host serves the plugin bundle, RPC transport, and `TASKS_SETTINGS`, the Tasks board adds its own **Host** selector when more than one host is configured in `useHosts()`:
  - **Single-host installations** (`hosts.length <= 1`, or older host without `useHosts`): zero UI change — no Host button, no Host filter section, no per-card host badge, identical single-host store path.
  - **Multi-host installations** (`hosts.length > 1`):
    - **Default**: `"All hosts"` (all configured hosts selected). Opening the Tasks board immediately shows tasks from every online host merged together.
    - **Desktop (`FilterBar`)**: A `Host` menu button (`Server` icon) placed at the left of `filter-bar-controls` (before `Agent`), participating in `useLabelFit` compaction. Button label shows `"All hosts"` when all hosts are selected, the single host's label when 1 host is selected, or `N hosts` when a subset is selected. When any configured host is not `"online"` or has a store error, the button shows a subtle status dot/indicator.
    - **Host menu (`CascadeMenu`)**: Top `"All hosts"` option (checked when scope is `"all"`), followed by a separator and one row per configured host (`label`, live status dot/text for `"online" | "connecting" | "offline" | "error" | "idle"`, per-host task count when online, and loading/error hint if applicable). Clicking a host toggles it in/out of the selection (switching from `"all"` to that host, or multi-selecting; deselecting the last host or selecting all hosts normalizes back to `"all"`).
    - **Active filter chips & Clear filters**: Filtering down to specific host(s) counts toward active filters (`activeFilterCount`) and shows a removable chip (or resets cleanly via "Clear filters" back to `"All hosts"`). Note: `"All hosts"` is the unfiltered default and adds 0 to `activeFilterCount`.
    - **Sidebar badge counts (`sidebar-entry.tsx`)**: Follows the same device-persisted host scope (`"all"` or selected `serverId`s). When scope is `"all"` (or >1 host), `CountedTasksRow` aggregates `needsInput`, `running`, `review`, and hidden-card lists across all online hosts in scope; when scoped to 1 host, counts only that host. Hover/touch warm prefetch (`useBoardIntent`) warms the online hosts in scope.

### 2. Per-card host labelling
- **Visibility rule**: Show per-card host identity **only** when `hosts.length > 1` AND the active board view is not filtered to a single host (i.e., `showHostBadge = hosts.length > 1 && effectiveSelectedHostIds.length > 1`, or when a single selected host differs from `props.host.id` so the user knows which host they're viewing). Hide on single-host setups to avoid noise.
- **Card placement (`TaskCardView`)**: Render a compact, non-wrapping host badge (`Server` icon + `card.hostLabel`, subtle neutral surface/border, `flexShrink: 0`) at the start of `metaRow` (making `hasMeta` true whenever `showHostBadge && card.hostLabel` is true). Placing it in `metaRow` guarantees visibility even under `mobile.compactCards` / minimal density where the pills row is hidden, without adding vertical card height.
- **Details panel (`TaskDetailCards`)**: Show a **Host** property row (with `Server` icon, host label, and live status) in the details info card whenever `hosts.length > 1 && card.hostLabel`.
- **Search & Card menu**: Include `card.hostLabel` in `taskSearchText(card)` (`data/search.ts`) and `taskSearchHits` (`data/search-hits.ts`); add a "Filter by host" action to the card context menu (`card-menu.tsx`) when `hosts.length > 1`.

### 3. Routing actions, navigation, and data reads to the right host
Every `TaskCard` in multi-host mode carries `hostId: string`, `hostLabel: string`, and `agentId: string` (the raw daemon agent ID; helper `rawAgentId(card) = card.agentId ?? card.id`, `cardHostId(card, fallback) = card.hostId ?? fallback`).

- **Navigation (`use-board.ts`)**:
  - `open(card)`: calls `props.navigation?.openAgent({ agentId: rawAgentId(card), serverId: card.hostId })` (omitting `serverId` only when undefined in single-host fallback).
  - `onReveal(cardId, parentId)`: resolves within the merged `byId` (where IDs are host-scoped, so parent/subtask jumps stay strictly on the same host).
- **Direct SDK operations (work on ALL online hosts, even WITHOUT `better-paseo` installed)**:
  - `BoardController` exposes `paseoFor(hostId?: string): PaseoApi | null` (returns `usePaseo()` for `props.host.id`, or the active borrowed `getPaseoClient(hostId)` for other online hosts).
  - `respondToPermission`, question dialog submit, `archive`, `useFirstPrompt`, `useLastMessage`, `useLastHumanMessage`, `useTodoSummary`, `useSearchFirstPrompts`, `retrySearchPrompt`, `requestProjectIcon`, `resolveParent`, `loadMoreDone`, `refresh`, `setTasksArchivedLane` all call `paseoFor(card.hostId)` with `rawAgentId(card)`.
- **Plugin-server RPC operations & enrichments (cross-host RPC bridge + graceful degradation)**:
  - Paseo evaluates `better-paseo`'s client bundle once per host where `better-paseo` is installed, in the same JS runtime (`globalThis`, as already leveraged by `carry.ts` and `open-shortcut.ts`).
  - Introduce `client/tasks/host-rpc.ts`: a `globalThis.__betterPaseoTasksHostRpcV1` registry mapping `serverId -> HostRpcBridge` (`{ rpc, subscribe? }`).
    - When `contributeTasks(client)` starts on any host, it resolves its own `serverId` via `client.paseo.hosts?.list().then(dir => dir.self.serverId)` (if supported) and registers `{ rpc: client.rpc }` under that `serverId`, unregistering on cleanup. Additionally, when `TasksBoardScreen` or `TasksSidebarEntry` renders with `props.host.id`, it immediately registers the current host's `client.rpc` under `props.host.id` so the primary host is available synchronously on frame 1.
    - Subscribers to the registry re-evaluate when another host's `better-paseo` installation mounts or disposes (so RPC capabilities light up automatically as remote plugins finish loading or reload).
  - **Per-host store RPCs (`data/index.ts`, `session-tokens.ts`, `subagent-timeline.ts`, `search-conversations.ts`)**: Refactor module-global loader singletons (`setLastTurnLoader`, etc.) so each `TaskStore` resolves loaders for its own `hostId` via `getHostRpc(hostId)` (preserving existing `set*Loader` exports as test/primary-host overrides so existing unit tests stay intact).
  - **Per-host action RPCs (`actions/index.ts`, `actions/title-update.ts`, `cards/rename-dialog.tsx`, `availability.ts`, `cards/detail-cards.tsx`)**:
    - Each host tracks its own `tasksCapabilitiesRpc` (`{ stop, read }`) and `tasksStoppedRpc` (restored manual stops) keyed by `hostId` (not a single `WeakMap` on `usePaseo()`).
    - `stop`, `read`, `unread`, `unarchive`, `rename`, `titleUpdate`/`titleUndo`, `availability`, and `revealPath` dispatch to `getHostRpc(card.hostId)` using `rawAgentId(card)`.
    - **Graceful degradation for hosts without `better-paseo` (or before their RPC bridge registers)**: `getHostRpc(hostId)` returns `null`. That host's capabilities report `{ stop: false, read: false }`, and RPC-only actions (`Stop`, `Mark read`, `Mark unread`, `Unarchive`, `Rename`, `Auto-title`, `Reveal path`) are hidden/disabled on that host's cards only — while SDK actions (`Open tab`, `Approve/Deny/Question`, `Archive`, timeline details, todos) remain fully functional! `revealPath` is also hidden if the target host has no RPC bridge.

### 4. Offline / disconnected hosts
- `useHosts()` provides live `{ serverId, label, status }` updates (`"online" | "connecting" | "offline" | "error" | "idle"`).
- **Online hosts remain unaffected**: Only hosts with `status === "online"` are passed to `getPaseoClient(serverId)` and subscribed.
- **Offline / connecting / errored / idle hosts**:
  - Their cards are omitted from the board while offline (per user decision; no stale offline cards left in lanes).
  - Their status appears inside the Host selector menu (with status dot and localized label: Online / Connecting / Offline / Error) and triggers a compact non-online indicator on the Host button so the user knows the view is partial.
  - When a host transitions back to `"online"`, the multi-host hook calls `getPaseoClient(serverId)` freshly (honoring Paseo's connection-switch/failover lifecycle), creates/attaches its `TaskStore`, and merges its tasks seamlessly.
  - If **all** hosts in the selected scope are offline/unreachable, the board shows a dedicated offline/connecting empty state naming the unreachable host(s) with a Refresh/Retry control rather than "No tasks".
- **Single-host reconnect carry (`carry.ts`)**: Keep existing per-host reconnect carry for `props.host.id` on transient reconnect; bump `SNAPSHOT_VERSION` if `CarriedBoard` shape changes so older carried snapshots are safely discarded.

### 5. Loading and error states per host
- **Progressive readiness**:
  - Track `hostStates: ReadonlyArray<HostBoardStatus>` (`{ serverId, label, connectionStatus, ready, loading, error }`) on `TasksHandle` / `BoardController`.
  - Overall `tasks.ready` is `true` once **at least one** online host in scope is ready (or immediately when no hosts in scope are online so the offline state renders). This avoids blocking the entire board behind one slow remote daemon.
  - While some online hosts in scope are still doing their initial load, the Host button displays a subtle loading indicator / count (e.g. `1/2` or spinner in the Host menu row) and cards from newly-ready hosts merge in smoothly.
  - Per-lane `loading` is true while any online host in scope is loading that lane's page; `hasMore` is true while any online host in scope has `hasMore`.
- **Per-host errors**:
  - A store error or `getPaseoClient(serverId)` failure on Host B sets `error` on Host B's `HostBoardStatus`, surfaces in Host B's row in the Host selector menu, and emits one non-blocking toast prefixed with Host B's label (deduped per `(hostId, error)` so it doesn't spam).
  - Host A's cards remain completely interactive.
  - Clicking **Refresh tasks** fans out `refresh()` to all online hosts in scope and re-attempts any host whose `getPaseoClient` previously threw.
  - Per-host `historyError` (done/archived page failure) is tracked per host and merged cleanly so retrying retries failed hosts.

### 6. Ordering
- Merged lanes sort all cards using the existing comparator (`laneCompare(lane)` for default order, or `sortLaneCards` when the user picks a custom sort), augmented with a deterministic tie-breaker:
  1. Primary/existing sort keys (`attentionTimestamp`, `turnStartedAt`, `settledAt`, `title`, etc.)
  2. Tie-breaker 1: `hostLabel` / `hostId` (lexical, deterministic)
  3. Tie-breaker 2: `rawAgentId(card)`
- This guarantees stable cross-host ordering with zero render-to-render jitter.
- `loadMoreDone(window)` triggers `loadMoreDone` on every online host in scope that has `hasMore` for that window (bounded per host by `PAGE_SIZE`), and merges the resulting pages into the sorted `done`/`archived` lanes.

### 7. Deduplication & ID collision isolation
- **Host list dedupe**: Build the normalized host list by deduplicating `useHosts()` by `serverId` (preserving order), and ensure `props.host` (`{ serverId: props.host.id, label: props.host.label, status: "online" }`) is included exactly once — NEVER subscribing to `props.host.id` twice via both `usePaseo()` and `getPaseoClient(props.host.id)`.
- **Entity ID scoping**:
  - Introduce `client/tasks/host-id.ts`:
    - `encodeHostEntityId(hostId, rawId)` / `decodeHostEntityId(scopedId)` using an unambiguous separator (`\u001f` or URL-safe encoding in `params.ts`).
    - When `multiHost === false` (single-host mode), `card.id === rawId` and `workspace.id === rawWorkspaceId` (100% backward-compatible with all single-host unit tests and deep links).
    - When `multiHost === true` (merging across multiple configured hosts), every merged `TaskCard` gets:
      - `id`: `encodeHostEntityId(hostId, rawId)` (unique across all hosts, preventing collisions in `byId`, `FlatList` keys, `selection.id`, `expandedTodo`, `lane-motion`, `new-cards`, `stop`/`read`/`unread`/`archive`/`unarchive`/`titleUpdates` maps)
      - `agentId`: `rawId`
      - `hostId`: `host.serverId`
      - `hostLabel`: `host.label`
      - `location.workspaceId`: `encodeHostEntityId(hostId, rawWorkspaceId)` (with `location.rawWorkspaceId` preserved if needed)
      - `location.projectId`: `encodeHostEntityId(hostId, rawProjectId)` (with `location.rawProjectId` preserved for `requestProjectIcon` and `projectViewKey(location, card.hostId)`!)
      - `parent.id` and `children[i].id`: scoped with the same `hostId` so parent↔child links, `withSubagentCards`, and `onReveal` stay strictly within the same host.
    - `WorkspaceOption` carries `hostId`, `hostLabel`, scoped `id` and `projectId`, and raw IDs for SDK calls. Project/workspace filter menus show the host label as secondary context when two hosts have identically named projects/workspaces.
    - Copying agent ID in `detail-cards.tsx` copies `rawAgentId(card)`, never the internal scoped key; searching by ID matches `rawAgentId(card)`.
- **Provider subagent exclusion**: Preserved per host inside each `TaskStore` — standalone provider subagents remain excluded from task card counts, filter counts, and sidebar counts across desktop, phone, and sidebar views.

### 8. Persistence of the host selection
- Add `hostScope: "all" | string[]` (default `"all"`) to `DeviceBoardPreferences` in `client/tasks/device-store.ts` (persisted via existing `DevicePreferenceStorage`: `localStorage` on web/Electron, host `AsyncStorage` on iOS/Android).
  - Backward-compatible `decode()` in `device-store.ts`: missing `hostScope` defaults to `"all"`; invalid values are rejected/sanitized safely.
  - **Device-local, never written back to daemon `TASKS_SETTINGS`**: switching host scope does not mutate any host's shared settings document.
  - **Stale host pruning**: When resolving effective hosts against live `useHosts()`, ignore any persisted `serverId` not currently in `useHosts()`. If a custom `string[]` selection has zero matches among currently configured hosts, fall back cleanly to `"all"` (while keeping the user's choice if a selected host is merely offline so it reappears when back online — wait: clarify this explicitly: offline hosts ARE in `useHosts()`, so selecting an offline host keeps it selected and shows the offline state; only hosts *removed* from Paseo's configured host list are pruned!).
- Also support optional `hosts` in `BoardParams` (`params.ts`) for transient session/deep-link compatibility, while interactive host selector changes persist to `device.update({ hostScope })` (same pattern as `hideSubtasks` in `use-board.ts`!).

### 9. Mobile / foldable / tablet layout
- **Phone (`PhoneBoard`, compact layout)**:
  - Add a **Hosts** collapsible section inside `FilterSheet` (rendered only when `hosts.length > 1`) with `"All hosts"` + per-host rows (status dot + label + count). Place it inside the top non-sticky header block (or dynamically compute `stickyHeaderIndices`) so sticky section headers on iOS/Android never misalign!
  - Phone header filter/More badge reflects active host filtering and displays a subtle non-online status dot when any configured host is offline/errored.
  - Cards show the compact host pill in `metaRow` even when `mobile.compactCards` is on.
- **Tablet / foldable (`DesktopBoard` narrow / `TabletToolbar`)**:
  - `TabletToolbar` filter popover includes the `FilterSheet` Hosts section; on wider desktop/tablet toolbars, `FilterBar`'s Host button participates in `useLabelFit` so it collapses to icon-only cleanly before wrapping on narrow foldable widths (including split-screen / sidebar-open foldable viewports).
- **React Native Fabric pooled `nativeEvent` invariant (`CLAUDE.md`)**:
  - Every new `onLayout` / `onScroll` / `onPress` callback reads `event.nativeEvent` synchronously in the handler and passes only extracted primitive values to state setters/closures. Verified by `test/unit/pooled-event-reads.test.ts`.
- **Hermes compatibility**:
  - No `class` syntax, no regex `v` flag, use `.forEach` (not `for-of` loop-var closures) where closures capture loop variables. Verified by `npm run check:hermes` (both source and `--built`).

## Protected State / Side-Effect Boundaries

1. **Zero cross-host RPC contamination**: Never invoke `props.host.id`'s `client.rpc` / `useRpc` with a remote host's `agentId`, `workspaceId`, `projectId`, or `cwd`. Every RPC call MUST resolve `getHostRpc(cardHostId)` and abort/hide if `null`.
2. **Zero SDK calls on non-online hosts**: Never call `getPaseoClient(serverId)` when `host.status !== "online"`; catch synchronous/async throws from `getPaseoClient` (e.g., race during disconnect or host removal) and record per-host error state instead of crashing the board error boundary.
3. **No mutation of daemon `TASKS_SETTINGS` on host switch**: `hostScope` is strictly device-local (`device-store.ts`). `sharedTasksSettings()` must never write `hostScope` to any daemon.
4. **Borrowed API lifetime & cleanup**: Never call `api.dispose()` on `usePaseo()` or on a `getPaseoClient(serverId)` handle still shared by another consumer; release all `TaskStore` subscriptions cleanly on unmount or when a host leaves scope/goes offline, and clean up `globalThis.__betterPaseoTasksHostRpcV1` entries in `contributeTasks` cleanup.
5. **Single-host zero-regression boundary**: When `useHosts()` returns ≤1 host (or is absent in older hosts/tests), the board, sidebar counts, card IDs, and RPC paths behave identically to current single-host behavior.
6. **Workspace / git / commit boundaries**: No host config edits (`~/.gitconfig`, etc.); follow `CLAUDE.md` pooled-event rules and commit identity rules when committing.

## Acceptance

### Functional criteria
- **AC1 (Default merged view)**: When >1 host is configured in `useHosts()` and multiple hosts are `"online"`, opening the Tasks board displays tasks from all online hosts together by default (`"All hosts"`), without requiring the user to switch Paseo's top-right host picker.
- **AC2 (Host selector & filtering)**: When >1 host is configured, desktop (`FilterBar`) and mobile/tablet (`FilterSheet`) render a Host selector showing `"All hosts"` plus each configured host with live status and task count. Selecting one or a subset of hosts filters the board to only those hosts; clearing filters or choosing `"All hosts"` restores all online hosts. When ≤1 host is configured, no Host selector is rendered.
- **AC3 (Persistence)**: Host scope selection persists per device in `DeviceBoardPreferences` (`device-store.ts`) across reloads and host switches, defaults to `"all"`, does not mutate host-scoped `TASKS_SETTINGS`, preserves an explicitly selected offline host until it reconnects, and prunes host IDs removed from `useHosts()` (falling back to `"all"` if none remain).
- **AC4 (Per-card & detail host labelling)**: When viewing tasks across >1 host, each card renders a compact host badge (`card.hostLabel`) in `metaRow` (including in `mobile.compactCards` mode), task details show a Host row, searching matches `card.hostLabel`, and the card menu supports filtering by host. When ≤1 host is configured or the board is filtered to 1 host (matching the active host), the card host badge is hidden.
- **AC5 (Cross-host navigation & SDK actions)**: Opening a card (`openAgent`), responding to permissions/questions (`respondToPermission`), archiving (`archive`), loading timeline details (`firstPrompt`, `lastMessage`, `lastHumanMessage`, `todoSummary`, `searchFirstPrompts`), requesting project icons, and loading more history (`loadMoreDone` / `refresh`) all route to the card's owning `hostId` using `rawAgentId(card)` (never `props.host.id` when the card belongs to another host).
- **AC6 (Cross-host RPC bridge & graceful degradation)**: When `better-paseo` is active on a remote host (registered in `host-rpc.ts`), RPC-backed features (`stop`, `read`, `unread`, `unarchive`, `rename`, `title-update`, `availability`, `revealPath`, `subagents`, `lastTurns`, `reads`/`unreads`, `parentOrigins`, `sessionTokens`, `subagentTimeline`, `conversationSearch`) dispatch to that host's own RPC bridge using `rawAgentId(card)`. When a remote host does NOT have `better-paseo` registered, RPC-only actions are hidden on that host's cards, SDK actions still work, and host A's plugin server is NEVER called with host B's IDs.
- **AC7 (Offline, loading, and error isolation)**: Offline/connecting/errored/idle hosts are omitted from lanes (no stale offline cards), shown with accurate status in the Host selector, and do not block or degrade online hosts. The board becomes ready as soon as at least one online host is ready; per-host errors surface non-blockingly on the Host selector + deduped toast and recover on reconnect or Refresh. When all hosts in scope are offline/unreachable, an offline empty state renders instead of "No tasks".
- **AC8 (Ordering & deduplication)**: Merged lanes sort deterministically across hosts using the active lane/sort comparator with `(hostId, rawAgentId)` tie-breaking. `props.host.id` is never duplicated even when also present in `useHosts()`. Identical raw `agentId` / `workspaceId` / `projectId` values on two different hosts do not collide, overwrite each other, or cross-link parent/child cards. Provider subagents remain excluded from top-level task/filter/sidebar counts across all hosts.
- **AC9 (Sidebar counts & prefetch)**: `TasksSidebarEntry` (`CountedTasksRow`) aggregates `needsInput`, `running`, `review`, and hidden-task lists across all online hosts in the persisted `hostScope`, updates live as hosts connect/disconnect or scope changes, and warms active hosts in scope on hover/touch intent.
- **AC10 (Mobile/foldable, Hermes & pooled-event safety)**: Phone `FilterSheet` (sticky headers intact), tablet/foldable toolbar compaction (`useLabelFit`), `npm run typecheck`, `npm test` (including `test/unit/pooled-event-reads.test.ts`), `npm run check:hermes` (source + `--built`), and `npm run build:client` all pass cleanly.

### Documentation criteria
- **D1**: Update `docs/tasks-board.md` to move "多 host 聚合" from "未做" to implemented status, documenting the board Host selector ("All hosts" default, device-local persistence), per-card/details host badge, sidebar multi-host count aggregation, cross-host SDK + RPC routing (and SDK-only fallback for hosts without `better-paseo`), and offline/error behavior.
- **D2**: Update `OVERVIEW.md` (Tasks board summary) to mention multi-host task aggregation and host filtering.

## Entry Paths and State / Lifecycle Transitions

### Entry paths
1. **Plugin startup per host (`index.client.tsx` → `client/tasks/contribute.tsx`)**:
   - Registers host's `client.rpc` bridge in `client/tasks/host-rpc.ts` once `serverId` is resolved (via `client.paseo.hosts?.list()` and/or first surface render `props.host.id`); unregisters on cleanup.
   - `startTasksData(client)` configures primary/fallback loaders while `TaskStore` resolves per-host loaders via `host-rpc.ts`.
2. **Sidebar entry (`client/tasks/board/sidebar-entry.tsx`)**:
   - Reads `useHosts()` + device `hostScope` → resolves online target hosts → subscribes via `useMultiHostTaskCounts` → renders aggregated counts + hidden-card indicator + warms target hosts on intent.
3. **Tasks screen (`client/tasks/board/board-screen.tsx` → `use-board.ts`)**:
   - Reads `useHosts()` + `useDeviceTasksPreferences` (`hostScope`) + `params` → computes normalized deduplicated host list & effective online host targets → subscribes via `useMultiHostTasks` → merges lanes, filters, search, actions, details, and renders `DesktopBoard` or `PhoneBoard`.
4. **Command Center / Keyboard shortcut (`contribute.tsx`, `open-shortcut.ts`)**:
   - Opens Tasks screen with remembered route; board immediately honors device-persisted `hostScope` (`"all"` by default).

### State & lifecycle transitions
- **Host comes online (`offline|connecting|idle|error` → `online`)**:
  - `useHosts()` updates → `resolveHostClients` calls `getPaseoClient(serverId)` → `getStore(api, hostId)` subscribes to active/attention/done/workspaces/projects/models → cards stream in and merge in sorted order; Host menu row switches from Offline/Connecting to Online.
- **Host disconnects (`online` → `offline|error|connecting`)**:
  - `useHosts()` updates → remote host's `TaskStore` subscriptions are released cleanly, its cards leave the merged lanes, its Host menu row updates to Offline/Error, and the Host button displays its non-online status indicator. Online hosts continue uninterrupted.
- **Host connection failover / replacement**:
  - If `getPaseoClient(serverId)` returns a new `PaseoApi` instance after a connection switch, the `WeakMap<PaseoApi, TaskStore>` automatically creates a fresh `TaskStore` and releases the old one's subscriptions.
- **Remote `better-paseo` plugin loads / reloads / unloads**:
  - `host-rpc.ts` notifies subscribers → remote host's `TaskStore` and action controls re-read `tasksCapabilitiesRpc`, `tasksStoppedRpc`, `tasksReadsRpc`, `tasksSubagentsRpc`, etc.; on unload, remote capabilities immediately drop to `{ stop: false, read: false }`.
- **Host scope change (`"all"` ↔ subset)**:
  - Persists to `device-store.ts` (`hostScope`) → deselected hosts release board/sidebar subscriptions (with normal linger hold on board close) → `showHostBadge` updates → both board and sidebar counts reflect the new scope immediately.

## Implementing Surfaces

### New modules (focused, cohesive)
- `client/tasks/host-id.ts`: Composite multi-host entity ID encoding/decoding (`encodeHostEntityId`, `decodeHostEntityId`, `rawAgentId`, `rawWorkspaceId`, `rawProjectId`, `cardHostId`) and host-list normalization/deduplication (`normalizeHosts`).
- `client/tasks/host-rpc.ts`: `globalThis.__betterPaseoTasksHostRpcV1` per-host RPC registry (`registerHostRpc`, `getHostRpc`, `useHostRpc`, `subscribeHostRpc`, `resetHostRpcForTests`) + host `serverId` discovery helper.
- `client/tasks/data/multi-host.ts`: Multi-host aggregation layer (`useMultiHostTasks`, `useMultiHostTaskCounts`, `mergeHostSnapshots`, `HostBoardStatus`, `HostClientEntry`, deterministic cross-host lane sorting & `loadMoreDone`/`refresh` fan-out).

### Existing modules to update
- `client/tasks/model.ts`: Add optional `hostId?: string`, `hostLabel?: string`, `agentId?: string` on `TaskCard`; optional `rawWorkspaceId?: string`, `rawProjectId?: string`, `hostId?: string`, `hostLabel?: string` on `TaskLocation`.
- `client/tasks/device-store.ts` & `client/tasks/device-preferences.ts`: Add device-local `hostScope: "all" | string[]` (default `"all"`) to `DeviceBoardPreferences` (`decode`, `update`, `seedDevicePreferences`).
- `client/tasks/board/params.ts`: Optional `hosts?: string[]` param encoding/decoding + `activeFilterCount` integration when filtered to a host subset.
- `client/tasks/contribute.tsx` & `client/tasks/chunk/entry.ts`: Register/unregister host RPC bridge on startup & cleanup; ensure `scripts/build-client.mjs` shares `host-rpc.ts` cleanly if imported by both main bundle and chunk.
- `client/tasks/data/index.ts`: Accept optional `hostId` on `getStore(api, hostId)` so RPC loaders resolve via `getHostRpc(hostId)` (falling back to test/singleton setters only when `hostId` matches or in single-host tests); export `laneCompare` (with deterministic tie-break support) and `setTasksArchivedLane` support.
- `client/tasks/data/session-tokens.ts`, `client/tasks/data/subagent-timeline.ts`, `client/tasks/data/search-conversations.ts`, `client/tasks/data/search-first-prompts.ts`, `client/tasks/data/search.ts`, `client/tasks/data/search-hits.ts`: Route per-card reads/searches by `(hostId, rawAgentId)` and include `hostLabel` + `rawAgentId` in search indexing/hits.
- `client/tasks/actions/index.ts`, `client/tasks/actions/title-update.ts`, `client/tasks/actions/question-dialog.ts`, `client/tasks/availability.ts`, `client/tasks/cards/rename-dialog.tsx`: Route all SDK and RPC actions by `card.hostId` + `rawAgentId(card)`; key per-host capability & restored-stop stores by `hostId`; degrade cleanly when `getHostRpc(hostId) === null`.
- `client/tasks/board/use-board.ts`: Integrate `useHosts()` + `getPaseoClient` + `useMultiHostTasks`; expose `hosts`, `hostScope`, `setHostScope`, `showHostBadge`, `hostStates`, `paseoFor(hostId)` on `BoardController`; route `open`, `onPermission`, `submitQuestions`, `stop`, `read`, `unread`, `archive`, `unarchive`, `requestProjectIcon`, `resolveParent` per host.
- `client/tasks/board/board-parts.tsx`, `client/tasks/board/details-sidebar.tsx`, `client/tasks/cards/detail-cards.tsx`: Pass `board.paseoFor(card.hostId)` and `rawAgentId(card)` to `useTodoSummary`, `useFirstPrompt`, `useLastMessage`, `useLastHumanMessage`, `useSessionTokens`, `useSubagentTimeline`, `revealPath`, `ProjectIcon`, copy-ID, and add the **Host** detail property row.
- `client/tasks/cards/task-card.tsx` & `client/tasks/cards/card-menu.tsx`: Render compact host badge in `metaRow` when `showHostBadge && card.hostLabel`; add "Filter by host" menu item when multi-host.
- `client/tasks/board/filter-bar.tsx`, `client/tasks/board/board-menus.tsx`, `client/tasks/board/filter-options.ts`, `client/tasks/board/filter-sheet.tsx`, `client/tasks/board/desktop-board.tsx`, `client/tasks/board/phone-board.tsx`, `client/tasks/board/tablet-toolbar.tsx`, `client/tasks/board/empty-state.tsx`, `client/tasks/board/strings.ts`, `client/tasks/cards/strings.ts`: Add Host selector button/menu, `FilterSheet` Hosts section, host status dot, offline empty state, host labels in project/workspace menus when ambiguous across hosts, and en/zh strings.
- `client/tasks/board/sidebar-entry.tsx` & `client/tasks/board/prefetch.ts`: Aggregate sidebar counts via `useMultiHostTaskCounts` and warm active hosts in scope.
- `client/tasks/board/carry.ts`: Bump `SNAPSHOT_VERSION` if `CarriedBoard` shape changes.
- `docs/tasks-board.md`, `OVERVIEW.md`: Update docs per D1–D2.

## Criterion → Test / Evidence Map

| Criterion | Verification / Tests |
| --- | --- |
| AC1, AC8 (Merged view, ordering, dedupe, ID collision isolation, provider subagent exclusion) | New `test/unit/tasks-multi-host-data.test.ts`: two online hosts with overlapping raw `agentId`/`workspaceId`/`projectId`, duplicate `props.host.id` in `useHosts()`, deterministic tie-breaking, parent↔child host isolation, provider subagents excluded from counts, `loadMoreDone` & `refresh` fan-out. |
| AC2, AC4 (Host selector, filtering, per-card & detail host badge, search, card menu) | New `test/unit/tasks-multi-host-board.test.tsx`: desktop `FilterBar` Host menu, phone `FilterSheet` Hosts section (sticky header alignment), single-host hides Host selector & card badge, multi-host renders card `metaRow` host badge (including `mobile.compactCards`) & details Host row, search matches `hostLabel` & `rawAgentId`. |
| AC3 (Device persistence & stale host pruning) | Extend `test/unit/tasks-device-preferences.test.ts` & `test/unit/tasks-device-storage.test.ts`: `hostScope` defaults to `"all"`, persists/decodes `"all"` and `string[]`, does not write back to `TASKS_SETTINGS`, keeps offline selected host, prunes removed hosts with fallback to `"all"`. |
| AC5, AC6 (Cross-host routing, RPC bridge, graceful degradation, zero cross-host RPC contamination) | New `test/unit/tasks-multi-host-routing.test.ts`: `openAgent({ agentId, serverId })`, `respondToPermission`/`archive`/timeline hooks routed to host B's `PaseoApi`; `host-rpc.ts` routes `stop`/`read`/`unread`/`unarchive`/`rename`/`titleUpdate`/`revealPath` to host B's RPC when registered; asserts host A's RPC is NEVER called for host B's cards when host B lacks `better-paseo` and RPC-only actions are hidden. |
| AC7 (Offline, loading, error isolation) | Covered in `test/unit/tasks-multi-host-data.test.ts` and `test/unit/tasks-multi-host-board.test.tsx`: 1 online + 1 offline host (cards omitted, status shown), 1 ready + 1 slow loading host (board ready immediately), 1 errored host + 1 healthy host (non-blocking error + recovery on refresh), all-offline empty state. |
| AC9 (Sidebar counts & prefetch) | New/extended `test/unit/tasks-multi-host-sidebar.test.tsx`: `CountedTasksRow` aggregates counts across online hosts in `hostScope`, updates on host online/offline transition and scope switch, warms online hosts on intent. |
| AC10 (Typecheck, Hermes, pooled events, build) | Run `npm run typecheck`, `npm test` (incl. `test/unit/pooled-event-reads.test.ts` + all existing `tasks-*.test.*`), `npm run check:hermes`, `npm run build:client`. |
| D1, D2 (Docs) | Inspect git diff of `docs/tasks-board.md` and `OVERVIEW.md`. |

## Tasks

### T1: Implement multi-host Tasks board aggregation, routing, UI, tests, and docs
Single coherent task covering:
1. **Identity, host RPC registry, and multi-host data layer**: Add `client/tasks/host-id.ts`, `client/tasks/host-rpc.ts`, and `client/tasks/data/multi-host.ts`; update `model.ts`, `device-store.ts`, `device-preferences.ts`, `params.ts`, `contribute.tsx`, `chunk/entry.ts`, `carry.ts`, and `data/*` (per-host RPC loader resolution, `useMultiHostTasks`, `useMultiHostTaskCounts`, search & detail hooks).
2. **Per-host action & navigation routing**: Update `actions/index.ts`, `actions/title-update.ts`, `actions/question-dialog.ts`, `availability.ts`, `cards/rename-dialog.tsx`, `board/use-board.ts`, `board/board-parts.tsx`, `board/details-sidebar.tsx`, and `cards/detail-cards.tsx` so every SDK call, navigation call, and plugin RPC targets the card's owning host with `rawAgentId(card)` and degrades gracefully without cross-host RPC leakage.
3. **Board, card, and sidebar UI**: Update `cards/task-card.tsx`, `cards/card-menu.tsx`, `board/filter-bar.tsx`, `board/board-menus.tsx`, `board/filter-options.ts`, `board/filter-sheet.tsx`, `board/desktop-board.tsx`, `board/phone-board.tsx`, `board/tablet-toolbar.tsx`, `board/empty-state.tsx`, `board/sidebar-entry.tsx`, `board/prefetch.ts`, and en/zh `strings.ts`.
4. **Tests & docs**: Add multi-host unit/component tests (`tasks-multi-host-data.test.ts`, `tasks-multi-host-routing.test.ts`, `tasks-multi-host-board.test.tsx`, `tasks-multi-host-sidebar.test.tsx`), extend device-preferences tests, update `docs/tasks-board.md` and `OVERVIEW.md`, and pass all verification commands.

## Exact Commands and Prerequisites

### Prerequisites
- Worktree path: `/home/sinkerine/.paseo/worktrees/3py5w5f1/feat-multi-host-tasks` (branch `feat/multi-host-tasks`).
- Dependencies: `node_modules/` is not currently installed in this worktree; run `npm ci` in the worktree first before running checks.
- Note for `check:hermes`: downloads/caches legacy React Native 0.81.5 Hermes binary outside the repo on first run if not already cached.

### Verification commands (run in worktree root)
```bash
npm ci
npm run typecheck
npm test
npm run check:hermes
npm run build:client
```

## E2E

**Exempt from real-stack E2E.**
- Context: The repository has no root `AGENTS.md` (only `CLAUDE.md` referencing `@AGENTS.md`), so no E2E journey instructions exist.
- Decision: On 2026-12-13, the user explicitly chose **Exempt from real-stack E2E** via `ask_user`, relying on `npm run typecheck`, `npm test` (Vitest unit & React Test Renderer component tests, including multi-host suites and `test/unit/pooled-event-reads.test.ts`), `npm run check:hermes`, and `npm run build:client`.

## Approval

- **Plan revision**: v1 (2026-12-13)
- **Status**: Approved by the user for execution.
- **Approval question (`ask_user`)**: `Do you approve docs/features/multi-host-tasks-plan.md (v1) for execution?`
- **User answer**: `(Recommended) Approve plan v1 for execution`
