import { useCallback, useEffect, useMemo, useRef } from "react";
import { Platform, type ViewProps } from "react-native";
import type { PaseoApi } from "@getpaseo/client";
import { hasTasksHold, holdTasks, releaseTasksHolds } from "../data";
import { tasksEnabled } from "./enabled";

/**
 * Warming the board ahead of a click. With the board closed the store opens
 * only the counts' status subscription; a board adds the attention list, the
 * done lane, workspaces, projects, labels and model names, and waits for the
 * attention list and the workspaces before it draws cards. So the sidebar
 * entry opens the board's subscriptions as soon as the user shows intent
 * (pointer over it or focus on web, a touch on iOS and Android), and the
 * board that mounts finds them open and ready: it sends nothing.
 *
 * Nothing runs at connect or while the user leaves the entry alone, and
 * nothing while the board is off. Without a board the warm subscriptions go
 * `INTENT_GRACE_MS` after the pointer leaves (focus goes, the touch ends);
 * after the last board closes they stay `BOARD_LINGER_MS`, so closing and
 * reopening is instant.
 */
export const INTENT_GRACE_MS = 10_000;
/**
 * A pointer must stay on the entry this long before it counts as intent; one
 * that merely passes over sends nothing. Focus and touch need no wait. A
 * click sooner than this just opens the board, which loads as it would
 * without a warm-up.
 */
export const HOVER_INTENT_MS = 80;
export const BOARD_LINGER_MS = 30_000;

export interface WarmHostTarget {
  readonly api: PaseoApi;
  readonly hostId?: string;
}

type WarmTargetInput = PaseoApi | readonly (PaseoApi | WarmHostTarget)[];

function normalizeWarmTargets(input: WarmTargetInput): WarmHostTarget[] {
  const list = Array.isArray(input) ? input : [input];
  return list.map((item) => ("api" in item ? item : { api: item }));
}

/** Intent began: open the board's subscriptions, or keep them open with no deadline. */
export function warmBoard(target: WarmTargetInput): void {
  if (tasksEnabled() !== true) return;
  normalizeWarmTargets(target).forEach(({ api, hostId }) => {
    holdTasks(api, "intent", null, hostId);
  });
}

/** Intent ended without a board, or with one: let the warm subscriptions go after the grace period. */
export function coolBoard(target: WarmTargetInput): void {
  normalizeWarmTargets(target).forEach(({ api, hostId }) => {
    if (hasTasksHold(api, "intent", hostId)) holdTasks(api, "intent", INTENT_GRACE_MS, hostId);
  });
}

/** A board lets go of its subscriptions: keep them a while for a quick reopen. */
export function lingerBoard(paseo: PaseoApi, hostId?: string): void {
  if (tasksEnabled() !== true) return;
  holdTasks(paseo, "linger", BOARD_LINGER_MS, hostId);
}

/**
 * The Command Center item opens the board from outside React, where there
 * is no `PaseoApi`; the sidebar entry lends it the ones it reads.
 * Selecting the item then sends the board's requests before the screen mounts.
 */
let entryTargets: WarmHostTarget[] = [];

export function prefetchBoardFromCommand(): void {
  if (entryTargets.length === 0 || tasksEnabled() !== true) return;
  entryTargets.forEach(({ api, hostId }) => {
    holdTasks(api, "intent", INTENT_GRACE_MS, hostId);
  });
}

/** The board was turned off: drop every warm hold now. */
export function releaseBoardPrefetch(): void {
  releaseTasksHolds();
}

type IntentProps = Pick<ViewProps, "onPointerEnter" | "onPointerLeave" | "onFocus" | "onBlur" | "onTouchStart" | "onTouchEnd" | "onTouchCancel">;

/**
 * Handlers for a board entry's wrapper: on web pointer enter / leave and
 * focus / blur (React's focus events bubble from the row's pressable); on
 * iOS and Android touch start / end, the press-in before the press. A
 * pointer counts after `HOVER_INTENT_MS` on the entry, focus and touch at
 * once. One hold per store whatever fires, so repeated hovers open nothing
 * twice.
 */
export function useBoardIntent(target: WarmTargetInput): IntentProps {
  const active = useRef(false);
  const latest = useRef(target);
  latest.current = target;
  const start = useCallback(() => {
    active.current = true;
    warmBoard(latest.current);
  }, []);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelHover = useCallback(() => {
    if (hoverTimer.current === null) return;
    clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
  }, []);
  const startNow = useCallback(() => {
    cancelHover();
    start();
  }, [cancelHover, start]);
  const hover = useCallback(() => {
    if (active.current || hoverTimer.current !== null) return;
    hoverTimer.current = setTimeout(() => {
      hoverTimer.current = null;
      start();
    }, HOVER_INTENT_MS);
  }, [start]);
  const end = useCallback(() => {
    cancelHover();
    if (!active.current) return;
    active.current = false;
    coolBoard(latest.current);
  }, [cancelHover]);
  const targets = normalizeWarmTargets(target);
  const targetKey = targets.map((item) => item.hostId ?? "").join("\u001f");
  useEffect(() => {
    const owned = normalizeWarmTargets(latest.current);
    entryTargets = owned;
    return () => {
      if (entryTargets === owned) entryTargets = [];
    };
  }, [targetKey]);
  // An entry that goes while the pointer is on it lets the hold run out.
  useEffect(() => end, [end]);
  return useMemo(
    () => (Platform.OS === "web"
      ? { onPointerEnter: hover, onPointerLeave: end, onFocus: startNow, onBlur: end }
      : { onTouchStart: startNow, onTouchEnd: end, onTouchCancel: end }),
    [hover, startNow, end],
  );
}

/** Tests only. */
export function resetBoardPrefetch(): void {
  releaseTasksHolds();
  entryTargets = [];
}
