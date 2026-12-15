# 配置参考

完整配置见 `docs/zh-CN/07-configuration.md` 与 `docs/en/07-configuration.md`。

## Worker

一键部署创建 Worker、D1、R2、Durable Objects 与 Cron 绑定。首次部署必填 `ADMIN_USERNAME`、`ADMIN_PASSWORD`、`ADMIN_PATH`、`TOTP_ENCRYPTION_KEY`。可选配置覆盖站点名称、时区、探测并发、缓存 TTL、历史保留窗口、告警上限与 Agent 更新参数。Secret 一律通过 Wrangler Secrets 设置，不进入 `wrangler.toml` 或前端源码。

`NQ_PUBLIC_BROKER_ENABLED` 只用于标记官方维护实例，并控制是否开放公益接收端点；普通部署不设置。普通部署默认不上传任何报告文本，只有显式设置 `NQ_EXTERNAL_BROKER_ENABLED=true`（或 `1`）才会把按公开页面同等级别脱敏后的 `network`/`route` 文本提交到公开的公益 NQ 图片 Broker。

## Agent 环境变量

见 `agent/README_zh.md` 的环境变量表。核心项：`NIE_SLA_API_BASE`、`NIE_SLA_AGENT_TOKEN`、`NIE_SLA_AGENT_ID`、`NIE_SLA_SAMPLE_SEC`、`NIE_SLA_INTERVAL_SEC`、`NIE_SLA_PING_SEC`。旧 `NSTATUS_*` 名称只作为升级兼容回退；`NIE_SLA_ALLOW_INSECURE_HTTP=1` 只用于可信私网调试。
