import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

// A lock between processes: a folder, because `mkdir` is atomic, with its owner's pid inside.

// A lock whose owner pid is dead is stale at once. Without a pid file yet, the owner may be between
// mkdir and writing it, so only a lock older than this is stale.
const ownerlessLockAgeMs = 5_000;

export async function tryAcquireLock(lockDir: string): Promise<boolean> {
  try {
    await mkdir(lockDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  await writeFile(join(lockDir, "owner.pid"), String(process.pid));
  return true;
}

export async function clearStaleLock(lockDir: string): Promise<void> {
  try {
    const ownerPid = Number(await readFile(join(lockDir, "owner.pid"), "utf8").catch(() => "0"));
    if (ownerPid > 0) {
      if (isAlive(ownerPid)) return;
    } else {
      const { mtimeMs } = await stat(lockDir);
      if (Date.now() - mtimeMs < ownerlessLockAgeMs) return;
    }
    await rm(lockDir, { recursive: true, force: true });
  } catch {
    // The lock vanished between checks, which means its owner finished.
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
