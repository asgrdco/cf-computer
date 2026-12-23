// On-demand reads of durable-object passthrough mounts.
//
// A decorator over FuseOps, same shape as withLocalPassthrough. Paths
// at or below a registered read-only host-mount root are served by
// calling back to the durable object. Nothing under those roots is
// written into the container store or onto container disk.
//
// Writes under a read-only root fail with EROFS. Read-write roots are
// recorded for diagnostics and left to the VFS, which does not hold
// their files: container commands still cannot see them.
//
// The userspace shim does not use this decorator. See computerd.ts.

// fuse-napi completes every operation by invoking the kernel callback.
// There is no promise-returning form of getattr, readdir or read.
/* oxlint-disable promise/no-callback-in-promise */

import { constants as fsConstants } from "node:fs";

import type {
  HostMountDirent,
  HostMountRoot,
  HostMountRPC,
  HostMountStat,
} from "@cloudflare/computer-rpc";
import type { HostMountRegistry } from "@cloudflare/computer-rpc/server";

import type { FuseOps, FuseStat } from "./driver.js";

const ERRNO = {
  ENOENT: -2,
  EIO: -5,
  EBADF: -9,
  EACCES: -13,
  EEXIST: -17,
  EXDEV: -18,
  ENOTDIR: -20,
  EISDIR: -21,
  EINVAL: -22,
  EROFS: -30,
  ENOTEMPTY: -39,
} as const;

const PREFERRED_IO_BLOCK_SIZE = 4096;
const STAT_BLOCK_SIZE = 512;
const HOST_HANDLE_BASE = 0x2000_0000;

const DEFAULT_CACHE = {
  maxEntries: 4096,
  maxBytes: 8 * 1024 * 1024,
  maxFileBytes: 1024 * 1024,
  ttlMs: 1000,
} as const;

export interface HostPassthroughCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxFileBytes?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export interface HostPassthroughOptions {
  readonly registry: HostMountRegistry;
  readonly mountPoint: string;
  readonly cache?: HostPassthroughCacheOptions;
}

export interface HostPassthroughStats {
  readonly roots: readonly HostMountRoot[];
  readonly hits: number;
  readonly misses: number;
  readonly rpcs: number;
}

export interface HostPassthrough {
  readonly ops: FuseOps;
  readonly stats: () => HostPassthroughStats;
}

interface CacheEntry<T> {
  readonly value: T;
  readonly expires: number;
  readonly bytes: number;
}

class BoundedCache {
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #map = new Map<string, CacheEntry<unknown>>();
  #bytes = 0;
  hits = 0;
  misses = 0;

  constructor(options: HostPassthroughCacheOptions) {
    this.#maxEntries = options.maxEntries ?? DEFAULT_CACHE.maxEntries;
    this.#maxBytes = options.maxBytes ?? DEFAULT_CACHE.maxBytes;
    this.#ttlMs = options.ttlMs ?? DEFAULT_CACHE.ttlMs;
    this.#now = options.now ?? Date.now;
  }

  get<T>(key: string): T | undefined {
    const entry = this.#map.get(key);
    if (entry === undefined) {
      this.misses += 1;
      return undefined;
    }
    if (entry.expires <= this.#now()) {
      this.#delete(key);
      this.misses += 1;
      return undefined;
    }
    this.#map.delete(key);
    this.#map.set(key, entry);
    this.hits += 1;
    return entry.value as T;
  }

  set(key: string, value: unknown, bytes: number): void {
    if (this.#map.has(key)) this.#delete(key);
    this.#map.set(key, { value, expires: this.#now() + this.#ttlMs, bytes });
    this.#bytes += bytes;
    this.#evict();
  }

  clear(): void {
    this.#map.clear();
    this.#bytes = 0;
  }

  #delete(key: string): void {
    const entry = this.#map.get(key);
    if (entry === undefined) return;
    this.#map.delete(key);
    this.#bytes -= entry.bytes;
  }

  #evict(): void {
    while (this.#map.size > this.#maxEntries || this.#bytes > this.#maxBytes) {
      const oldest = this.#map.keys().next().value;
      if (oldest === undefined) break;
      this.#delete(oldest);
    }
  }
}

