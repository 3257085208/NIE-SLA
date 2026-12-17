# 配置参考

配置分四类：Worker vars、Worker secrets、后台 D1 设置与 Agent 环境变量。Secret 一律通过 Wrangler Secrets 设置，不要放进 `[vars]`、`.env` 或前端源码。

## Worker 核心 vars

| 名称 | 默认 | 说明 |
| --- | --- | --- |
| `PUBLIC_SITE_NAME` | `NIE-SLA` | 公开站点名称 |
| `PUBLIC_WORKER_URL` | Worker HTTPS URL | 区域/安装地址回退 |
| `TIMEZONE_OFFSET_MINUTES` | `480` | UTC+8，影响每日桶与归档 |
| `CONCURRENCY` | `40` | 单轮并发目标数 |
| `MAX_TARGETS_PER_RUN` | `20` | 每分钟持久检查目标上限；默认五分钟覆盖 100 个目标 |
| `FAST_STATUS_ENABLED` | `true` | R2 轻量当前状态探测 |
| `FAST_STATUS_INTERVAL_SEC` | `60` | 当前状态探测间隔，限 60–300 秒 |
| `FAST_STATUS_MAX_TARGETS` | `50` | 无持久检查时每分钟最多快速探测目标数，限 1–50 |
| `STATUS_SNAPSHOT_EVERY_SEC` | `300` | 完整 R2 状态快照间隔 |
| `CHECKS_DEFAULT_LIMIT` | `864` | 明细默认上限 |
| `CHECKS_WINDOW_HOURS` | `72` | 明细默认窗口 |
| `PUBLIC_MASK_IPS` | `true` | 公开接口掩码 IP |
| `PUBLIC_HIDE_PORTS` | 按需 | 公开接口隐藏端口 |
| `PUBLIC_STATUS_AGENT_DETAILS` | `false` | 是否公开主机名、Agent 版本、精确容量/在线时长、系统与硬件指纹及流量明细；仅兼容旧主题时开启 |
| `PUBLIC_STATUS_UNLOCK_DETAILS` | `false` | 是否公开逐节点流媒体/IP 解锁明细 |
| `PUBLIC_STATUS_STORAGE_DETAILS` | `false` | 是否公开 D1/R2 存储模式及状态快照键名 |
| `STATUS_STREAM_MAX_CONNECTIONS` | `200` | 公开状态 WSS 全局活跃连接上限 |
| `STATUS_STREAM_MAX_CONNECTIONS_PER_IP` | `10` | 公开状态 WSS 单来源活跃连接上限 |
| `STATUS_STREAM_MAX_SOCKET_AGE_SEC` | `1800` | 公开状态 WSS 单连接最大寿命 |
| `STATUS_STREAM_MAX_IDLE_SEC` | `90` | 公开状态 WSS 无心跳最大空闲时间 |
| `INCIDENTS_TO_D1` | `true` | 事件写 D1 |
| `RATE_LIMIT_D1` | `true` | 使用 D1 做跨实例限流 |
| `MISSED_WRITE_BACKFILL_MAX_BUCKETS` | `6` | 最多补写漏检桶 |
| `ALERT_MAX_MESSAGES_PER_RUN` | `30` | 单轮告警上限 |
| `DEVELOPER_API_ORIGINS` | 空 | `/api/v1` 浏览器调用的精确 Origin 逗号列表，不支持 `*` |
| `INTERNAL_CRON_SECRET` | 必填（使用 Durable Object/内部调度时） | Worker 与内部 Durable Object 之间的专用共享 Secret；缺失时内部请求会拒绝，禁止用管理员密码或 Agent Token 替代 |

三个 `PUBLIC_STATUS_*_DETAILS` 开关默认关闭。关闭 Agent 详情时，公开状态与指标 API 仍返回 CPU/内存/磁盘百分比、负载和当前收发速率，但不返回可用于识别服务器的精确信息；修改这些开关会使用独立缓存键，不会复用其他隐私模式的缓存。

