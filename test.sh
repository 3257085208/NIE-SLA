#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
# Production frontend resolution order:
#   1. explicit NIE_SLA_FRONTEND_ROOT
#   2. in-repo frontend/ (desensitized public snapshot layout)
#   3. sibling ../frontend (private workspace layout)
# The deprecated agent/frontend copy carries DEPRECATED.md and is still rejected.
FRONTEND_ROOT="${NIE_SLA_FRONTEND_ROOT:-}"
if [[ -z "$FRONTEND_ROOT" ]]; then
  if [[ -d "$ROOT/frontend" && ! -f "$ROOT/frontend/DEPRECATED.md" ]]; then
    FRONTEND_ROOT="$ROOT/frontend"
  elif [[ -d "$ROOT/../frontend" ]]; then
    FRONTEND_ROOT="$ROOT/../frontend"
  else
    echo "生产 Frontend 不存在：请设置 NIE_SLA_FRONTEND_ROOT，或保留同级 ../frontend（私有工作区）/ 仓库内 frontend/（公开快照）" >&2
    exit 1
  fi
fi
if [[ ! -d "$FRONTEND_ROOT" ]]; then
  echo "生产 Frontend 不存在：$FRONTEND_ROOT" >&2
  exit 1
fi
FRONTEND_ROOT="$(cd "$FRONTEND_ROOT" && pwd -P)"
export NIE_SLA_FRONTEND_ROOT="$FRONTEND_ROOT"
PASS=0
FAIL=0
CARGO_BIN="${CARGO_BIN:-cargo}"
if command -v npx >/dev/null 2>&1 && npx --version >/dev/null 2>&1; then
  PACKAGE_EXEC="npx --yes"
elif command -v pnpm >/dev/null 2>&1 && pnpm --version >/dev/null 2>&1; then
  PACKAGE_EXEC="pnpm dlx"
else
  echo "npx or pnpm is required" >&2
  exit 1
fi
export PACKAGE_EXEC
TMP_PARENT="${TMPDIR:-/tmp}"
TMP_DIR="$(mktemp -d "$TMP_PARENT/nstatus-test.XXXXXX")"
trap 'rm -rf -- "$TMP_DIR"' EXIT


if [[ -z "${CARGO_TARGET_DIR:-}" ]]; then
  CARGO_TARGET_DIR="$TMP_DIR/cargo-target"
fi
export CARGO_TARGET_DIR

run_check() {
  local name="$1"; shift
  if "$@" >"$TMP_DIR/nstatus-test.out" 2>&1; then
    echo "  PASS $name"
    PASS=$((PASS+1))
  else
    echo "  FAIL $name"
    sed 's/^/    /' "$TMP_DIR/nstatus-test.out"
    FAIL=$((FAIL+1))
  fi
}

run_shell() {
  local name="$1" cmd="$2"
  if bash -lc "$cmd" >"$TMP_DIR/nstatus-test.out" 2>&1; then
    echo "  PASS $name"
    PASS=$((PASS+1))
  else
    echo "  FAIL $name"
    sed 's/^/    /' "$TMP_DIR/nstatus-test.out"
    FAIL=$((FAIL+1))
  fi
}

rm -f "$TMP_DIR/nstatus-test.out"

