# Configuration reference

Configuration splits into four groups: Worker vars, Worker secrets, admin D1 settings, and Agent environment variables. Secrets belong in Wrangler Secrets, never in `[vars]`, `.env`, or frontend source.

## Core Worker vars

| Name | Default | Purpose |
| --- | --- | --- |
| `PUBLIC_SITE_NAME` | `NIE-SLA` | public site name |
| `PUBLIC_WORKER_URL` | Worker HTTPS URL | fallback for region/install URLs |
| `TIMEZONE_OFFSET_MINUTES` | `480` | UTC+8; affects daily buckets and archiving |
| `CONCURRENCY` | `40` | targets checked concurrently per run |
| `MAX_TARGETS_PER_RUN` | `20` | persisted checks per minute; 100 targets in 5 minutes by default |
| `FAST_STATUS_ENABLED` | `true` | lightweight current-state probing via R2 |
| `FAST_STATUS_INTERVAL_SEC` | `60` | current-state interval, 60-300 |
| `FAST_STATUS_MAX_TARGETS` | `50` | fast probes per minute without persisted checks, 1-50 |
| `STATUS_SNAPSHOT_EVERY_SEC` | `300` | full R2 snapshot interval |
| `CHECKS_DEFAULT_LIMIT` | `864` | default detail limit |
| `CHECKS_WINDOW_HOURS` | `72` | default detail window |
| `PUBLIC_MASK_IPS` | `true` | mask IPs in public responses |
| `PUBLIC_HIDE_PORTS` | optional | hide ports in public responses |
| `PUBLIC_STATUS_AGENT_DETAILS` | `false` | expose hostname, Agent version, exact capacity/uptime, system and hardware fingerprints, and traffic details; enable only for legacy theme compatibility |
| `PUBLIC_STATUS_UNLOCK_DETAILS` | `false` | expose per-node streaming/IP unlock details |
| `PUBLIC_STATUS_STORAGE_DETAILS` | `false` | expose the D1/R2 storage mode and status snapshot key |
| `STATUS_STREAM_MAX_CONNECTIONS` | `200` | global active connection cap for the public status WSS |
| `STATUS_STREAM_MAX_CONNECTIONS_PER_IP` | `10` | active connection cap per source for the public status WSS |
| `STATUS_STREAM_MAX_SOCKET_AGE_SEC` | `1800` | maximum lifetime of one public status WSS connection |
| `STATUS_STREAM_MAX_IDLE_SEC` | `90` | maximum idle time without a heartbeat |
| `INCIDENTS_TO_D1` | `true` | write incidents to D1 |
| `RATE_LIMIT_D1` | `true` | cross-instance rate limiting via D1 |
| `MISSED_WRITE_BACKFILL_MAX_BUCKETS` | `6` | max missed buckets backfilled |
| `ALERT_MAX_MESSAGES_PER_RUN` | `30` | alert cap per run |
| `DEVELOPER_API_ORIGINS` | empty | exact origins allowed to call `/api/v1` from browsers; `*` is ignored |
| `INTERNAL_CRON_SECRET` | required for internal Durable Objects/scheduled dispatch | dedicated Worker-to-Durable-Object secret; missing values fail closed, and admin/Agent secrets are never used as fallbacks |

The three `PUBLIC_STATUS_*_DETAILS` switches default to off. With Agent details disabled, public status and metrics APIs still return CPU, memory, and disk percentages, load, and current receive/transmit rates without exact server fingerprints. Each switch combination uses a separate cache key.

## Metrics and history vars

