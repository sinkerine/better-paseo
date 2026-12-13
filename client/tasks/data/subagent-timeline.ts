import { useEffect, useState, useSyncExternalStore } from "react";
import { tasksSubagentTimelineRpc } from "../../../shared/tasks-rpc";
import { decodeHostEntityId, encodeHostEntityId } from "../host-id";
import { getHostRpc } from "../host-rpc";
import { createFirstPromptStore, type FirstPrompt } from "./first-prompt";
import { createLastMessageStore, type LastMessage } from "./last-message";

/**
 * A provider subagent's prompt and latest reply, for its details. `PaseoApi`
 * cannot read a subagent's timeline, so the plugin server reads it off the
 * daemon (`tasks.subagent-timeline`); the stores are the agent ones, handed
 * a timeline that asks the server. The task the subagent was given is its
 * timeline's first user message, its report the last assistant message.
 */
export type SubagentTimelineLoader = (input: {
  parentAgentId: string;
  subagentId: string;
  direction: "after" | "tail";
  limit: number;
}) => Promise<{ rows: Array<{ type: string; text?: string; timestamp?: string }>; error: string | null }>;

let loader: SubagentTimelineLoader | null = null;

/** `chunk/entry` sets the loader. */
export function setSubagentTimelineLoader(next: SubagentTimelineLoader | null): void {
  loader = next;
}

/** How often a running subagent's latest reply is read again while its details show. */
const POLL_MS = 15_000;

/** Each subagent's parent (and optional host), which the daemon's request names with it. */
const parents = new Map<string, { parentAgentId: string; hostId?: string }>();

const api = {
  agents: {
    ref: (scopedSubagentId: string) => ({
      timeline: {
        refetch(options: { direction?: string; limit?: number }) {
          const entry = parents.get(scopedSubagentId);
          if (!entry) return Promise.reject(new Error("No subagent timeline loader."));
          const subagentId = decodeHostEntityId(scopedSubagentId)?.rawId ?? scopedSubagentId;
          const load: SubagentTimelineLoader | null =
            entry.hostId !== undefined
              ? (() => {
                  const rpc = getHostRpc(entry.hostId);
                  return rpc ? (input) => rpc.call(tasksSubagentTimelineRpc, input) : null;
                })()
              : loader;
          if (!load) return Promise.reject(new Error("No subagent timeline loader."));
          return load({ parentAgentId: entry.parentAgentId, subagentId, direction: options.direction === "tail" ? "tail" : "after", limit: options.limit ?? 40 }).then((page) => ({
            entries: page.rows.map(({ timestamp, ...item }) => ({ timestamp, item })),
            error: page.error,
          }));
        },
      },
    }),
  },
} as unknown as Parameters<typeof createFirstPromptStore>[0];

const prompts = createFirstPromptStore(api);
const messages = createLastMessageStore(api);

export { prompts as subagentFirstPrompts };

/** Search and details share the first-message cache; a subagent always names its own parent. */
export function requestSubagentFirstPrompt(
  subagentId: string,
  parentAgentId: string,
  canRead?: () => boolean,
  owner?: object,
  hostId?: string,
): Promise<void> {
  const key = hostId ? encodeHostEntityId(hostId, subagentId) : subagentId;
  const rawSubId = decodeHostEntityId(subagentId)?.rawId ?? subagentId;
  const rawParentId = decodeHostEntityId(parentAgentId)?.rawId ?? parentAgentId;
  parents.set(key, { parentAgentId: rawParentId, hostId });
  return prompts.request(key, canRead, owner);
}

/**
 * A subagent's first prompt and latest reply, read while `auto` (its details
 * show); the reply again every 15 s while it runs, and when its status or
 * last update moves.
 */
export function useSubagentTimeline(
  subagent: { id: string; parentId: string; running: boolean; version: string; hostId?: string },
  auto: boolean,
): { firstPrompt: { prompt: FirstPrompt; load(): void }; lastMessage: { prompt: LastMessage; load(): void } } {
  const { id, parentId, running, hostId } = subagent;
  const key = hostId ? encodeHostEntityId(hostId, id) : id;
  if (id && parentId) {
    const rawParentId = decodeHostEntityId(parentId)?.rawId ?? parentId;
    parents.set(key, { parentAgentId: rawParentId, hostId });
  }
  const prompt = useSyncExternalStore(prompts.subscribe, () => prompts.readForDetails(key), () => prompts.readForDetails(key));
  useEffect(() => { if (auto && key) prompts.retain(key); }, [key, auto]);
  const message = useSyncExternalStore(messages.subscribe, () => messages.read(key), () => messages.read(key));
  const [tick, setTick] = useState(0);
  const version = `${subagent.version}|${tick}`;
  useEffect(() => {
    if (auto && key) prompts.request(key);
  }, [key, auto]);
  useEffect(() => {
    if (auto && key) messages.request(key, version);
  }, [key, auto, version]);
  useEffect(() => {
    if (!auto || !running || !key) return;
    const timer = setInterval(() => setTick((was) => was + 1), POLL_MS);
    return () => clearInterval(timer);
  }, [key, auto, running]);
  return {
    firstPrompt: { prompt, load: () => prompts.request(key) },
    lastMessage: { prompt: message, load: () => messages.request(key, version) },
  };
}
