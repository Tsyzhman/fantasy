#!/usr/bin/env bash
# @spec spec://modules/franchises/FEAT-005-franchise-analytics#data
set -euo pipefail
# A oneshot service must keep its exit status until the collector is done.
# Run each attempt in a child so it releases the deployment lock before sleep.
if [[ "${1:-}" == "--scheduled" ]]; then
  [[ $# == 1 ]] || exit 64
  for attempt in 1 2 3; do
    if /usr/bin/bash "$0"; then
      exit 0
    else
      status=$?
    fi
    if [[ $status != 75 || $attempt == 3 ]]; then
      exit "$status"
    fi
    echo "Franchise launch busy on attempt $attempt, retrying in 10 minutes" >&2
    sleep 600
  done
fi
mkdir -p /home/deploy/.cache
exec 9>/home/deploy/.cache/fantasy-franchises.lock
flock -w 60 9 || { echo "Franchise launch skipped: host lock busy" >&2; exit 75; }
exec python3 "$(dirname "$(readlink -f "$0")")/franchises-job.py" "$@"
