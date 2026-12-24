# QorkBot

## 当前架构与进度

当前工作区包含 Gateway、`apps/web` React Web 客户端、公开契约和 SDK，命令行通过根目录脚本提供。最新组件图见[产品架构](docs/architecture/overview.md)，实现边界见 [Gateway 架构](docs/architecture/gateway.md)，后续工作见[行动计划](docs/plans/action-plan.md)。开发约定见 [AGENTS.md](AGENTS.md)。

2026-12-20 在 WSL 启用原生集成后，Gateway 全量测试 55 个文件、689 项通过。目标主机隔离、恢复和长期运行仍需发布验收。下方保留早期实施说明。

QorkBot 是一个以插件组织能力、使用原生工具执行并支持长期运行的 Agent 产品。产品规划包括 Gateway、Web、CLI 及共享客户端包。Gateway 是可独立部署的应用，控制平面采用 TypeScript、Cordis 与 SQLite，原生执行采用 Rust 与独立的 Node 绑定。

- [产品架构与目标目录](docs/architecture/overview.md)
- [Gateway v0.13 架构基线](docs/architecture/gateway.md)
- [Model Gateway v0.1 设计](docs/architecture/model-gateway-v0.1.md)
- [Model Gateway 符合性检查](docs/architecture/model-gateway-assessment.md)
- [实施行动方案](docs/plans/action-plan.md)
- [WSL 开发环境与初始化](docs/development/wsl.md)
- [Client API (A6)](docs/api/client-api.md)
- [Admin Unix Socket (A6)](docs/api/admin-socket.md)
- [A7 Control Plane 验收步骤与能力清单](docs/operations/a7-control-plane-acceptance.md)
- [Linux systemd 部署参考](docs/operations/deployment-systemd.md)
- [生产发布验收清单](docs/operations/release-checklist.md)
- [S1 WSL Spike](apps/gateway/docs/spikes/s1-wsl-environment.md)

当前工作区已完成 A0 工程基线和 A1 最小 Gateway；A2 Store 与迁移核心、A3 Bot / Admission / Claim / Settlement、A4 Context / Provider Invocation / 预算持久化、A5 Agent Loop / Mock 工具治理 / 取消与 Checkpoint 恢复已落地。启动时会在 readiness 开放前恢复已拥有的 Runs，并在开放后继续持久队列；未分发的模型请求可续跑，结果未知的已分发请求不会重发。Recovery Gate 现已采用经过验证的成功 Read-only Receipt，并可在取消意图、闭合 Launch Gate 和签名 not_started Receipt 齐备时安全中止；其他不确定的原生执行仍进入 ManualReview。AgentLoop 支持显式 sandboxed_read；独立 `sandboxed_mutation` 模式可在签名可写 Sandbox 探针通过后发布 Write/Edit，仍要求 Bot 权限、逐次 project-quota 与容量校验。已在 WSL 受限 systemd + 真实 ext4 project quota 下完成一次可复现的 Write/Receipt 冒烟；目标机配额部署及生产恢复验收尚未完成。

A6 已提供 scope 限制的 Client API 和本机 Unix Admin Socket。客户端使用 QorkBot 原生语义 `POST /api/bots/{botId}/chat`，发送 `message` 并直接读取 `reply`；Bot ID 从路径选择，历史修订和 Admission 由网关处理。packages/sdk/ 提供 Fetch HTTP 客户端、带幂等重试的消息提交和 SSE 续接；`chat()` 支持 `stream: true` 并通过 `onDelta` 消费 `reply.delta`，最终返回 `reply.completed` 的完整回复，也保留 `stream: false` 的 JSON 路径。根目录 pnpm client 提供基础 CLI。`apps/web` 提供参考 Claude Design 的 React 对话客户端：未选择 Bot 时显示门槛，侧边栏作为 Bot 选择器并承载创建入口，聊天通过 Vite `/api` 代理提交；设置中的流式输出默认开启并保存在浏览器本地，可关闭后等待完整 JSON 回复。开发服务器的回环 Admin 桥接支持设置模态框中的 Bot、模型网关、自动化、凭据和运维管理，详细边界见 [`apps/web/README.md`](apps/web/README.md)。A7 曾通过真实 deepseek Anthropic Messages Provider 验证客户端聊天请求与持久化回复一致；2026-12-11 以当前配置重验返回 HTTP 402，未产生模型文本或用量，因此当前凭据下的 Provider 回复尚未重新验收。真实入口子进程与文件 SQLite 已验收跨进程恢复已提交响应、输入快照、排队输入和 Ownership。可重复步骤与 Control Plane Only 能力范围见 docs/operations/a7-control-plane-acceptance.md。

Interval Job 的持久化、到期扫描、Admin Socket 管理接口及手动触发已进入 C1 初始实现；Gateway 单实例锁、持久 `ready` / `paused` 模式、运维状态、持久告警、版本化 Provider 用量/费用对账、临界磁盘空间 Admission 门控和 Linux systemd 参考部署资产已加入 C3/C6。Heartbeat 已支持持久调度、skip/coalesce、手动幂等与精确 Sentinel，但默认关闭且不带工具；备份/恢复、Restore Quarantine、受审计人工处置与 Approval 的核心路径已实现。目标主机部署、跨主机恢复演练、完整故障矩阵、预算上限策略与 Always On 长稳仍未验收。因此当前结论仍是 **Control Plane Only 开发候选**，不是 Always On 或 Native 发布验收。根配置默认关闭真实工具；仅显式设置 `tools.mode: sandboxed_read` 才会发布受限 Read、Stat、List、Glob、Grep 和 Bash。只有在专用验收环境显式设为 `sandboxed_mutation`，且签名可写 Sandbox 探针与 Control Plane 容量保护通过时，才会另外发布 Write/Edit；Bot 权限及每次执行的 project-quota/用量校验仍生效。该模式已在 WSL 受限 systemd + 真实项目配额下通过 Write/Receipt 冒烟，但目标机配额部署与 Native 发布验收仍未完成。

