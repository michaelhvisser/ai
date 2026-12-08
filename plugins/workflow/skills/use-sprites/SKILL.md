---
name: use-sprites
description: "Run tests, linters, builds, or CI validation on provisioned Fly Sprites 2.0 VMs with zero local CPU or RAM load. Use when offloading heavy verification or multi-Sprite CI fan-out to remote Sprites. SKIP when creating or bootstrapping new Sprites — use provision-sprites instead."
argument-hint: "[--org <fly-org>] [--sprite <name>] [-- <command>]"
---

# Use Sprites

Execute tests, linters, builds, and parallel CI fan-out against a provisioned Fly Sprites 2.0 pool while keeping local developer CPU and RAM idle.

Before requesting decisions, read
`${CLAUDE_PLUGIN_ROOT}/lib/driver-interaction.md` and follow its
cross-platform capability-binding rules.

Read `${CLAUDE_PLUGIN_ROOT}/lib/decision-gates.md` before choosing an execution
mode or publishing external commit statuses.

## Usage

```
$workflow:use-sprites [--org <fly-org>] [--sprite <name>] [-- <command>]
```

## Steps

### Step 1: Detect Repository Sprite Runners

Inspect the repository's tooling directories (for example `tools/ci/`, `scripts/`, or `Makefile` targets) to see if the repo already defines bespoke remote Sprite runner or fan-out scripts:

```bash
ls -1 tools/ci/*sprite* scripts/*sprite* 2>/dev/null || echo "NO_REPO_RUNNER"
```

Resolve via a **driver-resolvable gate**:
- If the repository ships its own Sprite runner/fan-out scripts, inspect their flags/help text first and invoke those native scripts directly (Step 2A).
- Otherwise, use the portable `fly sprites exec` flow (Step 2B).

### Step 2A: Repository-Native Runners

When a repo ships its own runner scripts, read their `--help` or source to use the exact supported flags (`--sprite`, `--dir`, shard filters, `--no-status`, etc.) for:
- **Ad-hoc branch checks**: syncing local unpushed commits + modified/untracked files to an isolated checkout on a Sprite without pushing a branch.
- **Full multi-Sprite CI fan-out**: running all CI shards concurrently across the pool, verifying clean `git status --porcelain` on every Sprite, printing per-shard timings, and publishing external commit status ONLY on 100% pass of all shards (never on `--no-status` or partial runs).

### Step 2B: Portable `fly sprites exec` Flow (Any Repository)

#### Pushed Commit (`TARGET_SHA`)

Use `--stdin` with a single-quoted `<<'REMOTE'` heredoc when streaming a shell script over stdin (`--no-stdin` discards piped input; reserve `--no-stdin` for positional `-- <command>` calls so dropped connections can reattach). Pass local variables explicitly via `env`, always keep `--no-port-forward` so parallel Sprites never collide on localhost ports, prepend `mise` shims ahead of `/.sprite/bin`, and isolate each invocation with `mktemp -d`:

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
: "${FLY_ORG:?set FLY_ORG}" "${SPRITE_NAME:?set SPRITE_NAME}" "${REMOTE_CMD:?set REMOTE_CMD}"
TARGET_SHA="${TARGET_SHA:-$(git rev-parse HEAD)}"

"$FLY_BIN" sprites exec -o "$FLY_ORG" -s "$SPRITE_NAME" --stdin --no-port-forward -- \
  env TARGET_SHA="$TARGET_SHA" REMOTE_CMD="$REMOTE_CMD" bash -s <<'REMOTE'
set -Eeuo pipefail
export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$HOME/.cache/sprites-ci/bin:$PATH"
export GOPATH="$HOME/.cache/sprites-ci/gopath"
export GOMODCACHE="$HOME/.cache/sprites-ci/go-mod"
export GOCACHE="$HOME/.cache/sprites-ci/go-build"
export GOLANGCI_LINT_CACHE="$HOME/.cache/sprites-ci/golangci-lint"
umask 0022

git --git-dir="$HOME/.cache/sprites-ci/repo.git" fetch --no-tags --prune origin "$TARGET_SHA"
mkdir -p /tmp/work
WORKDIR=$(mktemp -d /tmp/work/run-XXXXXX)
trap 'rm -rf "$WORKDIR"' EXIT
git clone --shared --no-checkout "$HOME/.cache/sprites-ci/repo.git" "$WORKDIR/repo" >/dev/null
cd "$WORKDIR/repo"
git checkout --detach --force "$TARGET_SHA" >/dev/null
bash -Eeuo pipefail -c "$REMOTE_CMD"
REMOTE
```

#### Local Unpushed Commits and Uncommitted Changes

When `HEAD` has unpushed commits or modified/untracked files, sync deltas cleanly without pushing to origin:
1. Resolve `DEFAULT_BRANCH=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || echo origin/main)` and `BASE=$(git merge-base "$DEFAULT_BRANCH" HEAD)`.
2. Only create a `git bundle` (`git bundle create ... "$BASE..HEAD"`) when `git rev-list --count "$BASE..HEAD" > 0` (`git bundle` fails with exit 128 on an empty range).
3. Package modified tracked files (`git diff --name-only HEAD`) plus untracked non-ignored files (`git ls-files --others --exclude-standard`) using `COPYFILE_DISABLE=1 tar -czf sync.tar.gz -T -` (omitting macOS AppleDouble `._*` sidecars) and clean deleted tracked files separately (`git diff --name-only --diff-filter=D HEAD`).
4. Upload with `--file <local-bundle-or-tar>:/tmp/sync...`, extract tarballs with `--warning=no-unknown-keyword`, remove root-owned uploaded `/tmp/sync*` files with `sudo rm -f` (`--file` creates `root:root` files), and run inside an isolated `mktemp -d` checkout.

## Operational Rules

- **Respect the Sprite RAM cap (8–16 GiB)**: heavy builds or linters can spawn multiple ~2.5 GiB compiler processes simultaneously. Keep `-p=2` or `-p=3` concurrency bounds during cold compilation (`GOMEMLIMIT` is only a soft Go GC target for a single process and does not bound child compilers or Node workers), prebuild packages cleanly, and cap Node heap sizes (`NODE_OPTIONS="--max-old-space-size=4096"`).
- **Keep build caches separated**: use distinct `GOCACHE` directories for default (`go-build`), `CGO_ENABLED=0` (`go-build-cgo0`), and `-race` (`go-build-race`), and set `-trimpath` so `/tmp/work/run-*` workdirs share cache entries.
- **Verify clean worktrees**: check `git status --porcelain` is empty after validation runs on detached checkouts so generated files never pass silently.
- **Protect secrets and data**: never echo API tokens, database connection strings, or PII/tenant data in Sprite logs or summaries.
- **Fail closed on status publication**: never publish a green commit status when running a subset of shards, testing uncommitted local diffs, or after any non-zero exit code.
