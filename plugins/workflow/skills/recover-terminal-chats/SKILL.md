---
name: recover-terminal-chats
description: "Open a terminal picker for recent Codex, Claude Code, and Antigravity (agy) chats after a crash, then select and resume saved sessions in Ghostty tabs. Use when recovering lost terminal chats, scanning unclosed sessions, or reopening session IDs in Ghostty. SKIP when checking whether the current chat is ready to close (use wrap-up)."
---

# Recover terminal chats

Requires Node.js 20+ and Ghostty 1.3+ on macOS for tab restoration (`scan` and `--dry-run` run anywhere Node.js 20+ is installed). Resolve `RECOVER_ROOT` to the absolute directory containing this `SKILL.md`; the entry point is `$RECOVER_ROOT/scripts/recover.mjs`.

## Open the picker

- From a Ghostty shell, run:

```bash
node "<RECOVER_ROOT>/scripts/recover.mjs"
```

- From an agent chat, launch the picker in Ghostty and report whether Ghostty accepted the launch (if macOS cannot reach Ghostty, give the shell command above to run from an existing Ghostty terminal):

```bash
node "<RECOVER_ROOT>/scripts/recover.mjs" open-picker
```

- Picker controls: Up/Down to move, Page Up/Page Down or `b`/`f` by page, `g`/`G` for first/last row, Space to mark a chat, `a` or Ctrl+A to mark/unmark all matching chats (including rows off screen), Enter to reopen marked chats (or the highlighted row), `/` to filter by topic, provider, project, or ID (Enter applies the filter), and Esc to quit.
- Default window: last 24 hours across Codex, Claude Code, and Antigravity (`agy`) across all local workspaces. Filter with `--hours N`, `--since ISO_TIMESTAMP`, or `--provider codex|claude|agy`.
- A scan includes interactive chats without a formal closing handoff (including `wrap-up`'s `WRAP_UP_STATUS: CLOSED` stamp) and sorts chats without a saved final reply first.

## Check or reopen directly

- Verify the Ghostty launcher with a harmless tab probe:

```bash
node "<RECOVER_ROOT>/scripts/recover.mjs" test-tab
```

- Preflight selected sessions without opening tabs by adding `--dry-run`.
- Reopen exact user-supplied IDs (repeat `--id <uuid>` for multiple sessions from one provider; add `--dry-run` for preflight):

```bash
node "<RECOVER_ROOT>/scripts/recover.mjs" restore --provider <codex|claude|agy> --id <uuid>
```

- Each selected session reopens in its saved working directory with its provider's exact resume command (`codex resume`, `claude --resume`, `agy --resume`). If macOS reports an unverified launch, check Ghostty before retrying to avoid duplicate tabs.
- The `scan` subcommand emits credential-safe JSON for diagnostics or an explicitly requested report. Keep transcript text, tool output, private working-directory paths, and raw subprocess errors out of agent-visible output.
