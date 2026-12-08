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

Check the Fly CLI, local authentication, existing Sprites in the target org, and sanitized Git origin before creating VMs:

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
"$FLY_BIN" version
"$FLY_BIN" auth whoami
if [ -n "${FLY_ORG:-}" ]; then
  "$FLY_BIN" sprites list -o "$FLY_ORG"
fi
gh auth status
RAW_ORIGIN=$(git remote get-url origin | sed -E 's#://[^/@]+@#://***@#')
printf 'Origin remote: %s\n' "$RAW_ORIGIN"
```

Resolve these inputs through the **missing-intent gate** before proceeding:
- `FLY_ORG`: target Fly organization slug
- `POOL_COUNT`: positive integer number of Sprites to provision (e.g., `4` to `10`)
- `SPRITE_PREFIX`: VM name prefix (creates `${SPRITE_PREFIX}1`..`${SPRITE_PREFIX}${POOL_COUNT}`)
- `MAX_CPUS` / `MAX_RAM_GB`: requested hardware ceiling (`--cpus` / `--ram-gb`, e.g., `16` / `16` if org-enabled; actual capacity depends on your org's Sprites entitlement)
- **Existing Sprite cleanup**: if `"$FLY_BIN" sprites list -o "$FLY_ORG"` shows existing VMs matching `${SPRITE_PREFIX}*`, confirm whether to reuse or destroy them before Step 2
- **Credential consent** (`decision-gates.md`): require an explicit scoped PAT/deploy token in `GH_SPRITE_TOKEN` (recommended), or explicit operator approval (`FORWARD_OPERATOR_GH_TOKEN=1`) before forwarding `gh auth token` via `--stdin` (tokens written to `~/.config/gh/hosts.yml` are captured in disk checkpoints)

Inspect the target repository (`package.json`, `go.mod`, `.tool-versions`, `Makefile`, CI workflows) to determine exact runtime versions (`GO_VERSION`, `NODE_VERSION`, `INSTALL_PG17=1|0`) and check whether the repo already provides its own verified bootstrap script. If it does, prefer that script; otherwise execute Steps 2–4 below.

### Step 2: Create the Sprite Pool via the Sprites REST API

`fly sprites create` has no CPU or RAM flags, so allocate capacity through `fly sprites api` (trailing flags pass straight to `curl`) and fail explicitly on any non-2xx HTTP status or invalid count:

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
: "${FLY_ORG:?set FLY_ORG}" "${SPRITE_PREFIX:?set SPRITE_PREFIX}" "${POOL_COUNT:?set POOL_COUNT}"
MAX_CPUS="${MAX_CPUS:-16}"
MAX_RAM_GB="${MAX_RAM_GB:-16}"

for n in "$POOL_COUNT" "$MAX_CPUS" "$MAX_RAM_GB"; do
  case "$n" in
    ''|*[!0-9]*|0) echo "Expected positive integer, got: $n" >&2; exit 1 ;;
  esac
done

i=1
while [ "$i" -le "$POOL_COUNT" ]; do
  SPRITE_NAME="${SPRITE_PREFIX}${i}"
  SPRITE_PAYLOAD=$(printf '{"name":"%s","labels":["role:sprites-ci"],"config":{"max_cpus":%s,"max_ram_gb":%s}}' \
    "$SPRITE_NAME" "$MAX_CPUS" "$MAX_RAM_GB")
  API_OUT=$("$FLY_BIN" sprites api -o "$FLY_ORG" /v1/sprites -sS -w '\n%{http_code}' -X POST \
    -H "Content-Type: application/json" -d "$SPRITE_PAYLOAD") || {
      echo "FAILED creating $SPRITE_NAME" >&2
      exit 1
    }
  HTTP_CODE=$(printf '%s\n' "$API_OUT" | tail -n 1)
  case "$HTTP_CODE" in
    2??) printf 'Created %s (HTTP %s)\n' "$SPRITE_NAME" "$HTTP_CODE" ;;
    *)
      printf 'FAILED creating %s (HTTP %s):\n%s\n' "$SPRITE_NAME" "$HTTP_CODE" "$API_OUT" >&2
      exit 1
      ;;
  esac
  i=$((i + 1))
done
```

### Step 3: Authenticate Git Access and Bootstrap Every Sprite

When forwarding stdin (`gh auth token` or a `bash -s` script heredoc), ALWAYS pass `--stdin` and omit `--no-stdin` (`--no-stdin` discards stdin). Single-quote `<<'REMOTE'` so local `$HOME` and `$PATH` never expand before reaching the Sprite.

