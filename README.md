<div align="center">

# NIE-SLA

**运行在 Cloudflare 上的状态页与 VPS 探针**

**Stable · 1.1.120**

Worker Static Assets + D1 + R2 + Durable Objects + Rust Agent

[![Agent Version](docs/badges/agent-version.svg)](https://github.com/3257085208/NIE-SLA/releases)
[![License](docs/badges/license.svg)](LICENSE)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/3257085208/NIE-SLA)

[部署教程](https://nie-sla.pages.dev/quickstart/) · [完整文档](https://nie-sla.pages.dev/) · [English](README.en.md) · [安全说明](SECURITY.md)

</div>

## 这是什么

NIE-SLA 把 Cloudflare 的公网探测、公开状态页和 VPS 系统数据放在一起。控制面运行在 Cloudflare，VPS 上安装主动上报的 Rust Agent，不需要中心服务器，也不需要给 Agent 开放管理端口。项目使用正式稳定版本，适合个人与小型团队自托管。

## 架构

```mermaid
flowchart LR
  VPS["VPS · Rust Agent<br/>系统指标 / TCP·HTTP 探测 / 代理真实握手"] -->|WSS / HTTPS 上报| W["Cloudflare Worker<br/>API · 任务 · 状态页 · 每分钟调度"]
  W --> D1[("D1<br/>配置 / 当前状态 / SLA 聚合")]
  W --> R2[("R2<br/>高频历史 / 归档")]
  W <--> DO["Durable Objects<br/>遥测缓冲 / 探测历史 / 实时流"]
  WEB["浏览器 / 移动端"] <-->|公开状态页 + /api/v1| W
  LAT["外部 Latency 节点"] -->|周期上报| W
```

## 部署方式

| 方式 | 适合场景 | 入口 |
| --- | --- | --- |
| 一键部署（推荐） | 快速体验、个人自托管 | 上方 **Deploy to Cloudflare** |
| 命令行部署 | 自定义域名、CI 或本地预览 | [快速上手](https://nie-sla.pages.dev/quickstart/)的方式 B |

两种方式都只需要一个 Worker：静态前端、管理后台、API、D1、R2、Durable Objects 与每分钟 Cron 一起发布，不需要单独创建 Pages。部署完成后在后台为每台 VPS 生成一次性安装命令。

> 一键部署前请先在 Cloudflare 控制台开通 R2（免费额度：10 GB 存储、每月 100 万 A 类与 1000 万 B 类操作；即使只用免费额度也需要订阅 R2 并绑定付款方式），否则部署流程会停在「使用仅 R2 订阅提供的 R2，立即升级」。D1 与 R2 桶由部署流程自动创建并绑定，无需手动建库。

> 自托管部署默认可以直接访问 `*.workers.dev` 地址；绑定自定义域后如不希望保留这个平行入口（它会绕过自定义域的限流与防护），可在 Worker 的 Settings → Variables and Secrets 添加文本变量 `ALLOW_WORKERS_DEV` = `false`（官方生产站在配置层同时关闭该路由）。公共状态页在 `/`，后台入口是你部署时填写的 `ADMIN_PATH`。详见[常见问题](https://nie-sla.pages.dev/faq/)。

## 一键部署

1. 点击上方 **Deploy to Cloudflare**。
2. 登录并授权 GitHub、Cloudflare。
3. 填写后台账号、后台密码、密码预哈希 pepper、后台路径和独立长期加密密钥。
4. 等待构建完成，打开 Worker 地址。
5. 访问 `Worker 地址 + 后台路径`；首次登录会自动弹出新手向导（环境自检 → 接入第一台 VPS → 验证心跳 → 安全建议），老用户在向导首屏选「我已熟悉」即可跳过，之后可在 设置 → 安全 重新打开。

不需要填写 Agent Token。每台 VPS 的 Token 在后台首次生成部署命令时随机创建。`ADMIN_PASSWORD` 至少 12 位并同时包含大写字母、小写字母、数字和特殊符号，且不能与账号相同；`ADMIN_PASSWORD_PEPPER` 使用至少 32 位独立随机值，用于管理员凭据的密钥化预哈希，修改或重置管理员密码时需与 Worker 使用同一值。`TOTP_ENCRYPTION_KEY` 使用至少 32 位随机值并长期保持不变；TOTP 默认关闭。详见[配置参考](docs/zh-CN/07-configuration.md#管理员凭据策略与迁移)。

新部署用一个 Worker 同时承载静态前端、管理后台、API、D1、R2、Durable Objects 与每分钟 Cron，不需要单独创建 Pages。

### Agent 下载链

本仓库是自托管用户唯一的公开分发入口。Cloudflare 构建按 `update-manifest.json` 固定的版本下载本仓库 Release 资产，校验 `VERSION` 与 `SHA256SUMS` 后打包到部署实例的 `/bin`。

VPS 上的 Agent 安装与后续更新从用户自己的 Worker/站点 `/bin` 下载，不在每台 VPS 上查询 GitHub API。GitHub Release 负责公开分发，已部署站点负责实际 Agent 下载。

## 在线更新

一键部署的在线更新由部署仓库中的 **NIE-SLA Online Update** workflow 执行：默认每 6 小时检查官方稳定版，验证部署文件与官方基线一致后应用新版本并推送，由 Cloudflare Workers Builds 自动重新部署。后台「系统更新」卡片显示当前版本与官方最新版本。

如果仓库的 Actions 页面是「Get started with GitHub Actions」（没有任何工作流——部分一键部署方式不会复制工作流文件），按后台「更新指引」里的 12 行内容在 GitHub 网页补装一次即可；这段内容引用官方仓库的可复用工作流，更新逻辑以后由官方维护，不需要再改仓库。

需要立即升级或长期没有升级时：

1. 打开部署仓库的 **Actions** 页（若页面没有运行记录，先到 Settings → Actions → General 允许工作流运行）。
2. 选择 **NIE-SLA Online Update** → **Run workflow**（无需参数），等待 1–3 分钟。
3. 工作流成功后，Cloudflare 还会完成一次构建；强制刷新后台页面并重新检查版本。
4. 失败时打开运行日志：`no online-update baseline` 表示仓库内容与官方基线不一致（需先手动同步一次）；`files differ` 表示仓库有官方版本之外的改动（只有 `wrangler.jsonc` 允许不同）。

不使用 GitHub Actions 时也可以手动更新：把仓库同步到官方最新版本后执行 `npm run deploy`，或直接用最新模板重新一键部署。完整排障清单见[常见问题](https://nie-sla.pages.dev/faq/)。

## 功能

- 公网探测：Cloudflare HTTP/TCP、当前状态、SLA、事件与多区域探测。
- Rust Agent：CPU、内存、磁盘、负载、IO、网络、进程、线程、运行时长与温度。
- 网络测量：Cloudflare Latency、Agent TCP/HTTP 探测、External Latency Agent。
- 节点管理：商家、自定义商家、机器类型、标签、价格、到期时间和独立流量重置日。
- 自动 GeoIP：Agent 查询 IPv4/IPv6，可选 IP.SB、Cloudflare、IPIP.net 或自定义 HTTPS JSON。
- 流量：低写入每日账本、额度、统计方式与修改重置日后的重算。
- 通知：Telegram 与邮件，支持测试、格式与模板。
- 安全：账号密码 Session、可选 OAuth/TOTP、每节点 Token、校验和更新。
- 备份：普通/加密敏感备份、预览、合并/替换异步恢复与原子应用（分步暂存、终态清理，无恢复前快照）。
- 开发接口：`/api/v1` 公开只读接口，可用于第三方前端。
- 第三方主题：SHA-256 校验的 CSS 主题与隔离的 Canvas 完整布局主题。

## 固定 Beta 动作

后台可以手动触发 NodeQuality 与 IPv4 解锁检测。两者都是固定动作，不接受任意命令、参数、脚本地址、stdin 或定时计划；入口脚本使用随站点发布的已审计源码快照并校验 SHA-256。

- NodeQuality 四项测试在后台分别选择：HardwareQuality `y/f/v/n`、IPQuality `y/n`、NetQuality `y/l/n`、回程路由 `y/n`，默认 `f/y/y/y`；当前版本不设置外部超时，后台保存结构化报告与受限的 `nodequality.com` 报告链接。
- 官方实例的 Worker 可以把网络质量与回程路由渲染成 SVG 上传，图床凭据只存在于 Worker Secret，公开图片地址由本站代理隐藏，失败时回退文本报告；非官方实例默认只保存文本报告，不会外发。
- IPv4 解锁使用 `IP.Check.Place` 完整报告模式（`-4 -n -p`），保存最多 64 KiB 的有界完整报告与最终媒体解锁结果；隐私模式不向第三方上传报告。
- 缺少 `dig` 或 `nslookup` 时使用 Agent 内置受限解析器，不安装软件、不要求 root。
- 固定诊断由 root-only Manager 执行以保留 raw socket 与路由探测能力；Linux 主遥测服务保持低权限。以后增删固定动作只更新同一个 Agent 二进制，已有安装会自动迁移。

## NQ 公益依赖说明

NodeQuality 脚本默认从维护者公益加速站下载官方脚本、组件、BenchOs 与 Geekbench 5 安装包，失败时回退官方源与镜像。官方维护实例使用自己的 S3 Secret 在本站生成并上传报告图片。非官方一键部署实例默认不会把任何报告文本发送到外部服务，网络/回程仅以文本保存和展示；只有显式设置 `NQ_EXTERNAL_BROKER_ENABLED=true`（或 `1`）后，才会把有界的 `network`/`route` 文本提交到维护者公益 Broker，提交前按公开页面同等级别清理控制序列并脱敏 IP，不携带 Agent Token 或图床 Token；该开关未设置或为其他值时一律关闭。公益链路的实际地址随部署代码分发，不依赖文档中的示例域名。

## 迁移

旧 Pages + Worker 部署复用原 D1、R2、Agent API 域名、Target ID、节点凭据与加密材料后，已安装 Agent 无需重装即可继续上报。便携备份作为迁移兜底；完整高频历史在 R2 中。

## 安全

- Agent 只主动出站，每节点独立 Token，安装票据一次性有效。
- 后台账号密码 + 短期 Session，可选 OAuth 白名单与 TOTP。
- 安装与更新校验版本、manifest 与二进制 SHA-256。
- 不提供 Web Shell、任意命令或任意定时脚本。
- 主题需管理员上传并复核 SHA-256；Canvas 主题沙箱隔离，只读脱敏状态。
- 插件、后台脚本、市场导入与任意扩展执行不开放。
- TOTP、可恢复 Agent Token 与通知密钥使用独立长期加密材料。
- 敏感备份使用 PBKDF2-SHA256 与 AES-256-GCM。

## 本地验证

```bash
bash test.sh
```

Agent Release 在本地生成：

```bash
cd agent
./build-release.sh
```

## 主题开发

后台支持上传经过 SHA-256 校验的 CSS 与 Canvas 主题 ZIP。Manifest、沙箱消息协议、移动端与发布要求见[第三方主题开发规范](docs/zh-CN/14-third-party-themes.md)，可运行源码位于 `examples/themes/`。

## License

[MIT](LICENSE)
