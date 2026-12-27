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
