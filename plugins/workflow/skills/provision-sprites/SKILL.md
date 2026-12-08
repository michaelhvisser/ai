---
name: provision-sprites
description: "Provision, bootstrap, warm caches on, and checkpoint a Fly Sprites 2.0 pool with pinned toolchains, optional PostgreSQL 17, and authenticated git access."
argument-hint: "[--org <fly-org>] [--count <n>] [--prefix <name-prefix>] [--cpus <n>] [--ram-gb <n>]"
disable-model-invocation: true
---

# Provision Sprites

Provision and bootstrap a dedicated pool of Fly Sprites 2.0 VMs (up to 16 vCPU / 16 GiB RAM where org-enabled) for remote CI and ad-hoc testing with zero local load.

Before requesting decisions or creating billable infrastructure, read
`${CLAUDE_PLUGIN_ROOT}/lib/driver-interaction.md` and follow its
cross-platform capability-binding rules.

Read `${CLAUDE_PLUGIN_ROOT}/lib/decision-gates.md` before confirming target
Fly organization, pool size, hardware tier, credential transfer consent, or
cleanup of existing Sprites.

## Usage

```
$workflow:provision-sprites [--org <fly-org>] [--count <n>] [--prefix <name-prefix>] [--cpus <n>] [--ram-gb <n>]
```

## Steps

### Step 1: Verify Local Prerequisites and Confirm Inputs

Check the Fly CLI, local authentication, and target Git origin before creating VMs:

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
"$FLY_BIN" version
"$FLY_BIN" auth whoami
gh auth status
RAW_ORIGIN=$(git remote get-url origin)
printf 'Origin remote: %s\n' "$RAW_ORIGIN"
```

Resolve these inputs through the **missing-intent gate** before proceeding:
- `FLY_ORG`: target Fly organization slug
- `POOL_COUNT`: number of Sprites to provision (e.g., `4` to `10`)
- `SPRITE_PREFIX`: VM name prefix (creates `${SPRITE_PREFIX}1`..`${SPRITE_PREFIX}${POOL_COUNT}`)
- `MAX_CPUS` / `MAX_RAM_GB`: requested hardware ceiling (e.g., `16` / `16` if org-enabled; actual allocation depends on your org's Sprites entitlement)
- **Credential consent** (`decision-gates.md`): ask whether to provision a scoped deploy key / fine-grained read-only token (recommended for shared pools) OR forward the operator's `gh auth token` via `--stdin` (captured in Sprite disk checkpoints; never forward tokens without explicit consent)

Inspect the target repository (`package.json`, `go.mod`, `.tool-versions`, `Makefile`, CI workflows) to determine exact runtime versions (`GO_VERSION`, `NODE_VERSION`, `INSTALL_PG17=1|0`) and check whether the repo already includes a Sprite bootstrap script. If the repo provides its own verified bootstrap script, prefer it; otherwise execute Steps 2–4 below.

### Step 2: Create the Sprite Pool via the Sprites REST API

`fly sprites create` has no CPU or RAM flags, so allocate capacity through `fly sprites api` (which passes trailing arguments straight to `curl`; `-fsS` fails fast on HTTP 4xx/5xx responses):

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
: "${FLY_ORG:?set FLY_ORG}" "${SPRITE_PREFIX:?set SPRITE_PREFIX}" "${POOL_COUNT:?set POOL_COUNT}"
MAX_CPUS="${MAX_CPUS:-16}"
MAX_RAM_GB="${MAX_RAM_GB:-16}"

i=1
while [ "$i" -le "$POOL_COUNT" ]; do
  SPRITE_NAME="${SPRITE_PREFIX}${i}"
  SPRITE_PAYLOAD=$(printf '{"name":"%s","labels":["role:sprites-ci"],"config":{"max_cpus":%s,"max_ram_gb":%s}}' \
    "$SPRITE_NAME" "$MAX_CPUS" "$MAX_RAM_GB")
  "$FLY_BIN" sprites api -o "$FLY_ORG" /v1/sprites -fsS -X POST \
    -H "Content-Type: application/json" -d "$SPRITE_PAYLOAD" >/dev/null
  printf 'Created %s\n' "$SPRITE_NAME"
  i=$((i + 1))
done
```

