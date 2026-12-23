// Session-scoped registration of the durable object's passthrough
// read callback. computerd holds one registry for the process; each
// WebSocket session replaces or clears it. The host stub passed into
// registerHostMounts is duplicated here because capnweb disposes the
// callee's copy of a parameter stub when the call returns.

import type { HostMountRoot, HostMountRPC } from "./interface";

type RetainedHost = HostMountRPC & {
  dup?: () => HostMountRPC;
  [Symbol.dispose]?: () => void;
  onRpcBroken?: (cb: (error: unknown) => void) => void;
};

export interface HostMountSnapshot {
  readonly host: HostMountRPC | undefined;
  readonly roots: readonly HostMountRoot[];
  readonly generation: number;
}

export class HostMountRegistry {
  #host: RetainedHost | undefined;
  #roots: HostMountRoot[] = [];
  #generation = 0;
  readonly #listeners = new Set<(snapshot: HostMountSnapshot) => void>();

  snapshot(): HostMountSnapshot {
    return { host: this.#host, roots: this.#roots, generation: this.#generation };
  }

  register(host: HostMountRPC, roots: readonly HostMountRoot[]): void {
    this.#release();
    this.#host = retain(host);
    this.#roots = roots.map((entry) => ({ root: entry.root, mode: entry.mode }));
    this.#generation += 1;
    this.#watchBroken(this.#host);
    this.#emit();
  }

  reset(): void {
    if (this.#host === undefined && this.#roots.length === 0) return;
    this.#release();
    this.#roots = [];
    this.#generation += 1;
    this.#emit();
  }

  subscribe(listener: (snapshot: HostMountSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #watchBroken(host: RetainedHost): void {
    if (typeof host.onRpcBroken !== "function") return;
    host.onRpcBroken(() => {
      if (this.#host === host) this.reset();
    });
  }

  #release(): void {
    const host = this.#host;
    this.#host = undefined;
    try {
      host?.[Symbol.dispose]?.();
    } catch {
      // The session may already have dropped the stub.
    }
  }

  #emit(): void {
    const snapshot = this.snapshot();
    for (const listener of this.#listeners) listener(snapshot);
  }
}

function retain(host: HostMountRPC): RetainedHost {
  const stub = host as RetainedHost;
  return typeof stub.dup === "function" ? (stub.dup() as RetainedHost) : stub;
}
