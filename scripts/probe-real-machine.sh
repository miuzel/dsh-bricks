#!/usr/bin/env bash
# `scripts/probe-real-machine.sh` — reproduce the g-015 real-machine verification end to end.
#
# What this proves, on a **real** DSH instance (real profile, real agent loop, real session store),
# and not on the mock host:
#
#   brick_init → brick_upsert_brick → brick_define_contract → brick_freeze_contract →
#   brick_provision_workspace → **brick_bind_supervisor** → **brick_dispatch_directive**
#
#   and then: the supervisor session really started a turn (no `has no provider/model`), the
#   directive reached it with a usable id, and the stored log replays under the host's validator.
#
# **Isolation.** Everything happens under `$SCRATCH` (a throwaway directory inside the repo):
# `DSH_HOME` is redirected there, so the operator's `~/.dsh` — profiles, sessions, settings — is
# never read for state and never written. No network: the model is a local OpenAI-compatible stub
# (`scripts/probe-stub-llm.mjs`), so the turn is real but costs nothing and cannot flake on a remote
# provider. The DSH *code* is the installed one, so the loop, store, projection and this plugin are
# all the real implementations.
#
# Usage: bash scripts/probe-real-machine.sh
# Exit: 0 when the supervisor ran a turn and every check passed.
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"

SCRATCH="${G015_SCRATCH:-$REPO/tmp/g015-real-machine}"
HOST_PORT="${G015_HOST_PORT:-3199}"
# Pick a free port instead of a fixed one. This probe is run repeatedly, and each run starts a
# stub listener; with a hard-coded port a run that fails early can leave the previous listener
# alive long enough for the next run to hit EADDRINUSE, which then reports as "the stub did not
# start" — a harness failure masquerading as a product failure. An explicit `G015_STUB_PORT` still
# wins when a caller needs to pin it.
if [ -n "${G015_STUB_PORT:-}" ]; then
  STUB_PORT="$G015_STUB_PORT"
else
  STUB_PORT=$(python3 - <<'PY'
import socket
sock = socket.socket()
sock.bind(('127.0.0.1', 0))
print(sock.getsockname()[1])
sock.close()
PY
)
fi
DSH_NM="${DSH_NODE_MODULES:-/home/miuzel/.local/share/fnm/node-versions/v26.13.1/installation/lib/node_modules/@deepseek-ai/dsh/node_modules}"

rm -rf "$SCRATCH"
mkdir -p "$SCRATCH/home/profiles/probe" "$SCRATCH/project"
export DSH_HOME="$SCRATCH/home"
unset DSH_SESSION_ID DSH_PROFILE_DIR DSH_PROFILE
export G015_STUB_KEY=stub-key

fail=0
note() { printf '%s %s\n' "$1" "$2"; }
ok() { note 'PASS' "$1"; }
bad() { note 'FAIL' "$1"; fail=$((fail + 1)); }