echo "=== Worker JS Syntax ==="
for f in "$ROOT/worker/src"/*.js; do
  run_check "$(basename "$f")" node --check "$f"
done
run_check "worker utility tests" node "$ROOT/worker/tests/utils.test.mjs"
run_check "worker hardening tests" node "$ROOT/worker/tests/hardening.test.mjs"
run_check "scheduled dispatch mode tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/scheduled-dispatch.test.mjs"
run_check "scheduled alert reliability tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/audit-alerts-schedule.test.mjs"
run_check "probe D1 write batch tests" node "$ROOT/worker/tests/probe-write-batch.test.mjs"
run_check "probe quota idle and batch tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/quota-idle-batch.test.mjs"
run_check "adaptive report and HTTP metrics tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/adaptive-report.test.mjs"
run_check "third-party theme package tests" node "$ROOT/worker/tests/themes.test.mjs"
run_check "admin authentication tests" node "$ROOT/worker/tests/admin-auth.test.mjs"
run_check "credential policy tests" node "$ROOT/worker/tests/credential-policy.test.mjs"
run_check "encryption key rotation tests" node "$ROOT/worker/tests/encryption-maintenance.test.mjs"
run_check "backup allowlist and secret re-encryption tests" node "$ROOT/worker/tests/backup-secret-migration.test.mjs"
run_check "async backup restore job tests" node "$ROOT/worker/tests/backup-restore-job.test.mjs"
run_check "async backup restore route tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/backup-restore-route.test.mjs"
run_check "backup restore hardening regressions" node "$ROOT/worker/tests/backup-restore-hardening.test.mjs"
run_check "custom admin path tests" node "$ROOT/worker/tests/admin-path.test.mjs"
run_check "admin reset tests" node "$ROOT/worker/tests/reset-admin.test.mjs"
run_check "application update tests" node "$ROOT/worker/tests/app-update.test.mjs"
run_check "independent traffic reset day tests" node "$ROOT/worker/tests/traffic-reset.test.mjs"
run_check "traffic counter baseline tests" node "$ROOT/worker/tests/traffic-baseline.test.mjs"
run_check "traffic buffered drain period tests" node "$ROOT/worker/tests/traffic-drain-period.test.mjs"
run_check "traffic uptime reboot tests" node "$ROOT/worker/tests/traffic-reboot-uptime.test.mjs"
run_check "traffic concurrent increment tests" node "$ROOT/worker/tests/traffic-concurrent-increments.test.mjs"
run_check "per-node Agent credential tests" node "$ROOT/worker/tests/agent-credentials.test.mjs"
run_check "install command flag forwarding tests" node "$ROOT/worker/tests/install-command-forward.test.mjs"
run_check "cftz authentication handshake tests" node "$ROOT/worker/tests/cftz-auth.test.mjs"
run_check "Agent task, GeoIP, and backup tests" node "$ROOT/worker/tests/agent-tasks-backup.test.mjs"
run_check "target deletion orphan cleanup tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/target-delete.test.mjs"
run_check "finance summary tests" node "$ROOT/worker/tests/finance-summary.test.mjs"
run_check "usage estimate and storage usage tests" node "$ROOT/worker/tests/usage-estimate.test.mjs"
run_check "usage capacity projection tests" node "$ROOT/worker/tests/usage-capacity.test.mjs"
run_check "usage input source fallback tests" node "$ROOT/worker/tests/usage-inputs.test.mjs"
run_check "API CORS method contract tests" node "$ROOT/worker/tests/api-cors-contract.test.mjs"
run_check "NQ image host tests" node "$ROOT/worker/tests/nq-image-host.test.mjs"
run_check "NQ public image broker route tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/nq-image-broker-route.test.mjs"
run_check "login route hardening tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/login-route.test.mjs"
run_check "fast-status probe cadence tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/probe-faststatus.test.mjs"
run_check "probe latest_status read gating tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/probe-latest-status-read.test.mjs"
run_check "probe run record throttling tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/probe-run-record.test.mjs"
run_check "maintenance slot read-before-write tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/maintenance-slot.test.mjs"
run_check "probe daily summary bucket accounting tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/probe-daily-summary.test.mjs"
run_check "fast-status incident transition tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/incident-fast-status.test.mjs"
run_check "Agent R2 latest-state fallback tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/agent-state-r2-fallback.test.mjs"
run_check "R2 state sync session tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/state-sync-session.test.mjs"
run_check "state sync lease CAS tests" node "$ROOT/worker/tests/state-sync-lease-cas.test.mjs"
run_check "storage history append CAS tests" node "$ROOT/worker/tests/storage-history-append-cas.test.mjs"
run_check "durable telemetry buffer tests" node "$ROOT/worker/tests/telemetry-buffer.test.mjs"
run_check "public metrics reader tests" node "$ROOT/worker/tests/public-metrics-reader.test.mjs"
run_check "public history rollup architecture tests" node "$ROOT/worker/tests/public-history-rollups.test.mjs"
run_check "public history rollup CAS concurrency tests" node "$ROOT/worker/tests/public-history-rollups-cas.test.mjs"
run_check "public history rollup hour boundary tests" node "$ROOT/worker/tests/public-history-rollups-boundary.test.mjs"
run_check "public ping rollup target count tests" node "$ROOT/worker/tests/public-history-pings-target-count.test.mjs"
run_check "public history rollup window bucket count tests" node "$ROOT/worker/tests/public-history-rollups-window-counts.test.mjs"
run_check "public history metric rollup average tests" node "$ROOT/worker/tests/public-history-rollups-metric-averages.test.mjs"
run_check "telemetry last-seen heartbeat tests" node "$ROOT/worker/tests/telemetry-last-seen.test.mjs"
run_check "R2 S3 facade tests" node "$ROOT/worker/tests/r2s3.test.mjs"
run_check "R2 conditional write and checksum tests" node "$ROOT/worker/tests/r2-conditional-write.test.mjs"
run_check "R2 JSON write verification tests" node "$ROOT/worker/tests/r2-write-verify.test.mjs"
run_check "R2 JSON compression tests" node "$ROOT/worker/tests/r2-body.test.mjs"
run_check "retention configuration tests" node "$ROOT/worker/tests/retention.test.mjs"
run_check "public status cache key tests" node "$ROOT/worker/tests/status-cache.test.mjs"
run_check "Agent telemetry Protobuf tests" node "$ROOT/worker/tests/telemetry-protobuf.test.mjs"
run_check "2026-12-15 security audit root regressions" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/audit-20261215-root.test.mjs"
run_check "alert run lease and CAS tests" node "$ROOT/worker/tests/audit-alerts-lease.test.mjs"
run_check "probe dead-letter replay write-lock tests" node "$ROOT/worker/tests/audit-probe-deadletter-lock.test.mjs"
run_check "metrics query and field limits" node "$ROOT/worker/tests/metrics-limits.test.mjs"
run_check "durable probe history buffer tests" node "$ROOT/worker/tests/probe-history-buffer.test.mjs"
run_check "probe history dead-letter maintenance tests" node "$ROOT/worker/tests/probe-history-dead-letter.test.mjs"
run_check "probe history shared-hub tests" node "$ROOT/worker/tests/probe-history-hub.test.mjs"
run_check "probe history archive CAS tests" node "$ROOT/worker/tests/probe-history-archive-cas.test.mjs"
run_check "probe history retry idempotency tests" node "$ROOT/worker/tests/probe-history-retry-idempotent.test.mjs"
run_check "probe history confirmation single-read tests" node "$ROOT/worker/tests/probe-history-confirm-single-read.test.mjs"
run_check "probe bucket shard limits" node "$ROOT/worker/tests/check-buckets-limits.test.mjs"
run_check "incident reconcile tests" node "$ROOT/worker/tests/incident-reconcile.test.mjs"
run_check "public status stream tests" node "$ROOT/worker/tests/status-stream.test.mjs"
run_check "Cloudflare free-tier budget tests" node "$ROOT/worker/tests/free-tier-budget.test.mjs"
run_check "bulk VPS target update tests" node "$ROOT/worker/tests/target-bulk.test.mjs"
run_check "VPS target creation defaults" node "$ROOT/worker/tests/target-create.test.mjs"
run_check "VPS target manual rank shift" node "$ROOT/worker/tests/target-order-shift.test.mjs"
run_check "VPS target custom groups" node "$ROOT/worker/tests/target-group.test.mjs"
run_check "Agent credential rotation on reinstall" node "$ROOT/worker/tests/agent-credential-rotate.test.mjs"
run_shell "automatic updates yield to running fixed tasks" "cd '$ROOT' && grep -q 'fn task_in_progress' agent/src/tasks.rs && grep -q 'task_in_progress()' agent/src/updater.rs && grep -q 'TaskRunning' agent/src/manager.rs && grep -q 'TaskRunGuard' agent/src/tasks.rs"
run_check "NeZha migration preview and import tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/migration-nezha.test.mjs"
run_check "Komari migration preview and import tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/migration-komari.test.mjs"
run_check "NodeGet migration preview and import tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/migration-nodeget.test.mjs"
run_check "email alert tests" node "$ROOT/worker/tests/alerts.test.mjs"
run_check "alert channel tests" node "$ROOT/worker/tests/alerts-channels.test.mjs"
run_check "deployment hardening diagnostics tests" node "$ROOT/worker/tests/deployment-warnings.test.mjs"
run_check "alert delivery backoff tests" node "$ROOT/worker/tests/alerts-delivery-backoff.test.mjs"
run_check "alert offline heartbeat tests" node "$ROOT/worker/tests/alerts-offline-heartbeat.test.mjs"
run_check "alert retry backoff scheduling tests" node "$ROOT/worker/tests/audit-alerts-backoff.test.mjs"
run_check "alert template placeholder tests" node "$ROOT/worker/tests/audit-alerts-template.test.mjs"
run_check "alert heartbeat availability tests" node "$ROOT/worker/tests/audit-alerts-heartbeat.test.mjs"
run_check "alert idle lease write-cost tests" node "$ROOT/worker/tests/audit-alerts-write-cost.test.mjs"
run_check "admin reset tool" node --check "$ROOT/worker/scripts/reset-admin.mjs"
run_check "asset preparation provenance contract" node "$ROOT/worker/tests/prepare-assets-contract.test.mjs"
run_check "external Latency agent tests" node "$ROOT/worker/tests/latency-agents.test.mjs"
run_check "Ping target color tests" node "$ROOT/worker/tests/ping-target-colors.test.mjs"
run_check "Ping configuration tests" node "$ROOT/worker/tests/ping-config.test.mjs"
run_check "Ping target protocol tests" node "$ROOT/worker/tests/ping-target-protocol.test.mjs"
run_check "time-series export tests" node "$ROOT/worker/tests/timeseries-export.test.mjs"
run_check "compact Ping series tests" node "$ROOT/worker/tests/ping-series.test.mjs"
run_check "legacy chart color schema migration" node "$ROOT/worker/tests/schema-color-migration.test.mjs"
run_check "latency pending schema migration" node "$ROOT/worker/tests/schema-latency-pending-migration.test.mjs"
run_check "ping expected_status schema migration" node "$ROOT/worker/tests/schema-ping-expected-status-migration.test.mjs"
run_shell "agent telemetry payload cap is shared across transports" "cd '$ROOT' && grep -q 'MAX_AGENT_PAYLOAD_BYTES = 1_000_000' worker/src/utils.js && grep -q 'MAX_AGENT_PAYLOAD_BYTES' worker/src/metrics.js && grep -q 'MAX_AGENT_PAYLOAD_BYTES' worker/src/telemetry-buffer.js && grep -q 'MAX_AGENT_PAYLOAD_BYTES' worker/src/telemetry-protobuf.js && ! grep -nE 'length > (200_000|220_000)' worker/src/metrics.js worker/src/telemetry-buffer.js"
run_check "debug operation log retention and safety" node "$ROOT/worker/tests/debug-logs.test.mjs"
run_check "usage summary read-only access credential tests" node "$ROOT/worker/tests/usage-summary-access.test.mjs"
run_check "usage summary read-only access route tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/usage-summary-access-route.test.mjs"
run_check "usage actual tests" node "$ROOT/worker/tests/usage-actual.test.mjs"
run_check "auth order tests" node "$ROOT/worker/tests/auth-order.test.mjs"
if [[ -f "$ROOT/scripts/export-public.mjs" ]]; then
  run_check "public export tool" node --check "$ROOT/scripts/export-public.mjs"
  run_check "public export file classification" node "$ROOT/tests/public-export-files.test.mjs"
fi
run_check "site-only usage model syntax" node --check "$ROOT/scripts/usage-model.mjs"
run_check "agent release metadata cache tests" node "$ROOT/worker/tests/quota-release-cache.test.mjs"
run_check "site-only usage model tests" node "$ROOT/tests/usage-model.test.mjs"
run_check "agent state merge tests" node "$ROOT/worker/tests/agent-state.test.mjs"
run_check "NodeQuality report tests" node "$ROOT/worker/tests/nodequality.test.mjs"
run_check "Ping target API tests" node "$ROOT/worker/tests/ping-targets.test.mjs"
run_check "probe history verification tests" node "$ROOT/worker/tests/probe-history-verify.test.mjs"
run_check "probe schedule tests" node --experimental-loader "$ROOT/worker/tests/cloudflare-sockets-loader.mjs" "$ROOT/worker/tests/probe-schedule.test.mjs"
run_check "R2 history marker tests" node "$ROOT/worker/tests/r2-history-marker.test.mjs"
run_check "theme config tests" node "$ROOT/worker/tests/theme-config.test.mjs"
run_check "all worker regression tests are registered" node "$ROOT/tests/ci-test-coverage.test.mjs"
run_check "frontend CSS injection safety tests" node "$ROOT/tests/frontend-css-safety.test.mjs"
run_shell "worker module bundle" "cd '$ROOT' && node --experimental-loader '$ROOT/worker/tests/cloudflare-sockets-loader.mjs' --input-type=module -e \"import('file://$ROOT/worker/src/index.js').then((m) => { const worker = m.default; if (!worker || typeof worker.fetch !== 'function' || typeof worker.scheduled !== 'function') { console.error('worker entry missing fetch/scheduled'); process.exit(1); } }).catch((error) => { console.error(error); process.exit(1); })\""
run_shell "js undefined references" "cd '$ROOT' && set -f && FILES=\$(git ls-files -- worker/src worker/tests tests 2>/dev/null) && if [ -z \"\$FILES\" ]; then FILES=\"worker/src worker/tests tests\"; fi && $PACKAGE_EXEC eslint@10.6.0 -c tests/eslint.config.mjs --no-error-on-unmatched-pattern \$FILES"

echo ""
echo "=== Production Frontend ==="
run_shell "production frontend verify" "cd '$FRONTEND_ROOT' && npm run verify"
run_check "installer manifest tests" node "$ROOT/tests/installer-manifest.test.mjs"
run_check "reviewed task source contract" node "$ROOT/tests/task-vendor-contract.test.mjs"
run_check "production frontend release asset sync" node "$ROOT/tests/production-release-sync.test.mjs"
run_check "NIE-SLA branding migration guard" node "$ROOT/tests/branding-migration.test.mjs"

# Release gate: replay the online-update chain against a real deployment shape
# (no .github CI files, older preserved wrangler.jsonc, reusable-workflow
# wrapper). The public repository is the sibling ../public in the private
# workspace, and the repository itself when running from the public snapshot.
FRONTEND_PARENT="$(cd "$FRONTEND_ROOT/.." 2>/dev/null && pwd -P)"
PUBLIC_ROOT=""
if [[ -f "$FRONTEND_PARENT/tests/deployment-update-sim.test.mjs" ]]; then
  PUBLIC_ROOT="$FRONTEND_PARENT"
elif [[ -f "$FRONTEND_PARENT/public/tests/deployment-update-sim.test.mjs" ]]; then
  PUBLIC_ROOT="$FRONTEND_PARENT/public"
fi
if [[ -n "$PUBLIC_ROOT" && -f "$PUBLIC_ROOT/.github/workflows/nie-sla-update.yml" ]]; then
  run_shell "deployment update simulation" "cd '$PUBLIC_ROOT' && node tests/deployment-update-sim.test.mjs"
fi

echo ""
echo "=== Rust Agent ==="
run_shell "cargo fmt" "cd '$ROOT/agent' && $CARGO_BIN fmt -- --check"
run_shell "cargo check" "cd '$ROOT/agent' && $CARGO_BIN check --locked"
run_shell "cargo test" "cd '$ROOT/agent' && $CARGO_BIN test --locked"
if "$CARGO_BIN" zigbuild --help >/dev/null 2>&1; then
  run_shell "linux amd64 build" "cd '$ROOT/agent' && $CARGO_BIN zigbuild --locked --release --target x86_64-unknown-linux-musl"
else
  run_shell "linux amd64 build" "cd '$ROOT/agent' && $CARGO_BIN build --locked --release --target x86_64-unknown-linux-musl"
fi

echo ""
echo "=== Shell Script Syntax ==="
for f in "$ROOT/agent/install.sh" "$ROOT/agent/setup.sh" "$ROOT/agent/cftz" "$ROOT/agent/update.sh" "$ROOT/agent/quick-install.sh" "$ROOT/agent/build-release.sh"; do
  run_check "agent/$(basename "$f")" bash -n "$f"
done
run_check "cftz" bash -n "$ROOT/cftz"
run_check "frontend/cftz" bash -n "$ROOT/frontend/cftz"
run_check "worker/deploy.sh" bash -n "$ROOT/worker/deploy.sh"

echo ""
echo "=== Repository Hygiene ==="
run_shell "no real target seed data" "cd '$ROOT' && ! grep -E \"INSERT INTO targets|[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+|niekaixiang|as6\\.org\" worker/targets-web-d1.sql"
run_shell "safe generated install command" "cd '$ROOT' && ! grep -E \"ExecutionPolicy Bypass|sudo env\" worker/src/admin/install-command.js && ! grep -E \"ExecutionPolicy Bypass|sudo env\" worker/src/admin.js"
run_shell "generated install command carries ping env" "cd '$ROOT' && grep -q \"NIE_SLA_PING_SEC\" worker/src/admin/install-command.js"
run_shell "generated install command pins installer and version" "cd '$ROOT' && grep -q 'install.sh?v=' worker/src/admin/install-command.js && grep -q 'NIE_SLA_EXPECTED_VERSION' worker/src/admin/install-command.js"
run_shell "bootstrap scripts and cftz are checksum pinned" "cd '$ROOT' && grep -q 'NIE_SLA_INSTALLER_SHA256' worker/src/admin/install-command.js && grep -q 'NIE_SLA_SETUP_SHA256' agent/install.sh && grep -q 'NIE_SLA_SETUP_SHA256' agent/quick-install.sh && grep -q 'NIE_SLA_CFTZ_SHA256' agent/setup.sh"
run_shell "linux reinstall replaces legacy agent" "cd '$ROOT' && grep -q 'stop_existing_agent' agent/setup.sh && grep -q 'verify_agent_version' agent/setup.sh && grep -q 'setup.sh?v=' agent/install.sh"
run_shell "installer can replace third-party probe services safely" "cd '$ROOT' && grep -q -- '--replace-agent' agent/setup.sh && grep -q 'NIE_SLA_REPLACE_AGENT' agent/setup.sh && grep -q '未发现' agent/setup.sh && grep -q 'nezha-agent' agent/setup.sh && grep -q 'komari-agent' agent/setup.sh && grep -q 'nodeget-agent' agent/setup.sh && ! sed -n '/^replace_third_party_agents()/,/^}/p' agent/setup.sh | grep -qE '(^|[[:space:]])rm([[:space:]]|$)'"
run_shell "linux install requires a successful first upload" "cd '$ROOT' && grep -q 'verify_systemd_agent_health' agent/setup.sh && grep -q '\"submitted_at\"' agent/setup.sh && grep -q 'redact_agent_output' agent/setup.sh && ! grep -q 'ok \"systemd service started\"' agent/setup.sh"
run_shell "linux agent keeps secrets root-owned" "cd '$ROOT' && grep -q 'chown \"root:\${agent_group}\" \"\$ENV_FILE\"' agent/setup.sh && grep -q 'EnvironmentFile=\${ENV_FILE}' agent/setup.sh && ! grep -q 'chown -R \"\$AGENT_USER\" \"\$WORK_DIR\"' agent/setup.sh"
run_shell "manual update binaries stay root-owned" "cd '$ROOT' && grep -q 'secure_binary_permissions' agent/update.sh && grep -q 'chown root:root \"\$BINARY_PATH\"' agent/update.sh && grep -q 'chmod 0755 \"\$BINARY_PATH\"' agent/update.sh && ! grep -Eq 'chown (nstatus|\"?\$AGENT_USER)' agent/update.sh"
run_shell "Linux Agent removes obsolete ICMP capabilities" "cd '$ROOT' && ! grep -R -q 'cap_net_raw\|CapabilityBoundingSet=CAP_NET_RAW\|AmbientCapabilities=CAP_NET_RAW' agent/setup.sh agent/update.sh agent/cftz && grep -q '\"-r\", AGENT_BINARY' agent/src/manager.rs"
run_shell "manual updates verify policy and checksums" "cd '$ROOT' && grep -q 'manifest_sha256' agent/cftz && grep -q 'Agent binary checksum mismatch' agent/cftz && ! grep -q 'download_binary_unverified' agent/cftz"
run_shell "automatic updates reject downgrades" "cd '$ROOT' && bash -c 'set --; source agent/cftz >/dev/null; version_is_newer v1.0.20 v1.0.19; ! version_is_newer v1.0.18 v1.0.19; ! version_is_newer v1.0.19 v1.0.19'"
run_shell "root recovery update jobs are manager-liveness guarded" "cd '$ROOT' && grep -Fq 'systemctl is-active --quiet \${TASK_SERVICE_NAME}' agent/setup.sh && grep -Fq 'rc-service \${TASK_SERVICE_NAME} status' agent/setup.sh && grep -Fq 'systemctl is-active --quiet \${TASK_SERVICE_NAME}' agent/cftz && grep -Fq 'rc-service \${TASK_SERVICE_NAME} status' agent/cftz && grep -q 'systemd_recovery_update_service' agent/src/manager.rs && ! grep -q 'retire_legacy_update_job' agent/src/manager.rs"
run_shell "cftz keeps Agent and Admin authentication separate" "cd '$ROOT' && ! grep -R \"Authorization: Bearer \\\${tok}\" cftz agent/cftz frontend/cftz && grep -q 'curl_agent_api' agent/cftz && grep -q 'curl_admin_api' agent/cftz"
run_shell "admin reset never accepts password args" "cd '$ROOT' && ! grep -E \"argumentValue\\(['\\\"]--password|--password[= ]\" worker/scripts/reset-admin.mjs"
run_shell "no stale pages install host" "cd '$ROOT' && ! git grep -n \"nstatus-5fi.pages.dev\" -- agent frontend cftz docs README.md"
run_shell "missed write backfill enabled" "cd '$ROOT' && grep -q 'MISSED_WRITE_BACKFILL_MAX_BUCKETS = \"6\"' worker/wrangler.toml && ! grep -q 'MISSED_WRITE_BACKFILL_MAX_BUCKETS = \"0\"' worker/wrangler.toml"
run_shell "probe cron uses bounded target concurrency" "cd '$ROOT' && grep -q 'env.CONCURRENCY || 20' worker/src/index.js && grep -q \"scheduled:probe:last\" worker/src/index.js"
run_shell "probe cron has one-minute retry windows" "cd '$ROOT' && grep -q 'crons = \[\"\* \* \* \* \*\"\]' worker/wrangler.toml && grep -q 'no_targets_due' worker/src/index.js"
run_shell "deployment covers 100 targets in five minute slots" "cd '$ROOT' && grep -q 'env.CONCURRENCY || 20' worker/src/index.js && grep -q 'MAX_TARGETS_PER_RUN = \"20\"' worker/wrangler.toml"
run_shell "fixed Beta tasks only" "cd '$ROOT' && grep -q 'https://run.NodeQuality.com' agent/src/tasks.rs && grep -q 'https://IP.Check.Place' agent/src/tasks.rs && grep -q 'nodequality_stdin' agent/src/tasks.rs && ! grep -q 'NODEQUALITY_TIMEOUT_SEC' agent/src/tasks.rs && grep -q 'nodequality: { timeout_sec: 3600' worker/src/admin/agent-tasks.js && grep -q 'f\\\\ny\\\\ny\\\\ny' agent/src/tasks.rs && grep -q 'IP_UNLOCK_ARGS.*\[\"-4\", \"-n\", \"-p\"\]' agent/src/tasks.rs && ! grep -R -E 'NSTATUS_UNLOCK_CHECK|install_unlock_deps' cftz agent/cftz frontend/cftz && ! grep -R -E 'body\?\.(command|script|args|stdin)|body\[(.command.|.script.|.args.|.stdin.)\]' worker/src/admin/agent-tasks.js"
run_shell "fixed tasks run only under the privileged Manager" "cd '$ROOT' && grep -q 'ensure_privileged_fixed_task_context' agent/src/tasks.rs && grep -q 'libc::geteuid()' agent/src/tasks.rs && grep -q 'Command::new(\"timeout\")' agent/src/tasks.rs && grep -q 'User=root' agent/src/manager.rs && ! grep -q 'Command::new(\"unshare\")' agent/src/tasks.rs && ! grep -q 'PR_SET_NO_NEW_PRIVS\|setresgid\|setresuid' agent/src/tasks.rs && grep -q 'create_system_user \"\$AGENT_USER\"' agent/setup.sh agent/cftz && ! grep -Eq 'create_system_user \"\$(LEGACY_)?TASK_USER\"|for user in \"\$AGENT_USER\" \"\$(LEGACY_)?TASK_USER\"' agent/setup.sh agent/cftz && ! grep -q 'spawn_ip_unlock_fallback' agent/src/main.rs"
run_shell "privileged task entrypoints are mirrored and checksum pinned" "cd '$ROOT' && grep -q 'NODEQUALITY_SCRIPT_SHA256' agent/src/tasks.rs && grep -q 'IP_UNLOCK_SCRIPT_SHA256' agent/src/tasks.rs && grep -q 'fixed task source changed' agent/src/tasks.rs && grep -q '/vendor/tasks/' agent/src/tasks.rs"
run_shell "current Agent update repairs missing task service" "cd '$ROOT' && grep -A4 '__ALREADY_CURRENT__' agent/cftz | grep -q 'reconcile_service_layout' && grep -q 'systemctl is-active --quiet \"\$TASK_SERVICE_NAME\"' agent/cftz"
run_shell "permanent Manager owns fixed actions and updates" "cd '$ROOT' && grep -q 'spawn_manager_update_worker' agent/src/manager.rs && grep -q 'poll_once_manager' agent/src/manager.rs && grep -q 'bootstrap_if_root' agent/src/main.rs && grep -q 'systemd_recovery_update_service' agent/src/manager.rs && grep -q 'manager::is_active' agent/src/updater.rs"
run_shell "Manager state and update rollback stay root controlled" "cd '$ROOT' && grep -q '/var/lib/nie-sla-agent-manager/manager-heartbeat' agent/src/manager.rs && grep -q 'ensure_manager_state_dir' agent/src/manager.rs && grep -q 'spawn_update_watchdog' agent/src/manager.rs && grep -q 'systemd-run' agent/src/manager.rs && grep -q 'rollback_failed_update' agent/src/manager.rs"
run_shell "Agent update swaps are locked and durable" "cd '$ROOT' && grep -q 'UPDATE_LOCK_PATH' agent/src/updater.rs && grep -q 'write_pending_marker' agent/src/updater.rs && grep -q 'sync_parent_directory' agent/src/updater.rs && grep -q 'mark_update_pending(&policy.latest_version)' agent/src/updater.rs && grep -q 'write update pending marker before install' agent/src/updater.rs"
run_shell "backroute probes remain bounded and endpoint matching is case safe" "cd '$ROOT' && grep -q 'run_probe_bounded' agent/scripts/backroute.sh && grep -q 'timeout 25s' agent/scripts/backroute.sh && grep -q 'grep -Fi' agent/scripts/backroute.sh"
run_shell "Manager capabilities are allow-listed end to end" "cd '$ROOT' && grep -q '\"capabilities\": manager::reported_capabilities' agent/src/main.rs && grep -q 'normalizeAgentCapabilities' worker/src/metrics.js && grep -q 'agent_runtime' worker/src/admin/targets.js && grep -q 'capabilities?.actions' worker/src/admin/agent-tasks.js"
run_shell "fixed tasks do not use remote shell strings" "cd '$ROOT' && ! grep -q 'bash <(curl' agent/src/tasks.rs && ! grep -q '\.arg(\"-lc\")' agent/src/tasks.rs && grep -q '\.env_clear()' agent/src/tasks.rs"
run_shell "IP unlock dependencies stay task-local" "cd '$ROOT' && grep -q 'OPTIONAL_DIG_HELPER' agent/src/tasks.rs && grep -q 'OPTIONAL_NSLOOKUP_HELPER' agent/src/tasks.rs && grep -q 'NIE_SLA_DNS_COMPAT_EXECUTABLE' agent/src/tasks.rs && grep -q 'task_dir.join(\"bin\")' agent/src/tasks.rs && grep -q 'set_private_executable_permissions' agent/src/tasks.rs && ! grep -qE 'Command::new\(\"(apt|apt-get|dnf|yum|pacman|apk)\"\)|\b(apt|apt-get|dnf|yum|pacman|apk) (install|add)\b' agent/src/tasks.rs"

run_shell "updates bypass stale edge cache" "cd '$ROOT' && grep -q 'bin/SHA256SUMS?v=' agent/src/updater.rs && grep -q 'bin/\${binary_name}?v=' cftz"
run_shell "manager restarts stale telemetry" "cd '$ROOT' && grep -q 'write_telemetry_progress' agent/src/main.rs && grep -q 'crate::manager::TELEMETRY_PROGRESS' agent/src/main.rs && grep -q 'TELEMETRY_PROGRESS_MAX_AGE_SEC' agent/src/manager.rs && grep -q 'stale' agent/src/manager.rs"
run_shell "sampling cannot block the report loop" "cd '$ROOT' && grep -q 'spawn_disk_worker' agent/src/main.rs && grep -q 'command_output_with_timeout' agent/src/platform.rs && grep -q 'GPU_PROBE_TIMEOUT' agent/src/platform.rs"
run_shell "rootless marker reaches the runtime environment" "cd '$ROOT' && grep -q \"printf 'NIE_SLA_ROOTLESS=1\" agent/setup.sh && grep -q 'rootless_mode_requested' agent/src/tasks.rs && grep -q 'rootless_requested' agent/src/main.rs"
run_shell "rootless fixes are pinned in tests" "cd '$ROOT' && grep -q 'NIE_SLA_ALLOW_ROOT_ROOTLESS' agent/setup.sh && grep -q 'is_own_compat_symlink' agent/setup.sh && grep -q 'stop_other_rootless_installs' agent/setup.sh"
run_shell "uninstall accepts --rootless and verifies OpenRC status" "cd '$ROOT' && grep -q 'uninstall --rootless' agent/setup.sh && grep -q 'rc-service \"\$SERVICE_NAME\" status' cftz"
run_shell "queue loads are streamed and bounded" "cd '$ROOT' && grep -q 'QueueStreamVisitor' agent/src/queue.rs && grep -q 'MAX_QUEUE_LOAD_BYTES' agent/src/queue.rs && grep -q 'too large to load' agent/src/queue.rs"

if command -v shellcheck >/dev/null 2>&1; then
  run_shell "shellcheck tracked scripts (errors only)" "cd '$ROOT' && FILES=\$(git ls-files -- '*.sh' cftz 2>/dev/null | grep -v '/vendor/' || true) && if [ -z \"\$FILES\" ]; then exit 0; fi && shellcheck -S error \$FILES"
else
  echo "  SKIP shellcheck (not installed; install it to enable the static scan)"
fi

echo ""
echo "=== Results: $PASS passed, $FAIL failed ==="
[[ $FAIL -eq 0 ]] || exit 1
