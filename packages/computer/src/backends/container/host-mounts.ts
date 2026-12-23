// Host callback the container backend hands to computerd so FUSE
// reads under read-only passthrough roots go back to the durable
// object. Bindings and credentials stay on the mount objects; nothing
// is copied into container disk or durable-object SQLite.

import type { HostMountDirent, HostMountRPC, HostMountStat } from "@cloudflare/computer-rpc";
import {
  type Database,
  listPassthroughMounts,
  servePassthroughReaddir,
  servePassthroughReadFile,
  servePassthroughStat,
} from "@cloudflare/dofs";
import { RpcTarget } from "capnweb";

export class HostMountTarget extends RpcTarget implements HostMountRPC {
  constructor(private readonly db: Database) {
    super();
  }

  async stat(path: string): Promise<HostMountStat | null> {
    try {
      return await servePassthroughStat(this.db, path);
    } catch (error) {
      if (codeOf(error) === "ENOENT") return null;
      throw error;
    }
  }

  async readdir(path: string): Promise<HostMountDirent[] | null> {
    try {
      return await servePassthroughReaddir(this.db, path);
    } catch (error) {
      if (codeOf(error) === "ENOENT") return null;
      throw error;
    }
  }

  async readFile(
    path: string,
    options?: { offset?: number; length?: number },
  ): Promise<{ stat: HostMountStat; bytes: Uint8Array } | null> {
    try {
      return await servePassthroughReadFile(this.db, path, options);
    } catch (error) {
      if (codeOf(error) === "ENOENT") return null;
      throw error;
    }
  }

  [Symbol.dispose](): void {
    // The durable object owns this target for the life of the session.
  }
}

export function readOnlyHostMountRoots(
  db: Database,
): Array<{ root: string; mode: "read-only" | "read-write" }> {
  return listPassthroughMounts(db).filter((entry) => entry.mode === "read-only");
}

// A passthrough root that MOUNT_IGNORE would keep on container disk
// cannot also be served from the durable object. Reject that overlap
// at connect time. Patterns that only match descendants, such as
// `**/node_modules` under a skills root, are left alone: local-only
// paths win for the names they match, and the rest of the mount is
// still served from the durable object.
export function assertHostMountIgnoreDisjoint(
  roots: ReadonlyArray<{ root: string }>,
  ignore: readonly string[] | undefined,
  mountPoint: string,
): void {
  if (ignore === undefined || ignore.length === 0 || roots.length === 0) return;
  for (const { root } of roots) {
    const relative = relativeToMount(root, mountPoint);
    if (relative === undefined) continue;
    for (const pattern of ignore) {
      if (pattern.startsWith("!")) continue;
      if (patternMatchesRoot(pattern, relative, mountPoint)) {
        throw new Error(
          `passthrough mount ${root} overlaps MOUNT_IGNORE pattern ${JSON.stringify(pattern)}. ` +
            `A path cannot be both a durable-object passthrough mount and a container local-only path.`,
        );
      }
    }
  }
}

function relativeToMount(root: string, mountPoint: string): string | undefined {
  if (root === mountPoint) return "";
  const prefix = mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`;
  if (!root.startsWith(prefix)) return undefined;
  return root.slice(prefix.length);
}

function patternMatchesRoot(pattern: string, relative: string, mountPoint: string): boolean {
  let value = pattern;
  if (value.startsWith(`${mountPoint}/`) || value === mountPoint) {
    value = value === mountPoint ? "/" : value.slice(mountPoint.length);
  }
  if (value.startsWith("/")) {
    const anchored = value.slice(1);
    return relative === anchored || relative.startsWith(`${anchored}/`);
  }
  if (value.startsWith("**/")) {
    const name = value.slice(3);
    if (name.includes("*")) return false;
    return relative === name || relative.endsWith(`/${name}`) || relative.startsWith(`${name}/`);
  }
  return false;
}

function codeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}