# --- 1. an isolated profile: dsh-base + dsh-web-app + this plugin -----------------------------
cat > "$SCRATCH/home/profiles/probe/package.json" <<EOF
{
  "name": "dsh-profile-g015-probe",
  "private": true,
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "dsh-bricks"] } },
  "dependencies": { "dsh-bricks": "link:$REPO/dist" }
}
EOF
echo '[]' > "$SCRATCH/home/profiles/probe/cordis.yml"
echo '[]' > "$SCRATCH/home/profiles/probe/cordis.patch.yml"
mkdir -p "$SCRATCH/home/profiles/probe/node_modules"
for entry in "$DSH_NM"/*; do
  ln -sfn "$entry" "$SCRATCH/home/profiles/probe/node_modules/$(basename "$entry")"
done
ln -sfn "$REPO/dist" "$SCRATCH/home/profiles/probe/node_modules/dsh-bricks"

# The model route: the composed default points at the local stub. `dsh-bricks` refuses to create a
# supervisor session without a usable default, so this also exercises the fail-loud path's premise.
cat > "$SCRATCH/overlay.yml" <<EOF
- id: agent-default-model
  config:
    provider: stub
    model: stub-model
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      stub:
        apiKeyEnv: G015_STUB_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:$STUB_PORT/v1
        models:
          - id: stub-model
            name: stub-model
            contextWindow: 100000
            maxTokens: 8000
            input:
              - text
- insert:
    - id: workspace
      name: '@deepseek-ai/dsh-workspace'
EOF
ok "isolated profile at $DSH_HOME/profiles/probe"

# --- 2. the stub model -------------------------------------------------------------------------
node scripts/probe-stub-llm.mjs "$STUB_PORT" "$SCRATCH/stub.log" "$SCRATCH/script.json" &
STUB_PID=$!
# Kill the whole child process group: a bare `kill $STUB_PID` can leave the listener alive long
# enough for an immediate re-run on the same port to hit EADDRINUSE (observed while running this
# probe back to back), which then looks like "the stub did not start".
cleanup() {
  kill "$STUB_PID" 2>/dev/null
  # Wait for the port to actually stop listening, bounded, so a re-run does not race the teardown.
  for _ in $(seq 1 30); do
    kill -0 "$STUB_PID" 2>/dev/null || return 0
    sleep 0.1
  done
  kill -9 "$STUB_PID" 2>/dev/null
}
trap cleanup EXIT
for _ in $(seq 1 50); do curl -s --max-time 1 -o /dev/null "http://127.0.0.1:$STUB_PORT/v1/models" && break; sleep 0.1; done
curl -s --max-time 2 -o /dev/null "http://127.0.0.1:$STUB_PORT/v1/models" \
  && ok "stub model answering on :$STUB_PORT" || { bad "stub model did not start"; exit 1; }

# --- 3. drive the real flow, stage by stage ----------------------------------------------------
# The blueprint revision advances on every write, so each stage reads the *current* revision and
# writes it into the next script instead of guessing.
write_script() { python3 -c "$1" > "$SCRATCH/script.json"; }

run_stage() {
  local label="$1" out="$SCRATCH/run-$2.json"
  local log="$SCRATCH/stderr-$2.log"
  # `--json` and the task belong to the *app* (headless), so they follow the launcher flags; the
  # launcher passes everything after its own options through verbatim.
  ( cd "$SCRATCH/project" && timeout 240 dsh --profile probe --patch "$SCRATCH/overlay.yml" \
      --json -- "g015 probe stage $2" >"$out" 2>"$log" )
  local rc=$?
  [ "$rc" -eq 0 ] || bad "$label: dsh exited $rc (see $log)"
  python3 - "$out" <<'PY'
import json, sys
for line in open(sys.argv[1]):
    line = line.strip()
    if not line:
        continue
    try:
        event = json.loads(line)
    except Exception:
        continue
    if event.get('type') == 'tool_result':
        result = event.get('result')
        if isinstance(result, dict):
            result = json.dumps(result)
        result = str(result)
        if 'skill_content' in result:
            continue
        print('   ->', result[:200].replace('\n', ' '))
PY
}

write_script '
import json
bp = {"schema_version": 1, "revision": 0,
      "structure": {"id": "g015probe", "title": "g015 real-machine probe", "version": "0.1.0"},
      "layers": [{"id": "L1", "level": 1, "title": "Foundation"}],
      "bricks": [], "siblings": [], "contracts": [], "edges": []}
steps = [
  {"tool": "skill", "arguments": {"name": "dsh-bricks-master"}},
  {"tool": "brick_init", "arguments": {"blueprint": bp}},
  {"tool": "brick_claim_master", "arguments": {}},
  # `brick_init` publishes revision 1, so the first write uses 1.
  {"tool": "brick_upsert_brick", "arguments": {"base_revision": 1,
     "brick": {"id": "foundation", "title": "Foundation", "layer": "L1", "kind": "local",
               "version": "0.1.0", "status": "active"}}},
]
print(json.dumps(steps, indent=1))
'
run_stage "stage 1: init + claim + upsert brick" 1

revision() { python3 -c "
import re, sys
text = open('$SCRATCH/project/.dsh-brick-project/blueprint.yaml').read()
match = re.search(r'^revision:\s*(\d+)', text, re.M)
print(match.group(1) if match else 'MISSING')
"; }
REV=$(revision)
[ "$REV" != MISSING ] && ok "blueprint.yaml exists at revision $REV" || { bad "no blueprint.yaml"; exit 1; }

cat > "$SCRATCH/project/.dsh-brick-project/contracts/foundation__api.yaml" <<'EOF'
openapi: 3.0.0
info:
  title: foundation api
  version: 1.0.0
paths: {}
EOF
write_script "
import json
rev = int('$REV')
steps = [
  {'tool': 'skill', 'arguments': {'name': 'dsh-bricks-master'}},
  {'tool': 'brick_define_contract', 'arguments': {'base_revision': rev, 'contract': {
      'id': 'foundation-api', 'provider': 'foundation', 'version': '1.0.0', 'kind': 'http',
      'spec_path': 'contracts/foundation__api.yaml', 'verify_cmd': 'node -e \"process.exit(0)\"',
      'status': 'draft'}}},
  {'tool': 'brick_freeze_contract', 'arguments': {'contract_id': 'foundation-api', 'base_revision': rev + 1}},
  {'tool': 'brick_provision_workspace', 'arguments': {'brick_id': 'foundation'}},
]
print(json.dumps(steps, indent=1))
"
run_stage "stage 2: contract + freeze + provision" 2

write_script "
import json
steps = [
  {'tool': 'skill', 'arguments': {'name': 'dsh-bricks-master'}},
  {'tool': 'brick_bind_supervisor', 'arguments': {'brick_id': 'foundation'}},
]
print(json.dumps(steps, indent=1))
"
run_stage "stage 3: bind supervisor" 3
SUPERVISOR=$(python3 -c "
import json
for line in open('$SCRATCH/run-3.json'):
    try: event = json.loads(line)
    except Exception: continue
    if event.get('type') != 'tool_result': continue
    result = event.get('result')
    if isinstance(result, str):
        try: result = json.loads(result)
        except Exception: continue
    if isinstance(result, dict) and 'sessionId' in result:
        print(result['sessionId']); break
")
if [ -n "${SUPERVISOR:-}" ]; then ok "brick_bind_supervisor created session $SUPERVISOR"; else bad "bind did not return a sessionId"; fi

write_script "
import json
steps = [
  {'tool': 'skill', 'arguments': {'name': 'dsh-bricks-master'}},
  {'tool': 'brick_dispatch_directive', 'arguments': {'brick_id': 'foundation',
      'title': 'Implement the foundation', 'instructions': 'Read the directive, then summarise it.'}},
]
print(json.dumps(steps, indent=1))
"
run_stage "stage 4: dispatch directive" 4

# The supervisor runs **concurrently with, and independently of, the driving task**: `dispatch`
# returns as soon as the follow-up is delivered (`woken: true`), while the child session keeps
# stepping. Ending the host the instant stage 4 returns aborts that turn mid-flight
# (`resolve aborted`), which says nothing about the plugin. Wait for the child to settle before
# the audit, so the stored log reflects a completed turn rather than a host shutdown.
SETTLE_SECONDS="${G015_SETTLE_SECONDS:-20}"
SUPERVISOR_LOG=$(find "$DSH_HOME/sessions" -name "session.v*.jsonl.zstd" -path "*${SUPERVISOR:-__none__}*" 2>/dev/null | head -1)
if [ -n "${SUPERVISOR_LOG:-}" ]; then
  for _ in $(seq 1 "$SETTLE_SECONDS"); do
    # A turn that reached `turn/end` has settled; one still stepping has not.
    if zstd -dc "$SUPERVISOR_LOG" 2>/dev/null | grep -q '"type": *"turn/end"' \
       || zstd -dc "$SUPERVISOR_LOG" 2>/dev/null | grep -q '"type":"turn/end"'; then
      break
    fi
    sleep 1
  done
fi

echo "--- audit (waited up to ${SETTLE_SECONDS}s for the supervisor turn to settle)"

# --- 4. audit the real supervisor session ------------------------------------------------------
SESSION_FILE=$(find "$DSH_HOME/sessions" -name "session.v*.jsonl.zstd" -path "*${SUPERVISOR:-__none__}*" 2>/dev/null | head -1)
if [ -z "${SESSION_FILE:-}" ]; then
  bad "no stored session log for ${SUPERVISOR:-<no supervisor>}"
else
  ok "supervisor session log: ${SESSION_FILE#"$SCRATCH"/}"
  if node scripts/probe-real-session.mjs "$SESSION_FILE"; then
    ok "the real supervisor session ran a turn, got the directive, and replays"
  else
    bad "the real supervisor session failed its audit"
  fi
fi

echo '---'
if [ "$fail" -eq 0 ]; then
  echo "PASS — real machine: bind → dispatch → the supervisor ran a turn"
  exit 0
fi
echo "FAIL — $fail check(s) failed (artefacts under $SCRATCH)"
exit 1
