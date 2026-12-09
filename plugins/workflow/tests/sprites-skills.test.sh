#!/bin/bash
# Exercises the fenced bash recipes extracted from provision-sprites/SKILL.md and
# use-sprites/SKILL.md under both bash and zsh with stubbed fly/gh binaries.
set -euo pipefail

PLUGIN_DIR=$(cd "$(dirname "$0")/.." && pwd)
PROV_MD="$PLUGIN_DIR/skills/provision-sprites/SKILL.md"
USE_MD="$PLUGIN_DIR/skills/use-sprites/SKILL.md"
SANDBOX=$(mktemp -d)
trap 'rm -rf "$SANDBOX"' EXIT

extract_blocks() {
  local md=$1 prefix=$2
  awk -v out="$SANDBOX/$prefix" '
    /^```bash$/ {inblock=1; n++; f=out "." n ".sh"; next}
    /^```/      {inblock=0; next}
    inblock     {print > f}
  ' "$md"
}

extract_blocks "$PROV_MD" "prov"
extract_blocks "$USE_MD" "use"

mkdir -p "$SANDBOX/bin" "$SANDBOX/repo/tools/ci"
touch "$SANDBOX/repo/tools/ci/sprite-run.sh"
git -C "$SANDBOX/repo" init -q
git -C "$SANDBOX/repo" config user.email "test@example.com"
git -C "$SANDBOX/repo" config user.name "Test"
printf 'base\n' > "$SANDBOX/repo/a.txt"
git -C "$SANDBOX/repo" add a.txt
git -C "$SANDBOX/repo" commit -q -m init
VALID_SHA=$(git -C "$SANDBOX/repo" rev-parse HEAD)
git -C "$SANDBOX/repo" remote add origin "https://user:secret_pat@github.com/acme/widgets.git"

# Build a stub fly that logs invocations and simulates remote bash -s / mirror / git checkouts.
cat > "$SANDBOX/bin/fly" <<'EOF'
#!/bin/bash
printf 'FLY_CALL:' >> "$STUB_LOG"
for a in "$@"; do printf ' [%s]' "$a" >> "$STUB_LOG"; done
printf '\n' >> "$STUB_LOG"

if [ "${FLY_FAIL_ON_CALL:-0}" = "1" ]; then
  exit 22
fi

