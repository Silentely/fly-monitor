<div align="center">

<img src="./web/public/fly-monitor.png" width="88" height="88" alt="" />

# Fly Monitor

**轻量、自托管的 Fly.io 多账号与多组织监控运维平台**

*一套代码，严格两种原生部署模式 —— Cloudflare 免费套餐原生运行，或 256MB 低内存 Docker 单容器部署。*

<p>
  <a href="./README.md">English</a> ·
  <a href="./README_zh.md"><strong>简体中文</strong></a> ·
  <a href="./docs/deployment-cloudflare.md">Cloudflare 部署</a> ·
  <a href="./docs/deployment-docker.md">Docker 部署</a> ·
  <a href="./docs/api-coverage.md">API 覆盖矩阵</a>
</p>

<p>
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22+" />
  <img src="https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers + D1" />
  <img src="https://img.shields.io/badge/Docker-256MB%20Ready-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker 256MB Ready" />
  <img src="https://img.shields.io/badge/Fly.io-Live%20Verified-7B3FE4?style=flat-square" alt="Fly.io 实测验证" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="License: MIT" /></a>
</p>

</div>

---

## 为什么选择 Fly Monitor？

当你在多个 Fly.io 个人或团队账号下运行服务时，Token 分散、账单额度不透明、应用与机器状态难以集中巡检，而传统监控栈本身的内存和数据库成本往往比业务应用还高。

**Fly Monitor** 基于 Web Standard APIs 构建，提供一个轻量、安全优先的统一运维控制台：

