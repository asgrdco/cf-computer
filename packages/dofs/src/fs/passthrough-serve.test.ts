import { describe, expect, it } from "vitest";

import { createWorkspaceError } from "../errors";
import { registerPassthroughMounts } from "./passthrough";
import {
  servePassthroughReaddir,
  servePassthroughReadFile,
  servePassthroughStat,
} from "./passthrough";
import { listPassthroughMounts } from "./passthrough-registry";
import type { PassthroughDirent, PassthroughSource, PassthroughStat } from "./passthrough-registry";
import { withDB } from "./with-db";

const ROOT = "/workspace/skills";

function source(
  files: Record<string, string>,
  mode: "read-only" | "read-write" = "read-only",
): PassthroughSource {
  const encoder = new TextEncoder();
  const bytes = new Map(Object.entries(files).map(([path, text]) => [path, encoder.encode(text)]));
  const dirs = new Set<string>([""]);
  for (const path of bytes.keys()) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) dirs.add(parts.slice(0, index).join("/"));
  }
  const statOf = (path: string): PassthroughStat | null => {
    const file = bytes.get(path);
    if (file !== undefined)
      return { type: "file", size: file.byteLength, mtime: 1_000, mode: 0o644 };
    if (dirs.has(path)) return { type: "dir", size: 0, mtime: 2_000, mode: 0o755 };
    return null;
  };
  return {
    mode,
    async stat(path) {
      return statOf(path);
    },
    async readdir(path) {
      if (bytes.has(path)) throw createWorkspaceError("ENOTDIR", "not a directory", path);
      if (!dirs.has(path)) return null;
      const prefix = path === "" ? "" : `${path}/`;
      return [...dirs, ...bytes.keys()]
        .filter((name) => name !== "" && name.startsWith(prefix) && name !== path)
        .map((name) => name.slice(prefix.length))
        .filter((name) => !name.includes("/"))
        .map((name): PassthroughDirent => ({
          name,
          ...(statOf(`${prefix}${name}`) as PassthroughStat),
        }));
    },
    async readFile(path, options) {
      const file = bytes.get(path);
      if (file === undefined) return null;
      const stat = statOf(path) as PassthroughStat;
      const start = options?.range?.offset ?? 0;
      const end =
        options?.range?.length === undefined ? file.byteLength : start + options.range.length;
      const slice = file.slice(start, end);
      return {
        stat,
        offset: start,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(slice);
            controller.close();
          },
        }),
      };
    },
  };
}

describe("servePassthrough reads", () => {
  it("lists registered roots with their modes", async () => {
    await withDB((db) => {
      registerPassthroughMounts(
        db,
        new Map([
          [ROOT, source({ "a.md": "a" })],
          ["/workspace/scratch", source({ "b.md": "b" }, "read-write")],
        ]),
        () => 1,
      );
      expect(listPassthroughMounts(db)).toEqual([
        { root: ROOT, mode: "read-only" },
        { root: "/workspace/scratch", mode: "read-write" },
      ]);
    });
  });

  it("stats a file and a directory under the root", async () => {
    await withDB(async (db) => {
      registerPassthroughMounts(db, new Map([[ROOT, source({ "pdf/SKILL.md": "hi" })]]), () => 1);
      await expect(servePassthroughStat(db, ROOT)).resolves.toMatchObject({ type: "dir" });
      await expect(servePassthroughStat(db, `${ROOT}/pdf/SKILL.md`)).resolves.toMatchObject({
        type: "file",
        size: 2,
      });
    });
  });

  it("lists a directory and refuses to list a file", async () => {
    await withDB(async (db) => {
      registerPassthroughMounts(
        db,
        new Map([[ROOT, source({ "a.md": "a", "d/b.md": "b" })]]),
        () => 1,
      );
      const names = (await servePassthroughReaddir(db, ROOT)).map((entry) => entry.name).sort();
      expect(names).toEqual(["a.md", "d"]);
      await expect(servePassthroughReaddir(db, `${ROOT}/a.md`)).rejects.toMatchObject({
        code: "ENOTDIR",
      });
    });
  });

  it("reads a ranged window of a file and refuses a directory", async () => {
    await withDB(async (db) => {
      registerPassthroughMounts(db, new Map([[ROOT, source({ "a.md": "abcdef" })]]), () => 1);
      const read = await servePassthroughReadFile(db, `${ROOT}/a.md`, { offset: 2, length: 3 });
      expect(new TextDecoder().decode(read.bytes)).toBe("cde");
      await expect(servePassthroughReadFile(db, ROOT)).rejects.toMatchObject({ code: "EISDIR" });
    });
  });

  it("reports ENOENT for a missing path and for a path outside every root", async () => {
    await withDB(async (db) => {
      registerPassthroughMounts(db, new Map([[ROOT, source({ "a.md": "a" })]]), () => 1);
      await expect(servePassthroughStat(db, `${ROOT}/missing.md`)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(servePassthroughStat(db, "/workspace/other")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });
});
