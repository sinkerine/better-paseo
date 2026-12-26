import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./helpers/quiet-renderer";

const host = vi.hoisted(() => ({
  open: vi.fn(),
  error: vi.fn(),
  reveal: vi.fn(async (_input: unknown) => ({ revealed: null as string | null, error: null as string | null })),
  located: { path: null as string | null, directory: false, error: null as string | null } as Record<string, unknown>,
}));
const agent = { cwd: "/repo/app", workspaceId: "w1" };
const client = {
  useAgent: (_id: string, select: (value: typeof agent) => unknown) => select(agent),
  useWorkspace: (_id: string, select: (value: { directory: string }) => unknown) => select({ directory: "/repo" }),
  useRpc: (contract: { name: string }) => contract.name === "file.reveal" ? host.reveal : async () => host.located,
};
vi.mock("@getpaseo/plugin/client/react-native", () => ({ useToast: () => ({ error: host.error }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function press(path: string, withLayout = true) {
  vi.resetModules();
  vi.doMock("@getpaseo/plugin/client", () => withLayout
    ? { ...client, useWorkspaceLayout: (workspaceId: string) => ({ open: (target: unknown) => host.open(workspaceId, target) }) }
    : client);
  const { useOpenPath } = await import("../../client/ui/use-open-path");
  let open!: (path: string) => void;
  function Probe() {
    open = useOpenPath("a1");
    return null;
  }
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => { renderer = TestRenderer.create(React.createElement(Probe)); });
  await act(async () => open(path));
  act(() => renderer.unmount());
}

beforeEach(() => {
  vi.clearAllMocks();
  host.reveal.mockResolvedValue({ revealed: null, error: null });
});

describe("useOpenPath", () => {
  it.each([
    [{ path: "/repo/docs/a.md", directory: false, lineStart: 3 }, { panelId: "paseo/file", params: { path: "docs/a.md", lineStart: 3 } }],
    [{ path: "/etc/hosts", directory: false }, { panelId: "paseo/file", params: { path: "/etc/hosts" } }],
    [{ path: "/repo/docs", directory: true }, { panelId: "paseo/files", params: { reveal: "docs" } }],
    [{ path: "/repo", directory: true }, { panelId: "paseo/files", params: {} }],
  ])("opens %o in the workspace", async (located, target) => {
    host.located = { ...located, error: null };
    await press("pressed");
    expect(host.open).toHaveBeenCalledExactlyOnceWith("w1", target);
    expect(host.reveal).not.toHaveBeenCalled();
    expect(host.error).not.toHaveBeenCalled();
  });

  it("opens a folder outside the workspace on the daemon's machine", async () => {
    host.located = { path: "/etc", directory: true, error: null };
    await press("/etc");
    expect(host.open).not.toHaveBeenCalled();
    expect(host.reveal).toHaveBeenCalledWith({ cwd: "/repo/app", path: "/etc" });
  });

  it("shows why a path did not open", async () => {
    host.located = { path: null, directory: false, error: "File not found: a.md" };
    await press("a.md");
    expect(host.error).toHaveBeenCalledWith("File not found: a.md");
    host.located = { path: "/repo/a.md", directory: false, error: null };
    host.open.mockImplementationOnce(() => { throw new Error("The workspace is not available on this client."); });
    await press("a.md");
    expect(host.error).toHaveBeenLastCalledWith("The workspace is not available on this client.");
  });

  it("falls back to the daemon's machine on a host without the layout API", async () => {
    host.reveal.mockResolvedValue({ revealed: null, error: "ENOENT" });
    await press("/repo/a.md", false);
    expect(host.reveal).toHaveBeenCalledWith({ cwd: "/repo/app", path: "/repo/a.md" });
    expect(host.error).toHaveBeenCalledWith("ENOENT");
  });
});
