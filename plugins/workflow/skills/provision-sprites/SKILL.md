---
name: provision-sprites
description: "Provision, bootstrap, warm caches on, and checkpoint a Fly Sprites 2.0 pool with pinned toolchains, PostgreSQL 17, and authenticated git/gh access."
argument-hint: "[--org <fly-org>] [--count <n>] [--prefix <name-prefix>]"
disable-model-invocation: true
---

# Provision Sprites

Provision and bootstrap a dedicated pool of 16-vCPU / 16-GiB Fly Sprites 2.0 VMs for remote CI and ad-hoc testing with zero local load.

Before requesting decisions or creating billable infrastructure, read
`${CLAUDE_PLUGIN_ROOT}/lib/driver-interaction.md` and follow its
cross-platform capability-binding rules.

Read `${CLAUDE_PLUGIN_ROOT}/lib/decision-gates.md` before confirming target
Fly organization, pool size, hardware tier, or cleanup of existing Sprites.

## Usage

```
$workflow:provision-sprites --org <fly-org> --count <n> --prefix <name-prefix>
```

## Steps

### Step 1: Verify Local Prerequisites and Inputs

Check the Fly CLI, authentication, and target GitHub access before creating VMs:

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
"$FLY_BIN" version
"$FLY_BIN" auth whoami
gh auth status
REPO_URL=$(git remote get-url origin)
printf 'Repo: %s\n' "$REPO_URL"
```

Confirm these values through the **missing-intent gate** if the caller did not supply them:
- `FLY_ORG`: target Fly Sprites 2.0 organization slug
- `POOL_COUNT`: number of Sprites to provision (e.g., `4` to `10`)
- `SPRITE_PREFIX`: VM name prefix (creates `${SPRITE_PREFIX}1`..`${SPRITE_PREFIX}${POOL_COUNT}`)
- `MAX_CPUS` / `MAX_RAM_GB`: defaults to `16` / `16` (Fly Sprites 2.0 ceiling)

If the repository provides a bootstrapper (such as `tools/ci/sprite-bootstrap.ts`), prefer running it after confirming `--org`, `--count`, and `--prefix` — otherwise run Steps 2–4 below directly.

### Step 2: Create 16-vCPU / 16-GiB Sprites via the Sprites API

`fly sprites create` has no CPU or RAM flags, so allocate compute via the Sprites REST API:

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
SPRITE_PAYLOAD=$(printf '{"name":"%s","labels":["role:sprites-ci"],"config":{"max_cpus":16,"max_ram_gb":16}}' "<sprite-name>")
"$FLY_BIN" sprites api -o "<fly-org>" /v1/sprites -X POST -H "Content-Type: application/json" -d "$SPRITE_PAYLOAD"
```

### Step 3: Authenticate GitHub and Bootstrap Each Sprite

Pass the `gh` token strictly over `--stdin` (never echo tokens into command arguments or logs). When provisioning PostgreSQL suites, pin PostgreSQL 17 from PGDG (Ubuntu 26.04 defaults to PG 18, which changes `EXPLAIN (FORMAT JSON)` and RLS behavior), purge PG 18/19, disable system database daemons so only ephemeral test clusters run, remove `.env` rules from Sprite's default global gitignore, and pin `mise` toolchains ahead of `/.sprite/bin`:

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
gh auth token | "$FLY_BIN" sprites exec -o "<fly-org>" -s "<sprite-name>" --stdin --no-port-forward -- \
  bash -lc 'gh auth login --with-token && gh auth setup-git'

"$FLY_BIN" sprites exec -o "<fly-org>" -s "<sprite-name>" --no-stdin --no-port-forward -- bash -s <<'REMOTE'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
umask 0022

sudo apt-get update -qq
sudo apt-get install -y -qq curl gnupg ca-certificates lsof jq ruby git build-essential pgbouncer