| Name | Default | Purpose |
| --- | --- | --- |
| `AGENT_OFFLINE_AFTER_SEC` | `900` | offline threshold, 120-3600 |
| `AGENT_AVAILABILITY_RETENTION_DAYS` | `90` | daily availability retention, 30-180 |
| `AGENT_METRICS_RETENTION_HOURS` | `6` | D1 temporary metric retention |
| `AGENT_METRICS_R2_RETENTION_HOURS` | `72` | R2 high-frequency retention |
| `AGENT_METRICS_POINTS_PER_REPORT` | `6` | report sampling control |
| `AGENT_METRICS_TO_D1` | `false` | write high-frequency metrics to D1 (raises write volume) |
| `AGENT_PINGS_TO_D1` | `false` | write ping history to D1 |
| `PING_HISTORY_RETENTION_HOURS` | `6` | D1 ping temporary history |
| `AGENT_CREDENTIAL_TOUCH_SEC` | `21600` | min interval between token last-used writes |
| `TRAFFIC_PERSIST_INTERVAL_SEC` | `1800` | max interval for traffic period rows; page merges unpersisted deltas |
| `ADMIN_PASSWORD_PROFILE` | `free` | admin credential KDF profile: `free` uses an `HMAC-SHA256(ADMIN_PASSWORD_PEPPER)` pre-hash plus 50,000 PBKDF2 rounds to stay inside the free 10 ms CPU budget; `paid` or `hardened` uses the same pre-hash plus 600,000 PBKDF2 rounds. Invalid values fail with a 503 configuration error |
| `ADMIN_PASSWORD_ITERATIONS` | profile default (`free` 50000 / `paid` 600000) | explicit PBKDF2 override (50000-1000000, optional, takes precedence over `ADMIN_PASSWORD_PROFILE`). Malformed or out-of-range values fall back to the selected profile; paid or self-hosted deployments with CPU headroom may set `600000` |

The `TELEMETRY_BUFFER` Durable Object binding is required for the default architecture. It does not change the 5-minute upload interval; the current hour is read from the buffer and merged to R2 at hour boundaries. Removing it falls back to per-upload R2 writes that no longer fit the 100-VPS free-tier budget.

Public history is tiered away from raw history: when an hourly object is archived to R2, the Worker also writes bounded public day rollups (30-second buckets for metrics, 5-minute buckets for pings). Public queries wider than 2 hours read only these day rollups plus the live buffer; narrow windows of 2 hours or less may read the bounded raw hourly objects for live precision. Only the authenticated, D1-rate-limited admin endpoint `POST /api/maintenance/public-rollups/backfill` projects legacy raw hours on demand within a per-call hour budget; anonymous requests never trigger a raw history scan.

## Install and update vars

| Name | Purpose |
| --- | --- |
| `PUBLIC_AGENT_INSTALL_BASE` | public HTTPS base for install scripts and `bin/` |
| `PUBLIC_AGENT_API_BASE` | Agent reporting API base |
| `AGENT_LATEST_VERSION` | latest version reported by the Worker, e.g. `v1.1.13` |
| `NIE_SLA_SHA256SUMS_SHA256` | SHA-256 of the release manifest; the old `NSTATUS_SHA256SUMS_SHA256` remains readable |
| `AGENT_AUTO_UPDATE_DEFAULT` | default policy when the admin has no setting; `true` by default |
| `AGENT_UPDATE_CHECK_SEC` | suggested policy check interval |
| `AGENT_PING_SEC` | default ping interval in install commands |

## Worker secrets

| Name | Required | Purpose |
| --- | --- | --- |
| `ADMIN_PASSWORD` | new deploys | environment admin password; old deploys may fall back to `ADMIN_TOKEN`. Environment passwords must also be 12+ characters with all four character classes and must not equal the account name; otherwise password login/credential resolution returns an actionable 503 configuration error instead of authenticating |
| `ADMIN_PASSWORD_PEPPER` | required for new deploys and whenever DB credentials are created/updated or `reset-admin` runs | independent random Worker Secret of at least 32 characters. Version 2 admin credentials apply `HMAC-SHA256(pepper, context + password)` before PBKDF2 and D1 stores only the non-secret `pepper_id`. Environment-password login does not depend on it; use the same value in the Worker and in `reset-admin` when changing/resetting the password |
| `PREVIOUS_ADMIN_PASSWORD_PEPPER` | optional during rotation | previous pepper. Version 2 records verify with the current or previous pepper and are transparently rewritten to the current pepper after a successful login; remove it once rotation is complete |
| `TOTP_ENCRYPTION_KEY` | new deploys | long-term material for TOTP, recoverable per-node tokens, default notification keys; 32+ chars, independent of the admin password |
| `PREVIOUS_ENCRYPTION_KEY` | during rotation | previous long-term key; remove after migration |
| `AGENT_TOKEN` | legacy only | old global and derived scoped tokens; do not set on new deploys |
| `ALERT_ENCRYPTION_KEY` | optional | independent key for alert credentials; falls back to `TOTP_ENCRYPTION_KEY` |
| `TELEGRAM_BOT_TOKEN` | optional | Telegram bot via environment |
| `RESEND_API_KEY` | optional | Resend email API |
| `GITHUB_OAUTH_CLIENT_SECRET` | optional | GitHub OAuth app secret |
| `NQ_IMGBED_URL` | official service only | image host upload URL, public HTTPS ending in `/upload` |
| `NQ_IMGBED_TOKEN` | official service only | upload-permission API token, readable only by the official broker Worker |
| `NQ_IMGBED_CHANNEL_NAME` | official service optional | fixed channel when several exist |
| `NQ_IMGBED_ENCRYPTION_KEY` | legacy only | decrypts old D1-stored image host tokens |
| `NQ_PUBLIC_BROKER_ENABLED` | official service only | enables the public upload endpoint on the maintainer's production Worker; leave unset elsewhere |
| `NQ_EXTERNAL_BROKER_ENABLED` | ordinary deployments, optional, off by default | non-official instances only: set explicitly to `true` or `1` to submit masked `network`/`route` text to the public NQ image broker; when unset or any other value, no report text is uploaded |