if [ "$1 $2" = "sprites exec" ]; then
  # Find "--" and execute remote command locally inside fake sprite HOME when requested.
  args=("$@")
  i=0
  while [ $i -lt ${#args[@]} ]; do
    if [ "${args[$i]}" = "--" ]; then
      i=$((i + 1))
      break
    fi
    i=$((i + 1))
  done
  cmd=("${args[@]:$i}")
  if [ "${RUN_REMOTE_LOCALLY:-0}" = "1" ]; then
    HOME="$SPRITE_FAKE_HOME" exec "${cmd[@]}"
  fi
  cat >/dev/null || true
  exit 0
fi
exit 0
EOF

cat > "$SANDBOX/bin/gh" <<'EOF'
#!/bin/bash
if [ "$1 $2" = "auth token" ]; then
  printf 'ghp_STUB_TOKEN\n'
  exit 0
fi
exit 0
EOF
chmod +x "$SANDBOX/bin/fly" "$SANDBOX/bin/gh"

FAILS=0
pass() { echo "  ok [$1] $2"; }
fail() { echo "FAIL [$1]: $2"; FAILS=$((FAILS+1)); }

run_block() {
  local sh_bin=$1 block=$2
  shift 2
  : > "$SANDBOX/log"
  (
    cd "$SANDBOX/repo"
    env -i PATH="$SANDBOX/bin:/usr/bin:/bin" HOME="$SANDBOX/local_home" \
      STUB_LOG="$SANDBOX/log" FLY_BIN="$SANDBOX/bin/fly" "$@" \
      "$sh_bin" "$SANDBOX/$block"
  )
}

mkdir -p "$SANDBOX/local_home"

# T1: runner detection succeeds under both bash and zsh when scripts/ is absent.
for sh_bin in bash zsh; do
  out=$(run_block "$sh_bin" "use.1.sh")
  if printf '%s\n' "$out" | grep -qxF "tools/ci/sprite-run.sh"; then
    pass "T1-$sh_bin" "find runner detection found tools/ci/sprite-run.sh without scripts/ dir"
  else
    fail "T1-$sh_bin" "unexpected output: $out"
  fi
done

# T2: provision Step 2 rejects non-positive/non-numeric counts and fails closed on fly error.
for bad in 0 abc -1 2x; do
  if run_block bash "prov.2.sh" FLY_ORG=acme SPRITE_PREFIX=ci- POOL_COUNT="$bad" >/dev/null 2>&1; then
    fail "T2-bad-$bad" "expected non-zero exit for POOL_COUNT=$bad"
  else
    pass "T2-bad-$bad" "rejected invalid POOL_COUNT=$bad"
  fi
done

if run_block bash "prov.2.sh" FLY_ORG=acme SPRITE_PREFIX=ci- POOL_COUNT=2 FLY_FAIL_ON_CALL=1 >/dev/null 2>&1; then
  fail "T2-failclosed" "Step 2 exited 0 when fly failed"
else
  pass "T2-failclosed" "Step 2 failed closed when fly failed"
fi

run_block zsh "prov.2.sh" FLY_ORG=acme SPRITE_PREFIX=ci- POOL_COUNT=2 MAX_CPUS=8 MAX_RAM_GB=16 >/dev/null
if grep -q '\[--max-cpus\] \[8\] \[--max-ram-gb\] \[16\] \[--label\] \[role:sprites-ci\] \[--skip-console\]' "$SANDBOX/log"; then
  pass "T2-zsh-flags" "Step 2 invokes fly sprites create with exact sizing flags under zsh"
else
  fail "T2-zsh-flags" "missing expected flags in log: $(cat "$SANDBOX/log")"
fi

# T3: consent gate blocks implicit operator token transfer; strips embedded URL creds and honors REPO_URL override.
if run_block bash "prov.3.sh" FLY_ORG=acme SPRITE_PREFIX=ci- POOL_COUNT=1 >/dev/null 2>&1; then
  fail "T3-consent" "Step 3 transferred token without GH_SPRITE_TOKEN or FORWARD_OPERATOR_GH_TOKEN=1"
else
  pass "T3-consent" "Step 3 refused implicit token transfer"
fi

run_block bash "prov.3.sh" FLY_ORG=acme SPRITE_PREFIX=ci- POOL_COUNT=1 GH_SPRITE_TOKEN=pat_ok >/dev/null
if grep -q 'secret_pat' "$SANDBOX/log"; then
  fail "T3-strip" "embedded user:token leaked into REPO_URL"
elif grep -q 'REPO_URL=https://github.com/acme/widgets.git' "$SANDBOX/log"; then
  pass "T3-strip" "stripped embedded user:token from REPO_URL"
else
  fail "T3-strip" "unexpected REPO_URL in log: $(cat "$SANDBOX/log")"
fi

run_block zsh "prov.3.sh" FLY_ORG=acme SPRITE_PREFIX=ci- POOL_COUNT=1 GH_SPRITE_TOKEN=pat_ok REPO_URL=https://github.com/acme/override.git >/dev/null
if grep -q 'REPO_URL=https://github.com/acme/override.git' "$SANDBOX/log"; then
  pass "T3-override" "honored explicit REPO_URL override under zsh"
else
  fail "T3-override" "explicit REPO_URL was overwritten: $(cat "$SANDBOX/log")"
fi

# T4: use-sprites Step 2B rejects non-40-hex TARGET_SHA and enforces clean-tree check even when REMOTE_CMD consumes stdin.
if run_block bash "use.2.sh" FLY_ORG=acme SPRITE_NAME=ci-1 TARGET_SHA=main REMOTE_CMD="true" >/dev/null 2>&1; then
  fail "T4-sha" "accepted non-SHA TARGET_SHA=main"
else
  pass "T4-sha" "rejected non-40-hex TARGET_SHA"
fi

SPRITE_HOME="$SANDBOX/sprite_home"
mkdir -p "$SPRITE_HOME/.cache/sprites-ci"
git clone --mirror "$SANDBOX/repo" "$SPRITE_HOME/.cache/sprites-ci/repo.git" >/dev/null 2>&1

if run_block bash "use.2.sh" FLY_ORG=acme SPRITE_NAME=ci-1 TARGET_SHA="$VALID_SHA" \
  RUN_REMOTE_LOCALLY=1 SPRITE_FAKE_HOME="$SPRITE_HOME" \
  REMOTE_CMD='cat >/dev/null; echo dirty > gen.txt' >/dev/null 2>&1; then
  fail "T4-clean-stdin" "clean-tree check was bypassed when REMOTE_CMD read stdin"
else
  pass "T4-clean-stdin" "clean-tree check caught mutation even when REMOTE_CMD read stdin"
fi

if ! run_block zsh "use.2.sh" FLY_ORG=acme SPRITE_NAME=ci-1 TARGET_SHA="$VALID_SHA" \
  RUN_REMOTE_LOCALLY=1 SPRITE_FAKE_HOME="$SPRITE_HOME" \
  REMOTE_CMD='cat >/dev/null; test -f a.txt' >/dev/null 2>&1; then
  fail "T4-clean-pass" "clean remote command failed under zsh"
else
  pass "T4-clean-pass" "clean remote command passed under zsh with stdin-reading REMOTE_CMD"
fi

if [ "$FAILS" -gt 0 ]; then
  echo "sprites-skills: $FAILS failure(s)"
  exit 1
fi
echo "sprites-skills: OK"
