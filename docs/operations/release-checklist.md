# 生产发布验收清单

本清单把「已在本仓库 WSL 环境验证」与「必须在目标主机、真实 Provider 和真实数据上完成」分开。只有第 2 节的所有门槛都有可复核证据，才可把当前候选称为正式生产交付；第 1 节的本地结果不能替代第 2 节。

## 1. 当前状态

| 门槛 | 状态 | 证据 |
| --- | --- | --- |
| 工作区 `pnpm check`、Gateway build、standalone deploy | 通过（WSL） | 类型检查、构建与 `deploy --prod --legacy` 均成功 |
| Rust workspace `cargo test --locked --workspace` | 通过（WSL） | Bash 109、Engine 26、Sandbox 6、文档 2，共 143 项 |
| Gateway 全套测试（含 `QORKBOT_NATIVE_INTEGRATION=1`） | 通过（WSL） | 54 个文件、670 项，434.83 秒；覆盖 Worker/Supervisor/Engine、Receipt、恢复、备份/恢复 |
| `pnpm check` 与 SDK 测试 | 通过（WSL） | `CHECK_EXIT=0`；`@qorkbot/sdk` 9/9 |
| 锁文件一致性 | 通过（WSL） | `pnpm install --frozen-lockfile` 判定 lockfile up to date |
| Mutation / ACK / Receipt 恢复聚焦套件 | 通过（WSL） | 37/37，含 SQLite 与 Receipt spool 多阶段 SIGKILL |
| 备份 / 恢复聚焦套件 | 通过（WSL） | 43/43，应用层清单、安装器与恢复状态 |
| 受限 systemd + 真实 ext4 project quota + 真实 Write/Receipt 冒烟 | 通过（WSL） | `scripts/deploy-smoke.sh`：探针 `verified:true`、`workspaceQuotas.verified:true`、`write` 成功、Receipt adopted/spool deleted、`target.txt=after` |
| CI 定义 | 已定义，未在 GitHub Actions 运行 | `.github/workflows/ci.yml` 依次执行 install/build/check/test |
| 目标主机 preflight | 未执行 | WSL 原生环境 5 项 FAIL；loop ext4 + linger 正向对照仅 AppArmor FAIL，证明其余检查可用 |
| 真实生产 Provider / 模型 / 预算 | 未通过 | 默认 DeepSeek smoke 曾返回 HTTP 402；需按发布配置重新验证 |
| 目标机 systemd 安装、重启、AppArmor enforced | 未执行 | 只有 WSL 受限 `systemd-run` 证据 |
| 异机 Restore 演练 | 未执行 | 只有同机聚焦测试与离线安装器测试 |
| 完整 Profile 72 小时长稳 | 未执行 | 现有长稳仅覆盖只读工具且多次中止，不能计通过 |

## 2. 目标主机验收

### 2.1 主机基线

- Ubuntu 26.04 LTS、systemd 259 或经验证的等价版本，cgroup v2 统一层级并委派 `cpu`/`memory`/`pids`。
- AppArmor 内核启用且生产 profile 处于 enforced；不能以 `N`/`unconfined` 主机放行。
- 4C/8G、本地 SSD 的参考硬件；数据目录与 Bot workspace 位于本地 ext4。
- 已安装 `bubblewrap`、`e2fsprogs`、`quota`、`util-linux`。
- 已为服务账户执行 `loginctl enable-linger` 并启动 `user@<uid>.service`。

### 2.2 Preflight

```bash
sudo install -d -o qorkbot -g qorkbot -m 0700 /var/lib/qorkbot
sudo bash deploy/linux/host-preflight.sh /var/lib/qorkbot
```

所有必需项必须为 `PASS`。创建并配额化第一个 Bot workspace 后，再带 workspace 参数复跑：

```bash
sudo bash deploy/linux/host-preflight.sh /var/lib/qorkbot /var/lib/qorkbot/workspaces/demo-bot qorkbot
```

记录完整输出与主机信息（`uname -a`、`systemctl --version`、`aa-status`、`findmnt`）作为验收证据。

### 2.3 安装与启动

按 [Linux systemd 部署参考](deployment-systemd.md) 构建 standalone release、安装 unit 与 `runtime.env`，然后：

```bash
sudo systemd-analyze verify /etc/systemd/system/qorkbot-gateway.service
sudo systemd-analyze security --offline=yes /etc/systemd/system/qorkbot-gateway.service
sudo systemctl daemon-reload
sudo systemctl enable --now qorkbot-gateway.service
sudo systemctl status qorkbot-gateway.service
curl -fsS http://127.0.0.1:4317/health/ready
sudo journalctl --namespace=qorkbot -u qorkbot-gateway.service --no-pager -n 50
```

验收点：readiness 返回 200；日志出现 `gateway.capability.probe.completed`，`verified:true`；若启用 mutation，另有 `workspaceQuotas.verified:true` 与预期的 `checkedBotCount`。`systemd-analyze security` 的 exposure 分数与任何本地偏差都要记录。

### 2.4 Workspace 项目配额

对每个新建 Bot 的空 workspace 执行：

```bash
sudo deploy/linux/provision-workspace-quota.sh \
  <bot-id> /var/lib/qorkbot/workspaces/<bot-id> <project-id> <hard-bytes> <hard-inodes>
```

