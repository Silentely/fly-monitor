# 通知渠道与 Telegram 配置指南（Notification Channels）

Fly Monitor 支持通过 **Telegram、Discord、企业微信（WeCom）、通用 Webhook 与站内通知（In-App）** 推送运维告警与镜像更新通知。

> [!IMPORTANT]
> **通知渠道凭据不是环境变量。**
> Telegram 的 `botToken`、`chatId` 以及 Discord / 企业微信 / Webhook 的 URL **不需要**也不应该写入 `.env` 或 Cloudflare Worker 环境变量。所有通知渠道均在 **Web 控制台**（或通过鉴权 REST API）配置，并使用 `MASTER_ENCRYPTION_KEY` 以 **AES-256-GCM + HKDF-SHA256** 加密后存储在数据库 `notification_channels.config_enc` 字段中。

---

## 1. Telegram 完整配置指南（推荐）

以下为从零创建 Telegram Bot 到接收真实 Fly.io 镜像更新通知的完整路径。

### 第一步：通过 `@BotFather` 获取 `botToken`

1. 在 Telegram 中搜索并打开官方机器人 **`@BotFather`**。
2. 发送 `/newbot`，按提示输入：
   - Bot 显示名称（例如 `Fly Monitor Alerts`）
   - Bot 用户名（必须以 `bot` 结尾，例如 `my_fly_monitor_bot`）
3. 创建成功后，`@BotFather` 会返回一段 HTTP API Token，格式类似：
   ```text
   123456789:ABCdefGHIjklMNOpqrsTUVwxyz0123456789
   ```
   > Fly Monitor 会在保存时校验 `botToken` 格式（非空、不含空格且包含 `:`）。

### 第二步：获取 `chatId`

