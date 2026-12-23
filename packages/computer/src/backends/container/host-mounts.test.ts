import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import { describe, expect, it } from "vitest";

import type { PassthroughMount } from "../../mounts/types";
import { Workspace } from "../../workspace";
import {
  assertHostMountIgnoreDisjoint,
  HostMountTarget,
  readOnlyHostMountRoots,
} from "./host-mounts";

function fakeMount(): PassthroughMount {
  return {
    kind: "fake",
    strategy: "passthrough",
    mode: "read-only",
    async stat(path) {
      if (path === "") return { type: "dir", size: 0, mtime: 1, mode: 0o755 };
      if (path === "a.md") return { type: "file", size: 2, mtime: 1, mode: 0o644 };
      return null;
    },
    async readdir(path) {
      if (path === "") return [{ name: "a.md", type: "file", size: 2, mtime: 1, mode: 0o644 }];
      return null;
    },
    async readFile(path) {
      if (path !== "a.md") return null;
      return {
        stat: { type: "file", size: 2, mtime: 1, mode: 0o644 },
        offset: 0,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("hi"));
            controller.close();
          },
        }),
      };
    },
  };
}

describe("host mount dispatch", () => {
  it("exposes read-only roots from the workspace store", () => {
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      mounts: { "/workspace/skills": fakeMount() },
    });
    expect(workspace.passthroughMounts()).toEqual([
      { root: "/workspace/skills", mode: "read-only" },
    ]);
    expect(readOnlyHostMountRoots(workspace.db)).toEqual([
      { root: "/workspace/skills", mode: "read-only" },
    ]);
  });

  it("serves stat, readdir and read through the host callback", async () => {
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      mounts: { "/workspace/skills": fakeMount() },
    });
    const host = new HostMountTarget(workspace.db);
    await expect(host.stat("/workspace/skills/a.md")).resolves.toMatchObject({
      type: "file",
      size: 2,
    });
    await expect(host.readdir("/workspace/skills")).resolves.toEqual([
      expect.objectContaining({ name: "a.md" }),
    ]);
    const read = await host.readFile("/workspace/skills/a.md");
    expect(new TextDecoder().decode(read?.bytes)).toBe("hi");
    await expect(host.stat("/workspace/skills/missing")).resolves.toBeNull();
  });

  it("rejects a passthrough root that MOUNT_IGNORE would keep local", () => {
    expect(() =>
      assertHostMountIgnoreDisjoint([{ root: "/workspace/skills" }], ["/skills"], "/workspace"),
    ).toThrow(/overlaps MOUNT_IGNORE/);
  });

  it("allows a descendant ignore pattern under a passthrough root", () => {
    expect(() =>
      assertHostMountIgnoreDisjoint(
        [{ root: "/workspace/skills" }],
        ["**/node_modules"],
        "/workspace",
      ),
    ).not.toThrow();
  });
});