## 指标与历史 vars

| 名称 | 默认 | 说明 |
| --- | --- | --- |
| `AGENT_OFFLINE_AFTER_SEC` | `900` | Agent 离线阈值，限 120–3600 |
| `AGENT_AVAILABILITY_RETENTION_DAYS` | `90` | Agent 心跳日可用率保留天数，限 30–180 |
| `AGENT_METRICS_RETENTION_HOURS` | `6` | D1 临时指标保留 |
| `AGENT_METRICS_R2_RETENTION_HOURS` | `72` | R2 高频历史保留 |
| `AGENT_METRICS_POINTS_PER_REPORT` | `6` | 报告抽样点控制 |
| `AGENT_METRICS_TO_D1` | `false` | 高频指标写 D1（会显著增加写入量） |
| `AGENT_METRICS_STATE_TO_D1` | `false` | 当前 Agent 指标状态写 D1；关闭时以 TelemetryBuffer Durable Object 为主、D1 为兼容回退 |
| `AGENT_PINGS_TO_D1` | `false` | Ping 高频历史写 D1 |
| `PROBE_LATEST_STATUS_TO_D1` | `false` | 当前探测状态写 D1；关闭时以 R2 当前状态为主、D1 为兼容回退 |
| `PING_HISTORY_RETENTION_HOURS` | `6` | D1 Ping 临时历史 |
| `AGENT_CREDENTIAL_TOUCH_SEC` | `21600` | 每节点 Token 最近使用时间的最小写入间隔 |
| `TRAFFIC_PERSIST_INTERVAL_SEC` | `1800` | 流量周期行最大落盘间隔；页面合并未落盘差值 |
| `ADMIN_PASSWORD_PROFILE` | `free` | 管理员凭据 KDF 档位：`free` 使用 `HMAC-SHA256(ADMIN_PASSWORD_PEPPER)` 预哈希 + 50,000 次 PBKDF2，保持免费版 10ms CPU 预算；`paid` 或 `hardened` 使用同一预哈希 + 600,000 次 PBKDF2。非法值按配置错误拒绝（503） |
| `ADMIN_PASSWORD_ITERATIONS` | 按档位（`free` 50000 / `paid` 600000） | 显式覆盖 PBKDF2 迭代次数（50000-1000000，可选，优先级高于 `ADMIN_PASSWORD_PROFILE`）。非法或越界值回退到所选档位；付费或自托管部署可在确认 CPU 余量后设为 `600000` |

`TELEMETRY_BUFFER` Durable Object 绑定属于默认架构必需项。它不改变 Agent 的 5 分钟上传间隔；当前小时直接从缓冲读取，结束后按小时写入 R2。删除绑定会回退到兼容的逐上报 R2 写入，但不再适合 100 台免费额度预算。

公开历史读取与原始历史分层：Ping/Metrics 在归档小时写入 R2 时同步生成有界公开日汇总（Metrics 30 秒、Ping 5 分钟）。公开接口超过 2 小时窗口只读取这些日汇总与当前缓冲，不再按请求解码原始小时对象；2 小时以内窄窗口才允许读取有限原始对象以保留实时精度。原始导出与旧数据回填仅走管理员接口（`POST /api/maintenance/public-rollups/backfill`，受管理员鉴权、D1 限流与单次小时上限约束），匿名端点不会触发旧原始历史扫描。

## 安装与更新 vars

| 名称 | 说明 |
| --- | --- |
| `PUBLIC_AGENT_INSTALL_BASE` | 安装脚本与 `bin/` 的公开 HTTPS Base |
| `PUBLIC_AGENT_API_BASE` | Agent 上报 API Base |
| `AGENT_LATEST_VERSION` | Worker 返回的最新版本，如 `v1.1.13` |
| `NIE_SLA_SHA256SUMS_SHA256` | 发布 manifest 自身的 SHA-256；兼容读取旧 `NSTATUS_SHA256SUMS_SHA256` |
| `AGENT_AUTO_UPDATE_DEFAULT` | 后台无设置时的默认策略，默认 `true` |
| `AGENT_UPDATE_CHECK_SEC` | Agent 策略检查建议间隔 |
| `AGENT_PING_SEC` | 安装命令默认 Ping 间隔 |