```bash
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put ADMIN_PASSWORD_PEPPER
npx wrangler secret put TOTP_ENCRYPTION_KEY
npx wrangler secret put INTERNAL_CRON_SECRET
npx wrangler secret list
```

## Administrator credential policy and migration

- **One password policy everywhere**: the account API, the `reset-admin` CLI, environment `ADMIN_PASSWORD`, and the legacy `ADMIN_TOKEN` fallback share one policy module and the same rules: 12-256 characters, at least one uppercase letter, lowercase letter, digit, and non-alphanumeric symbol, and not equal to the username (case-insensitive). API and CLI error messages come from the same module.
- **Versioned records**: the D1 key remains `admin_credentials_v1`. Version 1 is the legacy plain PBKDF2-SHA256 record. Version 2 records carry `version: 2`, `prehash: "hmac-sha256"`, `pepper_id`, and the PBKDF2 iteration count. The free default stays at 50,000 PBKDF2 rounds (~5-8 ms measured in WebCrypto) but first applies a keyed HMAC-SHA256 pre-hash using the Worker-secret pepper, so a leaked D1 row alone cannot be attacked offline without the secret; this is materially stronger than the previous plain PBKDF2-50k. Paid deployments can set `ADMIN_PASSWORD_PROFILE=paid` or `hardened` to raise the target to 600,000 PBKDF2 rounds, still with the keyed pre-hash.
- **Legacy compatibility**: version 1 records keep logging in without any pepper configured, so there is no mass lockout. Once `ADMIN_PASSWORD_PEPPER` is configured, a version 1 record upgrades transparently to version 2 (current pepper and selected profile iterations) on the next successful login. A legacy weak password created under the old policy is likewise allowed to log in and have its hash upgraded; the password itself is only replaced by an explicit change under the new policy, so rotate weak legacy passwords immediately after upgrading. Iteration counts are never lowered.
- **Missing or rotating pepper**: creating/updating DB credentials and running `reset-admin` require an `ADMIN_PASSWORD_PEPPER` of at least 32 characters; missing or short values fail with a configuration error, and the pepper must not equal `ADMIN_PASSWORD`. If a version 2 record matches neither the current nor `PREVIOUS_ADMIN_PASSWORD_PEPPER`, password login returns an actionable 503 configuration error instead of silently falling back to environment credentials. Restore the original pepper, configure the previous pepper, or use `reset-admin` with a new password to restore access.
- **Rotation steps**: write the new random value to `ADMIN_PASSWORD_PEPPER` and the old value to `PREVIOUS_ADMIN_PASSWORD_PEPPER`; log in once as the administrator to rewrite the record; remove `PREVIOUS_ADMIN_PASSWORD_PEPPER` when the old value is no longer needed.
- **Local reset**: from `worker/`, run `ADMIN_PASSWORD_PEPPER='<same as Worker>' NIE_SLA_ADMIN_PASSWORD='<policy-compliant new password>' node scripts/reset-admin.mjs`. The CLI shares the policy module with the Worker and writes a version 2 record; the SQL never contains the plaintext password or raw pepper, only a random salt, password hash, and `pepper_id`. Use `ADMIN_PASSWORD_PROFILE=paid` or `ADMIN_PASSWORD_ITERATIONS=600000` to select a profile.
- **Backup restore**: sensitive backups contain the raw `admin_credentials_v1` JSON. After restoring to another deployment, that Worker needs the same `ADMIN_PASSWORD_PEPPER` (or the old value in `PREVIOUS_ADMIN_PASSWORD_PEPPER` for one login-driven rotation); otherwise restore the original pepper or run `reset-admin`.

