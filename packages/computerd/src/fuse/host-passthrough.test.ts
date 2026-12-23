import { describe, expect, test } from "vitest";

import type { HostMountRPC } from "@cloudflare/computer-rpc";
import { HostMountRegistry } from "@cloudflare/computer-rpc/server";

import type { FuseOps } from "./driver.js";
import { withHostPassthrough } from "./host-passthrough.js";
import { resolveMountIgnore } from "./ignore.js";
import { withLocalPassthrough } from "./passthrough.js";

const MOUNT = "/workspace";

function recordingOps(): { ops: FuseOps; calls: string[] } {
  const calls: string[] = [];
  const note =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push(name);
      const cb = args[args.length - 1] as (code: number, value?: unknown) => void;
      if (name === "readdir") cb(0, ["vfs-entry"]);
      else if (name === "getattr" || name === "fgetattr") cb(0, null);
      else if (name === "open" || name === "create" || name === "opendir") cb(0, 7);
      else if (name === "read" || name === "write") cb(0);
      else if (name === "readlink") cb(0, "vfs-link");
      else cb(0);
    };
  const ops = new Proxy({} as FuseOps, {
    get(_target, property: string) {
      if (property === "getBufferStats") return () => ({});
      return note(property);
    },
    has: () => true,
  });
  return { ops, calls };
}

function fakeHost(files: Record<string, string>): HostMountRPC & { calls: string[] } {
  const calls: string[] = [];
  const encoder = new TextEncoder();
  return {
    calls,
    async stat(path) {
      calls.push(`stat:${path}`);
      if (path === "/workspace/skills") return { type: "dir", size: 0, mtime: 1, mode: 0o755 };
      const file = files[path];
      if (file === undefined) return null;
      return { type: "file", size: encoder.encode(file).byteLength, mtime: 1, mode: 0o644 };
    },
    async readdir(path) {
      calls.push(`readdir:${path}`);
      if (path === "/workspace/skills") {
        return Object.keys(files)
          .filter((name) => name.startsWith("/workspace/skills/"))
          .map((name) => ({
            name: name.slice("/workspace/skills/".length),
            type: "file" as const,
            size: encoder.encode(files[name] ?? "").byteLength,
            mtime: 1,
            mode: 0o644,
          }));
      }
      return null;
    },
    async readFile(path, options) {
      calls.push(`read:${path}:${options?.offset ?? 0}:${options?.length ?? ""}`);
      const file = files[path];
      if (file === undefined) return null;
      const bytes = encoder.encode(file);
      const start = options?.offset ?? 0;
      const end = options?.length === undefined ? bytes.byteLength : start + options.length;
      return {
        stat: { type: "file", size: bytes.byteLength, mtime: 1, mode: 0o644 },
        bytes: bytes.subarray(start, end),
      };
    },
  };
}

function registered(host: HostMountRPC) {
  const registry = new HostMountRegistry();
  registry.register(host, [{ root: "/workspace/skills", mode: "read-only" }]);
  return registry;
}

