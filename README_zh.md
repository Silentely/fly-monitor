# Fly Monitor（简体中文）

生产级、轻量化、自托管的 **Fly.io 多账号与多组织监控运维管理平台**。

## 两种正式部署模式

1. **Cloudflare Native**：`Workers + Static Assets + D1 + Cron Triggers`（KV/R2 可选），优先面向 Cloudflare 免费套餐设计。
2. **Docker Standalone**：单容器 Node.js 22 + 内置前端静态资源 + `node:sqlite` (WAL) + 有界内存缓存 + 持久化任务调度 + 独立网络代理（HTTP/HTTPS/SOCKS5）+ 可选 `flyctl` 适配器，面向 256MB 低内存容器优化。

明确不包含 Hybrid Mode、Companion Runtime 或强制外部数据库/Redis。

## 快速开始

### 本地开发 / Docker Standalone

```bash
pnpm install
pnpm run build
cp .env.example .env
docker compose up -d --build
```

访问 `http://localhost:8080` 完成首次管理员初始化。

### Cloudflare Native

```bash
pnpm install && pnpm run build:web
npx wrangler d1 create fly-monitor
# 将 database_id 填入 wrangler.jsonc
npx wrangler secret put MASTER_ENCRYPTION_KEY
npx wrangler secret put SESSION_SECRET
pnpm run cf:migrate:remote
pnpm run cf:deploy
```

## 文档导航

- [架构设计](./docs/architecture.md) · [ADR-0001](./docs/adr/0001-dual-runtime-architecture.md)
- [API 覆盖矩阵](./docs/api-coverage.md)
- [双运行时兼容性矩阵](./docs/runtime-compatibility.md)
- [Cloudflare 部署指南](./docs/deployment-cloudflare.md) · [Docker 部署指南](./docs/deployment-docker.md)
- [账单与套餐规则引擎](./docs/billing.md) · [安全与加密隔离](./docs/security.md)
- [性能与内存验收报告](./docs/performance.md) · [备份与跨运行时迁移](./docs/backup-and-restore.md)
- [设计系统 (DESIGN.md)](./DESIGN.md) · [故障排查](./docs/troubleshooting.md)