- Require `GH_SPRITE_TOKEN` (fine-grained read-only token) or explicit `FORWARD_OPERATOR_GH_TOKEN=1` consent; install `gh` via apt/package if missing, convert `git@github.com:` / `ssh://git@github.com/` remotes to HTTPS for `gh auth setup-git` (reject unrecognized SSH aliases early instead of failing mid-pool).
- For DB-backed repos targeting PG 17: install PG 17 from PGDG, purge PG 18/19 cleanly with `dpkg-query`, stop any auto-started default PostgreSQL cluster (`pg_ctlcluster 17 main stop`) as well as systemd services if present, and symlink `/usr/lib/postgresql/17/bin/*` to `/usr/local/bin/`.
- Remove `.env` / `.env.*` from `$HOME/.config/git/ignore`, write `umask 0022` + `mise` shim `PATH` to `$HOME/.profile` for login shells, and ALSO set `umask 0022` and `PATH` directly in non-interactive `bash -s`/`bash -lc` preludes.

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
: "${FLY_ORG:?set FLY_ORG}" "${SPRITE_PREFIX:?set SPRITE_PREFIX}" "${POOL_COUNT:?set POOL_COUNT}"
case "$POOL_COUNT" in
  ''|*[!0-9]*|0) echo "POOL_COUNT must be a positive integer" >&2; exit 1 ;;
esac
INSTALL_PG17="${INSTALL_PG17:-0}"
GO_VERSION="${GO_VERSION:-}"
NODE_VERSION="${NODE_VERSION:-}"

REPO_URL=$(git remote get-url origin)
case "$REPO_URL" in
  git@github.com:*) REPO_URL="https://github.com/${REPO_URL#git@github.com:}" ;;
  ssh://git@github.com:22/*) REPO_URL="https://github.com/${REPO_URL#ssh://git@github.com:22/}" ;;
  ssh://git@github.com/*) REPO_URL="https://github.com/${REPO_URL#ssh://git@github.com/}" ;;
  https://*) ;;
  *)
    echo "Convert origin remote ($REPO_URL) to HTTPS or set REPO_URL explicitly before bootstrapping." >&2
    exit 1
    ;;
esac

if [ -n "${GH_SPRITE_TOKEN:-}" ]; then
  TOKEN_VALUE="$GH_SPRITE_TOKEN"
elif [ "${FORWARD_OPERATOR_GH_TOKEN:-0}" = "1" ]; then
  TOKEN_VALUE=$(gh auth token)
else
  echo "Refusing implicit credential transfer: set GH_SPRITE_TOKEN (recommended) or FORWARD_OPERATOR_GH_TOKEN=1 after consent." >&2
  exit 1
fi
[ -n "$TOKEN_VALUE" ] || { echo "Empty GitHub token" >&2; exit 1; }

i=1
while [ "$i" -le "$POOL_COUNT" ]; do
  SPRITE_NAME="${SPRITE_PREFIX}${i}"
  "$FLY_BIN" sprites exec -o "$FLY_ORG" -s "$SPRITE_NAME" --stdin --no-port-forward -- \
    env INSTALL_PG17="$INSTALL_PG17" GO_VERSION="$GO_VERSION" NODE_VERSION="$NODE_VERSION" \
    bash -s <<'REMOTE' || { echo "FAILED base bootstrap on $SPRITE_NAME" >&2; exit 1; }
set -euo pipefail
umask 0022

sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl gnupg ca-certificates lsof jq git gh build-essential

if [ "$INSTALL_PG17" = "1" ]; then
  if [ ! -f /etc/apt/sources.list.d/pgdg.list ]; then
    sudo install -d -m 0755 /etc/apt/keyrings
    curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | sudo gpg --batch --yes --dearmor -o /etc/apt/keyrings/pgdg.gpg
    . /etc/os-release
    : "${VERSION_CODENAME:?missing VERSION_CODENAME in /etc/os-release}"
    echo "deb [signed-by=/etc/apt/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" | sudo tee /etc/apt/sources.list.d/pgdg.list >/dev/null
    sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
  fi
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql-17 postgresql-client-17 pgbouncer
  old_pg=$(dpkg-query -W -f='${Package}\n' 'postgresql-18*' 'postgresql-19*' 'postgresql-client-18*' 'postgresql-client-19*' 2>/dev/null || true)
  if [ -n "$old_pg" ]; then
    printf '%s\n' "$old_pg" | xargs -r sudo DEBIAN_FRONTEND=noninteractive apt-get purge -y -qq
  fi
  if command -v pg_ctlcluster >/dev/null 2>&1; then
    sudo pg_ctlcluster 17 main stop 2>/dev/null || true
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

