import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { PaseoApi } from "@getpaseo/client";
import { type FirstPrompt, firstPromptStoreFor } from "./first-prompt";
import { requestSubagentFirstPrompt, subagentFirstPrompts } from "./subagent-timeline";
import { encodeHostEntityId, rawAgentId } from "../host-id";
import { LANE_ORDER, type LaneId, type LaneModel, type TaskCard } from "../model";

export interface SearchCoverage {
  /** Tasks whose read is still running. */
  pending: number;
  /** Tasks whose first message (or conversation) has been read: "ready" and "none" both finish a read. */
  loaded: number;
}

/**
 * First-message search is limited to the board's loaded cards. Never request
 * a closed agent's timeline: that would resume it. Details' cached messages
 * still participate after an agent closes. Clearing search stops queued work.
 */
function cardPromptTarget(
  api: PaseoApi,
  card: TaskCard,
  apiFor?: (hostId?: string) => PaseoApi | null,
): { store: ReturnType<typeof firstPromptStoreFor>; key: string } | null {
  const rawId = rawAgentId(card);
  if (card.subagent) {
    const key = card.hostId ? encodeHostEntityId(card.hostId, rawId) : rawId;
    return { store: subagentFirstPrompts, key };
  }
  const targetApi = card.hostId && apiFor ? apiFor(card.hostId) : api;
  if (!targetApi) return null;
  return { store: firstPromptStoreFor(targetApi), key: rawId };
}

export function useSearchFirstPrompts(
  api: PaseoApi,
  lanes: Record<LaneId, LaneModel>,
  query: string,
  enabled = true,
  apiFor?: (hostId?: string) => PaseoApi | null,
) {
  const store = firstPromptStoreFor(api);
  const active = Boolean(query.trim());
  const owner = useRef({}).current;
  const nextCards = useMemo(() => LANE_ORDER.flatMap((id) => lanes[id].cards), [lanes]);
  const cardsRef = useRef(nextCards);
  if (cardsRef.current.length !== nextCards.length || nextCards.some((card, index) => card !== cardsRef.current[index])) cardsRef.current = nextCards;
  const cards = cardsRef.current;
  const stores = useMemo(() => {
    const unique = new Set<ReturnType<typeof firstPromptStoreFor>>([store]);
    if (apiFor) {
      cards.forEach((card) => {
        const targetApi = card.hostId ? apiFor(card.hostId) : api;
        if (targetApi) unique.add(firstPromptStoreFor(targetApi));
      });
    }
    return [...unique];
  }, [store, api, apiFor, cards]);
  useEffect(() => {
    if (!active) return;
    return () => {
      stores.forEach((item) => item.release(owner));
      subagentFirstPrompts.release(owner);
    };
  }, [active, stores, owner]);
  const subscribe = useMemo(() => (listener: () => void) => {
    if (!active) return () => {};
    const unsubs = stores.map((item) => item.subscribe(listener));
    const subs = subagentFirstPrompts.subscribe(listener);
    return () => {
      unsubs.forEach((stop) => stop());
      subs();
    };
  }, [stores, active]);
  const snapshot = () => active ? `${stores.map((item) => item.version()).join(",")}:${subagentFirstPrompts.version()}` : "";
  const revision = useSyncExternalStore(subscribe, snapshot, snapshot);
  const byId = useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);
  const latestCards = useRef(byId);
  latestCards.current = byId;
  const latestActive = useRef(active);
  latestActive.current = active && enabled;
  const requests = useRef(new Set<Promise<void>>());
  const enqueue = useRef<((cards: readonly TaskCard[]) => void) | null>(null);
  const wake = useRef<(() => void) | null>(null);
  // Card identities also change on token updates. Only eligibility or a new prompt
  // should restart the queue (a previously empty timeline may now have a message).
  const requestKey = useMemo(() => JSON.stringify(cards.map((card) => [card.id, card.closed, card.parent?.id, card.timing.lastUserMessageAt])), [cards]);
  useEffect(() => {
    if (!active) return;
    for (const card of cards) {
      const target = cardPromptTarget(api, card, apiFor);
      if (!target) continue;
      target.store.claim(target.key, owner, () => {
        const current = latestCards.current.get(card.subagent ? card.parent?.id ?? "" : card.id);
        return latestActive.current && latestCards.current.has(card.id) && current !== undefined && !current.closed;
      });
    }
  }, [active, cards, revision, api, apiFor, owner]);
  useEffect(() => {
    if (!active || !enabled) return;
    let live = true;
    let started = false;
    const queue: TaskCard[] = [];
    const seen = new Set<string>();
    const work = () => {
      while (live && started && queue.length && requests.current.size < 4) {
        const card = queue.shift()!;
        const target = cardPromptTarget(api, card, apiFor);
        if (!target) continue;
        const state = target.store.read(target.key).state;
        if (state === "ready") continue;
        const canRead = () => {
          const current = latestCards.current.get(card.subagent ? card.parent!.id : card.id);
          return live && latestCards.current.has(card.id) && current !== undefined && !current.closed;
        };
        if (!canRead()) { seen.delete(JSON.stringify([card.id, card.parent?.id, card.timing.lastUserMessageAt])); continue; }
        const request = card.subagent
          ? requestSubagentFirstPrompt(rawAgentId(card), rawAgentId({ id: card.parent!.id }), canRead, owner, card.hostId)
          : target.store.request(target.key, canRead, owner);
        requests.current.add(request);
        void request.finally(() => {
          requests.current.delete(request);
          if (live && target.store.read(target.key).state === "idle") {
            const key = JSON.stringify([card.id, card.parent?.id, card.timing.lastUserMessageAt]);
            seen.delete(key);
            if (canRead()) { seen.add(key); queue.push(card); }
          }
          wake.current?.();
        });
      }
    };
    wake.current = work;
    enqueue.current = (next) => {
      for (const card of next) {
        const owner = latestCards.current.get(card.subagent ? card.parent?.id ?? "" : card.id);
        if (card.closed || !owner || owner.closed) continue;
        const key = JSON.stringify([card.id, card.parent?.id, card.timing.lastUserMessageAt]);
        if (seen.has(key)) continue;
        seen.add(key);
        queue.push(card);
      }
      work();
    };
    const timer = setTimeout(() => { started = true; work(); }, 200);
    return () => { live = false; enqueue.current = null; wake.current = null; clearTimeout(timer); };
  }, [api, apiFor, active, enabled, owner]);
  useEffect(() => { enqueue.current?.(cards); }, [requestKey, store, active, enabled]);

  const status = useMemo(() => createSearchCoverage(api, () => [...latestCards.current.values()], () => latestActive.current, (id) => latestCards.current.get(id), apiFor), [api, apiFor]);
  const nextMessages = useMemo(() => {
    const messages = new Map<string, string>();
    if (active) for (const card of cards) {
      const target = cardPromptTarget(api, card, apiFor);
      if (!target) continue;
      const prompt = target.store.read(target.key);
      if (prompt.state === "ready") messages.set(card.id, prompt.text);
    }
    return messages;
  }, [api, apiFor, cards, active, revision]);
  // Loading/error count changes update leaf subscribers, not the lane filter.
  const messages = useRef(nextMessages);
  if (messages.current.size !== nextMessages.size || [...nextMessages].some(([id, text]) => messages.current.get(id) !== text)) messages.current = nextMessages;
  const coverage = status.read();
  return { messages: messages.current, coverage: { pending: coverage.pending, loaded: coverage.loaded }, status };
}

