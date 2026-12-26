import { spawn } from "node:child_process";
import { clipboardPowerShell } from "./clipboard-windows.ts";

// A program of its own that keeps the Windows clipboard helper running when the daemon ends. PowerShell needs a
// console, and a detached start gives it none. Windows also ends a plain child with its parent. So the daemon starts
// this detached, and PowerShell is the plain child of this, on the same input and output.

const { file, args } = clipboardPowerShell(Number(process.argv[2]));
const helper = spawn(file, args, { stdio: "inherit", windowsHide: true });
helper.once("error", (err) => {
  process.stdout.write(`failed ${err.message}\n`);
});