The NQ image chain is fixed in code for ordinary deployments; variables, custom image hosts, or tokens cannot override it, and shared tokens never enter source, backups, forks, or broker requests. External broker uploads are off by default for ordinary deployments and the report stays local as text; only when `NQ_EXTERNAL_BROKER_ENABLED=true` (or `1`) is set does the Worker submit bounded `network`/`route` text to that fixed public broker after cleaning control sequences and masking IPs to the same level as the public page, without any token. `NQ_PUBLIC_BROKER_ENABLED` only controls whether the public receiver endpoint is open; it does not control uploads from non-official instances.

## Auth and alert vars

| Name | Default | Purpose |
| --- | --- | --- |
| `ADMIN_USERNAME` | required for new deploys | admin account; falls back to `admin` on old deploys |
| `ADMIN_PATH` | `/admin` | required for one-click deploys; D1 override after login |
| `APP_UPDATE_MANIFEST_URL` | official manifest | override the HTTPS version manifest for app updates |
| `GITHUB_OAUTH_CLIENT_ID` | empty | OAuth Client ID |
| `GITHUB_OAUTH_ALLOWED_USERS` | empty | username allowlist, comma-separated |
| `GITHUB_OAUTH_CALLBACK_ORIGIN` | current API origin | pin the OAuth callback origin |
| `ALERT_EMAIL_FROM` | empty | Resend sender |
| `ALERT_EMAIL_TO` | empty | recipients, comma-separated |
| `ALERT_EMAIL_REPLY_TO` | empty | optional Reply-To |

GitHub login requires Client ID, Client Secret, and a non-empty allowlist; otherwise the button does not render.

> Legacy Pages + Worker deployments (`frontend/functions/`): the admin entry is read only from the Pages project's own environment variables — `ADMIN_PATH` first, then the Pages-specific alias `NIE_SLA_ADMIN_PATH` — falling back to `/admin` when unset or invalid. A D1 `admin_path` override saved in the Worker admin UI does not sync to Pages; update the Pages environment variables and redeploy, or migrate to the single-Worker deployment. The anonymous `/api/auth/config` response never includes the admin path.

## Agent environment

| Name | Default | Purpose |
| --- | --- | --- |
| `NIE_SLA_API_BASE` | none | required HTTPS API |
| `NIE_SLA_AGENT_TOKEN` | none | required scoped token |
| `NIE_SLA_AGENT_ID` | hostname | target ID |
| `NIE_SLA_AGENT_LABEL` | hostname | display name |
| `NIE_SLA_SAMPLE_SEC` | `1` | sampling interval |
| `NIE_SLA_INTERVAL_SEC` | `300` | upload interval |
| `NIE_SLA_PING_SEC` | `20` | ping interval |
| `NIE_SLA_PING_TARGET_REFRESH_SEC` | `600` | ping target refresh, 60-3600 |
| `NIE_SLA_PING_TARGETS` | `*` | managed targets |
| `NIE_SLA_QUEUE_FILE` | platform path | queue file |
| `NIE_SLA_QUEUE_MAX_SAMPLES` | `86400` | queue cap |
| `NIE_SLA_UPDATE_CHECK_SEC` | `3600` | update check interval, 900-86400 |
| `NIE_SLA_ALLOW_INSECURE_HTTP` | off | trusted private-network debugging only |

The corresponding legacy `NSTATUS_*` variables remain readable; the new name wins when both are set.

## Changing configuration

- Vars require a Worker redeploy.
- Secrets require an updated secret binding.
- Admin settings live in D1; no redeploy needed.
- Agent env changes need a service restart.
- Shorter sampling/upload intervals raise CPU, network, and storage pressure.
- Changing the timezone moves daily bucket boundaries; avoid changing it after launch.
