---
name: wrap-up
description: "Audit a chat for unresolved issues, local and git cleanup, and pending work before closing, then emit a deterministic closing stamp once complete. Use when asked to wrap up, check whether anything is left, verify cleanup, or confirm a chat is good to close. SKIP when handing off unfinished work to another agent (use session-handoff first, then wrap-up)."
---

# Wrap Up

Read `../../lib/decision-gates.md` and `../../lib/driver-interaction.md` before resolving an ambiguous waiver or cleanup decision. Run this audit every time the user asks to wrap up or checks whether a chat is ready to close, repeating across turns until every item is resolved, tracked, or explicitly waived.

## 1. Audit session issues and findings

Review the full conversation for every bug, edge case, review comment, failing check, TODO, follow-up, and open question surfaced during the session. Every item must reach one of three verified states:

- **Resolved with proof** (fix committed and verified, check passed, or question answered).
- **Tracked externally** (GitHub issue, PR comment, or durable handoff file with its exact link or path).
- **Explicitly waived** by the user in this chat.

Completion: every surfaced item is accounted for in one of the three states above, or listed as an open blocker.

## 2. Verify local and git hygiene

Inspect the active repository and any worktrees or branches touched in this session:

- Check `git status`, staged/unstaged/untracked changes, unpushed commits, and active stashes.
- Check temporary branches, worktrees, scratch files, temporary databases, and background processes or daemons started during the session.
- Clean up safe, obvious session leftovers when authorized; confirm before deleting anything that may hold unpushed or unrelated work.

Completion: working tree, branches, worktrees, and session processes are verified clean or explicitly listed as blockers.

## 3. Verify remote and tracker state

When the session touched pull requests, GitHub issues, deployments, or external services, check live state rather than relying on earlier turns (merge status, CI checks, open review threads, issue updates, or follow-ups filed).

Completion: live remote/tracker state is confirmed against current references.

## 4. Report verdict and emit closing stamp

### Not ready to close

If any session issue is unresolved or untracked, local cleanup is incomplete, or work is still waiting on the user or CI:

- List each remaining blocker with its concrete next action.
- If the user wants to close this chat and continue in a new session, write a verified handoff first before closing.
- End the response with the exact standalone final line:

WRAP_UP_STATUS: OPEN

### Ready to close

Only when every session issue is resolved, tracked, or explicitly waived **and** local/remote state is clean (or captured in a verified handoff):

- Give a concise closing receipt covering shipped commits/PRs, issues closed or filed, cleanup verified, and any handoff path.
- End the response with the exact standalone final line (outside any code block or blockquote):

WRAP_UP_STATUS: CLOSED

`recover-terminal-chats` reads `WRAP_UP_STATUS: CLOSED` to exclude the session from crash recovery. Any subsequent user message in the chat automatically reopens the session until a new `wrap-up` run emits `WRAP_UP_STATUS: CLOSED`.