if [ ! -f /etc/apt/sources.list.d/pgdg.list ]; then
  sudo install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | sudo gpg --batch --yes --dearmor -o /etc/apt/keyrings/pgdg.gpg
  . /etc/os-release
  DISTRO_CODENAME="${VERSION_CODENAME:-resolute}"
  echo "deb [signed-by=/etc/apt/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt ${DISTRO_CODENAME}-pgdg main" | sudo tee /etc/apt/sources.list.d/pgdg.list >/dev/null
  sudo apt-get update -qq
fi

sudo apt-get install -y -qq postgresql-17 postgresql-client-17 pgbouncer
if dpkg -l 'postgresql-18*' 'postgresql-19*' 'postgresql-client-18*' 'postgresql-client-19*' 2>/dev/null | grep -q '^ii'; then
  sudo apt-get purge -y -qq 'postgresql-18*' 'postgresql-19*' 'postgresql-client-18*' 'postgresql-client-19*' || true
fi
sudo systemctl stop postgresql pgbouncer 2>/dev/null || true
sudo systemctl disable postgresql pgbouncer 2>/dev/null || true
for PGBIN in /usr/lib/postgresql/17/bin/*; do
  sudo ln -sf "$PGBIN" "/usr/local/bin/$(basename "$PGBIN")"
done

if [ -f "$HOME/.config/git/ignore" ]; then
  grep -v -E '^(\.env|\.env\.\*)$' "$HOME/.config/git/ignore" > "$HOME/.config/git/ignore.tmp" || true
  mv "$HOME/.config/git/ignore.tmp" "$HOME/.config/git/ignore"
fi
grep -qxF 'umask 0022' "$HOME/.bashrc" || echo 'umask 0022' >> "$HOME/.bashrc"

if [ ! -x "$HOME/.local/bin/mise" ]; then
  curl -fsSL https://mise.run | sh
fi
export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$HOME/.cache/sprites-ci/bin:$PATH"
"$HOME/.local/bin/mise" use -g "go@<go-version>" "node@<node-version>"
"$HOME/.local/bin/mise" reshim

mkdir -p \
  "$HOME/.cache/sprites-ci/bin" \
  "$HOME/.cache/sprites-ci/go-build" \
  "$HOME/.cache/sprites-ci/go-build-cgo0" \
  "$HOME/.cache/sprites-ci/go-build-race" \
  "$HOME/.cache/sprites-ci/go-mod" \
  "$HOME/.cache/sprites-ci/golangci-lint" \
  "$HOME/.cache/sprites-ci/pnpm-store"
chmod 700 "$HOME/.cache/sprites-ci"

if [ ! -d "$HOME/.cache/sprites-ci/repo.git" ]; then
  git clone --mirror "<repo-url>" "$HOME/.cache/sprites-ci/repo.git"
else
  git --git-dir="$HOME/.cache/sprites-ci/repo.git" fetch --prune origin
fi
REMOTE
```

Match Go, Node, package manager, and linter versions from the target repository (`go.mod`, `package.json` `packageManager`, `Makefile`, or `.tool-versions`). Keep separate `GOCACHE` directories for default (`CGO_ENABLED=1`), `CGO_ENABLED=0`, and `-race` builds so warm caches never thrash.

### Step 4: Warm Caches and Create Warm Checkpoints

Run at least one warmup pass across each Sprite (for example via `$workflow:use-sprites`), then snapshot every configured Sprite so cold wakes restore warm disks:

```bash
"$FLY_BIN" sprites checkpoint create -o "<fly-org>" -s "<sprite-name>"
```

## Verification Criteria

Before reporting completion, verify every provisioned Sprite reports all of the following:
- Hardware tier: `16` vCPUs and `16 GiB` RAM via `nproc` and `/proc/meminfo`
- `postgres --version` and `pg_dump --version` both report PostgreSQL `17.x`, with system `postgresql` service inactive
- `umask` is `0022`, `~/.config/git/ignore` does not exclude `.env`, and `mise`-pinned runtimes resolve ahead of `/.sprite/bin`
- `gh auth status` succeeds and `$HOME/.cache/sprites-ci/repo.git` exists
- `fly sprites list -o <fly-org>` lists the full pool and every checkpoint succeeded