## Worker secrets

| 名称 | 必需 | 用途 |
| --- | --- | --- |
| `ADMIN_PASSWORD` | 新部署必需 | 后台环境密码；旧部署可回退 `ADMIN_TOKEN`。环境密码同样必须满足 12 位与四类字符、且不能与账号相同；不满足时密码登录/凭据解析返回 503 配置错误而不是认证通过 |
| `ADMIN_PASSWORD_PEPPER` | 新部署必填（创建或更新 DB 凭据、运行 reset-admin 时必需） | 至少 32 位独立随机 Secret；版本 2 管理员凭据使用 `HMAC-SHA256(pepper, 上下文+密码)` 再做 PBKDF2，D1 只保存非敏感的 `pepper_id`。使用环境 `ADMIN_PASSWORD` 登录不依赖它；修改/重置管理员密码时必须与 Worker 使用同一值 |
| `PREVIOUS_ADMIN_PASSWORD_PEPPER` | 轮换期可选 | 上一把 pepper；旧版本 2 记录用当前或上一把 pepper 验证，成功登录后自动改写为当前 pepper，迁移完成后移除 |
| `TOTP_ENCRYPTION_KEY` | 新部署必需 | TOTP、可恢复每节点 Token 与默认通知密钥的长期加密材料；至少 32 位，不随管理员密码轮换 |
| `PREVIOUS_ENCRYPTION_KEY` | 轮换期可选 | 上一把长期密钥；迁移成功后移除 |
| `AGENT_TOKEN` | 仅旧部署兼容 | 旧版全局及派生 scoped Token；新部署不要配置 |
| `ALERT_ENCRYPTION_KEY` | 可选 | 告警凭据独立长期密钥；未配置时用 `TOTP_ENCRYPTION_KEY` |
| `TELEGRAM_BOT_TOKEN` | 可选 | 环境配置 TG Bot |
| `RESEND_API_KEY` | 可选 | 环境配置 Resend 邮件 API |
| `GITHUB_OAUTH_CLIENT_SECRET` | 可选 | GitHub OAuth App secret |
| `NQ_IMGBED_URL` | 仅官方服务 | 维护者图床完整上传地址，必须公网 HTTPS 且以 `/upload` 结尾 |
| `NQ_IMGBED_TOKEN` | 仅官方服务 | 图床 `upload` 权限 API Token，只允许官方 Broker Worker 读取 |
| `NQ_IMGBED_CHANNEL_NAME` | 仅官方服务可选 | 多同类渠道时的固定渠道名 |
| `NQ_IMGBED_ENCRYPTION_KEY` | 仅旧部署兼容 | 解密旧版 D1 图床 Token 的专用密钥 |
| `NQ_PUBLIC_BROKER_ENABLED` | 仅官方服务 | 只在维护者生产 Worker 开启公益上传端点，普通部署不要设置 |
| `NQ_EXTERNAL_BROKER_ENABLED` | 普通部署可选，默认关闭 | 仅非官方实例：显式设为 `true` 或 `1` 才把脱敏后的 `network`/`route` 文本提交到公益 NQ 图片 Broker；不设置或为其他值时不上传任何报告文本 |

写入与查看：

```bash
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put ADMIN_PASSWORD_PEPPER
npx wrangler secret put TOTP_ENCRYPTION_KEY
npx wrangler secret put INTERNAL_CRON_SECRET
npx wrangler secret list
```

## 管理员凭据策略与迁移