export interface SearchCoverageControl {
  subscribe(listener: () => void): () => void;
  read(): SearchCoverage;
  prompt(card: TaskCard): SearchPrompt;
}

export type SearchPrompt = FirstPrompt & { field?: "conversation" };

/** Shared by a card's retry and the board-wide failed batch. Recheck before every page. */
export function retrySearchPrompt(
  api: PaseoApi,
  card: TaskCard,
  cardById: (id: string) => TaskCard | undefined,
  owner?: object,
  active = () => true,
  apiFor?: (hostId?: string) => PaseoApi | null,
): Promise<void> {
  const ownerId = card.subagent ? card.parent?.id : card.id;
  const canRead = () => Boolean(active() && ownerId && cardById(card.id) && cardById(ownerId) && !cardById(ownerId)!.closed && !cardById(card.id)!.closed);
  if (!ownerId || !canRead()) return Promise.resolve();
  const target = cardPromptTarget(api, card, apiFor);
  if (!target) return Promise.resolve();
  return card.subagent
    ? requestSubagentFirstPrompt(rawAgentId(card), rawAgentId({ id: ownerId }), canRead, owner, card.hostId)
    : target.store.request(target.key, canRead, owner);
}

/** Leaf subscribers observe counts directly; a loading tick does not invalidate the board. */
export function createSearchCoverage(
  api: PaseoApi,
  getCards: () => readonly TaskCard[],
  isActive: () => boolean,
  cardById: (id: string) => TaskCard | undefined,
  apiFor?: (hostId?: string) => PaseoApi | null,
): SearchCoverageControl {
  const store = firstPromptStoreFor(api);
  const listeners = new Set<() => void>();
  let snapshot: SearchCoverage = { pending: 0, loaded: 0 };
  const pendingPrompt: FirstPrompt = { state: "idle" };
  return {
    prompt(card) {
      const target = cardPromptTarget(api, card, apiFor);
      if (!target) return pendingPrompt;
      const prompt = target.store.read(target.key);
      return prompt.state === "loading" || prompt.state === "idle" ? pendingPrompt : prompt;
    },
    subscribe(listener) {
      listeners.add(listener);
      const storesToWatch = new Set([store]);
      if (apiFor) {
        getCards().forEach((card) => {
          const targetApi = card.hostId ? apiFor(card.hostId) : api;
          if (targetApi) storesToWatch.add(firstPromptStoreFor(targetApi));
        });
      }
      const unsubs = [...storesToWatch].map((item) => item.subscribe(listener));
      const sub = subagentFirstPrompts.subscribe(listener);
      return () => {
        listeners.delete(listener);
        unsubs.forEach((stop) => stop());
        sub();
      };
    },
    read() {
      const next: SearchCoverage = { pending: 0, loaded: 0 };
      if (isActive()) for (const card of getCards()) {
        const target = cardPromptTarget(api, card, apiFor);
        if (!target) continue;
        const prompt = target.store.read(target.key);
        if (prompt.state === "ready" || prompt.state === "none") { next.loaded++; continue; }
        // A read that failed or never started (closed session) is neither pending nor loaded.
        if (prompt.state === "error") continue;
        const owner = cardById(card.subagent ? card.parent?.id ?? "" : card.id);
        if (card.closed || !owner || owner.closed) continue;
        next.pending++;
      }
      if (next.pending !== snapshot.pending || next.loaded !== snapshot.loaded) snapshot = next;
      return snapshot;
    },
  };
}
