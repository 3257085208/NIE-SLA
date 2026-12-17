# Admin panel

The admin UI uses a username/password login with short-lived sessions, optional GitHub OAuth, and optional TOTP. The admin path is configurable; the old path returns 404 after a change. The path is not authentication.

## Administrator credential policy

- New passwords must be 12-256 characters with uppercase, lowercase, digit, and non-alphanumeric symbol classes, and must not equal the username (case-insensitive). The account API, `reset-admin`, and environment `ADMIN_PASSWORD` (legacy `ADMIN_TOKEN` fallback) share one policy and message set; a weak environment password makes password login and credential resolution fail with an actionable 503 configuration error rather than authenticating.
- Environment-password login does not depend on the pepper. Once a DB credential is written by the account API or `reset-admin`, it is a version 2 record: the password is pre-hashed with HMAC-SHA256 using the Worker Secret `ADMIN_PASSWORD_PEPPER` (at least 32 random characters), then PBKDF2. The free default is 50,000 PBKDF2 rounds (inside the 10 ms CPU budget); paid deployments can set `ADMIN_PASSWORD_PROFILE=paid` for 600,000 rounds. Password changes and local resets must use the same pepper as the Worker, otherwise they fail with a clear configuration error.
- Legacy version 1 records (plain PBKDF2) keep logging in and upgrade automatically to version 2 on the first successful login after a pepper is configured. Legacy weak passwords created under the old policy may also log in and get their hash upgraded, but should be changed in the admin UI immediately afterwards. Iteration counts are never lowered.
- Pepper rotation: keep the old value in `PREVIOUS_ADMIN_PASSWORD_PEPPER` while setting the new `ADMIN_PASSWORD_PEPPER`; one successful admin login rewrites the record to the new pepper, after which the old value can be removed. If a version 2 record matches neither pepper, login returns an actionable 503 configuration error (never a silent fallback to environment credentials); restore the original pepper or reset with `reset-admin`.
- Local reset (from `worker/`): `ADMIN_PASSWORD_PEPPER='<same as Worker>' NIE_SLA_ADMIN_PASSWORD='<new password>' node scripts/reset-admin.mjs`. The CLI shares the policy module with the Worker, writes a version 2 record and revokes admin sessions; the SQL contains neither the plaintext password nor the raw pepper. Restoring a sensitive backup into another deployment requires the same pepper, or the old one configured as the previous pepper.

## Probes

TCP/VPS targets support name, group, ordering, provider, machine type, price, currency, billing cycle, expiry, an independent traffic reset day, quota, accounting mode, tags, alert thresholds, and a public address toggle. Name is the only required field.

Country and city are read-only and reported by the Agent from its exit IPv4/IPv6. The provider is chosen under "Settings → Auto GeoIP": IP.SB, Cloudflare, IPIP.net, or a custom HTTPS JSON endpoint. Cloudflare mode only guarantees a country code. GeoIP failures do not block metric reporting.

## Beta Agent actions

Each enabled Linux VPS has two buttons:

- "Run NQ": runs NodeQuality, saves the structured report, and shows the original report link.
- "Check IP unlock": runs the IPv4 full-report mode (`-4 -n -p`), saving a bounded full report and the final media-unlock results. The public page only shows media-unlock results.

An Agent can have one queued or running task at a time. States include queued, running, success, failed, and expired; queued tasks can be cancelled, running tasks can be force-stopped, and the Agent kills the whole script process group when it sees the cancel flag.

Buttons appear based on the capabilities the Agent reports, labeled `Manager active`, `compat mode`, `waiting for auto-update`, and similar. Old Agents with an existing root update channel migrate automatically.

The NQ "Network" and "Return Route" sections are rendered to self-contained SVGs by the Worker and uploaded through a fixed channel:

- Upload URL, API token, and channel name exist only in Worker Secrets.
- Only tasks created by an admin and completed by the matching Agent trigger uploads.
- Public reports return same-origin proxy URLs; the upstream host never reaches the browser.
- Upload failure does not fail the task; the UI falls back to the text report.
- The local upload above uses the official instance's own image host. Ordinary deployments upload nothing by default; only after explicitly enabling `NQ_EXTERNAL_BROKER_ENABLED` do they submit masked `network`/`route` text to the public broker, using the same IP-masking rules as the public page.

## Ping and latency

Agent TCP pings, External Latency Agents, and Cloudflare latency are independent. An online Agent does not mean Cloudflare can reach the target port.

## Notifications

Telegram and email both support test, enable/disable, format, and templates. Send a test before enabling rules for offline, recovery, resource, traffic, and expiry.

## Appearance

The built-in frontend supports site name, browser title, favicon, logo, header subtitle, header image or text, footer, colors, copy, and module visibility. Changes apply on the next public page refresh.

## Third-party themes

The "Themes" page accepts ZIPs conforming to `nie-sla-theme-v1`. Uploads are inactive by default; at most one theme is enabled at a time. CSS themes only change styles; Canvas themes run in an iframe without same-origin access and can only read desensitized public data. Plugins, marketplace imports, and arbitrary extension runtimes are not available. See the [third-party theme spec](13-third-party-themes.md).

## Backup and restore

Export a normal backup or a password-protected sensitive backup. Per-node Agent tokens in sensitive backups are re-wrapped with the current deployment's encryption material on restore, so nodes can authenticate against a new D1 without reinstall. Restore requires a preview and an explicit confirmation; merge and replace modes are supported. Restores run as durable asynchronous jobs: `POST /api/backup/restore` validates authorization, confirmation, passwords, and row caps, then returns HTTP 202 with a job id without snapshotting or mutating live tables. The frontend polls `GET /api/backup/restore/:id` for progress and bounded step advancement, and can call `POST /api/backup/restore/:id/cancel` before the atomic apply starts. Backup data is stored encrypted as an R2 job payload (using existing server key material; fails closed without a key) and staged into D1 shadow tables, then applied in one atomic D1 transaction: replace swaps shadow tables and recreates indexes, merge upserts by primary key, and `app_meta` only overwrites keys present in the backup. No full pre-restore R2 snapshot is written, and a failed apply rolls back completely. Replace-mode runtime D1/R2 cleanup runs in bounded post-apply steps. Session revocation for privileged/replace restores commits in the same transaction as terminal success. The encrypted payload and staging tables are removed at terminal state. Once the atomic apply has started, a cancel request returns `cancel_accepted:false` with `too_late:true` and the job finishes, so keep offline backups before restoring.

Backup passwords need at least 10 characters. Normal backups contain no Agent tokens; high-frequency history is not in the JSON, so reuse the original R2 when migrating.

The "Settings → Agent → Agent connection domain" field accepts a public HTTPS origin routed to the current Worker that serves `/api`, install scripts, and `/bin`.