- **零外部重型依赖** — 无需外部 Postgres、无需 Redis、无需拆分前后端服务器，不存在 Hybrid 或 Companion 混合运行时。
- **组织规范化自动去重** — 自动识别 Fly.io 个人组织的 `rawSlug` 与 `personal` 别名，多 Token 导入绝不重复统计应用或账单。
- **诚实的账单数据可信度** — 所有金额均以整数美分计算，并显式标注 `Official` / `Forecast` / `Cached` / `Unavailable`，上游不可达时绝不伪造 `$0`。
- **低资源占用** — 参见 [Worker 打包体积](./docs/deployment-cloudflare.md#deployment-footprint)和 [Standalone 基准测试](./docs/performance.md#1-standalone-runtime-benchmark)。随仓库提供的 Compose 配置将容器内存上限设为 **256 MB**。

---

## 运行截图

截图来自本地运行的控制台，使用演示数据。

**全局概览 · 浅色主题**

![全局概览展示账号、机器、账单和告警汇总](./docs/screenshots/overview.png)

**应用与机器 · 深色主题**

![应用与机器页面展示应用状态和部署区域](./docs/screenshots/apps-and-machines.png)

---

## 两种正式部署模式

| 维度 | Cloudflare Native（原生无服务器） | Docker Standalone（单容器独立部署） |
|---|---|---|
| **运行时** | Cloudflare Workers + Workers Static Assets | 单容器 Node.js 22（内置 Web UI 与 API） |
| **数据库** | Cloudflare D1 (SQLite) | 内置 `node:sqlite`（WAL 模式持久化至 `/data`） |
| **缓存层** | 可选 KV（无 KV 亦可完整运行） | 有界 LRU + TTL 内存缓存 |
| **后台调度** | Cron Triggers (`*/5 * * * *`) + D1 任务队列 | 持久化定时调度器 + SQLite 任务队列 |
| **账号代理隔离** | 仅直连 HTTPS（配置代理时显式拒绝，绝不静默降级） | 支持直连及 HTTP / HTTPS / SOCKS5 独立代理 |
| **资源占用** | 适配 Cloudflare 免费套餐 | 最低 256 MB 内存（推荐 512 MB） |
| **跨模式迁移** | 加密 JSON 备份与还原（与 Docker 双向兼容） | 加密 JSON 备份与还原（与 Cloudflare 双向兼容） |

> 完整能力差异请参阅 [双运行时兼容性矩阵](./docs/runtime-compatibility.md)。

---

## 系统架构

```mermaid
flowchart LR
  subgraph Client["Web 控制台"]
    UI["React 19 + Vite SPA"]
  end

  subgraph Runtimes["双原生运行时"]
    CF["Cloudflare Worker<br/>(Static Assets + D1 + Cron)"]
    DK["Docker Standalone<br/>(Node 22 + node:sqlite + Proxy)"]
  end

  subgraph Core["共享 Web-Standard 核心层"]
    API["Hono REST API 与业务服务<br/>(同步 · 账单 · 监控 · 作业)"]
    SEC["Web Crypto 安全层<br/>(AES-256-GCM · PBKDF2 · SSRF 防护)"]
    FLY["统一 Fly.io 客户端<br/>(Machines · Deployments · Billing · PromQL · Logs)"]
  end

  subgraph Upstream["Fly.io 上游服务"]
    UP["api.machines.dev · api.fly.io · fly.io"]
  end

  UI --> CF
  UI --> DK
  CF --> API
  DK --> API
  API --> SEC
  API --> FLY
  FLY --> UP
```

---

## 核心功能

### 多账号与组织管理
- **静态加密凭据库**：所有 Fly.io API Token 与代理密码均使用 **AES-256-GCM + HKDF** 派生密钥加密存储（支持密钥版本号）。
- **组织自动发现与去重**：融合 `/v1/tokens/current` 与 GraphQL `rawSlug`，彻底避免 `personal` 别名导致的重复组织与账单 404 问题。
- **严格传输隔离**：Docker 模式支持按账号绑定独立代理；Cloudflare 模式对非直连代理直接返回 `PROXY_UNSUPPORTED`，绝不静默回退直连。

### 应用、机器与基础设施运维
- **增量哈希同步**：通过 SHA-256 快照比对跳过未变更的数据库写入，有效保护 Cloudflare Free 每日 D1 写入配额。
- **完整 Machine 生命周期**：支持 `start`、`stop`、`restart`、`suspend`、`cordon`、`uncordon` 以及租约保护配置更新（`fly-machine-lease-nonce`）。
- **周边资源总览**：Volumes 与快照、IP 分配、TLS 证书、Managed Postgres 集群、Secrets 元数据（永不展示明文）。
- **自动脱敏日志轮询**：基于游标分页的 HTTP 应用日志查询，内置 Token 与敏感字段自动脱敏。

### 部署、账单与可观测性
- **官方 Deployments API**：支持 GitHub 分支/提交与 OCI 镜像触发部署，内置单应用部署互斥锁与上一版本镜像快照记录。
- **官方账单与额度预测**：实测验证的 `fly.io/api/v1/organizations/{raw_slug}/billing` 接口，内置版本化套餐策略引擎（`2026-12`）、月末费用预测、软预算告警，并优雅兼容 `202 pending` 异步用量聚合状态。
- **按需 Prometheus 监控**：基于 `api.fly.io/prometheus/{org}` 的自适应步长 PromQL 查询，实测覆盖 CPU、内存、网络收发与边缘 HTTP 请求。
- **持久化作业与多渠道告警**：基于租约与崩溃恢复的持久化队列、幂等键保护，支持 Telegram、Discord、企业微信、Webhook（SSRF 防护）及站内通知。
- **白名单 API Explorer 与自监控**：默认只读的已核验 Fly.io 接口调试台、实时运行时诊断面板与跨运行时加密备份恢复。

---

## 快速开始

### 方式一：Docker Standalone（推荐自托管 VPS / 需要代理场景）

```bash
# 1. 克隆项目并准备环境变量
git clone https://github.com/silentely/fly-monitor.git
cd fly-monitor
cp .env.example .env

# 2. 生成强随机密钥（>= 32 字符）并写入 .env
openssl rand -hex 32   # -> MASTER_ENCRYPTION_KEY
openssl rand -hex 32   # -> SESSION_SECRET
openssl rand -hex 32   # -> BOOTSTRAP_TOKEN，仅首次初始化使用

# 3. 构建并启动容器
docker compose up -d --build
```

验证服务状态：

```bash
curl http://localhost:8080/healthz
curl http://localhost:8080/readyz
```

浏览器打开 **`http://localhost:8080`**，输入初始化令牌并创建管理员账号。完成后移除令牌配置。

---

### 方式二：Cloudflare Native（Workers + Static Assets + D1）

> **前置要求**：Node.js `>= 22.13`、`pnpm 10+`，以及已登录的 [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/)（`npx wrangler login`）。

```bash
# 1. 安装依赖并构建全部包与前端静态资源
pnpm install --frozen-lockfile
pnpm run build

# 2. 创建 Cloudflare D1 数据库
npx wrangler d1 create fly-monitor
# 在 wrangler.jsonc 中将 DB 指向新数据库，并替换 CACHE 的 KV 命名空间 ID 或移除该绑定。

# 3. 将 SQL 表结构迁移应用至远端 D1
npx wrangler d1 migrations apply fly-monitor --remote

# 4. 部署 Worker、静态资源与定时触发器
npx wrangler deploy

# 5. 配置加密运行时密钥（切勿提交至 Git）
npx wrangler secret put MASTER_ENCRYPTION_KEY
npx wrangler secret put SESSION_SECRET
npx wrangler secret put BOOTSTRAP_TOKEN
```

将下列示例域名替换为实际 Worker 域名。

```bash
curl https://your-worker.your-subdomain.workers.dev/healthz
curl https://your-worker.your-subdomain.workers.dev/readyz
```

在浏览器中打开 Worker URL，输入初始化令牌并创建管理员账号。完成后移除该令牌。

---

## 关键配置项

| 变量名 | 是否必填 | 适用模式 | 说明 |
|---|---|---|---|
| `MASTER_ENCRYPTION_KEY` | **必填** | 全部 | 主加密密钥（至少 16 字符，推荐 32 字节 hex），用于 AES-256-GCM 凭据与备份加密。**还原旧备份时需要原密钥。** |
| `SESSION_SECRET` | **必填** | 全部 | HMAC-SHA256 会话 Cookie 签名密钥（至少 16 字符，推荐 32 字节 hex）。 |
| `BOOTSTRAP_TOKEN` | 仅首次初始化必填 | 全部 | 单独生成的一次性管理员初始化令牌，至少 32 字符。 |
| `PORT` | 可选 | Docker | HTTP 监听端口（默认 `8080`）。 |
| `DATA_DIR` | 可选 | Docker | SQLite 持久化存储目录（默认 `/data`）。 |
| `NODE_OPTIONS` | 可选 | Docker | 低内存容器堆上限（Docker 镜像默认 `--max-old-space-size=160`）。 |
| `DB` / `ASSETS` | **必填** | Cloudflare | `wrangler.jsonc` 中的 D1 数据库与静态资源绑定。 |
| `CACHE` / `BACKUPS` | 可选 | Cloudflare | `wrangler.jsonc` 中的可选 KV 缓存和 R2 绑定。加密备份以 JSON 文件下载。 |

> **说明**：Telegram（`botToken` / `chatId`）、Discord、企业微信与 Webhook 等通知渠道凭据均在 Web 控制台（**任务与自动化 → 通知渠道**）中配置并加密落库，**不是**环境变量。详见 [通知渠道与 Telegram 配置指南](./docs/notifications.md)。

---

## 文档导航

| 分类 | 文档链接 |
|---|---|
| **部署与运维** | [Cloudflare 原生部署指南](./docs/deployment-cloudflare.md) · [Docker 单容器部署指南](./docs/deployment-docker.md) · [加密备份与跨运行时迁移](./docs/backup-and-restore.md) |
| **架构设计** | [架构总览](./docs/architecture.md) · [ADR-0001 双运行时决策](./docs/adr/0001-dual-runtime-architecture.md) · [双运行时兼容性矩阵](./docs/runtime-compatibility.md) |
| **Fly.io 集成** | [API 覆盖与真实实测矩阵](./docs/api-coverage.md) · [账单规则引擎与精度说明](./docs/billing.md) |
| **安全与性能** | [通知渠道与 Telegram 配置指南](./docs/notifications.md) · [安全与加密隔离模型](./docs/security.md) · [性能与内存验收报告](./docs/performance.md) · [故障排查手册](./docs/troubleshooting.md) · [设计系统规范](./DESIGN.md) |

---

## 本地开发与校验

```bash
pnpm install --frozen-lockfile
pnpm run build          # 编译全部 packages、前端 SPA 及 Worker/Standalone 应用
pnpm test               # 运行 Vitest 单元与集成测试
pnpm run typecheck      # 全工作区严格 TypeScript 类型检查
pnpm run test:perf      # 本地 SQLite 与缓存性能基准测试
```

---

## 开源许可

本项目采用 [MIT License](./LICENSE) 开源发布。允许使用、修改、分发及商用，但须保留原作者版权声明及许可声明（署名）。
