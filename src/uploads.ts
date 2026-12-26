import { access, constants, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, sep } from "node:path";
import { CommandError } from "./protocol.ts";

export interface UploadFile {
  // As the caller named it: a site sees this path's last part as the file name.
  path: string;
  name: string;
  // Where the bytes really are, past every symlink.
  realPath: string;
  bytes: number;
}

export async function readUploadFiles(paths: string[]): Promise<UploadFile[]> {
  return Promise.all(
    paths.map(async (path) => {
      try {
        const realPath = await realpath(path);
        const found = await stat(realPath);
        if (!found.isFile())
          throw new CommandError("bad_args", `${path} is not a file`, "upload takes files; name each file in a folder");
        await access(realPath, constants.R_OK);
        return { path, name: basename(path), realPath, bytes: found.size };
      } catch (err) {
        if (err instanceof CommandError) throw err;
        throw new CommandError(
          "bad_args",
          `cannot read ${path}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`,
        );
      }
    }),
  );
}

// The files an agent may not send without a person's word: all but those inside the folder it works in.
export async function filesOutside(workingDir: string | undefined, files: UploadFile[]): Promise<UploadFile[]> {
  const folder = workingDir === undefined ? undefined : await realpath(workingDir).catch(() => undefined);
  const home = await realpath(homedir()).catch(() => homedir());
  // A shell opened in the home folder would otherwise put every key and document there inside the working folder.
  if (folder === undefined || isSameOrInside(folder, home)) return files;
  return files.filter((file) => !isSameOrInside(folder, file.realPath));
}

export function isSameOrInside(folder: string, path: string): boolean {
  const between = relative(folder, path);
  return between !== ".." && !between.startsWith(`..${sep}`) && !isAbsolute(between);
}

// A prompt can stand for two minutes, and a click takes seconds. A symlink or file changed meanwhile would send
// bytes nobody checked, so each file is looked up again right before it goes. A rewrite that keeps the size still
// passes, as does any change between this check and Chrome reading the file.
export async function requireUnchanged(checked: UploadFile[]): Promise<void> {
  for (const file of checked) {
    const [current] = await readUploadFiles([file.path]).catch((): UploadFile[] => []);
    if (current?.realPath === file.realPath && current.bytes === file.bytes) continue;
    throw new CommandError(
      "upload_denied",
      `${file.path} changed after it was checked, nothing was uploaded: it was ${file.realPath} (${file.bytes} bytes) and is now ${current === undefined ? "unreadable" : `${current.realPath} (${current.bytes} bytes)`}`,
      "find out what changes the file, tell the user, then run the upload again",
    );
  }
}

export interface UploadTarget {
  isFileInput: boolean;
  isMultiple: boolean;
  origin: string;
}

// Runs inside the page, so it can only use what it is passed. The origin is the element's own frame's, which is
// the site that gets the file.
export function readUploadTargetInPage(element: Element): UploadTarget {
  const isFileInput = element instanceof HTMLInputElement && element.type === "file";
  return { isFileInput, isMultiple: isFileInput && element.multiple, origin: location.origin };
}
