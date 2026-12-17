# 后台管理

后台使用账号密码与短期 Session，可选 GitHub OAuth 与 TOTP。后台路径可在设置中修改，修改后旧入口返回 404；路径不是身份认证，真正的边界仍是账号密码与 Session。

## 管理员凭据策略

- 新密码必须为 12–256 位，同时包含大写字母、小写字母、数字和非字母数字符号，且不能与账号相同（不区分大小写）。后台修改账号、`reset-admin` 与环境 `ADMIN_PASSWORD`（旧部署兼容 `ADMIN_TOKEN`）使用同一套策略与错误文案；弱环境密码会让密码登录与凭据解析以 503 配置错误失败，不会悄悄允许登录。
- 使用环境 `ADMIN_PASSWORD` 登录时不依赖 pepper；一旦通过后台修改账号或运行 `reset-admin` 写入 D1 凭据，就会生成版本 2 记录：先以 Worker Secret `ADMIN_PASSWORD_PEPPER`（至少 32 位随机值）做 HMAC-SHA256 预哈希，再做 PBKDF2。免费版默认 50,000 次 PBKDF2（适配 10ms CPU 预算），付费版可设置 `ADMIN_PASSWORD_PROFILE=paid` 使用 600,000 次。修改密码与本地重置必须配置与 Worker 相同的 pepper，否则会给出明确的配置错误。
- 旧的版本 1 记录（纯 PBKDF2）继续可登录，并在配置 pepper 后的下次成功登录时自动升级为版本 2；旧策略下的弱密码也允许登录并升级哈希，但建议升级后立即在后台改密。迭代次数只升不降。
- 轮换 pepper：把旧值保留在 `PREVIOUS_ADMIN_PASSWORD_PEPPER` 并设置新的 `ADMIN_PASSWORD_PEPPER`；管理员登录一次后记录自动改用新 pepper，随后可删除旧值。若当前与上一把 pepper 都匹配不到 D1 中的版本 2 记录，登录会返回带修复指引的 503 配置错误（不会回退到环境密码）；恢复原 pepper 或使用 `reset-admin` 重置即可。
- 本地重置（在 `worker/` 目录）：`ADMIN_PASSWORD_PEPPER='<与 Worker 相同>' NIE_SLA_ADMIN_PASSWORD='<新密码>' node scripts/reset-admin.mjs`。脚本与 Worker 共用策略模块，生成版本 2 记录并清除管理会话；SQL 不包含明文密码或原始 pepper。敏感备份恢复到新部署时，目标 Worker 也需要相同或作为上一把配置的 pepper。

## 探针

TCP/VPS 节点支持名称、分组、排序、商家、机器类型、价格、币种、计费周期、到期时间、独立流量重置日、额度、统计方式、标签、报警阈值与公开地址开关。名称是主要必填项；国家、城市与到期时间未设置时仍可保存。

国家与城市是只读字段，由 Agent 查询出口 IPv4/IPv6 后上报。服务商在“设置 → 自动地理位置”统一选择：IP.SB、Cloudflare、IPIP.net 或自定义 HTTPS JSON。Cloudflare 模式只保证国家代码。定位失败不会阻止指标上报，Agent 会稍后重试。

商家目录保留，选择“自定义”后可以填写目录外名称；机器类型保留当前选项，不自动推断。

## Beta Agent 动作

每台启用的 Linux VPS 有两个按钮：

- “运行 NQ”：固定运行 NodeQuality，保存结构化报告并展示原报告链接。
- “检测 IP 解锁”：固定运行 IPv4 完整报告模式（`-4 -n -p`），保存有界完整报告与最终媒体解锁结果，公开页只显示媒体解锁结果。

同一 Agent 同时只能有一个排队或运行任务。任务状态包括排队、运行、成功、失败与过期；排队任务可以取消，运行中任务可以标记强制停止，Agent 检测到取消标志后终止整个脚本进程组。

按钮按 Agent 上报的能力显示，并标注 `Manager 已接管`、`兼容模式`、`等待自动更新` 等状态。已有 root 更新通道的旧 Agent 会自动迁移；只有后台明确标出的极早期低权限安装需要执行一次修复。

NQ 的“网络质量”与“回程路由”由 Worker 渲染为自包含 SVG，通过固定渠道上传：

- 上传地址、API Token 与渠道名只存在于 Worker Secret。
- 只有管理员创建并由对应 Agent 认证完成的任务会触发上传。
- 公开报告只返回同源代理地址，上游图床地址不进入浏览器。
- 上传失败不判任务失败，前端回退到原始文本报告。
- 以上本地上传使用官方实例自己的图床；普通部署默认不上传，只有显式开启 `NQ_EXTERNAL_BROKER_ENABLED` 后才会把脱敏后的 `network`/`route` 文本提交到公益 Broker，公开页对文本的 IP 脱敏规则同样生效。

## Ping 与 Latency

Agent TCP Ping、External Latency Agent 与 Cloudflare Latency 三者独立。Agent 在线不代表 Cloudflare 可以访问目标端口，反之亦然。

## 通知

Telegram 与邮件都支持测试、启停、格式与模板。先完成测试通知，再开启离线、恢复、资源、流量与到期规则。

## 外观

内置前端支持站点名、浏览器标题、Favicon、Logo、页头副标题、右上角图片或文字、页脚、颜色、文案与模块显隐。保存后公开页下次刷新状态时生效。

## 第三方主题

“主题”页面上传符合 `nie-sla-theme-v1` 的 ZIP，上传或覆盖后默认停用，一次最多启用一个主题，停用即恢复原版。CSS 主题只覆盖样式；Canvas 主题在无同源权限的 iframe 中运行，只能读取脱敏公开状态。插件、市场导入与任意扩展执行不开放。完整规范见[第三方主题开发规范](14-third-party-themes.md)。

## 备份恢复

设置页可导出普通备份或密码保护的受保护备份。受保护备份中的每节点 Agent Token 在恢复时用当前部署的加密材料重新封装，原节点在新 D1 上可以继续认证。恢复前必须先预览并输入确认词；支持合并与替换两种模式。恢复以持久化任务异步执行：`POST /api/backup/restore` 校验权限、确认词、密码与行数上限后返回 HTTP 202 和任务 ID，不读取整表快照也不修改线上数据；前端轮询 `GET /api/backup/restore/:id` 获取进度并推进有界步骤，原子应用开始前可通过 `POST /api/backup/restore/:id/cancel` 取消。恢复数据先加密保存为 R2 任务载荷（使用现有服务器加密材料，缺密钥时失败关闭）并写入 D1 暂存表，然后在单个 D1 事务中原子应用：替换模式切换暂存表并重建索引，合并模式按主键 upsert，`app_meta` 只覆盖备份内键；不再写入完整恢复前 R2 快照，应用失败会整体回滚。替换模式的运行时 D1/R2 清理在应用后分步执行；特权恢复或替换模式的会话吊销与任务成功在同一事务提交。终态会删除加密载荷与暂存表。原子应用开始后取消请求返回 `cancel_accepted:false` 与 `too_late:true`，任务继续完成，因此恢复前仍需保留离线备份。

备份密码至少 10 位。普通备份不含 Agent Token；高频历史不在 JSON 中，迁移时优先复用原 R2。

“设置 → Agent → Agent 连接域名”只接受公网 HTTPS Origin，需要预先路由到当前 Worker 并能提供 `/api`、安装脚本与 `/bin`。保存后 Agent、Latency 安装命令与自动更新统一使用该地址。
