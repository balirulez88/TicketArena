#!/usr/bin/env bash
# Runs one load-test scenario end to end against a fresh load-test stack (ticket 39,
# docs/operations/load-tests.md), then removes the stack and its volumes:
#
#   infra/load/run.sh queue-storm
#   infra/load/run.sh hot-seat always     # NATS sync_interval: always (infra/nats/nats.conf)
#   infra/load/run.sh hot-seat default    # NATS sync_interval at the nats-server default (2 min)
#
# Writes <name>.fixture.json, <name>.k6.json (k6's metrics), <name>.report.json (what the stores
# say), <name>.stats.txt (docker stats mid-run), <name>.nats.txt (the NATS sync settings in force)
# and <name>.log-summary.txt (web and worker warnings and errors by cause) to
# docs/operations/load-test-results/.
# Overridable: VUS, RAMP, HOLD (storm), DURATION, CHURN_SECONDS (hot seat), ADMIT_RATE_PER_SECOND.
set -euo pipefail

# Git Bash on Windows would rewrite the container paths (/scripts/...) into Windows paths.
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/../.."

scenario="${1:?usage: infra/load/run.sh queue-storm | hot-seat [always|default]}"
sync="${2:-always}"
results="docs/operations/load-test-results"
compose=(docker compose -f infra/load/compose.yaml)

case "$sync" in
  always) export NATS_CONF=../nats/nats.conf ;;
  default) export NATS_CONF=./nats-sync-default.conf ;;
  *) echo "unknown sync_interval setting: $sync (always | default)" >&2; exit 2 ;;
esac

case "$scenario" in
  queue-storm)
    name="queue-storm-${VUS:-5000}vu"
    export ADMIT_RATE_PER_SECOND="${ADMIT_RATE_PER_SECOND:-10}"
    # maxActive out of the way, so admitRate is the only limit on admissions during the run.
    export MAX_ACTIVE="${MAX_ACTIVE:-10000}"
    seconds=180
    ;;
  hot-seat)
    name="hot-seat-${VUS:-500}vu-sync-$sync"
    seconds=60
    ;;
  *) echo "unknown scenario: $scenario (queue-storm | hot-seat)" >&2; exit 2 ;;
esac

json_field() { node -e "process.stdout.write(String(JSON.parse(require('fs').readFileSync(0, 'utf8'))$1))"; }

mkdir -p "$results"
"${compose[@]}" down --volumes --remove-orphans
"${compose[@]}" up --detach --wait --build
trap '"${compose[@]}" down --volumes --remove-orphans' EXIT

# What the running server actually applies: `sync_always: true` is `sync_interval: always`.
"${compose[@]}" exec -T nats wget -qO- http://127.0.0.1:8222/varz \
  | grep -o '"sync_[a-z_]*": *[^,]*' | tee "$results/$name.nats.txt"

fixture="$("${compose[@]}" run --rm -T loadtest fixture --run "$name-$(date -u +%s)")"
printf '%s\n' "$fixture" >"$results/$name.fixture.json"
started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

( sleep $((seconds / 2)); docker stats --no-stream >"$results/$name.stats.txt" ) &

k6_env=(-e "STARTED_AT=$started" -e "RESULT_NAME=$name")
for variable in VUS RAMP HOLD DURATION CHURN_SECONDS; do
  if [ -n "${!variable:-}" ]; then
    k6_env+=(-e "$variable=${!variable}")
  fi
done

status=0
if [ "$scenario" = "queue-storm" ]; then
  event="$(json_field .stormEventId <<<"$fixture")"
  "${compose[@]}" run --rm -T -e "EVENT_ID=$event" "${k6_env[@]}" \
    k6 run --quiet /scripts/queue-storm.js >/dev/null || status=$?
  "${compose[@]}" run --rm -T loadtest storm-report --event "$event" \
    --admit-rate "$ADMIT_RATE_PER_SECOND" >"$results/$name.report.json"
else
  event="$(json_field .hotSeatEventId <<<"$fixture")"
  seats="$(json_field ".hotSeatSeatIds.join(',')" <<<"$fixture")"
  "${compose[@]}" run --rm -T -e "EVENT_ID=$event" -e "SEAT_IDS=$seats" \
    -e "NATS_SYNC_INTERVAL=$sync" "${k6_env[@]}" \
    k6 run --quiet /scripts/hot-seat.js >/dev/null || status=$?
  # Let the saga settle (payment, confirmation) and the relay drain before reading the stores.
  sleep 15
  "${compose[@]}" run --rm -T loadtest hot-seat-report --event "$event" \
    --since "$started" >"$results/$name.report.json"
fi
wait
# Warnings and errors of the web app and the worker, counted by cause (not the whole log).
"${compose[@]}" logs --no-log-prefix web worker 2>/dev/null   | node infra/load/log-summary.mjs >"$results/$name.log-summary.txt"

echo "k6 exit status: $status (99 = a threshold failed)"
echo "results: $results/$name.*"
