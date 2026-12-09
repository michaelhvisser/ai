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

### Step 1: Detect Repository Sprite Runners and Resolve Target Sprite

Inspect the repository's tooling directories for native remote Sprite runners using `find` (safe across both bash and zsh even if only one directory exists):

```bash
find tools/ci scripts -maxdepth 1 -name '*sprite*' 2>/dev/null | sort || true
```

Resolve via a **driver-resolvable gate**:
- If native Sprite runner scripts exist, inspect their `--help` or source to confirm supported flags and invoke them directly (Step 2A).
- Otherwise, use the portable `fly sprites exec` flow (Step 2B): resolve `FLY_ORG` and `SPRITE_NAME` from caller flags or `"$FLY_BIN" sprites list` (ask via missing-intent gate only if multiple orgs/pools exist with no clear target).

### Step 2A: Repository-Native Runners

When a repo ships its own runner scripts, use their verified flags (`--sprite`, `--dir`, shard selectors, `--no-status`, etc.) for:
- **Ad-hoc branch checks**: syncing local unpushed commits + modified/untracked files to an isolated checkout on a Sprite without pushing a branch.
- **Full multi-Sprite CI fan-out**: running all CI shards concurrently across the pool, verifying clean `git status --porcelain` on every Sprite, printing per-shard timings, and publishing external commit status ONLY on 100% pass of all shards (never on `--no-status` or partial runs).

### Step 2B: Portable `fly sprites exec` Flow (Any Repository)

#### Pushed Commit (`TARGET_SHA`)

Use `--stdin` with a single-quoted `<<'REMOTE'` heredoc when streaming a shell script over stdin (`--no-stdin` discards piped input; reserve `--no-stdin` for positional `-- <command>` calls so dropped connections can reattach). Validate `TARGET_SHA` is a 40-char hex SHA, keep `--no-port-forward` so parallel Sprites never collide on localhost ports, prepend `mise` shims ahead of `/.sprite/bin`, isolate each run under `mktemp -d`, and verify `git status --porcelain` is empty after execution:

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
: "${FLY_ORG:?set FLY_ORG}" "${SPRITE_NAME:?set SPRITE_NAME}" "${REMOTE_CMD:?set REMOTE_CMD}"
TARGET_SHA="${TARGET_SHA:-$(git rev-parse HEAD)}"
case "$TARGET_SHA" in
  [0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]) ;;
  *) echo "TARGET_SHA must be a 40-char commit SHA, got: $TARGET_SHA" >&2; exit 1 ;;
esac

"$FLY_BIN" sprites exec -o "$FLY_ORG" -s "$SPRITE_NAME" --stdin --no-port-forward -- \
  env TARGET_SHA="$TARGET_SHA" REMOTE_CMD="$REMOTE_CMD" bash -s <<'REMOTE'
set -Eeuo pipefail
export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$HOME/.cache/sprites-ci/bin:$PATH"
export CI=true
umask 0022

git --git-dir="$HOME/.cache/sprites-ci/repo.git" fetch --no-tags --prune origin "$TARGET_SHA"
mkdir -p /tmp/work
WORKDIR=$(mktemp -d /tmp/work/run-XXXXXX)
trap 'rm -rf "$WORKDIR"' EXIT
git clone --shared --no-checkout "$HOME/.cache/sprites-ci/repo.git" "$WORKDIR/repo" >/dev/null
cd "$WORKDIR/repo"
git checkout --detach --force "$TARGET_SHA" >/dev/null
bash -Eeuo pipefail -c "$REMOTE_CMD" </dev/null
dirty="$(git status --porcelain)"
if [ -n "$dirty" ]; then
  echo "ERROR: Sprite working tree mutated during validation:" >&2
  echo "$dirty" >&2
  exit 1
fi
REMOTE
```

Configure toolchain-specific cache exports (`GOCACHE`, `GOMODCACHE`, `GOLANGCI_LINT_CACHE`, `npm_config_cache`, etc.) inside `REMOTE_CMD` or target repo scripts based on what the target repository uses.

#### Local Unpushed Commits and Uncommitted Changes

When `HEAD` has unpushed commits or modified/untracked files, sync deltas cleanly without pushing:
1. Resolve `DEFAULT_BRANCH=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || echo origin/main)` and `BASE=$(git merge-base "$DEFAULT_BRANCH" HEAD)`.
2. Only create a `git bundle` (`git bundle create "$TMP_DIR/sync.bundle" "$BASE..HEAD"`) when `git rev-list --count "$BASE..HEAD" > 0` (`git bundle` exits 128 on an empty range).
3. Put temporary archives outside the repo (`TMP_DIR=$(mktemp -d)`). Record deletions including renames (`git diff -z --no-renames --name-only --diff-filter=D HEAD > "$TMP_DIR/deleted.z"`), and stream existing modified files (`git diff -z --no-renames --name-only --diff-filter=d HEAD`) plus untracked non-ignored files (`git ls-files -z --others --exclude-standard`) into `COPYFILE_DISABLE=1 tar --null -T - -czf "$TMP_DIR/sync.tar.gz"` so spaces, non-ASCII filenames, deletions, renames, and macOS AppleDouble files all behave accurately.
4. Upload to unique per-run `/tmp/sync-<run-id>.*` paths via `--file`, extract tarballs with `--warning=no-unknown-keyword`, remove root-owned uploaded `/tmp/sync-*` files with `sudo rm -f`, apply inside `WORKDIR/repo`, and assert clean exit propagation.

## Operational Rules

- **Respect the Sprite RAM cap (8–16 GiB)**: heavy builds or linters can spawn multiple ~2.5 GiB compiler processes simultaneously. Keep `-p=2` or `-p=3` concurrency bounds during cold compilation (`GOMEMLIMIT` is only a soft Go GC target for a single process and does not bound child compilers or Node workers), prebuild heavy dependencies cleanly, and cap Node heap sizes (`NODE_OPTIONS="--max-old-space-size=4096"`).
- **Keep build caches separated**: for Go projects, use distinct `GOCACHE` directories for default (`go-build`), `CGO_ENABLED=0` (`go-build-cgo0`), and `-race` (`go-build-race`), and pass `GOFLAGS="-trimpath"` so random `mktemp` workdirs share warm cache objects.
- **Verify clean worktrees**: check `git status --porcelain` is empty after validation runs on detached checkouts so generated files never pass silently.
- **Protect secrets and data**: never echo API tokens, database connection strings, or PII/tenant data in Sprite logs or summaries.
- **Fail closed on status publication**: never publish a green commit status when running a subset of shards, testing uncommitted local diffs, or after any non-zero exit code.