- **统一密码策略**：后台修改账号、`reset-admin` 重置脚本、环境 `ADMIN_PASSWORD`（以及旧部署的 `ADMIN_TOKEN` 回退）共用同一套规则：12–256 位，必须同时包含大写字母、小写字母、数字和非字母数字符号，且不能与账号相同（不区分大小写）。后台与 CLI 的报错文案来自同一个策略模块。
- **凭据版本**：D1 的 `admin_credentials_v1` 记录继续使用该键名。版本 1 是旧的纯 PBKDF2-SHA256 记录；版本 2 记录包含 `version: 2`、`prehash: "hmac-sha256"`、`pepper_id` 与 PBKDF2 迭代次数。免费档默认值仍为 50,000 次 PBKDF2（实测约 5–8ms），但先做带 Worker Secret pepper 的 HMAC-SHA256 预哈希，因此单独泄露 D1 记录无法离线直接爆破，强度明显高于旧的纯 PBKDF2-50k。付费档可设置 `ADMIN_PASSWORD_PROFILE=paid` 或 `hardened` 提高到 600,000 次 PBKDF2（仍带 pepper 预哈希）。
- **旧记录兼容**：版本 1 记录在没有任何 pepper 时仍可正常登录，不会被批量锁死。配置 `ADMIN_PASSWORD_PEPPER` 后，版本 1 记录在下次成功登录时自动升级为版本 2（当前 pepper + 当前档位迭代次数）；旧策略下创建的弱密码版本 1 记录也允许登录并升级哈希，但密码本身只会在管理员主动改密时被新策略替换，建议登录升级后立即修改弱密码。迭代次数只升不降。
- **缺少或轮换 pepper**：创建/更新 DB 凭据和运行 `reset-admin` 必须提供至少 32 位 `ADMIN_PASSWORD_PEPPER`，缺失或过短会直接报配置错误；`ADMIN_PASSWORD_PEPPER` 也不能与 `ADMIN_PASSWORD` 相同。若现有版本 2 记录匹配不到当前或 `PREVIOUS_ADMIN_PASSWORD_PEPPER`，密码登录返回带修复指引的 503 配置错误，不会悄悄回退到环境密码。恢复原 pepper、配置上一把 pepper，或使用 `reset-admin` 写入新凭据即可恢复访问。
- **轮换步骤**：先把新的随机值写入 `ADMIN_PASSWORD_PEPPER`，把旧值写入 `PREVIOUS_ADMIN_PASSWORD_PEPPER`；管理员登录一次完成记录改写；确认不再需要旧值后删除 `PREVIOUS_ADMIN_PASSWORD_PEPPER`。
- **本地重置**：在 `worker/` 目录执行 `ADMIN_PASSWORD_PEPPER='<与 Worker 相同>' NIE_SLA_ADMIN_PASSWORD='<符合策略的新密码>' node scripts/reset-admin.mjs`。脚本与 Worker 共用策略模块并生成版本 2 记录；SQL 中不包含明文密码或原始 pepper，只包含随机盐、哈希与 `pepper_id`。可用 `ADMIN_PASSWORD_PROFILE=paid` 或 `ADMIN_PASSWORD_ITERATIONS=600000` 指定档位。
- **备份恢复**：敏感备份包含 `admin_credentials_v1` 原始 JSON。恢复到另一部署后，目标 Worker 必须配置相同的 `ADMIN_PASSWORD_PEPPER`（或把它放入 `PREVIOUS_ADMIN_PASSWORD_PEPPER` 完成一次登录轮换），否则需恢复原 pepper 或执行 `reset-admin`。

`NQ_IMGBED_*` 只在设置 `NQ_PUBLIC_BROKER_ENABLED=true` 的官方 Worker 生效。普通部署的 NQ 图片链路固定在代码中，不能通过变量、图床地址或 Token 覆盖，也看不到共享 Token。普通部署默认关闭外部 Broker 上传，报告仅以文本保存和展示；只有显式设置 `NQ_EXTERNAL_BROKER_ENABLED=true`（或 `1`）时，才会把有界的 `network`/`route` 文本按公开页面同等级别清理控制序列并脱敏 IP 后提交到该固定公益 Broker，且不携带任何 Token。`NQ_PUBLIC_BROKER_ENABLED` 只控制公益接收端点是否开放，不控制非官方实例是否上传。