### Step 3: Authenticate Git Access and Bootstrap Every Sprite

When forwarding stdin (`gh auth token` or a `bash -s` script heredoc), ALWAYS pass `--stdin` and omit `--no-stdin` (`--no-stdin` discards stdin). Single-quote `<<'REMOTE'` so local `$HOME` and `$PATH` never expand before reaching the Sprite. Pass variables cleanly via `env`.

- Convert SSH `origin` URLs (`git@github.com:org/repo.git`) to HTTPS if configuring `gh auth setup-git` as the credential helper.
- For DB-backed repos targeting PG 17: newer Ubuntu bases may ship PG 18+, which alters `EXPLAIN (FORMAT JSON)` output and RLS edge cases — install PG 17 from PGDG, purge PG 18/19 with `dpkg-query`, disable system database daemons so only disposable per-run clusters listen, and symlink `/usr/lib/postgresql/17/bin/*` to `/usr/local/bin/`.
- Remove `.env` / `.env.*` from Sprite's default `$HOME/.config/git/ignore` (it breaks `git status`/filter checks on fixture `.env` files), and remember non-interactive `bash -s`/`bash -lc` shells skip Ubuntu `~/.bashrc` — always set `umask 0022` and prepend `~/.local/share/mise/shims` directly in remote command preludes as well as `~/.profile`.

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
: "${FLY_ORG:?set FLY_ORG}" "${SPRITE_PREFIX:?set SPRITE_PREFIX}" "${POOL_COUNT:?set POOL_COUNT}"
INSTALL_PG17="${INSTALL_PG17:-0}"
GO_VERSION="${GO_VERSION:-}"
NODE_VERSION="${NODE_VERSION:-}"

REPO_URL=$(git remote get-url origin)
case "$REPO_URL" in
  git@github.com:*) REPO_URL="https://github.com/${REPO_URL#git@github.com:}" ;;
  ssh://git@github.com/*) REPO_URL="https://github.com/${REPO_URL#ssh://git@github.com/}" ;;
esac

# Supply GH_SPRITE_TOKEN (scoped PAT recommended) or consented gh auth token:
TOKEN_VALUE="${GH_SPRITE_TOKEN:-$(gh auth token)}"

i=1
while [ "$i" -le "$POOL_COUNT" ]; do
  SPRITE_NAME="${SPRITE_PREFIX}${i}"
  printf '%s\n' "$TOKEN_VALUE" | "$FLY_BIN" sprites exec -o "$FLY_ORG" -s "$SPRITE_NAME" --stdin --no-port-forward -- \
    bash -lc 'gh auth login --with-token && gh auth setup-git'

  "$FLY_BIN" sprites exec -o "$FLY_ORG" -s "$SPRITE_NAME" --stdin --no-port-forward -- \
    env INSTALL_PG17="$INSTALL_PG17" GO_VERSION="$GO_VERSION" NODE_VERSION="$NODE_VERSION" REPO_URL="$REPO_URL" \
    bash -s <<'REMOTE'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
umask 0022

sudo apt-get update -qq
sudo apt-get install -y -qq curl gnupg ca-certificates lsof jq git build-essential

