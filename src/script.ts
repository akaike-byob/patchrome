import { readFile, realpath } from "node:fs/promises";
import { registerHooks } from "node:module";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { moduleExtension } from "./build-id.ts";
import { textFromStdin } from "./cli.ts";
import { connect } from "./index.ts";
import { CommandError } from "./protocol.ts";

// Runs a person's or an agent's script inside this process, with `browser` connected and `patchrome` importable,
// so a project needs nothing installed. The script has every right this process has.

const scriptExtensions = [".ts", ".mts", ".js", ".mjs"];

export interface ScriptRun {
  profile: string;
  session: string;
  file: string | undefined;
  scriptArgs: string[];
  timeoutMs: number | undefined;
}

// printError writes a CommandError the way every command does and returns its exit code.
export async function runScript(run: ScriptRun, printError: (error: CommandError) => number): Promise<number> {
  const script = await readScript(run.file);
  // The script's own connect(), and any patchrome it starts, reach the same session as `browser`.
  process.env.PATCHROME_SESSION = run.session;
  process.env.PATCHROME_PROFILE = run.profile;
  process.argv = [process.argv[0] ?? "node", run.file ?? "-", ...run.scriptArgs];
  registerHooks({
    resolve: (specifier, context, nextResolve) => {
      if (specifier === "patchrome")
        return { url: new URL(`./index${moduleExtension}`, import.meta.url).href, shortCircuit: true };
      if (specifier === script.url) return { url: script.url, shortCircuit: true };
      return nextResolve(specifier, context);
    },
    // Always a module: the nearest package.json may say commonjs, and top-level await must work all the same. Files
    // the script imports follow Node's own rules.
    load: (url, context, nextLoad) =>
      url === script.url
        ? { format: script.format, source: script.source, shortCircuit: true }
        : nextLoad(url, context),
  });
  Object.assign(globalThis, { browser: connect({ timeoutMs: run.timeoutMs }) });

  const endOn = (thrown: unknown) => {
    process.off("uncaughtException", endOn);
    if (thrown instanceof CommandError) {
      const exitCode = printError(thrown);
      process.stdout.write("", () => process.exit(exitCode));
      return;
    }
    // Left to Node with no handler in its way, which prints the script's source line and ends with its own code. A
    // rejection keeps that line; a second throw would show this file's.
    void Promise.reject(thrown);
  };
  // Also catches what a timer or a promise nobody awaits throws, during the script and after its last line.
  process.on("uncaughtException", endOn);
  try {
    await import(script.url);
  } catch (err) {
    endOn(err);
    return new Promise(() => {});
  }
  return Number(process.exitCode ?? 0);
}

interface Script {
  url: string;
  source: string;
  format: "module" | "module-typescript";
}

async function readScript(file: string | undefined): Promise<Script> {
  if (file === undefined) {
    // A made-up name in the working folder, so relative imports start there.
    const { href } = pathToFileURL(resolve("patchrome-stdin.ts"));
    const source = await textFromStdin("run -", "patchrome run - < script.ts");
    return { url: `${href}?stdin`, source, format: "module-typescript" };
  }
  const extension = extname(file);
  if (!scriptExtensions.includes(extension))
    throw new CommandError("bad_args", `run takes a ${scriptExtensions.join(", ")} file, got ${file}`);
  const { path, source } = await (async () => {
    const realFile = await realpath(file);
    return { path: realFile, source: await readFile(realFile, "utf8") };
  })().catch(() => {
    throw new CommandError("bad_args", `cannot read the script ${file}`);
  });
  return { url: pathToFileURL(path).href, source, format: extension.endsWith("ts") ? "module-typescript" : "module" };
}
