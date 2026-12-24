# QorkBot 当前产品架构

SDK 的聊天与事件订阅共享跨块换行处理。Web 按需加载 Markdown 渲染和用量图表。心跳重叠时合并到最新到期时间，其他运行占用 Bot 时延后。

容量恢复使用单个在途处理，关闭时等待其退出。

事件流按连接的实际写入时间发送保活。

SSE 背压队列使用游标和周期压缩处理小增量。

WebSocket 响应分块发送并等待背压，断线时释放响应流。

Gateway 调度按到期时间和 ID 轮转扫描；Bot 队列异步派发，各 Bot 内仍串行执行。持续到期的心跳不会长期占据扫描批次。

Bot 列表批量读取运行状态，模型上下文按完整轮次二分裁剪。

列表查询复用全局资源快照；任务准入始终执行实时资源检查。

本地记忆整理支持按 Bot 隔离失败并轮转处理；迁移 050 增加后台扫描索引。

Agent 的 `shell` 在 Linux 沙箱中调用系统 `/bin/sh`，默认只挂载 Bot 的 `workspace/` 且断网，联网需要单次审批。显式配置 `tools.shellFilesystem: host` 后挂载完整宿主机文件系统（`sandboxed_mutation` 下可写，否则只读）。隔离不可用时拒绝执行。文件工具继续使用原生沙箱。自研 Bash 已从 Native Engine 和 Cargo 工作区执行链移除。

记忆工具为 `memory_read` 和 `memory_write`，默认分别查询全部范围和写入 Bot 范围。全局写入和删除需要审批。

Bot 删除会移除没有运行引用的任务，停用其余任务和心跳，移除专属访问范围；审计、运行和回执历史保留。迁移 042–043 修复旧删除留下的活动资源和无引用任务。

每个 Bot 独立配置只读、标准或信任模式。规则按硬禁止、deny、ask、allow、默认模式的顺序判断。运行中权限收紧立即生效。抓页请求固定使用校验后的地址，管理桥接要求同源 JSON 请求并携带每次启动生成的桥接令牌。

## 机器人记忆与管理权限

记忆权限通过 memory_read 和 memory_write 单独配置。全局修改和删除始终需要审批。迁移 039 为模型、渠道、映射、API 密钥和凭据引用增加 `deleted_at`。管理端删除会停用或撤销资源并从列表隐藏，保留审计与历史记录；删除渠道时还会清理其映射，并软删除仅由该渠道承载且未被使用的逻辑模型，共享模型和在用模型保留。恢复旧备份后须先运行迁移。

更新：2026-12-21。当前工作区包含 Gateway、`apps/web` React Web 客户端、Gateway Contracts 和 SDK。独立 CLI 应用仍属产品规划；目前命令行入口是根目录的脚本。

```mermaid
flowchart TB
    CLIENT["HTTP 客户端 / SDK / WebUI / client CLI"]
    ADMIN["本地 Admin CLI"]
    subgraph GW["Gateway · TypeScript / Cordis"]
        ACCESS["Client HTTP / SSE · Admin Unix Socket"]
        BOT["Bot Runtime · Admission / Ownership"]
        LOOP["Agent Loop · Context / Checkpoint"]
        MODEL["Model Gateway · Routing / Budget"]
        POLICY["Tool Policy · Approval"]
        PLUG["Plugin Tool Registry"]
        NATIVE["Native Execution · Worker / Supervisor"]
        OPS["Scheduler · Operations / Recovery"]
        WRITER["Storage Command Queue / Writer"]
        DB[("SQLite WAL · Durable State")]
        ACCESS --> BOT --> LOOP
        LOOP --> MODEL
        LOOP --> POLICY
        POLICY --> PLUG
        POLICY --> NATIVE
        BOT --> WRITER
        LOOP --> WRITER
        MODEL --> WRITER
        OPS --> WRITER
        WRITER --> DB
    end
    PROVIDER["External Model Providers"]
    SERVICES["Search / HTTP / MCP servers"]
    HOST["Host terminal sessions"]
    subgraph OS["Linux execution boundary"]
        ENGINE["Rust Engine · stdio JSONL"]
        FS["Workspace / private temporary filesystem"]
        ENGINE --> FS
    end
    CLIENT --> ACCESS
    ADMIN --> ACCESS
    MODEL <--> PROVIDER
    PLUG --> SERVICES
    PLUG --> HOST
    NATIVE --> ENGINE
```

## 工作区