touch "$HOME/.profile"
grep -qxF 'umask 0022' "$HOME/.profile" || echo 'umask 0022' >> "$HOME/.profile"
SHIM_LINE='export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$HOME/.cache/sprites-ci/bin:$PATH"'
grep -qxF "$SHIM_LINE" "$HOME/.profile" || echo "$SHIM_LINE" >> "$HOME/.profile"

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

mkdir -p "$HOME/.cache/sprites-ci/bin"
chmod 700 "$HOME/.cache/sprites-ci"
REMOTE

  printf '%s\n' "$TOKEN_VALUE" | "$FLY_BIN" sprites exec -o "$FLY_ORG" -s "$SPRITE_NAME" --stdin --no-port-forward -- \
    bash -lc 'gh auth login --with-token && gh auth setup-git' || { echo "FAILED gh auth on $SPRITE_NAME" >&2; exit 1; }

  "$FLY_BIN" sprites exec -o "$FLY_ORG" -s "$SPRITE_NAME" --stdin --no-port-forward -- \
    env REPO_URL="$REPO_URL" bash -s <<'REMOTE' || { echo "FAILED git mirror on $SPRITE_NAME" >&2; exit 1; }
set -euo pipefail
if [ ! -d "$HOME/.cache/sprites-ci/repo.git" ]; then
  git clone --mirror "$REPO_URL" "$HOME/.cache/sprites-ci/repo.git"
else
  git --git-dir="$HOME/.cache/sprites-ci/repo.git" fetch --prune origin
fi
REMOTE
  i=$((i + 1))
done
```

For Go projects, isolate `GOCACHE` directories for default (`CGO_ENABLED=1`), `CGO_ENABLED=0`, and `-race` builds inside `$HOME/.cache/sprites-ci/` and pass `-trimpath` so parallel/per-run workdirs reuse warm object caches.

### Step 4: Warm Caches, Snapshot Checkpoints, and Teardown

Auto-sleep preserves each Sprite's filesystem disk on its own. Create named checkpoints after warming caches (`$workflow:use-sprites`) so you can roll back cleanly via `"$FLY_BIN" sprites restore` (checkpoints count toward storage quota — re-checkpoint after toolchain upgrades and delete obsolete checkpoints):

```bash
FLY_BIN="${FLY_BIN:-$HOME/.fly/bin/fly}"
command -v "$FLY_BIN" >/dev/null || FLY_BIN="fly"
: "${FLY_ORG:?set FLY_ORG}" "${SPRITE_PREFIX:?set SPRITE_PREFIX}" "${POOL_COUNT:?set POOL_COUNT}"
case "$POOL_COUNT" in
  ''|*[!0-9]*|0) echo "POOL_COUNT must be a positive integer" >&2; exit 1 ;;
esac

i=1
while [ "$i" -le "$POOL_COUNT" ]; do
  SPRITE_NAME="${SPRITE_PREFIX}${i}"
  "$FLY_BIN" sprites checkpoint create -o "$FLY_ORG" -s "$SPRITE_NAME" --comment "baseline-provisioned" || {
    echo "FAILED checkpoint on $SPRITE_NAME" >&2
    exit 1
  }
  i=$((i + 1))
done
```

To destroy temporary Sprites non-interactively once finished (confirm via missing-intent gate first): `"$FLY_BIN" sprites destroy -y -o "$FLY_ORG" -s "$SPRITE_NAME"`.

## Verification Criteria

Before reporting completion, verify across every provisioned Sprite (`i=1..POOL_COUNT`):
- Hardware capacity (`nproc` and `awk '/MemTotal/ {printf "%.1f GiB\n", $2/1024/1024}' /proc/meminfo`) matches expected org entitlement
- When `INSTALL_PG17=1`: `postgres --version` and `pg_dump --version` report PostgreSQL `17.x`, `pg_isready` returns non-zero (no system DB daemon running), and no system `pgbouncer` is listening
- Login shell `bash -lc 'umask'` reports `0022`, `~/.config/git/ignore` does not exclude `.env`, and `mise`-pinned runtimes resolve ahead of `/.sprite/bin` (`bash -lc 'command -v go node'`)
- `gh auth status` succeeds and `$HOME/.cache/sprites-ci/repo.git` exists
- `"$FLY_BIN" sprites list -o "$FLY_ORG"` shows the full pool and every checkpoint succeeded
