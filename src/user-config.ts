import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { cacheRoot, isValidName } from "./paths.ts";
import { CommandError } from "./protocol.ts";
import { parseJsonInput } from "./validate.ts";

// Settings a person changes with `patchrome config`, kept for every profile.
export function userConfigPathFrom(env: NodeJS.ProcessEnv = process.env): string {
  return join(cacheRoot(env), "config.json");
}

const userConfigSchema = z.object({ defaultProfile: z.string().optional() });

// The profile a command uses when neither --profile nor $PATCHROME_PROFILE names one. The CLI reads it before
// anything else runs, so the read is synchronous.
export function defaultProfileFrom(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = userConfigPathFrom(env);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const { defaultProfile } = parseJsonInput(userConfigSchema, raw, path, "defaultProfile must be a profile name");
  if (defaultProfile !== undefined && !isValidName(defaultProfile)) {
    throw new CommandError(
      "bad_args",
      `defaultProfile in ${path} is ${JSON.stringify(defaultProfile)}, which is not a profile name`,
      "run `patchrome config set default-profile <name>` or `patchrome config unset default-profile`",
    );
  }
  return defaultProfile;
}

// Undefined removes the setting, so the default goes back to stealth.
export async function saveDefaultProfile(
  profile: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const path = userConfigPathFrom(env);
  if (profile === undefined) return rm(path, { force: true });
  await mkdir(cacheRoot(env), { recursive: true });
  await writeFile(path, `${JSON.stringify({ defaultProfile: profile }, null, 2)}\n`);
}
