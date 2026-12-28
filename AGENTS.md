# Ship every change

Merge, release and deploy without asking the maintainer. Do not end the work at an open pull request.

1. Merge the pull request when every required check passes. `gh pr view N --json mergeStateStatus` then says `CLEAN` or
   `UNSTABLE`. CI runs on Linux only, so check macOS code, such as `src/focus-macos.ts`, on the Mac.
2. Wait until npm has the release, which can take ten minutes after the release run ends.
3. Update the maintainer's Mac with the steps below.
4. Update each other machine that answers over ssh: `hub`, `afk-agents` and `pc`. Run
   `npm install -g --prefix ~/.local patchrome@VERSION` there: without the prefix npm installs a copy that nothing
   uses. The skill there links into the package, so it needs no copy. Check `patchrome --version` on each.
5. Run `patchrome extension update` on the Mac when `extension/` or `src/remote-host.ts` or `src/remote-ssh.ts` changed.
6. Report the version on each machine, and each machine that was off.

A running daemon keeps the old code until the next command from the new version replaces it. Ask the agents that have
tabs in it before you cause that.

# After npm publishes a release

On the maintainer's Mac, update the command and skill before reporting the release.

1. Check the published version with `npm view patchrome version`. Match it to the release tag.
2. Record the current version with `volta list patchrome`.
3. Compare each installed skill with the old package's `skills/patchrome` using `diff -qr`.
   Check `~/.agents/skills/patchrome` and `~/.claude/skills/patchrome`. Resolve links before copying.
   If a copy differs from both releases, preserve it and report the local edits.
4. Check for other users of the command before installation.
5. Run `volta install patchrome@VERSION` with the published version.
6. Find the package root under `$VOLTA_HOME/tools/image/packages/patchrome/lib/node_modules/patchrome`.
   If VOLTA_HOME is unset, use `~/.volta`.
7. Copy the released skill into each clean installation that differs. Preserve directory links.
8. Check `patchrome --version`. Compare each installed skill with the released folder using `diff -qr`.

Keep Chrome and active sessions running. If a daemon needs a restart, report it and wait for idle shutdown.
