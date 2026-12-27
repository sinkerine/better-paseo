/** Marks Paseo's rich-text composer (0.22 and later): a contenteditable with one paragraph per line. */
export const PROMPT_EDITOR_SELECTOR = "[data-prompt-editor]";

/** The engine leaves its instance on the element; it knows the caret while the composer is unfocused. */
type EngineElement = HTMLElement & {
  editor?: { state?: { selection: { from: number }; doc: { textBetween(from: number, to: number, lineBreak: string): string } } };
};

function promptEditorText(editor: HTMLElement): string {
  return Array.from(editor.children, (line) => line.textContent ?? "").join("\n");
}

/** The text in front of the caret, or the whole draft when the engine is out of reach. */
function textBeforeCaret(editor: HTMLElement): string {
  const state = (editor as EngineElement).editor?.state;
  return state ? state.doc.textBetween(0, state.selection.from, "\n") : promptEditorText(editor);
}

/**
 * Inserts at the composer's caret and reports whether the draft changed.
 *
 * It goes in as a paste because the engine owns the document: a paste lands at
 * the caret the engine kept while the transcript held the page's selection,
 * reaches the host's draft, and undoes in one step.
 */
export function insertIntoPromptEditor(editor: HTMLElement, textFor: (head: string) => string): boolean {
  const view = editor.ownerDocument.defaultView!;
  const before = promptEditorText(editor);
  const clipboardData = new view.DataTransfer();
  clipboardData.setData("text/plain", textFor(textBeforeCaret(editor)));
  editor.focus();
  editor.dispatchEvent(new view.ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  return promptEditorText(editor) !== before;
}