| 路径 | 职责 |
| --- | --- |
| `apps/gateway/` | 可独立运行的 Gateway，含测试、原生工程和运维说明 |
| `apps/web/` | 以 Bot 为中心的 React 对话客户端。未选择 Bot 时显示门槛，侧边栏同时承担 Bot 选择与创建入口；通过 SDK 默认消费流式回复并在设置中提供可持久化的流式输出开关，关闭后等待完整 JSON 回复；以模态框和本机回环 Vite 桥接管理 Gateway 的 Bot、模型、自动化、凭据、运维与用量统计能力。用量统计使用 Recharts 展示请求与 Token 趋势、多币种费用，并可展开查看每条 Invocation / Attempt 的耗时、路由、用量与对账详情。 |
| `packages/gateway-contracts/` | 公开 API 类型与协议 |
| `packages/sdk/` | HTTP 客户端与 SSE 续接 |
| `apps/gateway/native/` | Rust Cargo workspace、Engine、Sandbox、Node 绑定及 Shell 相关 crate |
| `scripts/` | 开发、客户端、管理和发布脚本 |
| `deploy/` | Linux 服务、主机检查与部署参考资产 |
| `docs/` | 架构、计划、API、运维和开发文档 |

## 边界

- Bot 拥有权威对话；每个 Bot 同时最多拥有一个 Run。Gateway 持久化状态后发布事件。
- 模型调用经 Logical Model、Channel 和 Channel Model 路由，记录用量与预算。
- 用量查询保留估计、对账、仅 Token 和未知状态的区别；每条 Invocation 与 Attempt 的耗时由持久化时间戳计算，缺失结算时间时显示进行中，不推测为零。
- 插件注册搜索、抓页、Skill、MCP、Shell、记忆和任务控制工具。`web-search` 是独立 Cordis 插件，拥有 `web.search` 工具及其设置 API `/api/plugins/web-search/settings`；Gateway 仅提供通用插件 API 分发。搜索设置通过 Storage Write Command Queue 持久化到 `system_state` 并记录审计。
- Native 工具由 Worker 和 Supervisor 启动每次执行的 Engine。真实文件工具需通过隔离探针和容量保护；写入还需工作区配额验证。
- Shell 默认断网，联网需要单次审批。子任务使用父任务指定的工具子集，不能再次派生。
- 资源观测只覆盖 systemd 用户执行单元；无法观测时不能据此证明资源已关闭。

详细设计见 [Gateway 架构](gateway.md)，实施顺序见 [行动计划](../plans/action-plan.md)。

### Bot 所有权与人工审查

Run 进入 manual_review 时释放 Bot 所有权和该 Run 的存储预留。后续请求可正常排队；旧 Run 的执行证据和审查记录保留，未知操作不会自动重放。管理员仅可在 Bot 空闲且恢复证据通过校验时重新取得所有权并恢复旧 Run。
### Gateway 工具模式设置

本地 Admin API 的 GET/PATCH /api/settings/tool-mode 读取和保存 tools.mode。保存时校验配置文件版本，重启 Gateway 后加载。实际能力仍由启动隔离探针、工作区配额和 Bot 权限决定。

Bot 删除释放工作区路径但保留文件和历史；复用前检查旧执行的关闭证据。创建和改绑工作区时校验 Bot 根目录，自动建立 `workspace/`，并为缺失的 `AGENTS.md`、`HEARTBEAT.md`、`IDENTITY.md`、`MEMORY.md`、`SOUL.md`、`TOOLS.md`、`USER.md` 写入模板，不覆盖已有文件。文件、搜索、Shell 与恢复清理以 `workspace/` 为工作目录；没有该子目录的旧 Bot 继续使用原根目录。写入配额按 Bot 根目录验证，未通过的 Bot 不获得写入工具。

Heartbeat 受控读取 Bot 根目录的 `HEARTBEAT.md` 作为检查指导，再追加 Gateway 固定的 `HEARTBEAT_OK` 与只读安全策略；对话、记忆和指导共同决定是否需要报告，允许已授权的只读工具。周期任务通过 schedule 插件为当前 Bot 创建，按 Bot 权限决定是否审批。其他人格与背景文件在每次模型调用准备时受控读取并冻结到请求快照。

Gateway 内置提示使用英文。提示结构、工具描述和内容边界见 [Prompt guidelines](./prompt-guidelines.md)。
子代理的工具开关由父代理在委派时指定，执行仍受父代理权限和审批约束。
Bot 删除保留工作区文件和恢复审查证据；活动 Run 结束后可删除 Bot。
# Client transport

The Client SDK uses the Gateway WebSocket endpoint for chat, events and approvals.
The Gateway validates the API key on connection and applies existing Client API
authorization to each operation. Durable Runs continue after disconnection.
WebSocket requests use the in-process Client dispatcher without a loopback HTTP
request. Bot queries, authorization, event streams and chat projection are
separate modules. WebUI hooks own connection actions, history loading, chat
streaming and approvals. Runtime metrics are bounded process-local aggregates;
durable execution and accounting records remain authoritative.

普通定时任务使用五段 Cron 表达式和 IANA 时区。Gateway 持久化下次触发时间，按错过与重叠策略处理运行。旧间隔任务保留原计划，编辑保存时可转换为 Cron。Heartbeat 继续使用独立间隔配置。

Gateway 运行路径优化：后台调度与事件订阅减少重复扫描和唤醒；上下文复用分组计数与快照编解码；工作区写入预检聚焦目标 Bot，保留配额与隔离门。详细边界见 [Gateway 架构](gateway.md)。
