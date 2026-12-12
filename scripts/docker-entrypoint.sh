#!/bin/sh
# Exit code 78 means a fatal gateway close: stay up and unhealthy so the restart policy does not reconnect.
# The bridge process itself always exits, which also drops any connection that was still being opened.
# The Dockerfile health check looks for the same path; only the test passes another one.
marker=${1:-/tmp/bridge-fatal}
rm -f "$marker"

node dist/main.js &
bridge=$!
trap 'kill -TERM "$bridge"' TERM INT
# wait returns early when a signal arrives, so repeat until the bridge is gone.
while :; do
  wait "$bridge"
  code=$?
  kill -0 "$bridge" 2>/dev/null || break
done
[ "$code" -eq 78 ] || exit "$code"

# Keep holding even if the marker cannot be written: exiting would let Docker reconnect.
touch "$marker" || echo 'could not write the fatal marker; the container will not show as unhealthy'
echo 'fatal gateway close; waiting for a manual restart'
trap 'exit 0' TERM INT
sleep 2147483647 &
wait