describe("withHostPassthrough", () => {
  test("serves stat, readdir and ranged read from the host callback", async () => {
    const source = recordingOps();
    const host = fakeHost({ "/workspace/skills/a.md": "abcdef" });
    const { ops } = withHostPassthrough(source.ops, {
      registry: registered(host),
      mountPoint: MOUNT,
    });

    const stat = await new Promise<{ code: number; size?: number }>((resolve) => {
      ops.getattr("/skills/a.md", (code, value) => resolve({ code, size: value?.size }));
    });
    expect(stat).toEqual({ code: 0, size: 6 });

    const listing = await new Promise<string[]>((resolve) => {
      ops.readdir("/skills", (code, names) => {
        expect(code).toBe(0);
        resolve(names);
      });
    });
    expect(listing).toEqual(["a.md"]);

    const fh = await new Promise<number>((resolve) => {
      ops.open("/skills/a.md", 0, (code, handle) => {
        expect(code).toBe(0);
        resolve(handle as number);
      });
    });
    const buffer = Buffer.alloc(3);
    const bytes = await new Promise<number>((resolve) => {
      ops.read("/skills/a.md", fh, buffer, 3, 2, (n) => resolve(n));
    });
    expect(bytes).toBe(3);
    expect(buffer.toString()).toBe("cde");
    expect(source.calls).toEqual([]);
  });

  test("returns EROFS for writes under a read-only root", async () => {
    const source = recordingOps();
    const { ops } = withHostPassthrough(source.ops, {
      registry: registered(fakeHost({})),
      mountPoint: MOUNT,
    });
    const code = await new Promise<number>((resolve) => {
      ops.mkdir("/skills/new", 0o755, (result) => resolve(result));
    });
    expect(code).toBe(-30);
    expect(source.calls).toEqual([]);
  });

  test("reads a large file in ranges without buffering it whole", async () => {
    const source = recordingOps();
    const payload = "x".repeat(300_000);
    const host = fakeHost({ "/workspace/skills/big.bin": payload });
    const { ops } = withHostPassthrough(source.ops, {
      registry: registered(host),
      mountPoint: MOUNT,
    });
    const fh = await new Promise<number>((resolve) => {
      ops.open("/skills/big.bin", 0, (code, handle) => {
        expect(code).toBe(0);
        resolve(handle as number);
      });
    });
    const buffer = Buffer.alloc(16);
    const bytes = await new Promise<number>((resolve) => {
      ops.read("/skills/big.bin", fh, buffer, 16, 299_984, (n) => resolve(n));
    });
    expect(bytes).toBe(16);
    expect(buffer.toString()).toBe("x".repeat(16));
    expect(
      host.calls.some((call) => call.startsWith("read:/workspace/skills/big.bin:299984:16")),
    ).toBe(true);
  });

  test("caches repeat stats and negative lookups", async () => {
    const source = recordingOps();
    const host = fakeHost({ "/workspace/skills/a.md": "x" });
    const { ops, stats } = withHostPassthrough(source.ops, {
      registry: registered(host),
      mountPoint: MOUNT,
      cache: { ttlMs: 10_000 },
    });
    await new Promise<void>((resolve) => ops.getattr("/skills/a.md", () => resolve()));
    await new Promise<void>((resolve) => ops.getattr("/skills/a.md", () => resolve()));
    await new Promise<void>((resolve) => ops.getattr("/skills/missing.md", () => resolve()));
    await new Promise<void>((resolve) => ops.getattr("/skills/missing.md", () => resolve()));
    expect(host.calls.filter((call) => call.startsWith("stat:")).length).toBe(2);
    expect(stats().hits).toBeGreaterThan(0);
  });

  test("passes paths outside registered roots to the VFS", async () => {
    const source = recordingOps();
    const { ops } = withHostPassthrough(source.ops, {
      registry: registered(fakeHost({})),
      mountPoint: MOUNT,
    });
    await new Promise<void>((resolve) => ops.getattr("/src/main.ts", () => resolve()));
    expect(source.calls).toEqual(["getattr"]);
  });

  test("lets MOUNT_IGNORE win when a local-only path sits under a host root", async () => {
    const source = recordingOps();
    const host = fakeHost({ "/workspace/skills/a.md": "from-host" });
    const hosted = withHostPassthrough(source.ops, {
      registry: registered(host),
      mountPoint: MOUNT,
    });
    const { ops } = withLocalPassthrough(hosted.ops, {
      root: "/tmp/unused-host-passthrough",
      ignore: resolveMountIgnore(["/skills/node_modules"], MOUNT),
      mountPoint: MOUNT,
    });
    await new Promise<void>((resolve) => ops.getattr("/skills/a.md", () => resolve()));
    expect(host.calls.some((call) => call.includes("/skills/a.md"))).toBe(true);
  });

  test("falls through to the VFS after the registry resets", async () => {
    const source = recordingOps();
    const host = fakeHost({ "/workspace/skills/a.md": "x" });
    const registry = registered(host);
    const { ops } = withHostPassthrough(source.ops, {
      registry,
      mountPoint: MOUNT,
      cache: { ttlMs: 10_000 },
    });
    await new Promise<void>((resolve) => ops.getattr("/skills/a.md", () => resolve()));
    registry.reset();
    await new Promise<void>((resolve) => ops.getattr("/skills/a.md", () => resolve()));
    expect(source.calls).toEqual(["getattr"]);
  });
});