## 认证与告警 vars

| 名称 | 默认 | 说明 |
| --- | --- | --- |
| `ADMIN_USERNAME` | 新部署必填 | 后台账号；旧部署未配置时回退 `admin` |
| `ADMIN_PATH` | `/admin` | 一键部署必填；登录后可在后台写入 D1 覆盖 |
| `APP_UPDATE_MANIFEST_URL` | 官方公开清单 | 覆盖后台检查应用更新时读取的 HTTPS 版本清单 |
| `GITHUB_OAUTH_CLIENT_ID` | 空 | GitHub OAuth Client ID |
| `GITHUB_OAUTH_ALLOWED_USERS` | 空 | GitHub 用户名白名单，英文逗号分隔 |
| `GITHUB_OAUTH_CALLBACK_ORIGIN` | 当前 API Origin | 固定 OAuth callback 的 HTTPS Origin |
| `ALERT_EMAIL_FROM` | 空 | Resend 发件人 |
| `ALERT_EMAIL_TO` | 空 | 收件人，英文逗号分隔 |
| `ALERT_EMAIL_REPLY_TO` | 空 | 可选 Reply-To |

GitHub 登录必须同时配置 Client ID、Client Secret 与非空白名单，否则按钮不显示。授权完成后按 `PUBLIC_SITE_ORIGIN` 返回管理页。

> 旧版 Pages + Worker 部署（`frontend/functions/`）：后台入口只读取 Pages 项目自己的环境变量，优先 `ADMIN_PATH`，未设置时接受别名 `NIE_SLA_ADMIN_PATH`，未设置或非法值回退 `/admin`。在 Worker 后台写入 D1 的 `admin_path` 覆盖不会同步到 Pages；修改后需同步更新 Pages 环境变量并重新部署，或迁移到单 Worker 部署。匿名 `/api/auth/config` 不返回后台路径。

## Agent 环境变量

| 名称 | 默认 | 说明 |
| --- | --- | --- |
| `NIE_SLA_API_BASE` | 无 | 必填 HTTPS API |
| `NIE_SLA_AGENT_TOKEN` | 无 | 必填 scoped Token |
| `NIE_SLA_AGENT_ID` | 主机名 | 目标 ID |
| `NIE_SLA_AGENT_LABEL` | 主机名 | 展示名 |
| `NIE_SLA_SAMPLE_SEC` | `1` | 本地采样秒数 |
| `NIE_SLA_INTERVAL_SEC` | `300` | 上报秒数 |
| `NIE_SLA_PING_SEC` | `20` | Ping 秒数 |
| `NIE_SLA_PING_TARGET_REFRESH_SEC` | `600` | Ping 目标配置刷新秒数，限 60–3600 |
| `NIE_SLA_PING_TARGETS` | `*` | 后台受管目标 |
| `NIE_SLA_QUEUE_FILE` | 平台路径 | 队列文件 |
| `NIE_SLA_QUEUE_MAX_SAMPLES` | `86400` | 队列上限 |
| `NIE_SLA_UPDATE_CHECK_SEC` | `3600` | 更新检查秒数，限 900–86400 |
| `NIE_SLA_ALLOW_INSECURE_HTTP` | 未启用 | 仅可信私网调试 |

Agent 继续兼容读取对应的旧 `NSTATUS_*` 变量；新旧同时存在时，新变量优先。

## 修改配置

- vars 修改后重新部署 Worker。
- secrets 修改后更新 secret binding。
- 后台设置写 D1，不需要重新部署。
- Agent env 修改后重启服务。
- 缩短采样/上报间隔会增加 CPU、网络与存储压力。
- 修改时区改变每日桶边界，不建议上线后频繁修改。
