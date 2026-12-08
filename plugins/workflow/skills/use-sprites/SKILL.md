---
name: use-sprites
description: "Run tests, linters, builds, database suites, or multi-Sprite CI validation on Fly Sprites 2.0 with zero local CPU or RAM load. Use when offloading test, lint, build, or CI checks to remote Sprites. SKIP when creating or bootstrapping new Sprites — use provision-sprites instead."
argument-hint: "[--org <fly-org>] [--sprite <name>] [--preset <name>] [-- <command>]"
---

# Use Sprites

Execute tests, linters, builds, database suites, and full parallel CI fan-out against a provisioned Fly Sprites 2.0 pool while keeping local developer CPU and RAM idle.

Before requesting decisions, read
`${CLAUDE_PLUGIN_ROOT}/lib/driver-interaction.md` and follow its
cross-platform capability-binding rules.

Read `${CLAUDE_PLUGIN_ROOT}/lib/decision-gates.md` before choosing an execution
mode or publishing external commit statuses.

## Usage

```
$workflow:use-sprites [--org <fly-org>] [--sprite <name>] [--preset <name>] [-- <command>]
```

## Steps

### Step 1: Detect Repository Sprite Runners

Check whether the repository provides native Sprite runner scripts before constructing raw `fly sprites exec` commands:

```bash
ls -1 tools/ci/sprite-run.sh tools/ci/release-validate-sprites.sh 2>/dev/null || echo "NO_REPO_RUNNER"
```

Resolve this via a **driver-resolvable gate**:
- If `tools/ci/sprite-run.sh` / `tools/ci/release-validate-sprites.sh` exist, use them directly (Step 2A).
- Otherwise, use the portable `fly sprites exec` flow (Step 2B).

### Step 2A: Repository-Native Runners

#### Ad-Hoc Run on Current Local Branch (Unpushed Commits + Uncommitted Edits)

Syncs commits from `merge-base(origin/dev, HEAD)`, tracked diff patch, and untracked non-ignored files to an isolated checkout on the target Sprite and streams live output:

```bash
# Run command inside a repo subdirectory against native disposable Postgres 17
tools/ci/sprite-run.sh --pg --dir apps/api -- go test -count=1 ./domain/test

# Run with PgBouncer transaction pooling enabled
tools/ci/sprite-run.sh --pgbouncer --dir apps/api -- go test -tags="integration apitest" -run '<test-regex>' <pkg>

# Run with -race (uses isolated go-build-race cache)
tools/ci/sprite-run.sh --pg --race --dir apps/api -- go test -race -count=1 <pkg>

# Use built-in warm-affinity presets
tools/ci/sprite-run.sh --preset lint
tools/ci/sprite-run.sh --preset frontend
tools/ci/sprite-run.sh --preset docs
tools/ci/sprite-run.sh --preset fast
```

#### Full Multi-Sprite Parallel CI Fan-Out

Fans out all CI shards across the Sprite pool, verifies every Sprite leaves a clean `git status --porcelain`, prints per-shard and total wall-clock times, and only publishes a commit status when 100% of shards run and pass without `--no-status`:

```bash
# Safe branch/PR verification (never publishes commit status)
tools/ci/release-validate-sprites.sh HEAD --no-status

# Target specific shards while iterating
tools/ci/release-validate-sprites.sh HEAD --shards 3,8 --no-status

# Validate default branch and publish commit status on 100% pass
tools/ci/release-validate-sprites.sh origin/dev
```

### Step 2B: Portable `fly sprites exec` Flow (Any Repository)

When working in a repository without dedicated wrapper scripts, invoke `fly sprites exec` directly with `--no-stdin --no-port-forward` (never share local forwarded ports across parallel Sprites) and prepend `mise` shims ahead of `/.sprite/bin`:

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
TARGET_SHA=$(git rev-parse HEAD)

"$FLY_BIN" sprites exec -o "<fly-org>" -s "<sprite-name>" --no-stdin --no-port-forward -- bash -s <<REMOTE
set -Eeuo pipefail
export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$HOME/.cache/sprites-ci/bin:$PATH"
export GOPATH="$HOME/.cache/sprites-ci/gopath"
export GOMODCACHE="$HOME/.cache/sprites-ci/go-mod"
export GOCACHE="$HOME/.cache/sprites-ci/go-build"
export GOLANGCI_LINT_CACHE="$HOME/.cache/sprites-ci/golangci-lint"
umask 0022

git --git-dir="$HOME/.cache/sprites-ci/repo.git" fetch --no-tags --prune origin "${TARGET_SHA}"
mkdir -p /tmp/work && rm -rf /tmp/work/repo
git clone --shared --no-checkout "$HOME/.cache/sprites-ci/repo.git" /tmp/work/repo >/dev/null
cd /tmp/work/repo
git checkout --detach --force "${TARGET_SHA}" >/dev/null
<command>
REMOTE
```

To test unpushed local changes in portable mode, create a `git bundle` from `origin/<default-branch>..HEAD` plus `git diff --binary HEAD`, upload the archive via `--file <local-tar>:/tmp/sync.tar.gz`, apply inside `/tmp/work/adhoc`, and clean `/tmp/sync.tar.gz` with `sudo rm -f`.

## Operational Rules

- **Respect the 16 GiB Sprite RAM cap**: heavy Go builds (e.g., `golangci-lint` analyzing large SDKs such as `openai-go`) can spawn multiple ~2.5 GiB compiler processes alongside the linter heap. Prebuild packages first and bound concurrency (`go build -p 6 ./... && GOMAXPROCS=6 GOFLAGS="-p=2" GOGC=100 GOMEMLIMIT=7GiB golangci-lint run --concurrency=4 ./...`).
- **Keep build caches separated**: use distinct `GOCACHE` directories for default (`go-build`), `CGO_ENABLED=0` (`go-build-cgo0`), and `-race` (`go-build-race`).
- **Verify clean worktrees**: check `git status --porcelain` is empty after validation runs on detached checkouts so generated files never pass silently.
- **Protect secrets and data**: never echo API tokens, database connection strings, or PII/tenant data in Sprite logs or summaries.
- **Fail closed on status publication**: never publish a green commit status when running a subset of shards, testing uncommitted local diffs, or after any non-zero exit code.
