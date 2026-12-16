# A7 Control Plane 验收步骤与能力清单

本记录将当前 A7 验收与 P0-C 未完成项分开。结论只适用于单机 Gateway、SQLite、Mock 工具开发面及已配置的 Provider；不声明 Always On 能力。Native Read 有 WSL 集成证据，Native Write 另有受限 systemd + 真实项目配额的端到端冒烟证据，但两者都未完成目标主机、发布隔离与全能力长稳验收。

## 可重复验证

在 WSL 2 Ubuntu 中直接使用当前工作区：

```bash
cd /mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot
source "$HOME/.config/qorkbot/environment"
export MODEL_MAX_RESERVATION_MICROS="${MODEL_MAX_RESERVATION_MICROS:-1000000}"
pnpm --filter @qorkbot/gateway check
pnpm --filter @qorkbot/gateway test
pnpm --filter @qorkbot/gateway provider:smoke
```

Gateway 测试使用临时的真实文件 SQLite。`tests/gateway.test.ts` 的进程重启用例先创建 Bot、Admission 和 Claim，另写入一个模拟 Provider 响应已经提交、但 Run 尚未终结的 Checkpoint，并创建一个已到期 Interval Job；随后关闭 Store，启动 `src/main.ts` 子进程，以 readiness、SQLite 状态、公开消息、Job Run、终态事件和 Ownership 核验恢复。它同时覆盖已保存输入快照和排队输入，最后向真实子进程发送 SIGTERM。

Gateway 每次启动都会在 Store 初始化前对规范化数据目录取得 Linux OS `flock`。对应测试用符号链接路径别名验证第二实例被拒绝、首实例继续 Ready、正常停止后锁可重取，并确认过期锁文件文本不阻止启动。此实现依赖 Linux `flock` 和受支持的本地文件系统；不支持 Windows、网络文件系统或未经验证的文件系统。实例锁只防止并发 Gateway 写入；通用 Halt/Drain 状态机、外部维护 Intent 和启动时完整旧资源盘点仍未完成。

真实 Provider 冒烟请求需在本地 `config.yaml` 配置 `deepseek`，并由 `key_env` 指向当前用户环境中的 API Key；不要将密钥写入仓库或命令历史。Bot 模型使用供应商前缀，例如 `deepseek/<配置中模型 ID>`。`provider:smoke` 会建立临时数据目录、临时 Bot 与 Client Key，通过 QorkBot 原生 `POST /api/bots/:id/chat` 流式接口发送 `{message,requestId,stream:true}`，再把 `reply.delta` 拼接结果与 `reply.completed.reply` 及 SQLite 中已提交的 Assistant 消息逐字核对；退出时删除临时数据库。它只打印模型路由、Run ID、分段耗时和 token 用量/缓存计数，不打印提示、回复正文或密钥。设置 `QORKBOT_PROVIDER_SMOKE_MEMORY_CHARS=1..4000` 可在临时 Bot 中加入可信测试记忆，以测量跨轮稳定上下文的缓存命中；设置为 `0` 或省略时不注入记忆。此命令会产生真实 Provider 请求。2026-12-11 以当时的 DeepSeek 配置重验返回 HTTP 402；此前的成功结果不证明当前账户计费状态可用。测试套件本身不访问外网。

本机手动请求流程：

1. 在一个 WSL 终端运行 `pnpm dev`，确认 `/health/ready` 返回 200。
2. 在另一个终端设置 Admin Socket 路径并创建 Bot、签发限权 Client Key：

   ```bash
   SOCKET="$HOME/.local/share/qorkbot/dev/admin/control.sock"
   pnpm admin "$SOCKET" create-bot a7-smoke "A7 smoke" "$HOME/qorkbot-workspaces/a7-smoke" deepseek/deepseek-flash
   pnpm admin "$SOCKET" issue-key a7-smoke-client client a7-smoke
   ```

