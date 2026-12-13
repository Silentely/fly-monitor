<div align="center">

# Fly Monitor

**轻量、自托管的 Fly.io 多账号与多组织监控运维控制台。**

原生支持 **Cloudflare Native**（Workers + D1 + Static Assets）与 **Docker Standalone**（256MB 单容器内置 SQLite）两种独立部署模式，无需外置数据库或 Redis。

[![CI](https://github.com/Silentely/fly-monitor/actions/workflows/ci.yml/badge.svg)](https://github.com/Silentely/fly-monitor/actions/workflows/ci.yml)
[![Docker Release](https://github.com/Silentely/fly-monitor/actions/workflows/docker-release.yml/badge.svg)](https://github.com/Silentely/fly-monitor/actions/workflows/docker-release.yml)
![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1-F38020?logo=cloudflare&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)

[English](./README.md) · **简体中文**

</div>

---

## 目录

- [为什么选择 Fly Monitor](#为什么选择-fly-monitor)
- [核心能力](#核心能力)
- [选择部署模式](#选择部署模式)
- [控制台预览](#控制台预览)
- [快速开始](#快速开始)
  - [方式一：Docker Standalone](#方式一docker-standalone)
  - [方式二：Cloudflare Native](#方式二cloudflare-native)
  - [本地开发](#本地开发)
- [核心配置说明](#核心配置说明)
- [文档导航](#文档导航)
- [常见问题](#常见问题)
- [已知限制](#已知限制)

---

## 为什么选择 Fly Monitor

同时维护多个 Fly.io 个人账号或团队组织时，常见痛点是反复切换 CLI 上下文、登录多个网页查看额度，以及难以判断免费套餐或按量计费组织是否临近预算上限。

Fly Monitor 将多账号监控、运维操作与账单追踪收拢在一个轻量控制台内：

- **一套代码，两种纯净运行时**：既可直接免费部署在 Cloudflare Workers + D1，也可在任意 256MB 内存 VPS 上单容器运行。
- **数据诚实透明**：所有账单数据均标注明确来源徽章（`Official` / `Forecast` / `Cached` / `Unavailable`），跨 Token 共享组织自动按 `slug` 去重，绝不在接口失败时伪造 `$0.00`。
- **默认安全隔离**：Fly.io Token、代理密码与通知密钥均使用 AES-256-GCM 静态加密；日志与导出内容自动脱敏；出站 Webhook 与代理地址内置 SSRF 防护。

---

## 核心能力

| 模块 | 主要能力 |
|---|---|
| **多账号与组织管理** | 托管多个 Fly.io Token（AES-256-GCM 加密存储）、自动发现并按 `slug` 去重组织、支持按账号隔离网络出口。 |
| **应用与机器运维** | 跨账号统一查看应用与机器状态，执行生命周期操作（`start` / `stop` / `restart` / `suspend` / `cordon` / `uncordon`）、带租约保护的配置更新，以及卷、IP、TLS 证书和 Secrets 元数据管理（永不展示明文）。 |
| **应用部署** | 对接官方 Fly.io Deployments API（`api.fly.io/api/v1`），支持 GitHub 引用与 OCI 镜像部署，内置单应用部署锁与上一版本镜像快照。 |
| **官方账单与预算告警** | 基于官方账单 REST API 按整数美分精确统计额度与用量，提供月末趋势预测与可配置软预算告警（默认 `60% / 70% / 80% / 90%`），避免父子组织重复计费。 |
| **监控与日志** | 按需查询 Fly.io Prometheus MetricsQL（自适应采样步长）、查看流量指标，以及基于游标分页与自动脱敏的 HTTP 应用日志轮询。 |
| **任务、自动化与通知** | 持久化任务队列（支持租约恢复、单资源互斥、幂等键），支持 Telegram、Discord、企业微信、Webhook（SSRF 防护）与站内告警。 |
| **API 浏览器与自监控** | 内置白名单 Fly.io 接口浏览器（默认只读）、运行时健康检查（`/healthz`、`/readyz`、内存/事件循环/D1 配额诊断）以及加密跨运行时备份恢复。 |

内置 Web 控制台原生支持 **暗色 / 亮色主题切换**、**简体中文 / 英文界面切换** 以及桌面与移动端响应式布局。

---

## 选择部署模式

Fly Monitor 仅保留**两种独立部署模式**，不引入复杂的混合架构，也不需要外置 Redis 或 PostgreSQL。

| 维度 | Cloudflare Native | Docker Standalone |
|---|---|---|
| **运行栈** | Workers + Static Assets + D1 + Cron Triggers | 单容器 Node.js 22 + 内置 `node:sqlite`（WAL） |
| **适用场景** | 零服务器运维、直接使用 Cloudflare 免费套餐 | 需要账号级代理、独立网络控制或自建 VPS / Homelab |
| **资源占用** | 适配 Cloudflare 免费额度（KV 与 R2 均为可选） | 压测峰值 RSS ~75MB，可在 256MB 容器内稳定运行 |
| **HTTP / HTTPS / SOCKS5 代理** | 不支持（显式拦截，绝不静默回退直连） | 支持按账号独立配置 |
| **`flyctl` CLI 适配器** | 不支持（Workers 无法启动系统子进程） | 可选开启（`ENABLE_FLYCTL=true`） |
| **宿主机 RSS / Cgroup 监控** | Workers Isolate 不暴露（诚实显示 `Unavailable`） | 实时采集 RSS、Heap、Event Loop Lag 与 SQLite 状态 |
| **跨运行时备份迁移** | 与 Docker 双向兼容（使用同一 `MASTER_ENCRYPTION_KEY`） | 与 Cloudflare 双向兼容（使用同一 `MASTER_ENCRYPTION_KEY`） |

完整功能差异请参阅 [双运行时兼容性矩阵](./docs/runtime-compatibility.md)。

---

## 控制台预览

> [!NOTE]
> 实机部署截图将在后续补充。控制台内置 9 个核心视图，分为 **基础设施**（总览、账号、应用、账单、监控）与 **运维操作**（自动化与任务、代理管理、API 浏览器、诊断与设置），并根据当前运行时自动呈现能力标识。

<!--
截图就绪后放入 docs/assets/ 并取消注释：
![总览控制台](./docs/assets/overview-dark.png)
![账单与预算](./docs/assets/billing-dark.png)
-->

---

## 快速开始

### 方式一：Docker Standalone

环境要求：**Docker Engine 24+** 与 **Docker Compose v2**（最低 256MB 内存，推荐 512MB）。

```bash
# 1. 克隆仓库并准备环境变量文件
git clone https://github.com/Silentely/fly-monitor.git
cd fly-monitor
cp .env.example .env

# 2. 生成两组 32 字节随机密钥并填入 .env
openssl rand -hex 32   # -> MASTER_ENCRYPTION_KEY
openssl rand -hex 32   # -> SESSION_SECRET

# 3. 构建并启动容器
docker compose up -d --build
```

启动后访问 `http://localhost:8080` 完成首次管理员账号初始化。

> [!TIP]
> 发布标签后会自动构建多架构镜像（`linux/amd64`、`linux/arm64`）至 `ghcr.io/silentely/fly-monitor`。反向代理（Caddy / Nginx）与平滑升级步骤请参阅 [Docker 部署指南](./docs/deployment-docker.md)。

### 方式二：Cloudflare Native

环境要求：**Node.js 22+**、**pnpm 10+** 与已登录的 **Wrangler CLI**（`npx wrangler login`）。

```bash
# 1. 安装依赖并构建前端静态资源
git clone https://github.com/Silentely/fly-monitor.git
cd fly-monitor
pnpm install
pnpm run build:web

# 2. 创建 D1 数据库，并将返回的 database_id 填入 wrangler.jsonc
npx wrangler d1 create fly-monitor

# 3. 写入必需的 Worker Secrets（每项不少于 32 位随机字符）
npx wrangler secret put MASTER_ENCRYPTION_KEY
npx wrangler secret put SESSION_SECRET

# 4. 执行远端 D1 迁移并部署
pnpm run cf:migrate:remote
pnpm run cf:deploy
```

部署完成后打开 `*.workers.dev`（或自定义域名）即可完成管理员初始化。Workers Builds 自动部署与可选 KV / R2 绑定详见 [Cloudflare 部署指南](./docs/deployment-cloudflare.md)。

### 本地开发

```bash
pnpm install
pnpm run build:packages
pnpm run dev:standalone   # 启动 API 与内置 SQLite（默认 :8080）
pnpm run dev:web          # 启动 Vite 前端热重载服务
```

运行类型检查与测试：

```bash
pnpm run typecheck
pnpm test
pnpm run test:perf
```

---

## 核心配置说明

| 变量 / Secret | 必填 | 默认值 | 说明 |
|---|:---:|---|---|
| `MASTER_ENCRYPTION_KEY` | 是 | — | 不少于 32 位随机字符，用于 AES-256-GCM 加密 Fly.io Token、代理密码与备份文件。**请妥善保存，升级时切勿随意变更。** |
| `SESSION_SECRET` | 是 | — | 不少于 32 位随机字符，用于 HMAC-SHA256 签名 `HttpOnly` 会话 Cookie。 |
| `PORT` | 否（Docker） | `8080` | Docker Standalone 监听端口。 |
| `HOST` | 否（Docker） | `0.0.0.0` | Docker Standalone 监听地址。 |
| `DATA_DIR` | 否（Docker） | `/data`（容器）/ `./data`（本地） | 持久化目录，存放 `fly-monitor.sqlite` 及 WAL 文件。 |
| `MAX_CACHE_ENTRIES` | 否（Docker） | `500` | 内存有界 LRU 缓存最大条目数。 |
| `ENABLE_FLYCTL` | 否（Docker） | `false` | 当运行环境安装了 `flyctl` 时，是否启用可选 CLI JSON 回退能力。 |

---

## 文档导航

| 分类 | 文档 |
|---|---|
| **部署指南** | [Cloudflare Native 部署指南](./docs/deployment-cloudflare.md) · [Docker Standalone 部署指南](./docs/deployment-docker.md) |
| **运维手册** | [账单与套餐规则引擎](./docs/billing.md) · [备份、恢复与跨运行时迁移](./docs/backup-and-restore.md) · [故障排查](./docs/troubleshooting.md) |
| **安全与兼容** | [安全模型与数据隔离](./docs/security.md) · [双运行时兼容性矩阵](./docs/runtime-compatibility.md) · [Fly.io API 覆盖矩阵](./docs/api-coverage.md) |
| **架构与规范** | [架构总览](./docs/architecture.md) · [ADR-0001 双运行时架构决策](./docs/adr/0001-dual-runtime-architecture.md) · [性能与内存报告](./docs/performance.md) · [设计系统 (DESIGN.md)](./DESIGN.md) |

---

## 常见问题

<details>
<summary><strong>后续可以在 Cloudflare Native 与 Docker Standalone 之间迁移吗？</strong></summary>

可以。在控制台进入 **诊断与设置 -> 导出加密备份**，在目标环境配置**完全相同的 `MASTER_ENCRYPTION_KEY`**，然后导入备份 JSON 即可无缝切换。详见 [备份与恢复指南](./docs/backup-and-restore.md)。
</details>

<details>
<summary><strong>为什么部分组织显示 <code>Billing Unavailable</code> 而不是 <code>$0.00</code>？</strong></summary>

当上游账单接口报错或返回 `403` 时，Fly Monitor 不会伪造 `$0.00`。应用级 Deploy Token 无权访问组织账单接口（`fly.io/api/v1/organizations/{slug}/billing`），请使用具备组织权限的 Fly.io Token。
</details>

<details>
<summary><strong>软预算告警会自动停止我的 Fly.io 机器吗？</strong></summary>

不会。预算告警默认采用 `notify_only` 模式，在达到 `60%`、`70%`、`80%`、`90%` 时发送提醒，仅作为预警机制，不替代 Fly.io 官方计费硬限制。
</details>

<details>
<summary><strong>Cloudflare Native 模式必须购买付费的 KV 或 R2 吗？</strong></summary>

不需要。仅使用 Cloudflare 免费套餐中的 Workers + Static Assets + D1 + Cron Triggers 即可完整运行核心功能；KV（`CACHE`）与 R2（`BACKUPS`）为可选增强项。
</details>

---

## 已知限制

- **Cloudflare 端不支持账号代理**：HTTP/HTTPS/SOCKS5 代理属于 **Docker Only** 能力。在 Cloudflare 端为账号绑定代理时会直接返回 `PROXY_UNSUPPORTED`，不会静默降级为直连出口。
- **NATS 实时日志流**：Fly.io 内部 NATS 实时日志依赖组织级 WireGuard 内网互联，Cloudflare Workers 无法直连；两种运行时均支持带游标分页和自动脱敏的 HTTP 日志轮询。
- **大体积 OCI 镜像层中转**：受 Workers 内存与 CPU 限制不支持；建议通过 GitHub Actions 推送镜像或使用 Docker Standalone。
- **上游实测边界**：仓库自动化测试基于本地 SQLite 与 Mock 上游契约执行；Cloudflare 线上生产 CPU 耗时与 24 小时容器长稳压测取决于实际部署环境，详见 [性能与内存报告](./docs/performance.md)。