S1 已记录当前 Ubuntu 26.04 WSL 环境的能力与限制；网络命名空间和 AppArmor 等原生隔离条件未通过，因此根配置默认保持真实原生工具关闭；sandboxed_read 的显式开发模式不改变该发布结论。详细证据见 Spike 报告。systemd 文档目前是参考资产，目标主机的服务重启、N-1 迁移与 Restore 尚未验收；Web 与跨产品端到端验收仍按行动方案待实现。

在 WSL 2 Ubuntu 26.04 中直接打开当前工作区初始化，不需要复制项目：

```bash
bash scripts/install-toolchain.sh
bash scripts/doctor.sh
bash scripts/bootstrap.sh
```

原生 Read、Stat、List、Glob、Grep 与 Bash 默认不发布。需要在专用验收环境试用时，可在根 `config.yaml` 显式设置 `tools.mode: sandboxed_read`；Capability Resolver 随后发布只读工具，且 Bot 的权限策略仍必须分别明确允许对应工具。read 返回工作区内的 UTF-8 文本；stat 仅返回文件/目录类型和字节数；list 仅列出目录直接子项，按名称排序，最多返回 128 项，并跳过符号链接；glob 返回工作区相对路径，遵循忽略文件规则，不跟随符号链接，最多输出 128 条并扫描 4096 项；grep 使用正则搜索文本文件、跳过二进制文件，返回工作区相对路径/行号/匹配行；最多扫描 4096 个目录项和 8 MiB，最多返回 128 条命中，单行最多 8192 字节。需要验收受限写入时可设为 `tools.mode: sandboxed_mutation`；启动时签名可写 Sandbox 探针或 Control Plane 容量保护失败会关闭 Mutation，执行器还会要求 Bot/工作区 project-quota manifest 及用量余量校验，并且 Bot 权限策略必须明确允许 Write/Edit。此模式已在 WSL 受限 systemd + 真实 ext4 project quota 下通过真实 Write 冒烟；目标主机配额部署、AppArmor 强制与生产恢复验收仍未完成。以上模式均会执行隔离后的真实文件访问，不代表该宿主已通过 Native 发布验收。

Bot 的 `model` 字段可设为 `default` 或配置中的供应商模型 ID（例如 `deepseek/deepseek-flash`），不再添加 `yaml/` 前缀；`default` 路由到 `default_provider` 的 `default_model`。启动时从 `config.yaml` 创建默认 Logical Model `default` 及 YAML 管理的 Channel。模型供应商配置保存在仓库根目录 `config.yaml` 的 `providers` 映射中；每个供应商声明 API 地址、`api_mode`、`key_env`、模型清单和默认模型。真实供应商通过 `key_env` 从环境变量取密钥，并须设置正数 `MODEL_MAX_RESERVATION_MICROS`（USD 微美元）。管理员可按 Channel Model 配置不可变价格版本；有价格时记录标记为 estimated 的成本，没有价格时只记录 Token 用量，预算状态保持 unknown 且不会自动重发。同一 Run 首次成功后会在 Checkpoint 固定所用 Channel Revision，后续工具循环保持渠道亲和；被停用或失效时不会静默改走其他渠道。支持的 `api_mode` 包括 `chat_completions`、`responses`、`anthropic_messages` 和 `google_generate_content`。YAML 供应商会同步成持久化的 Channel Revision 与 Logical Model；修改配置会追加新版本，移除配置会停用对应 YAML Channel。自定义 API 地址只能来自本地 YAML，Admin API 不允许写入。真实请求会发送被选中的上下文。Gateway 不再把任意 Bot 模型字符串直接当成供应商模型名。本项目不兼容旧 Provider/Channel 配置别名；新配置统一使用 Logical Model → Channel Model 映射。 设置至少 32 字节的 MODEL_STATE_ENCRYPTION_KEY 后，OpenAI Responses 才会保存并尝试续接加密 Provider State；仅在相同 Bot 上下文、渠道版本和规范历史前缀匹配时使用，其他情况退回 Gateway 的规范对话历史。状态默认 24 小时过期。

本地 Admin Socket 提供 `/api/model-gateway/logical-models`、`/api/model-gateway/channels`、`/api/model-gateway/channel-models`、`/api/model-gateway/logical-models/{id}/routing` 和 `/api/model-gateway/channel-models/{id}/pricing` 管理接口，创建 Channel Model 前先创建 Logical Model 和 Channel。手动创建 Channel 的请求只接受协议 ID，不接受自定义 Base URL；YAML 管理供应商的远端 Channel 由本地配置指定 Base URL 与 `credentialRef`。Admin Socket 文件仅对当前 Linux 用户开放。

`pnpm dev` 启动本地最小 Gateway，默认只绑定 `127.0.0.1:4317`，配置读取仓库根目录 `config.yaml`；可在 `providers` 中声明多个供应商，并以 `default_provider` 选择默认供应商。供应商密钥通过各自的 `key_env` 环境变量提供。健康检查为 `/health/live` 和 `/health/ready`。收到 SIGINT/SIGTERM 时会尝试有序关停；相应退出码为 130/143，启动中断也会返回对应退出码。`pnpm build` 构建 Gateway；`pnpm test` 执行 Gateway 验收用例并纳入 CI。
