# NIE-SLA

NIE-SLA is a status page and VPS telemetry platform that runs on Cloudflare. The Worker handles public checks, the status page, and the control plane; a Rust agent on each VPS collects and reports system metrics. One version number covers the application, Worker, and Agent.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/3257085208/NIE-SLA)

New deployments use a single Worker application for Static Assets, API, D1, R2, Durable Objects, and one-minute cron scheduling. A separate Pages project is not required.

## Architecture

```mermaid
flowchart LR
  VPS["VPS · Rust Agent<br/>system metrics / TCP·HTTP probes / proxy handshakes"] -->|WSS / HTTPS| W["Cloudflare Worker<br/>API · tasks · status page · per-minute cron"]
  W --> D1[("D1<br/>config / current state / SLA")]
  W --> R2[("R2<br/>high-frequency history / archive")]
  W <--> DO["Durable Objects<br/>telemetry buffer / probe history / live stream"]
  WEB["Browser / mobile"] <-->|public status page + /api/v1| W
  LAT["External Latency agents"] -->|periodic reports| W
```

## Deployment options

| Option | Best for | Entry point |
| --- | --- | --- |
| One-click (recommended) | Fast trial, personal self-hosting | **Deploy to Cloudflare** above |
| Command line | Custom domain, CI, or local preview | [Quick start](https://nie-sla.pages.dev/en/quickstart/) · Option B |

Both options deploy one Worker only: static frontend, admin panel, API, D1, R2, Durable Objects, and the per-minute cron ship together; no separate Pages project is required.

> Enable R2 in the Cloudflare dashboard before the one-click deploy (free tier: 10 GB storage, 1M Class A and 10M Class B operations per month; R2 still requires an R2 subscription with a payment method even for the free tier), otherwise the deploy stops at "uses R2, which is available with an R2 subscription". D1 and the R2 bucket are created and bound automatically.

> Self-hosted deployments can use the `*.workers.dev` address by default. After binding a custom domain, add the text variable `ALLOW_WORKERS_DEV` = `false` under the Worker's Settings → Variables and Secrets if you do not want to keep that parallel entry (it would bypass your custom-domain rate limits and protections; the official production site also disables it at the configuration level). The public status page lives at `/` and the admin entry is the `ADMIN_PATH` you chose. See the [FAQ](https://nie-sla.pages.dev/en/faq/).

## Quick start

1. Click **Deploy to Cloudflare**.
2. Authorize GitHub and Cloudflare.
3. Set the admin username, password, password-pepper, path, and an independent long-term encryption key.
4. Open the deployed Worker and sign in.
5. Add a VPS and run its generated per-node Agent command.

Agent tokens are generated automatically. `ADMIN_PASSWORD` must be at least 12 characters with uppercase, lowercase, digit, and symbol classes and must differ from the username; `ADMIN_PASSWORD_PEPPER` is an independent random value of at least 32 characters used for the keyed credential pre-hash and must match between the Worker and `reset-admin`. Keep `TOTP_ENCRYPTION_KEY` as an independent random value of at least 32 characters; changing the admin password must not change it. TOTP is disabled by default. See the [configuration reference](docs/en/07-configuration.md#administrator-credential-policy-and-migration).

## Agent distribution

This repository is the only public distribution entry point self-hosters need. Cloudflare builds download the release pinned by `update-manifest.json`, verify `VERSION` and `SHA256SUMS`, and bundle the assets under the deployment's `/bin` path.

Installed Agents download install and update assets from their own deployed Worker/site. Individual VPS nodes never query the GitHub API; GitHub Releases distribute assets to deployments, and each deployment serves its own Agents.

## Online updates

Online updates run through the **NIE-SLA Online Update** workflow in your deployment repository: every six hours it checks the official stable release, verifies the deployment files against the official baseline, applies the update, pushes it, and Cloudflare Workers Builds redeploys automatically. The panel's update card shows the current and latest versions.

If the repository's Actions tab shows "Get started with GitHub Actions" (no workflows at all — some one-click deploy flows do not copy workflow files), paste the 12-line snippet from the panel's update guide once in the GitHub web editor. It calls the official reusable workflow, so the update logic always lives in the official repository and never has to be maintained in yours.

To upgrade immediately, or when a deployment stays behind:

1. Open the deployment repository's **Actions** tab (no runs at all? first enable workflows under Settings → Actions → General).
2. Choose **NIE-SLA Online Update** → **Run workflow** (no inputs), then wait 1–3 minutes.
3. After the workflow succeeds, Cloudflare still runs one build; hard-refresh the panel and check for updates again.
4. On failure, read the run log: `no online-update baseline` means the repository does not match the official baseline (sync manually once); `files differ` means the repository has changes beyond the official release (only `wrangler.jsonc` may differ).

Without GitHub Actions you can update manually: sync the repository to the latest official release and run `npm run deploy`, or redeploy from the latest template. The full troubleshooting checklist lives in the [FAQ](https://nie-sla.pages.dev/en/faq/).

## Capabilities

- Cloudflare HTTP/TCP availability and SLA history.
- Rust Agent CPU, memory, disk, load, IO, network, process, uptime, and temperature telemetry.
- Cloudflare latency, Agent TCP/HTTP probes, and external Latency Agents.
- Provider/custom provider, machine type, pricing, expiry, and independent traffic reset day.
- Agent-side IPv4/IPv6 GeoIP through selectable providers.
- Telegram and email alerts with templates.
- Portable and password-protected backup/restore.
- Versioned public read-only API for alternate frontends.
- Integrity-checked CSS themes and sandboxed full-layout Canvas themes.

## Fixed Beta actions

The admin panel can explicitly request NodeQuality or an IPv4 unlock check on Linux. The main Agent stays unprivileged; a separate root runner accepts only these two action identifiers. No arbitrary command, URL, arguments, stdin, or schedule can be supplied. Both entry scripts are reviewed source snapshots served by the deployment and verified by SHA-256; these diagnostics need raw sockets, route tracing, and system tools, so they run under the root-only Manager.

- NodeQuality options are chosen per task: HardwareQuality `y/f/v/n`, IPQuality `y/n`, NetQuality `y/l/n`, and Return Route `y/n`, default `f/y/y/y`. Current versions apply no external timeout.
- The official instance's Worker can render selected NodeQuality sections as SVG and upload them through a fixed channel with an empty folder. Image-host credentials stay in Worker Secrets; public reports use the same-origin image proxy instead of exposing the upstream host. Non-official instances keep NodeQuality reports as local text by default and do not send them externally.
- The IPv4 unlock check runs `IP.Check.Place -4 -n -p`, saving a bounded full report (up to 64 KiB, ANSI colors included) plus the final media-unlock results; privacy mode does not upload the report to a third party.

## Public NQ dependency note

The NodeQuality script downloads its official scripts, components, BenchOs, and Geekbench 5 packages through a maintainer-run public mirror by default and falls back to official sources. The official instance renders and uploads images on-site with its own S3 secrets. Non-official deployments do not send any report text to an external service by default: `network` and `route` stay as local text. Only when the operator explicitly sets `NQ_EXTERNAL_BROKER_ENABLED=true` (or `1`) does the Worker submit bounded `network`/`route` text to the maintainer's public image broker; before leaving the instance the text is cleaned and IP-masked to the same level as the public page, and no Agent token or image-host token is attached. Any unset or other value keeps the upload disabled. The actual public-chain addresses ship with the deployed code and do not depend on example domains in this README.

## Migration

Existing Pages + Worker installations should reuse their D1, R2, Agent API hostname, Target IDs, scoped credentials, and encryption material. Existing Agents then continue reporting without reconfiguration. Portable backup is a fallback; full high-frequency history remains in R2.

## Security

- Outbound-only Agents with per-node scoped tokens and single-use install tickets.
- Username/password sessions with optional OAuth allowlist and TOTP.
- Checksum-pinned Agent installation and updates.
- No Web Shell or arbitrary scheduled commands.
- Administrator-approved theme packages with no-same-origin Canvas isolation.
- No plugin, admin-script, marketplace, or arbitrary extension runtime.
- Encrypted sensitive backups and public payload redaction.
- Dedicated long-term encryption material for TOTP, recoverable Agent tokens, and admin-stored notification credentials.

## Validation

```bash
bash test.sh
```

## Theme development

The admin panel accepts SHA-256-verified CSS and Canvas theme ZIPs. See the [Third-Party Theme Specification](docs/en/13-third-party-themes.md) for the manifest, sandbox protocol, responsive requirements, and release checklist. Runnable sources are in `examples/themes/`.

## License

MIT
