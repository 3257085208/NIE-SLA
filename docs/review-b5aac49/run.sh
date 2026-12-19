#!/usr/bin/env bash
set -eo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
node --no-warnings --experimental-loader ./worker/tests/cloudflare-sockets-loader.mjs --input-type=module < "$dir/repro.mjs"
(cd worker/tests; { sed -n '1,34p;156,$p' alerts-delivery-backoff.test.mjs; cat "$dir/alert.mjs"; } | node --no-warnings --experimental-loader ./cloudflare-sockets-loader.mjs --input-type=module)
for stamp in 15:59 16:01; do
  echo "UTC $stamp"
  node --no-warnings --experimental-loader ./worker/tests/cloudflare-sockets-loader.mjs --input-type=module -e "import {mock} from 'node:test';mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T${stamp}:00Z')});await import('./worker/tests/check-buckets-limits.test.mjs')"
done
