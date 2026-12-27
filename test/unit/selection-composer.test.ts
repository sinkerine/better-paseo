import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => import("./helpers/rn-mock"));
vi.mock("@getpaseo/plugin/client/ui", () => ({ copyText: vi.fn() }));

// The DOM is a system boundary: a tree of elements, each composer a textarea
// that is on screen unless its tab or pane is hidden.
class FakeElement {
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  constructor(public marked = false, public shown = true) {}
  add(...children: FakeElement[]) {
    for (const child of children) { child.parentElement = this; this.children.push(child); }
    return this;
  }
  querySelectorAll(): FakeElement[] {
    return this.children.flatMap((child) => [...(child.marked ? [child] : []), ...child.querySelectorAll()]);
  }
  querySelector(): null { return null; }
  getClientRects() {
    for (let node: FakeElement | null = this; node; node = node.parentElement) if (!node.shown) return [];
    return [{}];
  }
}
class FakeTextArea extends FakeElement {}
Object.assign(globalThis, { HTMLTextAreaElement: FakeTextArea, HTMLInputElement: class {} });
const { insertIntoComposer, nearestComposer } = await import("../../client/components/selection-actions");

describe("Add to chat target", () => {
  it("takes the composer of the selection's own chat, not a hidden tab's that comes first", () => {
    const hiddenTab = new FakeElement(false, false);
    const hiddenComposer = new FakeTextArea(true);
    hiddenTab.add(new FakeElement().add(hiddenComposer));
    const timeline = new FakeElement();
    const selection = new FakeElement();
    timeline.add(new FakeElement().add(selection));
    const ownComposer = new FakeTextArea(true);
    const shownTab = new FakeElement().add(timeline, ownComposer);
    const otherPane = new FakeElement().add(new FakeTextArea(true));
    new FakeElement().add(hiddenTab, shownTab, otherPane);

    expect(nearestComposer(selection as unknown as Element)).toBe(ownComposer);
  });

  it("finds nothing when every composer is hidden", () => {
    const selection = new FakeElement();
    new FakeElement().add(selection, new FakeElement(false, false).add(new FakeTextArea(true)));
    expect(nearestComposer(selection as unknown as Element)).toBeNull();
    expect(nearestComposer(null)).toBeNull();
  });
});

describe("Add to chat in the rich-text composer", () => {
  const OWNER = JSON.stringify(["host", "agent"]);
  class FakeTransfer {
    text = "";
    setData(_type: string, text: string) { this.text = text; }
  }
  class FakePaste {
    constructor(public type: string, public init: { clipboardData: FakeTransfer }) {}
  }

  /** Paseo 0.22's composer: paragraphs in a contenteditable whose engine applies pastes at its own caret. */
  function richComposer(draft: string, { caret = draft.length, editable = true, root = OWNER } = {}) {
    let text = draft;
    const editor = {
      isContentEditable: editable,
      matches: (selector: string) => selector === "[data-prompt-editor]",
      getClientRects: () => [{}],
      get children() { return text.split("\n").map((textContent) => ({ textContent })); },
      editor: { state: { selection: { from: caret }, doc: { textBetween: (from: number, to: number) => draft.slice(from, to) } } },
      focus: vi.fn(),
      dispatchEvent(event: FakePaste) {
        text = text.slice(0, caret) + event.init.clipboardData.text + text.slice(caret);
        return false;
      },
      ownerDocument: {} as object,
    };
    const composerRoot = {
      getAttribute: () => root,
      querySelectorAll: (selector: string) => selector.includes("[data-prompt-editor]") ? [editor] : [],
    };
    editor.ownerDocument = {
      defaultView: {
        HTMLTextAreaElement: FakeTextArea, HTMLInputElement: class {}, DataTransfer: FakeTransfer, ClipboardEvent: FakePaste,
        getComputedStyle: () => ({ visibility: "visible" }),
      },
      querySelectorAll: () => [composerRoot],
    };
    const selection = { parentElement: null, getAttribute: () => OWNER, ownerDocument: editor.ownerDocument } as unknown as Element;
    return { selection, editor, text: () => text };
  }

  it("adds the selection after the draft, on its own paragraph", () => {
    const composer = richComposer("draft");
    expect(insertIntoComposer("picked", composer.selection)).toBe(true);
    expect(composer.text()).toBe("draft\n\npicked\n");
    expect(composer.editor.focus).toHaveBeenCalled();
  });

  it("spaces the selection from the text before the caret", () => {
    const composer = richComposer("one\ntwo", { caret: 4 });
    expect(insertIntoComposer("picked", composer.selection)).toBe(true);
    expect(composer.text()).toBe("one\n\npicked\ntwo");
  });

  it("refuses a locked composer and another chat's composer", () => {
    for (const composer of [
      richComposer("draft", { editable: false }),
      richComposer("draft", { root: JSON.stringify(["host", "other"]) }),
    ]) {
      expect(insertIntoComposer("picked", composer.selection)).toBe(false);
      expect(composer.text()).toBe("draft");
    }
  });
});
