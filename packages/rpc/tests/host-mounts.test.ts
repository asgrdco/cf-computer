import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { Database, initializeSchema } from "@cloudflare/dofs";
import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import { RpcTarget } from "capnweb";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { createSyncClient } from "../src/client";
import { HostMountRegistry } from "../src/host-mounts";
import type { HostMountRPC } from "../src/interface";
import { acceptWebSocketSession, createSyncServer } from "../src/server";

class FakeHost extends RpcTarget implements HostMountRPC {
  calls = 0;
  async stat(path: string) {
    this.calls += 1;
    if (path.endsWith("missing")) return null;
    return { type: "file" as const, size: 4, mtime: 1, mode: 0o644 };
  }
  async readdir() {
    this.calls += 1;
    return [{ name: "a.md", type: "file" as const, size: 4, mtime: 1, mode: 0o644 }];
  }
  async readFile() {
    this.calls += 1;
    return {
      stat: { type: "file" as const, size: 4, mtime: 1, mode: 0o644 },
      bytes: new TextEncoder().encode("data"),
    };
  }
}

interface Harness {
  url: string;
  registry: HostMountRegistry;
  close: () => Promise<void>;
}

async function startHarness(): Promise<Harness> {
  const storage = new SQLiteTestStorage();
  const db = new Database(storage);
  initializeSchema(db, () => 1000);
  const registry = new HostMountRegistry();
  const rpc = createSyncServer(db, { hostMounts: registry });
  const http: Server = createServer();
  const wss = new WebSocketServer({ server: http, path: "/rpc" });
  wss.on("connection", (ws) => {
    acceptWebSocketSession(ws, rpc);
    ws.once("close", () => registry.reset());
  });
  await new Promise<void>((res) => http.listen(0, "127.0.0.1", res));
  const { port } = http.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}/rpc`,
    registry,
    close: async () => {
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => http.close(() => res()));
      storage.close();
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("HostMountRegistry", () => {
  it("replaces a previous registration and clears on reset", () => {
    const registry = new HostMountRegistry();
    registry.register(new FakeHost(), [{ root: "/a", mode: "read-only" }]);
    registry.register(new FakeHost(), [{ root: "/b", mode: "read-only" }]);
    expect(registry.snapshot().roots).toEqual([{ root: "/b", mode: "read-only" }]);
    registry.reset();
    expect(registry.snapshot().host).toBeUndefined();
    expect(registry.snapshot().roots).toEqual([]);
  });
});

describe("registerHostMounts over the wire", () => {
  let harness: Harness | undefined;
  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it("lets the container call back into the host after registration", async () => {
    harness = await startHarness();
    const client = createSyncClient({ url: harness.url });
    const host = new FakeHost();
    await client.registerHostMounts?.({
      host,
      roots: [{ root: "/workspace/skills", mode: "read-only" }],
    });
    expect(harness.registry.snapshot().roots).toEqual([
      { root: "/workspace/skills", mode: "read-only" },
    ]);
    await expect(harness.registry.snapshot().host?.stat("/workspace/skills/a.md")).resolves.toEqual(
      {
        type: "file",
        size: 4,
        mtime: 1,
        mode: 0o644,
      },
    );
    await client.close();
  });

  it("clears the registration when the session closes and accepts a new one", async () => {
    harness = await startHarness();
    const first = createSyncClient({ url: harness.url });
    await first.registerHostMounts?.({
      host: new FakeHost(),
      roots: [{ root: "/workspace/skills", mode: "read-only" }],
    });
    await first.close();
    await waitFor(() => harness?.registry.snapshot().roots.length === 0);

    const next = new FakeHost();
    const second = createSyncClient({ url: harness.url });
    try {
      await second.registerHostMounts?.({
        host: next,
        roots: [{ root: "/workspace/skills", mode: "read-only" }],
      });
      const served = await harness.registry.snapshot().host?.readFile("/workspace/skills/a.md", {
        offset: 0,
        length: 4,
      });
      expect(Array.from(served?.bytes ?? [])).toEqual([100, 97, 116, 97]);
      expect(next.calls).toBe(1);
    } finally {
      await second.close();
    }
  });
});