- **接收私聊通知（个人账号）**：
  1. 先在 Telegram 中搜索你刚创建的 Bot，点击 **Start**（发送 `/start`）。**如果不先激活对话，Telegram API 会拒绝 Bot 主动向你发消息。**
  2. 向 `@userinfobot` 或 `@RawDataBot` 发送 `/start`，记录返回的纯数字 `Id`（例如 `123456789`）；
  3. 或者给你的 Bot 随便发一条消息后，在浏览器或终端访问：
     ```text
     https://api.telegram.org/bot<你的BOT_TOKEN>/getUpdates
     ```
     在返回的 JSON 中找到 `result[].message.chat.id`。如果 Bot 已设置接收更新的 Webhook，Telegram 不会通过 [`getUpdates`](https://core.telegram.org/bots/api#getupdates) 提供更新。
- **接收群组 / 超级群组通知**：
  1. 将你的 Bot 拉入目标群组，并在群组中发送一条消息（如 `/start@你的bot用户名`）。
  2. 访问上述 `getUpdates` 接口，读取群组的 `chat.id`（超级群组通常以 `-100` 开头，例如 `-1001234567890`）。

### 第三步：在 Fly Monitor 网页中添加 Telegram 渠道

登录 Fly Monitor Web 控制台，进入左侧导航 **任务与自动化（Jobs & Automation）**，有两种入口（任选其一）：

- **方式 A：快捷配置（推荐）**
  - 打开 **自动化规则（Automation Rules）** 页签。
  - 若当前尚未配置已启用的 Telegram 渠道，页面顶部会自动显示 **快捷配置：Telegram 通知渠道（Quick Setup: Telegram Notification Channel）** 卡片。
  - 填写 **渠道名称**（默认 `Telegram Alerts`）、**Telegram Bot Token** 与 **Telegram Chat ID**，点击 **保存 Telegram 渠道（Save Telegram Channel）**。
- **方式 B：通知渠道管理页**
  - 打开 **通知渠道（Notification Channels）** 页签。
  - 填写 **渠道名称**，**渠道类型** 选择 **Telegram Bot**，填入 **Telegram Bot Token** 与 **Telegram Chat ID**，点击 **添加渠道（Add Channel）**。

### 第四步：测试发送

1. 切换到 **通知渠道（Notification Channels）** 页签。
2. 点击刚创建的 Telegram 渠道右侧的 **测试发送（Test Send）** 按钮（仅测试该单个渠道，且自动跳过冷却时间）；也可点击页面右上角的 **测试通知（Test Notify）** 向全部已启用渠道发送测试消息。
3. 验证结果：
   - **成功**：Telegram 会收到简体中文 HTML 排版测试通知，第一行显示 `ℹ️ Fly Monitor · 测试通知`。列表中「上次发送（Last Sent）」更新，「最近错误（Last Error）」显示 `—`。
   - **失败**：系统不会静默吞错，会在列表「最近错误」及 `GET /api/v1/notifications/logs` 中记录失败状态与脱敏后的原因（常见原因：未先向 Bot 发送 `/start`、Chat ID 填错、Bot Token 无效、或服务器无法访问 `api.telegram.org`）。

### 第五步：关联镜像更新检测规则，接收真实镜像更新通知

1. 切换到 **自动化规则（Automation Rules）** 页签。
2. 在新建规则表单中配置：
   - **规则名称**：例如 `核心服务镜像更新检测`
   - **规则类型**：选择 **镜像更新检测（`auto_image_update`）**
   - **执行模式**：
     - **仅通知（`notify_only`，默认·安全）**：检测到远端 OCI / Fly Registry 镜像 digest 变更时仅推送通知，不改动运行中的 Machines。
     - **自动滚动更新（`auto_update`）**：仅在显式将作用范围设为 **指定 App（`app`）** 并填写具体目标 App 后生效；已停止或 `auto-stop` 休眠的应用不会被强行拉起。
   - **作用范围**：选择「全部已启用账号下的 App」或「指定 App」（点击下方 App 标签可快速勾选）。
   - **检测周期**：支持 15 分钟 / 30 分钟 / 1 小时 / 6 小时 / 24 小时。
   - **去重冷却（秒）**：默认 `3600` 秒（1 小时），同一应用同一新 digest 在冷却期内不会重复刷屏。
   - **通知渠道**：
     - 可勾选一个或多个已配置的通知渠道；
     - **留空（不勾选）时自动路由**：系统会**默认优先推送到所有已启用的 Telegram 渠道**；若未配置 Telegram 渠道，则回退至其他已启用渠道或站内兜底通知。
3. 点击 **添加规则（Add Rule）** 保存。
4. 点击规则列表中的 **立即检测（Check Now）** 可立即执行一次真实检测，并在页面下方 **最近镜像检测明细（Recent Image Check Details）** 查看各应用的当前 digest、最新 digest 及通知结果。

在应用详情的 **部署记录** 中，可以保存 **镜像更新标签**，例如 `dev`、`stable` 或 `latest`。保存设置不会触发部署。手动拉取和定时检测都会优先按该标签检查当前镜像仓库。留空时，Fly Monitor 会沿用机器配置的标签，或从 Fly 返回的镜像信息及同一摘要的应用快照中恢复标签。找不到明确的标签时，检查会提示缺少镜像标签并停止。定时检测和手动拉取更新都优先直接查询源镜像仓库的 Registry HTTP v2 接口获取实时摘要，避免命中 Fly 远程服务对可变标签的旧缓存；当源仓库遇限流、鉴权受限或访问失败时，再回退到 Fly 远程镜像解析服务。只有摘要发生变化时才滚动更新。

Telegram 使用简体中文发送镜像更新提醒、自动更新成功或失败，以及应用已停止时跳过更新的消息。消息中的应用名、镜像地址、摘要、规则名和上游错误详情保留原文。

---

## 2. 其他通知渠道配置说明

所有渠道均在 **任务、自动化与通知（Operations）→ 通知渠道（Notification Channels）** 页签中配置。

| 渠道类型 | `channelType` | 必填配置字段 | 网页配置位置与说明 | 请求体格式 |
|---|---|---|---|---|
| **Telegram Bot** | `telegram` | `botToken`、`chatId` | 通知渠道页或自动化规则页快捷卡片；调用 `https://api.telegram.org/bot<token>/sendMessage` | `{ "chat_id": "...", "text": "ℹ️ <b>Fly Monitor · 测试通知</b>\n\n...", "parse_mode": "HTML", "link_preview_options": { "is_disabled": true } }` |
| **Discord** | `discord` | `webhookUrl` | 在 Discord 频道设置 → 整合 → Webhooks 复制 Webhook URL 填入「Webhook 地址」 | `{ "content": "**[LEVEL] Title**\nBody" }` |
| **企业微信（WeCom）** | `wecom` | `webhookUrl` | 在企业微信群中添加自定义群机器人，复制 Webhook URL 填入「Webhook 地址」 | `{ "msgtype": "text", "text": { "content": "[Fly Monitor] Title\nBody" } }` |
| **通用 Webhook** | `webhook` | `webhookUrl` | 填入可公开访问且支持 JSON `POST` 的接收端 URL | `{ "source": "fly-monitor", "eventType": "...", "severity": "...", "title": "...", "body": "...", "timestamp": "..." }` |
| **站内通知（In-App）** | `in_app` | 无 | 无需凭据或 URL，记录直接写入 `notification_logs`。未指定渠道且没有符合条件的已启用渠道时，系统写入站内未读记录 | 数据库 `notification_logs` 记录 |
| **Email（预留）** | `email` | — | 数据库与类型枚举已预留，当前版本尚未内置 SMTP 投递器与前端配置入口，请使用上述渠道 | 暂未启用 |

---

## 3. 脚本化 / API 配置（可选）

脚本可以用 `admin` 或 `operator` 签发且包含 `write` 作用域的 Fly Monitor API Token 创建和测试通知渠道。

```bash
# 将 FM_API_TOKEN 设置为当前实例签发的 Token，再创建 Telegram 通知渠道
curl -X POST http://localhost:8080/api/v1/notifications/channels \
  -H "Authorization: Bearer ${FM_API_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Ops Telegram",
    "channelType": "telegram",
    "config": {
      "botToken": "123456789:ABCdefGHIjklMNOpqrsTUVwxyz",
      "chatId": "-1001234567890"
    },
    "cooldownSec": 300
  }'

# 测试单个渠道（传入上一步返回的 channel id）
curl -X POST http://localhost:8080/api/v1/notifications/test \
  -H "Authorization: Bearer ${FM_API_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"channelId": "ntf_..."}'
```

相关接口一览：
- `GET /api/v1/notifications/channels`：列出已配置渠道（仅返回元数据与 `last_sent_at` / `last_error`，**不返回**明文凭据）
- `POST /api/v1/notifications/channels`：新建通知渠道
- `DELETE /api/v1/notifications/channels/:id`：删除通知渠道
- `POST /api/v1/notifications/test`：发送测试通知（可选 `channelId` 指定单渠道）
- `GET /api/v1/notifications/logs`：查看最近 100 条通知投递日志（含 `sent` / `failed` / `unread` 与脱敏后的 `error_message`）

---

## 4. 凭据安全、SSRF 防护与失败处理

- **静态加密存储**：所有通知渠道的 `botToken`、`chatId`、`webhookUrl` 在入库前均使用 `MASTER_ENCRYPTION_KEY` + HKDF-SHA256 派生密钥经 **AES-256-GCM** 加密保存至 `notification_channels.config_enc`（前缀 `v1:`），前端页面与列表 API 均不展示明文。
- **日志与错误脱敏**：内置 `redactSensitiveText` 脱敏器会自动屏蔽 `/bot<id>:<token>`、Bot Token、Bearer / FlyV1 Token 及密码字段。即使 Telegram 或 Webhook 上游不可达或返回错误，系统也会先对错误信息脱敏，再将其保存或返回。
- **SSRF 防护**：Discord、企业微信与通用 Webhook 的 URL 在创建与发送阶段均通过 `assertSafeExternalUrl` 校验，拦截回环地址（`127.0.0.1` / `localhost`）、RFC1918 内网地址、链路本地地址与云元数据地址（如 `169.254.169.254`）。
- **超时、失败留痕与冷却去重**：
  - 所有外部渠道请求均设置 `10s` 超时；网络异常或 HTTP 状态码 `>= 400` 时会明确记录 `failed` 日志并更新渠道的 `last_error`。
  - 同一渠道同一 `dedupKey` 在冷却窗口内（渠道默认 `300s`，镜像更新规则默认 `3600s`，`recovery` 恢复类事件不受冷却限制）自动去重抑制。
- **备份与迁移**：通知渠道配置（加密密文）会随加密备份文件一并导出；跨运行时还原时需使用相同的 `MASTER_ENCRYPTION_KEY`，详见 [加密备份与跨运行时迁移](./backup-and-restore.md) 与 [安全模型](./security.md)。
