import { createContext, type ReactNode } from "react";
import type { PluginTimelineItemProps as SdkTimelineItemProps } from "@getpaseo/plugin/client";

/** Host-owned draft editing, supplied by the composer-enabled Paseo host. */
export interface ChatComposer {
  appendText(text: string): boolean;
}

// The published 0.11.2 SDK predates this host prop. Keep the capability optional
// until the SDK release includes it; a host without it exposes no add action.
export type ComposerTimelineItemProps<Data = unknown> = SdkTimelineItemProps<Data> & {
  composer?: ChatComposer;
  /**
   * The host's completed-turn menu (Fork), on a host that lets the renderer
   * place it (`turnActions: "inline"`) and then draws no footer of its own.
   * Null on a row that does not end its turn, undefined on other hosts.
   */
  turnActions?: ReactNode;
  openBrowserBeside?: (url: string) => void;
};

export const ChatComposerContext = createContext<ChatComposer | undefined>(undefined);

/**
 * True where no message box belongs, such as the Tasks details: menus there
 * leave out Quote and Add to chat even on web, where a composer could still
 * be found elsewhere on the page.
 */
export const NoComposerContext = createContext(false);

/** A Markdown quote with room to type after it, as the BTW draft takes it. */
export function quoteText(text: string): string {
  return text.split("\n").map((line) => line.trim() ? `> ${line}` : ">").join("\n") + "\n\n";
}

export function composerQuoteText(text: string): string {
  return text.endsWith("\n") ? text : text + "\n";
}