验收点：脚本输出 `filesystem=ext4`；`/etc/qorkbot/project-quotas.tsv` 含对应行；`lsattr -pd` 显示继承 `P` 标志；`stat -f` 暴露配置的块/inode 上限；重启 Gateway 后能力探针 `workspaceQuotas.verified:true` 且 `checkedBotCount` 等于启用 Bot 数。配额目录必须保持 `root:qorkbot 0750`，清单文件 `0644`。

### 2.5 真实 Provider

使用与发布完全一致的 `/etc/qorkbot/config.yaml`、模型和凭据：

```bash
sudo -u qorkbot env MODEL_MAX_RESERVATION_MICROS=1000000 \
  pnpm --filter @qorkbot/gateway provider:smoke
```

验收点：不再出现 HTTP 402/401/429；客户端 SSE 回复与持久化 Assistant 消息一致；Token/费用入账；预算状态符合预期；确认账号归属、配额、计费与支持路径。保留 smoke 输出的模型路由、Run ID 与用量，不记录提示、回复正文或密钥。

### 2.6 真实工具链路

在真实 Bot 上通过 Client API 提交一条明确要求写入的消息，使用具有 `client` 角色和该 Bot scope 的密钥：

```bash
curl --fail-with-body -sS http://127.0.0.1:4317/api/bots/<bot-id>/messages \
  -H "Authorization: Bearer $QORKBOT_CLIENT_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: acceptance-write-$(date +%s)" \
  --data '{"message":"创建 acceptance.txt，内容为 after。","expectedHistoryRevision":1}'
```

验收点：Run 终态 `completed`；`tool_calls` 有 `write`/`edit` 且 `succeeded`；`execution_instances.outcome=succeeded`、`effect_status=confirmed`；`execution_receipts.adopted_at` 与 `spool_deleted_at` 非空；目标文件内容正确；工作区配额未越界；进程表无残留 Worker/Supervisor/Engine。Bash 执行还需单独验证副作用、超时、取消和 Manual Review 分支。

### 2.7 重启与崩溃恢复

- 在 Run 执行中 `systemctl stop qorkbot-gateway.service`，确认 90 秒内退出且无残留子进程；重启后 Run 不重复生效，未决执行进入预期终态或 `manual_review`。
- 在写入数据库/Receipt 的关键阶段做一次受控 SIGKILL（仅验收环境），重启后核对 Store 完整性、Receipt 采纳顺序与 spool 清理；不得跳过 `manual_review`。
- 核对 `ops-status`：系统模式、未决 Run、未知用量、Alert、WAL 与可用空间均符合预期。

### 2.8 异机备份 / 恢复

1. 在源主机执行 `pnpm admin "$SOCKET" backup <外部目录>/<backup-id>`，确认清单校验通过并记录 backup ID。
2. 将备份复制到第二台主机；按 [Backup operations](../../apps/gateway/docs/operations/backup.md) 停止目标 Gateway，执行 `pnpm restore <backup> --workspace-root <目标根>`。
3. 启动后确认 Restore Quarantine：Client HTTP 不可用，Admin 可查看 `restore-runs`。
4. 逐条 `resolve-restore-run` 后执行 `resume-restore`，确认审计记录、Data Epoch、队列中止与 `manual_review` 行为正确。
5. 保留 `.previous` 路径直到验收完成；记录恢复前后文件哈希、数据库完整性与 Bot 配置差异。

### 2.9 72 小时长稳

使用发布配置与完整能力 Profile，在参考主机运行 72 小时，至少覆盖 HTTP 准入、真实 Read/Glob/Grep、Write/Edit、Bash、Receipt 采纳/清理、上下文轮换与备份/告警后台任务。验收点：

- 报告有 `start` 与 `completed` 终态，窗口连续且无缺失；
- 所有执行关闭、Receipt 采纳、spool 清理与所有权不变量通过；
- 无进程/临时文件/挂载残留，磁盘、WAL、数据库增长在容量预算内；
- 延迟与事件循环数据随报告归档；按当前方向不再为 P95 继续优化，但异常必须记录并评估是否阻断。

## 3. 不能据此声称

- 不能把 WSL 的受限 `systemd-run`、Mock Provider 或只读长稳当作目标主机、真实 Provider、AppArmor enforced 或完整 Native Profile 验收。
- 不能在异机 Restore、跨主机网络存储、强制 AppArmor 和完整故障矩阵未验证时声称生产级恢复能力。
- 不能在目标机配额、真实计费/预算和 72 小时全能力长稳未完成时声称「正式交付」。
- 备份归档未加密；备份保留需人工审计裁剪；Schema 回滚兼容性未建立。

## 4. 回滚

升级前保留停止状态的 Data Directory 副本与上一版 release。升级时构建到新的版本目录，原子切换 `/opt/qorkbot/current`，启动后检查 readiness、日志、数据库完整性与 Bot/Job 状态。回滚时停止服务，切回上一版 release 与匹配的数据副本；不要用旧二进制直接打开已被新版本迁移的数据库。恢复失败时保留 `.previous` 路径和 Restore journal，按审计流程处理。
