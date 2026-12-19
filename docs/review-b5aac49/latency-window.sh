#!/usr/bin/env bash
set -u
failed=0
for t in 17:58:30 17:59:30 18:00:01 18:00:30; do
  echo "UTC $t"
  node --no-warnings --input-type=module -e "import {mock} from 'node:test'; mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T${t}Z')}); await import('./worker/tests/latency-agents.test.mjs')" || failed=1
done
exit "$failed"