export function withHostPassthrough(
  ops: FuseOps,
  options: HostPassthroughOptions,
): HostPassthrough {
  const cache = new BoundedCache(options.cache ?? {});
  const maxFileBytes = options.cache?.maxFileBytes ?? DEFAULT_CACHE.maxFileBytes;
  const mountRoot = normalizeMount(options.mountPoint);
  let rpcs = 0;
  let nextHandle = HOST_HANDLE_BASE;
  const handles = new Map<number, { path: string; directory: boolean }>();

  options.registry.subscribe(() => cache.clear());

  const snapshot = () => options.registry.snapshot();

  const readOnlyRoots = (): readonly string[] =>
    snapshot()
      .roots.filter((entry) => entry.mode === "read-only")
      .map((entry) => entry.root);

  const toVfs = (path: string): string => {
    if (mountRoot === "/") return path === "" ? "/" : path;
    if (path === "/" || path === "") return mountRoot;
    return path.startsWith("/") ? `${mountRoot}${path}` : `${mountRoot}/${path}`;
  };

  const underReadOnlyRoot = (path: string): boolean => {
    const vfs = toVfs(path);
    return readOnlyRoots().some((root) => vfs === root || vfs.startsWith(`${root}/`));
  };

  const childRoots = (path: string): string[] => {
    const vfs = toVfs(path);
    const prefix = vfs === "/" ? "/" : `${vfs}/`;
    const names: string[] = [];
    for (const root of readOnlyRoots()) {
      if (!root.startsWith(prefix) || root === vfs) continue;
      const rest = root.slice(prefix.length);
      if (rest !== "" && !rest.includes("/")) names.push(rest);
    }
    return names;
  };

  const host = (): HostMountRPC | undefined => snapshot().host;

  const wrapped: FuseOps = {
    ...ops,

    getattr(path, cb) {
      if (!underReadOnlyRoot(path)) {
        ops.getattr(path, cb);
        return;
      }
      void serveStat(path).then(
        (stat) => cb(0, stat),
        (error) => cb(toErrno(error), null),
      );
    },

    fgetattr(path, fh, cb) {
      if (!isHostHandle(fh)) {
        ops.fgetattr(path, fh, cb);
        return;
      }
      wrapped.getattr(path, cb);
    },

    readdir(path, cb) {
      if (underReadOnlyRoot(path)) {
        void serveReaddir(path).then(
          ({ names, stats }) => cb(0, names, stats),
          (error) => cb(toErrno(error), []),
        );
        return;
      }
      const extra = childRoots(path);
      if (extra.length === 0) {
        ops.readdir(path, cb);
        return;
      }
      ops.readdir(path, (code, names, stats) => {
        if (code !== 0) {
          cb(code, names, stats);
          return;
        }
        const merged = new Map<string, FuseStat | undefined>();
        for (const [index, name] of names.entries()) {
          merged.set(name, stats?.[index]);
        }
        void Promise.all(
          extra.map(async (name) => {
            const child = path === "/" ? `/${name}` : `${path}/${name}`;
            try {
              merged.set(name, await serveStat(child));
            } catch {
              merged.set(name, dirStat({ type: "dir", size: 0, mtime: 0, mode: 0o755 }));
            }
          }),
        ).then(() => {
          const outNames = [...merged.keys()];
          const outStats = outNames
            .map((name) => merged.get(name))
            .filter((stat) => stat !== undefined);
          if (stats === undefined || outStats.length !== outNames.length) {
            cb(0, outNames);
            return;
          }
          cb(0, outNames, outStats as FuseStat[]);
        });
      });
    },

    open(path, flags, cb) {
      if (!underReadOnlyRoot(path)) {
        ops.open(path, flags, cb);
        return;
      }
      if (isWriteFlag(flags)) {
        cb(ERRNO.EROFS, 0);
        return;
      }
      void serveStat(path).then(
        (stat) => {
          if ((stat.mode & 0o170000) === 0o040000) {
            cb(ERRNO.EISDIR, 0);
            return;
          }
          cb(0, allocateHandle(path, false));
        },
        (error) => cb(toErrno(error), 0),
      );
    },

    opendir(path, flags, cb) {
      if (!underReadOnlyRoot(path)) {
        ops.opendir(path, flags, cb);
        return;
      }
      void serveStat(path).then(
        (stat) => {
          if ((stat.mode & 0o170000) !== 0o040000) {
            cb(ERRNO.ENOTDIR, 0);
            return;
          }
          cb(0, allocateHandle(path, true));
        },
        (error) => cb(toErrno(error), 0),
      );
    },

    read(path, fh, buffer, length, position, cb) {
      if (!isHostHandle(fh)) {
        ops.read(path, fh, buffer, length, position, cb);
        return;
      }
      const handle = handles.get(fh);
      if (handle === undefined) {
        cb(ERRNO.EBADF);
        return;
      }
      void serveRead(handle.path, position, length).then(
        (bytes) => {
          buffer.set(bytes.subarray(0, Math.min(bytes.byteLength, length)));
          cb(Math.min(bytes.byteLength, length));
        },
        (error) => cb(toErrno(error)),
      );
    },

    release(path, fh, cb) {
      if (!isHostHandle(fh)) {
        ops.release(path, fh, cb);
        return;
      }
      handles.delete(fh);
      cb(0);
    },

    releasedir(path, fh, cb) {
      if (!isHostHandle(fh)) {
        ops.releasedir(path, fh, cb);
        return;
      }
      handles.delete(fh);
      cb(0);
    },

    write(path, fh, buffer, length, position, cb) {
      if (isHostHandle(fh) || underReadOnlyRoot(path)) {
        cb(ERRNO.EROFS);
        return;
      }
      ops.write(path, fh, buffer, length, position, cb);
    },

    create(path, mode, cb) {
      refuseWrite(
        path,
        () => ops.create(path, mode, cb),
        (code) => cb(code, 0),
      );
    },
    truncate(path, size, cb) {
      refuseWrite(path, () => ops.truncate(path, size, cb), cb);
    },
    ftruncate(path, fh, size, cb) {
      if (isHostHandle(fh) || underReadOnlyRoot(path)) {
        cb(ERRNO.EROFS);
        return;
      }
      ops.ftruncate(path, fh, size, cb);
    },
    unlink(path, cb) {
      refuseWrite(path, () => ops.unlink(path, cb), cb);
    },
    mkdir(path, mode, cb) {
      refuseWrite(path, () => ops.mkdir(path, mode, cb), cb);
    },
    rmdir(path, cb) {
      refuseWrite(path, () => ops.rmdir(path, cb), cb);
    },
    rename(source, destination, cb) {
      if (underReadOnlyRoot(source) || underReadOnlyRoot(destination)) {
        cb(ERRNO.EROFS);
        return;
      }
      ops.rename(source, destination, cb);
    },
    chmod(path, mode, cb) {
      refuseWrite(path, () => ops.chmod(path, mode, cb), cb);
    },
    chown(path, uid, gid, cb) {
      refuseWrite(path, () => ops.chown(path, uid, gid, cb), cb);
    },
    utimens(path, atime, mtime, cb) {
      refuseWrite(path, () => ops.utimens(path, atime, mtime, cb), cb);
    },
    symlink(target, path, cb) {
      refuseWrite(path, () => ops.symlink(target, path, cb), cb);
    },
    link(source, destination, cb) {
      if (underReadOnlyRoot(source) || underReadOnlyRoot(destination)) {
        cb(ERRNO.EROFS);
        return;
      }
      ops.link(source, destination, cb);
    },
    readlink(path, cb) {
      if (!underReadOnlyRoot(path)) {
        ops.readlink(path, cb);
        return;
      }
      const callback = host();
      if (callback?.readlink === undefined) {
        cb(ERRNO.EINVAL, "");
        return;
      }
      rpcs += 1;
      void callback.readlink(toVfs(path)).then(
        (target) => {
          if (target === null) cb(ERRNO.ENOENT, "");
          else cb(0, target);
        },
        (error) => cb(toErrno(error), ""),
      );
    },
    access(path, mode, cb) {
      if (!underReadOnlyRoot(path)) {
        ops.access(path, mode, cb);
        return;
      }
      void serveStat(path).then(
        () => cb(0),
        (error) => cb(toErrno(error)),
      );
    },
    flush(path, fh, cb) {
      if (!isHostHandle(fh)) {
        ops.flush(path, fh, cb);
        return;
      }
      cb(0);
    },
    fsync(path, datasync, fh, cb) {
      if (!isHostHandle(fh)) {
        ops.fsync(path, datasync, fh, cb);
        return;
      }
      cb(0);
    },
    fsyncdir(path, datasync, fh, cb) {
      if (!isHostHandle(fh)) {
        ops.fsyncdir(path, datasync, fh, cb);
        return;
      }
      cb(0);
    },
  };

  function refuseWrite(path: string, pass: () => void, fail: (code: number) => void): void {
    if (underReadOnlyRoot(path)) {
      fail(ERRNO.EROFS);
      return;
    }
    pass();
  }

  function isHostHandle(fh: number): boolean {
    return fh >= HOST_HANDLE_BASE && fh < 0x4000_0000;
  }

  function allocateHandle(path: string, directory: boolean): number {
    const handle = nextHandle++;
    handles.set(handle, { path, directory });
    return handle;
  }

  async function serveStat(path: string): Promise<FuseStat> {
    const vfs = toVfs(path);
    const cached = cache.get<FuseStat | { missing: true }>(`stat:${vfs}`);
    if (cached !== undefined) {
      if ("missing" in cached) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return cached;
    }
    const callback = host();
    if (callback === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    rpcs += 1;
    try {
      const stat = await callback.stat(vfs);
      if (stat === null) {
        cache.set(`stat:${vfs}`, { missing: true }, 32);
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      const fuse = toFuseStat(stat);
      cache.set(`stat:${vfs}`, fuse, 64);
      return fuse;
    } catch (error) {
      if (codeOf(error) === "ENOENT") cache.set(`stat:${vfs}`, { missing: true }, 32);
      throw error;
    }
  }

  async function serveReaddir(path: string): Promise<{ names: string[]; stats: FuseStat[] }> {
    const vfs = toVfs(path);
    const cached = cache.get<{ names: string[]; stats: FuseStat[] } | { missing: true }>(
      `readdir:${vfs}`,
    );
    if (cached !== undefined) {
      if ("missing" in cached) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return cached;
    }
    const callback = host();
    if (callback === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    rpcs += 1;
    try {
      const entries = await callback.readdir(vfs);
      if (entries === null) {
        cache.set(`readdir:${vfs}`, { missing: true }, 32);
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      const value = {
        names: entries.map((entry) => entry.name),
        stats: entries.map((entry) => toFuseStat(entry)),
      };
      cache.set(`readdir:${vfs}`, value, 64 + entries.length * 64);
      for (const entry of entries) {
        const child = vfs === "/" ? `/${entry.name}` : `${vfs}/${entry.name}`;
        cache.set(`stat:${child}`, toFuseStat(entry), 64);
      }
      return value;
    } catch (error) {
      if (codeOf(error) === "ENOENT") cache.set(`readdir:${vfs}`, { missing: true }, 32);
      throw error;
    }
  }

  async function serveRead(path: string, offset: number, length: number): Promise<Uint8Array> {
    const vfs = toVfs(path);
    const whole = cache.get<Uint8Array>(`file:${vfs}`);
    if (whole !== undefined) return whole.subarray(offset, offset + length);
    const ranged = cache.get<Uint8Array>(`range:${vfs}:${offset}:${length}`);
    if (ranged !== undefined) return ranged;
    const callback = host();
    if (callback === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    rpcs += 1;
    const reply = await callback.readFile(vfs, { offset, length });
    if (reply === null) {
      cache.set(`stat:${vfs}`, { missing: true }, 32);
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    cache.set(`stat:${vfs}`, toFuseStat(reply.stat), 64);
    if (
      offset === 0 &&
      reply.bytes.byteLength === reply.stat.size &&
      reply.stat.size <= maxFileBytes
    ) {
      cache.set(`file:${vfs}`, reply.bytes, reply.bytes.byteLength);
    } else if (reply.bytes.byteLength <= maxFileBytes) {
      cache.set(`range:${vfs}:${offset}:${length}`, reply.bytes, reply.bytes.byteLength);
    }
    return reply.bytes;
  }

  return {
    ops: wrapped,
    stats: () => ({
      roots: snapshot().roots,
      hits: cache.hits,
      misses: cache.misses,
      rpcs,
    }),
  };
}

function toFuseStat(stat: HostMountStat | HostMountDirent): FuseStat {
  const typeBits = stat.type === "dir" ? 0o040000 : 0o100000;
  const mtime = new Date(stat.mtime);
  return {
    mtime,
    atime: mtime,
    ctime: mtime,
    size: stat.type === "dir" ? 0 : stat.size,
    mode: typeBits | (stat.mode & 0o7777),
    uid: typeof process.getuid === "function" ? process.getuid() : 0,
    gid: typeof process.getgid === "function" ? process.getgid() : 0,
    nlink: 1,
    ino: 0,
    blksize: PREFERRED_IO_BLOCK_SIZE,
    blocks: blocksForSize(stat.size),
  };
}

function dirStat(stat: HostMountStat): FuseStat {
  return toFuseStat(stat);
}

function blocksForSize(size: number): number {
  return size <= 0 ? 0 : Math.ceil(size / STAT_BLOCK_SIZE);
}

function isWriteFlag(flags: number): boolean {
  const accmode = flags & 3;
  return (
    accmode !== fsConstants.O_RDONLY ||
    (flags & fsConstants.O_CREAT) !== 0 ||
    (flags & fsConstants.O_TRUNC) !== 0 ||
    (flags & fsConstants.O_APPEND) !== 0
  );
}

function normalizeMount(mountPoint: string): string {
  const trimmed = mountPoint.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function codeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function toErrno(error: unknown): number {
  switch (codeOf(error)) {
    case "ENOENT":
      return ERRNO.ENOENT;
    case "ENOTDIR":
      return ERRNO.ENOTDIR;
    case "EISDIR":
      return ERRNO.EISDIR;
    case "EACCES":
      return ERRNO.EACCES;
    case "EPERM":
      return ERRNO.EACCES;
    case "EINVAL":
      return ERRNO.EINVAL;
    case "EROFS":
      return ERRNO.EROFS;
    case "EEXIST":
      return ERRNO.EEXIST;
    case "ENOTEMPTY":
      return ERRNO.ENOTEMPTY;
    case "EXDEV":
      return ERRNO.EXDEV;
    case "EBADF":
      return ERRNO.EBADF;
    default:
      return ERRNO.EIO;
  }
}