3. 将签发命令返回的 `apiKey` 读入 shell 变量，然后提交一条具有唯一幂等键的消息。Bot 首次投递的 `expectedHistoryRevision` 为 `1`：

   ```bash
   read -rsp "粘贴刚才 issue-key 返回的 apiKey: " QORKBOT_CLIENT_KEY; echo
   curl -sS -X POST http://127.0.0.1:4317/api/bots/a7-smoke/messages \
     -H "Authorization: Bearer $QORKBOT_CLIENT_KEY" \
     -H "Content-Type: application/json" \
     -H "Idempotency-Key: a7-smoke-$(date +%s)" \
     -d '{"content":"请用一句话确认网关模型可用。","expectedHistoryRevision":1}'
   ```

4. 用 `GET /api/bots/a7-smoke/runs` 和 `GET /api/bots/a7-smoke/messages` 检查终态及公开回复。不要重用幂等键来提交新的对话。

管理员可用 `pnpm admin "$SOCKET" ops-status` 查看 Readiness、持久系统模式、当前控制平面能力、未决 Run、未知 Provider 用量、SQLite/WAL 大小、可用空间、持久 Alert 与 Workspace 用量摘要。`pause-system` 会持久关闭新 Admission、Claim 与 Scheduler 扫描，重启后仍保持暂停；`resume-system` 恢复已排队工作。低于配置的最低空闲空间或容量探测失败会关闭 Readiness 并拒绝新 Admission/Claim；WAL 压力也有阈值门。当前状态投影仍不包含完整外部资源清点，也没有通用 Drain/Halt 生命周期，因此不能单独证明旧执行已关闭。

## Control Plane Only 能力清单

| 能力 | 当前结论 | 证据边界 |
| --- | --- | --- |
| Bot 配置、Client 身份与 Bot scope | 已实现并有 API/Admin Socket 测试 | 本机 Admin Unix Socket；Client HTTP 不授予管理员能力 |
| Admission 幂等、FIFO Claim、单 Bot Ownership 与 Settlement | 已实现并有持久 SQLite 测试 | 进程重启用例验证两个 Bot 的恢复和队列结算 |
| Provider 前缀模型路由和协议转换 | 通过 QorkBot 原生 SSE Client API 发起并验证 | `provider:smoke` 调用 `/api/bots/:id/chat`，将 `reply.delta` 与最终回复逐字比较；供应商协议只在 Gateway 内部转换 |
| Mock 工具治理 | 开发验收可用 | 仅确定性 Mock；不得据此声明真实执行能力 |
| 活跃 Run 恢复 | 无原生 Execution 的已覆盖分支可用 | 已验证已提交响应、运行快照、队列；未知的已分发模型请求不会自动重发 |
| SSE 持久事件重放及授权撤销 | 已实现并持续扩展 | 覆盖续传、慢消费者、权限撤销、连接上限和失效游标；客户端需按事件 ID 去重，压力与目标部署验收仍未完成 |
| 原生 Read/Stat/List/Glob/Grep | 仅显式开发模式可启用 | 当前 WSL 有真实 Worker/Supervisor/Engine 集成证据；默认为 Mock，未完成目标主机、全故障恢复、发布隔离和性能验收 |
| 原生 Write/Edit/Bash | 需显式 `tools.mode: sandboxed_mutation`；Mutation 链路已有 WSL 冒烟 | 受限 systemd + 真实 ext4 project quota 下真实 `write`、Receipt adoption/spool 清理与文件内容校验通过；Bash 副作用/恢复、目标机 AppArmor enforced、全能力 72 小时与发布隔离验收仍未完成 |
| Interval Job 与 Heartbeat | 部分实现 | 持久调度、skip/coalesce、手动幂等、进程恢复及 Heartbeat 精确 Sentinel 已有覆盖；Heartbeat 默认关闭且无工具，C1 运行边界尚未整体验收 |
| 备份/恢复、Recovery Review、Approval 与预算对账 | 核心路径已实现，P0-C 未完成 | 已有审计备份、Restore Quarantine、受审计处置、持久审批与 Provider 用量/费用对账；目标部署、完整恢复故障矩阵、预算上限和 Always On 长稳仍待验收 |

**候选判断：Control Plane Only 开发候选。** 它不等价于 P0 发布验收。要升级为 Always On 或 Native Profile，必须先完成行动方案所列恢复、运维、性能、长稳与对应原生隔离验收。