if [ "$INSTALL_PG17" = "1" ]; then
  if [ ! -f /etc/apt/sources.list.d/pgdg.list ]; then
    sudo install -d -m 0755 /etc/apt/keyrings
    curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | sudo gpg --batch --yes --dearmor -o /etc/apt/keyrings/pgdg.gpg
    . /etc/os-release
    : "${VERSION_CODENAME:?missing VERSION_CODENAME in /etc/os-release}"
    echo "deb [signed-by=/etc/apt/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" | sudo tee /etc/apt/sources.list.d/pgdg.list >/dev/null
    sudo apt-get update -qq
  fi
  sudo apt-get install -y -qq postgresql-17 postgresql-client-17 pgbouncer
  old_pg=$(dpkg-query -W -f='${Package}\n' 'postgresql-18*' 'postgresql-19*' 'postgresql-client-18*' 'postgresql-client-19*' 2>/dev/null || true)
  if [ -n "$old_pg" ]; then
    printf '%s\n' "$old_pg" | xargs -r sudo apt-get purge -y -qq
  fi
  if command -v systemctl >/dev/null 2>&1; then
    sudo systemctl stop postgresql pgbouncer 2>/dev/null || true
    sudo systemctl disable postgresql pgbouncer 2>/dev/null || true
  fi
  for PGBIN in /usr/lib/postgresql/17/bin/*; do
    sudo ln -sf "$PGBIN" "/usr/local/bin/$(basename "$PGBIN")"
  done
fi

if [ -f "$HOME/.config/git/ignore" ]; then
  grep -v -E '^(\.env|\.env\.\*)$' "$HOME/.config/git/ignore" > "$HOME/.config/git/ignore.tmp" || true
  mv "$HOME/.config/git/ignore.tmp" "$HOME/.config/git/ignore"
fi

if [ ! -x "$HOME/.local/bin/mise" ]; then
  curl -fsSL https://mise.run | sh
fi
export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$HOME/.cache/sprites-ci/bin:$PATH"
if [ -n "$GO_VERSION" ]; then
  "$HOME/.local/bin/mise" use -g "go@${GO_VERSION}"
fi
if [ -n "$NODE_VERSION" ]; then
  "$HOME/.local/bin/mise" use -g "node@${NODE_VERSION}"
fi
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
  git clone --mirror "$REPO_URL" "$HOME/.cache/sprites-ci/repo.git"
else
  git --git-dir="$HOME/.cache/sprites-ci/repo.git" fetch --prune origin
fi
REMOTE
  i=$((i + 1))
done
```

Keep Go build caches split across default (`CGO_ENABLED=1`), `CGO_ENABLED=0`, and `-race` so warm caches never thrash.

### Step 4: Warm Caches, Snapshot Checkpoints, and Teardown Notes

Auto-sleep preserves each Sprite's filesystem disk on its own. Create named checkpoints after warming caches (`$workflow:use-sprites`) so you can roll back to a clean baseline with `"$FLY_BIN" sprites checkpoint restore` (remember checkpoints count toward storage quota — re-checkpoint after toolchain upgrades and delete obsolete checkpoints):

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
: "${FLY_ORG:?set FLY_ORG}" "${SPRITE_PREFIX:?set SPRITE_PREFIX}" "${POOL_COUNT:?set POOL_COUNT}"

i=1
while [ "$i" -le "$POOL_COUNT" ]; do
  SPRITE_NAME="${SPRITE_PREFIX}${i}"
  "$FLY_BIN" sprites checkpoint create -o "$FLY_ORG" -s "$SPRITE_NAME" --comment "baseline-provisioned"
  i=$((i + 1))
done
```

To tear down a temporary pool once finished (confirm via missing-intent gate first): `"$FLY_BIN" sprites destroy -o "$FLY_ORG" -s "$SPRITE_NAME"`.

## Verification Criteria

Before reporting completion, verify across every provisioned Sprite (`i=1..POOL_COUNT`):
- Hardware capacity (`nproc` and `awk '/MemTotal/ {printf "%.1f GiB\n", $2/1024/1024}' /proc/meminfo`) matches expected org entitlement
- When `INSTALL_PG17=1`: `postgres --version` and `pg_dump --version` report PostgreSQL `17.x`, and `pg_isready` returns non-zero (no system DB daemon running)
- Remote prelude sets `umask` `0022`, `~/.config/git/ignore` does not exclude `.env`, and `mise`-pinned runtimes resolve ahead of `/.sprite/bin` (`command -v go node`)
- `gh auth status` succeeds and `$HOME/.cache/sprites-ci/repo.git` exists
- `"$FLY_BIN" sprites list -o "$FLY_ORG"` shows the full pool and every checkpoint succeeded
