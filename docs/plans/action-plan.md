# QorkBot Gateway — Architecture v0.13

回归验收包括流式事件分块、空流退避、心跳重叠与重启、按 Bot 聚合告警。CI 单独构建 Web 并检查入口，Gateway 测试先构建运行产物。部署冒烟须指定签名发布目录、版本、公钥、非特权用户和 Node。

容量恢复定时器改为单次在途，关闭时等待完成；Run 预留后重新检查关闭状态。TypeScript 检查通过。

事件流保活改按连接空闲时间触发，避免其他 Bot 提交产生额外流量。TypeScript 静态检查通过。

SSE 队列改用游标出队，减少慢连接积压时的数组移动；运行性能待测量。

WebSocket 发送改为分块等待，取消与断线时释放响应流；源码静态检查通过，慢连接运行验证待执行。

调度优化：已将定时任务扫描与 Run 完成等待解耦，增加到期任务轮转扫描，减少忙碌 Bot 和不可读取心跳造成的队首阻塞。运行环境回归验证待执行。

热路径优化：Bot 列表批量读取状态；上下文 Token 裁剪使用二分查找，减少重复序列化。相关回归验证待执行。

后台优化：本地记忆整理按待处理顺序选择 Bot，失败后冷却并继续处理其他 Bot。迁移 050 增加扫描索引；迁移与运行验证待执行。

Gateway 源码 TypeScript 静态检查已通过。列表查询复用同步批次内的全局资源检查，任务准入仍实时检查。

当前删除修复：Bot 删除时停止其 Jobs 与 Heartbeat，移除专属授权；迁移 042 修复已有删除记录的活动资源。历史运行与回执继续保留。

迁移 043 及删除流程物理移除没有运行引用的 Jobs，保留历史证据引用。

审计修复：宿主终端逐项授权；外部工具执行中断时保留未知状态并进入人工恢复；抓页固定校验地址，管理桥接限制同源 JSON。目标 Linux 环境的集成验证仍需执行。

## 机器人记忆与管理权限

机器人可分别授权私有记忆 `memory.list/write/delete` 和全局记忆 `memory.global.list/write/delete`（后缀分别为 list、write、delete）。在 WebUI 机器人权限中逐项选择禁用、需审批或允许。`plugins` 通配授权不包含记忆工具。全局记忆由所有机器人共享，已有上下文注入规则保持不变。 迁移 039 为模型、渠道、映射、API 密钥和凭据引用增加 `deleted_at`。管理端删除会停用或撤销资源并从列表隐藏，保留审计与历史记录。恢复旧备份后须先运行迁移。

> Lightweight · Plugin First · Native Execution · Always On
>
> Correctness Freeze & Implementation Baseline
>
> 轻量级、插件化、原生执行、长期自主运行的 AI Agent Gateway。

本文档是 QorkBot Gateway v0.13 的权威架构基线，取代 v0.12 及之前版本。Gateway 是 QorkBot 产品中可独立部署的后端应用，位于 `apps/gateway/`。本次整理同步了工程目录、原生包归属和文档入口，后续运行与发布验收仍沿用 v0.13 契约。 [QorkBot 产品架构](overview.md) · [实施行动方案](../plans/action-plan.md)


## 当前实施计划（2026-12-20）

本节优先记录当前进度。下方保留 v0.13 设计与历次验证记录，历史目标和数字以本节及最新代码为准。

| 工作 | 状态 | 下一步 |
| --- | --- | --- |
| Gateway 控制平面、Bot、Agent Loop、模型路由与预算 | 已实现 | 保持迁移、恢复和协议回归覆盖 |
| 插件工具、Skill、MCP、媒体、搜索、抓页和终端 | 已实现；`web-search` 插件拥有六引擎默认搜索与设置 API | 继续验证权限撤销、网络策略和会话清理 |
| Native Read / Bash / Write / Edit 与回执 | 已实现，按探针和配置启用 | 完成目标主机隔离、配额及资源关闭验收 |
| 调度、备份恢复、告警和运维 | 核心路径已实现 | 完成目标机恢复演练和故障矩阵 |
| Web 客户端与独立 CLI 应用 | `apps/web` React 客户端已实现 Bot 门槛、侧边栏选择与创建入口、对话、附件、检查器和 Gateway 设置模态框；聊天通过 SDK 默认消费流式回复（可在设置中关闭后等待完整 JSON），管理能力经白名单本机桥接，独立 CLI 仍为脚本 | 在 WSL/目标 Linux 环境验收真实 Gateway 对话、Admin Socket 管理与各设置分类；审批等工作页继续独立推进 |
| Always On 发布 | 待验收 | 完成参考主机性能、长期运行与发布检查 |

验证基线：WSL 下启用 `QORKBOT_NATIVE_INTEGRATION=1` 的 Gateway 全量测试 55 个文件、689 项通过。该结果不代替目标主机验收。每次变更按影响范围执行检查；原生变更需重建产物并运行相关集成测试。

Web 设置模态框现已包含用量统计页：使用 Recharts 展示请求 / Token 趋势与多币种费用，支持时间、Bot、逻辑模型、渠道及状态筛选，并可展开查看每条 Invocation / Attempt 的耗时、路由、Token、费用、对账、原始摘要与 JSON。Admin usage API 同步提供分页总数、完整路由名称和计时字段；缺失结算时间保持进行中，不以零替代。

网页搜索由独立 `web-search` 插件提供：`web.search` 默认并行查询百度、Bing、360、Google、Yahoo 和 DuckDuckGo 并合并去重结果；插件在 `/api/plugins/web-search/settings` 暴露 `GET/PATCH` 设置 API，Gateway 仅提供通用插件 API 分发。开关以带 revision 的 `system_state` 持久化并写入审计，WebUI 连接与外观设置页提供逐引擎滑块；全部关闭时工具拒绝搜索，全部启用引擎被拦截或不可用时返回 `status: unavailable` 的结构化结果，不会伪装成普通空结果，也不会触发工具协议错误或让整个 Run 失败。

近期顺序：先完成部署主机能力和配额验证，再演练备份恢复及崩溃清理，随后完成长期运行和发布验收。产品客户端按 Gateway 契约推进。

本文档统一定义：

- Architecture Foundation
- Bot Domain
- Agent Runtime
- Model and Context
- Native Execution
- Governance
- Recovery
- Persistence
- Always On
- API and Adapters
- Operations
- Deployment
- Development and Release
- Architecture Manifest

本文描述目标架构，不代表相关功能已经实现或通过安全验证。

v0.13 为 Sandbox Feasibility Spike 前的架构冻结版本。

---

# Part I — Architecture Foundation

## 0. Architecture Decisions

| Category | Decision |
|---|---|
| Architecture | Modular Monolith |
| Domain Model | Bot-only |
| Conversation | Single Authoritative Conversation |
| Control Plane | TypeScript |
| Microkernel | Cordis |
| Agent Runtime | Self-developed |
| Native Engine | Rust |
| Native Sandbox | Independent Rust Package |
| Native Binding | napi-rs |
| Worker Transport | Node.js IPC |
| Engine Transport | stdio JSONL |
| Persistence | SQLite WAL |
| Database Writer | Single Logical Writer |
| Concurrency | Single Owned Run per Bot |
| Ownership | Persistent |
| Execution Lease | None |
| Fencing Token | None |
| Execution Anchor | Durable Pre-registration |
| Launch Authorization | Single-use |
| Execution Recovery | Unified Recovery Gate |
| Mutation Recovery | Conditional Reconciliation |
| Content Trust | Persistent Metadata |
| Content Taint | Run-local |
| Network P0 | None |
| Network P1 | Full / Restricted |
| Scheduler | Persistent Interval |
| Heartbeat | Read-only by Default |
| Deployment | Single Host |
| Required External Middleware | Zero |

### 0.1 核心原则

- Bot 是唯一 Agent 聚合根。
- 一个 Bot 对应唯一权威对话。
- 同一 Bot 同时最多拥有一个 Run。
- 不同 Bot 可以并行执行。
- Gateway 是唯一业务数据库写入者。
- Worker 可以复用。
- Engine 不跨 Execution Instance 复用。
- Engine 与 Sandbox 独立开发、独立编译。
- Sandbox 不依赖具体 Agent Runtime。
- 模型不能授予自身权限。
- 所有真实工具必须经过权限治理与 OS 隔离。
- 未确认旧执行关闭前，不得创建冲突执行。
- 未确认启动权限关闭前，不得释放 Ownership。
- 已确认执行事实不得被迟到结果覆盖。
- 持久化状态先提交，再发布事件。
- 不承诺任意副作用 Exactly Once。
- 不允许以安全降级换取性能。
- 所有安全关键能力采用 Fail Closed。
- P0 工具网络仅支持 none。
- Spike 完成之前不继续扩展架构范围。

### 0.2 不引入的组件

- Redis。
- PostgreSQL。
- Kafka。
- RabbitMQ。
- gRPC。
- Kubernetes。
- 分布式锁。
- Execution Lease。
- Fencing Token。
- 独立工作流引擎。
- 独立常驻 Supervisor 服务。
- 独立网络代理服务。
- 独立 Session 实体。
- 独立 Chat 实体。
- 独立 Room 实体。
- Docker Daemon 强依赖。

### 0.3 图表设计规范

| Color | Meaning |
|---|---|
| Blue | Control Plane / TypeScript |
| Orange | Native Engine / Rust |
| Green | Governance / Security |
| Slate | Persistence / Infrastructure |
| Purple | External Integration |
| Red | Failure / Quarantine |

图表规则：

- 总览图仅展示主要组件及边界。
- 组件内部实现使用独立组件图。
- 生命周期使用 stateDiagram-v2。
- 调用过程使用 sequenceDiagram。
- 持久化关系使用 erDiagram。
- 横向图用于分层与依赖关系。
- 纵向图用于运行流程与决策流程。
- 实线表示正常控制流或数据流。
- 虚线表示通知、可选能力或异步关系。
- 不依赖复杂 HTML 节点或实验性布局功能。
- 安全边界必须通过容器分组和文字明确表达。
- 颜色不作为唯一语义来源。

---

## 1. System Overview

```mermaid
flowchart TB
    CLIENT["Web · CLI · SDK · IM"]
    ADMIN["Admin CLI"]

    subgraph CP["Control Plane · TypeScript"]
        ACCESS["HTTP / SSE · Admin Socket"]
        KERNEL["Cordis Microkernel"]
        DOMAIN["Bot Domain"]
        RUNTIME["Agent Runtime"]
        SERVICES["Context · Provider · Scheduler"]
        GOV["Policy · Approval · Budget"]
        COORD["Launch · Recovery"]
        STORE[("SQLite WAL")]
    end

    subgraph NP["Native Execution Plane"]
        WORKER["Reusable Worker"]
        SANDBOX["Rust Sandbox"]
        SUPERVISOR["Execution Supervisor"]
    end

    subgraph SB["OS Security Boundary"]
        ENGINE["Rust Engine"]
        TOOLS["Filesystem · Search · Bash"]
        WS["Bot Workspace"]
    end

    LLM["External LLM Providers"]
    OS["Linux · systemd · cgroups v2"]

    CLIENT --> ACCESS
    ADMIN --> ACCESS
    ACCESS --> KERNEL
    KERNEL --> DOMAIN
    DOMAIN --> RUNTIME
    RUNTIME --> SERVICES
    RUNTIME --> GOV
    RUNTIME --> STORE
    GOV --> COORD
    COORD --> WORKER
    WORKER -->|N-API| NODE_BINDING["Node Binding"]
    NODE_BINDING --> SANDBOX
    SANDBOX --> SUPERVISOR
    SUPERVISOR --> ENGINE
    SUPERVISOR --> OS
    ENGINE --> TOOLS
    TOOLS --> WS
    SERVICES <--> LLM
    COORD --> STORE

    classDef control fill:#2563eb,color:#fff,stroke:#1d4ed8
    classDef native fill:#c2410c,color:#fff,stroke:#9a3412
    classDef security fill:#15803d,color:#fff,stroke:#166534
    classDef storage fill:#475569,color:#fff,stroke:#334155
    classDef external fill:#7c3aed,color:#fff,stroke:#6d28d9

    class ACCESS,KERNEL,DOMAIN,RUNTIME,SERVICES,WORKER control
    class ENGINE,TOOLS native
    class GOV,COORD,SANDBOX,SUPERVISOR security
    class STORE,OS,WS storage
    class CLIENT,ADMIN,LLM external
```

---

## 2. Architecture Layers

```mermaid
flowchart LR
    A["01<br/>Access"]
    B["02<br/>Bot Domain"]
    C["03<br/>Agent Runtime"]
    D["04<br/>Governance"]
    E["05<br/>Execution Coordination"]
    F["06<br/>Sandbox"]
    G["07<br/>Engine"]

    A --> B --> C --> D --> E --> F --> G

    DB[("Persistence")]
    C --> DB
    D --> DB
    E --> DB

    classDef control fill:#2563eb,color:#fff,stroke:#1d4ed8
    classDef security fill:#15803d,color:#fff,stroke:#166534
    classDef native fill:#c2410c,color:#fff,stroke:#9a3412
    classDef storage fill:#475569,color:#fff,stroke:#334155

    class A,B,C control
    class D,E,F security
    class G native
    class DB storage
```

| Layer | Responsibility |
|---|---|
| Access | HTTP、SSE、认证、授权 |
| Bot Domain | Bot 与权威对话 |
| Agent Runtime | Run、Queue、Checkpoint、Agent Loop |
| Governance | 权限、审批、预算、审计 |
| Execution Coordination | Worker、Launch、Recovery |
| Sandbox | 操作系统级隔离 |
| Engine | 原生工具执行 |
| Persistence | SQLite 与持久化事务 |

---

## 3. Trust Boundary

```mermaid
flowchart TB
    INPUT["User Input · Model Output · External Data"]

    subgraph TRUSTED["Trusted Control Plane"]
        GW["Gateway"]
        POLICY["Governance"]
        STORE[("SQLite")]
        WORKER["Worker"]
        SUPERVISOR["Sandbox Supervisor"]
        RECEIPT["Protected Receipts"]
    end

    subgraph RESTRICTED["Restricted Execution"]
        ENGINE["Engine"]
        CHILDREN["Tool Subprocesses"]
        WORKSPACE["Workspace"]
        TEMP["Temporary Storage"]
    end

    INPUT --> GW
    GW --> POLICY
    GW --> STORE
    POLICY --> WORKER
    WORKER --> SUPERVISOR
    SUPERVISOR --> RECEIPT
    SUPERVISOR --> ENGINE
    ENGINE --> CHILDREN
    ENGINE --> WORKSPACE
    CHILDREN --> WORKSPACE
    CHILDREN --> TEMP

    classDef trusted fill:#15803d,color:#fff,stroke:#166534
    classDef native fill:#c2410c,color:#fff,stroke:#9a3412
    classDef storage fill:#475569,color:#fff,stroke:#334155

    class GW,POLICY,WORKER,SUPERVISOR trusted
    class ENGINE,CHILDREN native
    class STORE,RECEIPT,WORKSPACE,TEMP storage
```

可信组件：

- Gateway。
- 内置 Cordis Plugins。
- Worker。
- Sandbox Supervisor。
- Store。
- 经过验证的 OS Backend。

受限执行组件：

- Engine。
- Bash。
- 工具子进程。

Engine 的发布版本必须遵守 Mutation Journal 协议。

Engine 仍然处于 Sandbox 限制内。

Cordis Plugin 不构成非可信代码的安全隔离边界。

P0 不加载未经信任的第三方插件。

---

## 4. Cordis Microkernel

```mermaid
flowchart TB
    KERNEL(("Cordis"))

    subgraph ACCESS["Access"]
        HTTP["http"]
        API["api"]
    end

    subgraph CORE["Core"]
        BOT["bot"]
        RUNTIME["runtime"]
        CONTEXT["context"]
        GOVERNANCE["governance"]
    end

    subgraph SERVICES["Services"]
        PROVIDER["provider"]
        TOOLS["tools"]
        SCHEDULER["scheduler"]
        OPS["ops"]
    end

    STORE["store"]

    KERNEL --- ACCESS
    KERNEL --- CORE
    KERNEL --- SERVICES
    KERNEL --- STORE

    classDef kernel fill:#2563eb,color:#fff,stroke:#1d4ed8
    classDef storage fill:#475569,color:#fff,stroke:#334155

    class KERNEL kernel
    class STORE storage
```

### 4.1 Kernel Services

- Dependency Injection。
- Configuration。
- Plugin Loader。
- Lifecycle Hooks。
- Event Bus。

Event Bus 仅用于进程内通知。

Event Bus 不承担：

- 持久化消息队列。
- 事务提交。
- 执行结果权威性。
- 恢复状态权威性。

### 4.2 Progressive Plugin Boundaries

```mermaid
flowchart LR
    A["P0-A<br/>Core Runtime"]
    B["P0-B<br/>Native Execution"]
    C["P0-C<br/>Always On"]
    D["P1<br/>Advanced Autonomy"]

    A --> B --> C --> D
```

| Physical Plugin | Initial Modules |
|---|---|
| access | http、api |
| core | bot、runtime、context、基础 governance |
| store | store |
| provider | provider |
| tools | mock tools |

11 个逻辑模块不等于 11 个独立 npm 包。

P0-A 推荐五个物理插件。实现目录中的 Modules 负责业务与基础设施行为，Plugins 负责注册、依赖注入和生命周期装配，Kernel 管理配置、Cordis 上下文和进程启停，Contracts 提供 Gateway 内部接口与领域契约。每个物理插件可装配多个逻辑模块。

安全关键插件不得在存在未关闭执行时热卸载。

---

## 5. Module Dependencies

```mermaid
flowchart TD
    API["api"]
    HTTP["http"]
    SCHEDULER["scheduler"]
    OPS["ops"]

    RUNTIME["runtime"]
    BOT["bot"]
    CONTEXT["context"]
    PROVIDER["provider"]
    TOOLS["tools"]
    GOV["governance"]

    STORE["store"]

    API --> HTTP
    API --> BOT
    API --> RUNTIME
    API --> GOV

    SCHEDULER --> RUNTIME
    SCHEDULER --> STORE

    OPS --> RUNTIME
    OPS --> TOOLS
    OPS --> STORE

    RUNTIME --> BOT
    RUNTIME --> CONTEXT
    RUNTIME --> PROVIDER
    RUNTIME --> TOOLS
    RUNTIME --> GOV
    RUNTIME --> STORE

    HTTP --> GOV
    CONTEXT --> BOT
    CONTEXT --> STORE

    TOOLS --> GOV
    TOOLS --> STORE

    BOT --> STORE
    PROVIDER --> STORE
    GOV --> STORE

    classDef control fill:#2563eb,color:#fff,stroke:#1d4ed8
    classDef security fill:#15803d,color:#fff,stroke:#166534
    classDef storage fill:#475569,color:#fff,stroke:#334155

    class RUNTIME,BOT,CONTEXT,PROVIDER control
    class GOV,TOOLS security
    class STORE storage
```

模块依赖必须为 DAG。

Runtime 不反向依赖 Scheduler。

Governance 不直接调用 Runtime。

Store 不依赖业务模块。

Recovery Coordinator 属于 Runtime。工程目录中的 `modules/recovery/` 提供恢复证据处理及判定规则，Runtime 保有恢复流程的协调权，Execution 提供验证后的执行事实。目录与逻辑服务的对应见 §72。

具体执行证据验证由 Tools Service 提供。

---

# Part II — Bot Domain

## 6. Bot-only Domain Model

```mermaid
flowchart TB
    GLOBAL["Global SOUL · Memory · Policy"]

    subgraph A["Bot A"]
        A1["Identity · SOUL"]
        A2["Conversation · Memory"]
        A3["Queue · Ownership"]
        A4["Workspace · Jobs"]
    end

    subgraph B["Bot B"]
        B1["Identity · SOUL"]
        B2["Conversation · Memory"]
        B3["Queue · Ownership"]
        B4["Workspace · Jobs"]
    end

    GLOBAL --> A
    GLOBAL --> B

    A1 --> A2 --> A3 --> A4
    B1 --> B2 --> B3 --> B4
```

每个 Bot 拥有：

- 唯一 ID。
- 唯一权威对话。
- 独立 SOUL。
- 独立 Memory。
- 独立 Workspace。
- 独立 Permission Profile。
- 独立 Run Queue。
- 独立 Ownership。
- 独立 Job 与 Heartbeat。

不引入独立 Session、Chat、Room。

Bot 本身承担 Agent 身份与对话归属。

---

## 7. Bot Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Enabled

    Enabled --> Paused
    Paused --> Enabled

    Enabled --> Deleting
    Paused --> Deleting

    Deleting --> Deleted

    Deleted --> [*]
```

Deleted 为逻辑删除状态。

Bot ID 永不复用。

仍被审计、历史、预算或恢复证据引用的数据不得物理删除。

### 7.1 Bot Availability

```mermaid
flowchart TD
    START["Resolve Bot Availability"]
    DELETED{"Deleted or Deleting"}
    REVIEW{"Unresolved Recovery"}
    RECOVERING{"Recovering"}
    SYSTEM{"System Available"}
    PAUSED{"Bot Paused"}
    OWNER{"Owned Run Exists"}

    U["Unavailable"]
    BLOCK["Blocked"]
    R["Recovering"]
    P["Paused"]
    BUSY["Busy"]
    READY["Available"]

    START --> DELETED
    DELETED -->|Yes| U
    DELETED -->|No| REVIEW
    REVIEW -->|Yes| BLOCK
    REVIEW -->|No| RECOVERING
    RECOVERING -->|Yes| R
    RECOVERING -->|No| SYSTEM
    SYSTEM -->|No| U
    SYSTEM -->|Yes| PAUSED
    PAUSED -->|Yes| P
    PAUSED -->|No| OWNER
    OWNER -->|Yes| BUSY
    OWNER -->|No| READY
```

Availability 动态派生。

不在 bots 表重复保存。

部分工具不可用时，Bot 仍可提供模型对话能力。

能力降级通过独立 Capability Status 表达。

### 7.2 Bot Management

```mermaid
flowchart TD
    REQUEST["Reset / Delete / Context Change"]
    AUTH["Authorize Administrator"]
    TX["Serialized Transaction"]
    SAFE{"No Ownership and No Unresolved Review"}

    REJECT["Reject Without State Change"]

    TYPE{"Operation"}
    ABORT["Abort Affected Queued Runs"]
    RESET["Bump Context Version"]

    DISABLE["Disable Jobs"]
    DELETING["Persist Deleting"]
    CLEANUP["Recoverable Workspace Cleanup"]
    VERIFY{"Cleanup Complete"}
    DELETED["Persist Deleted"]

    REQUEST --> AUTH --> TX --> SAFE
    SAFE -->|No| REJECT
    SAFE -->|Yes| TYPE

    TYPE -->|Reset or Context Change| ABORT
    ABORT --> RESET

    TYPE -->|Delete| DISABLE
    DISABLE --> DELETING
    DELETING --> CLEANUP
    CLEANUP --> VERIFY

    VERIFY -->|Yes| DELETED
    VERIFY -->|No| DELETING
```

| Operation | Preconditions | Effects |
|---|---|---|
| Pause | Authorized | 停止新 Admission 与 Queue Claim |
| Reset | 无 Ownership、无未解决 Review | 终止旧上下文排队 Run，提升版本 |
| Context Change | 同 Reset | 使用新的上下文版本 |
| Delete | 无 Ownership、无未解决 Review | 停用 Job、终止排队 Run、清理 Workspace |
| Resume | 状态允许 | 恢复正常 Admission |

Reset 默认：

- 保留原始历史。
- 保留审计。
- 保留 Job 与 Heartbeat 配置。
- 不自动删除 Workspace。
- 不自动清除 Memory。

Delete 必须在持久化 deleting 状态后执行文件清理。

清理失败时保持 deleting。

重启后继续清理。

前置条件必须在事务内重新验证。

---

## 8. Authoritative Conversation

```mermaid
flowchart TB
    BOT["Bot"]
    HISTORY["Authoritative Conversation"]

    USER["User Message"]
    ASSISTANT["Assistant Message"]
    SYSTEM["System Message"]
    REF["Tool Reference"]

    MODEL["Model Invocation"]
    TOOL["Logical Tool Call"]
    RESULT["Selected Logical Result"]

    BOT --> HISTORY

    HISTORY --> USER
    HISTORY --> ASSISTANT
    HISTORY --> SYSTEM
    HISTORY --> REF

    ASSISTANT -.-> MODEL
    REF --> TOOL
    TOOL --> RESULT
```

### 8.1 Message Visibility

```mermaid
stateDiagram-v2
    [*] --> Public: Committed user input
    [*] --> Staged: Runtime generated

    Staged --> Public: Complete publishable group
    Staged --> Internal: No-op or incomplete group

    Public --> [*]
    Internal --> [*]
```

| Visibility | Meaning |
|---|---|
| public | 权威对话 |
| staged | 当前 Run 暂存消息 |
| internal | 内部运行、审计或恢复记录 |

Streaming Event 不是正式 Message。

流式输出属于 provisional 内容。

最终权威消息以 Settlement 后的 messages 表为准。

### 8.2 Logical Conversation Ordering

```mermaid
flowchart LR
    subgraph Physical["Physical Commit Order"]
        A1["A.user"]
        B1["B.user"]
        A2["A.assistant"]
        B2["B.assistant"]

        A1 --> B1 --> A2 --> B2
    end

    subgraph Logical["Logical Conversation Order"]
        C1["A.user"]
        C2["A.assistant"]
        D1["B.user"]
        D2["B.assistant"]

        C1 --> C2 --> D1 --> D2
    end

    Physical -->|Logical sorting| Logical
```

排序键：

```text
context_version
admission_sequence
message_ordinal
```

同一 Run 内 message_ordinal 单调递增。

禁止使用消息物理写入顺序直接构建模型上下文。

当前 Run 不得读取后续排队 Run 的用户输入。

### 8.3 Tool Result Resolution

```mermaid
flowchart TD
    REF["Tool Reference"]
    CALL["Logical Tool Call"]
    KIND{"Result Kind"}

    EXEC["Selected Execution"]
    DENIED["Governance Denial"]
    LOGICAL["Logical Failure"]
    RECON["Reconciled Result"]

    NORMAL["Normalized Tool Result"]

    REF --> CALL --> KIND

    KIND --> EXEC
    KIND --> DENIED
    KIND --> LOGICAL
    KIND --> RECON

    EXEC --> NORMAL
    DENIED --> NORMAL
    LOGICAL --> NORMAL
    RECON --> NORMAL
```

Tool Result 不在 Message 中重复保存。

Message 保存 Tool Call Reference。

普通执行结果引用 selected_execution_id。

治理拒绝、逻辑失败与对账结果保存于 logical_result。

---

# Part III — Agent Runtime

## 9. Runtime Overview

```mermaid
flowchart TD
    INPUT["User · Job · Heartbeat"]
    ADMISSION["Transactional Admission"]
    QUEUE["Persistent Queue"]
    OWNER["Acquire Ownership"]
    SNAPSHOT["Immutable Input Snapshot"]
    LOOP["Agent Loop"]
    MODEL["Model Invocation"]
    TOOL["Governed Tool Call"]
    SETTLE["Atomic Settlement"]
    RELEASE["Ownership Released"]

    RECOVERY["Recovery Gate"]
    REVIEW["Manual Review"]

    INPUT --> ADMISSION
    ADMISSION --> QUEUE
    QUEUE --> OWNER
    OWNER --> SNAPSHOT
    SNAPSHOT --> LOOP

    LOOP --> MODEL
    MODEL -->|Tool request| TOOL
    TOOL -->|Committed result| LOOP

    MODEL -->|Final response| SETTLE
    LOOP -->|Known failure| SETTLE

    MODEL -->|Uncertainty| RECOVERY
    TOOL -->|Uncertainty| RECOVERY

    RECOVERY -->|Resume| LOOP
    RECOVERY -->|Safe terminal| SETTLE
    RECOVERY -->|Unresolved| REVIEW

    SETTLE --> RELEASE

    classDef control fill:#2563eb,color:#fff,stroke:#1d4ed8
    classDef security fill:#15803d,color:#fff,stroke:#166534
    classDef failure fill:#b91c1c,color:#fff,stroke:#991b1b

    class LOOP,MODEL,OWNER control
    class TOOL,RECOVERY,SETTLE security
    class REVIEW failure
```

---

## 10. Transactional Admission

```mermaid
sequenceDiagram
    autonumber

    participant C as Client or Scheduler
    participant A as Admission
    participant S as Store
    participant D as SQLite

    C->>A: Submit request
    A->>A: Authenticate and authorize
    A->>S: Canonical request

    S->>D: Begin transaction
    S->>D: Check idempotency

    alt Existing matching request
        D-->>S: Existing Run
        S-->>A: Existing reference
    else New request
        S->>D: Validate system and Bot
        S->>D: Validate queue and revision
        S->>D: Allocate admission sequence
        S->>D: Insert Run and trigger records
        S->>D: Insert idempotency record
        S->>D: Append admission event
        S->>D: Commit
        D-->>S: Commit confirmed
        S-->>A: New Run reference
    end

    A-->>C: Run reference
```

Admission 原子事务包含：

- 幂等检查。
- System Mode 检查。
- Bot Lifecycle 检查。
- Queue Capacity 检查。
- History Revision 检查。
- Admission Sequence 分配。
- Trigger Snapshot。
- Run 创建。
- User Message 创建（如适用）。
- Job Run 创建（如适用）。
- Idempotency Record。
- Admission Event。

相同幂等请求应优先返回原有 Run。

不同请求摘要使用相同幂等键时返回 Conflict。

所有 Admission 检查必须在事务内再次确认。

---

## 11. Run Input Snapshot

```mermaid
flowchart LR
    INPUT["Trigger Input"]
    TRIGGER["Trigger Snapshot"]
    QUEUE["Persistent Queue"]
    CLAIM["Ownership Claim"]
    SNAPSHOT["Execution Input Snapshot"]
    CONTEXT["Context Builder"]

    INPUT --> TRIGGER
    TRIGGER --> QUEUE
    QUEUE --> CLAIM
    CLAIM --> SNAPSHOT
    SNAPSHOT --> CONTEXT

    SOUL["Instruction Revision"] --> SNAPSHOT
    MEMORY["Memory Revision"] --> SNAPSHOT
    PROFILE["Initial Permission"] --> SNAPSHOT
    HISTORY["History Boundary"] --> SNAPSHOT
    MODEL["Model Configuration"] --> SNAPSHOT
```

### 11.1 Snapshot Authority

| Snapshot | Creation Time |
|---|---|
| Trigger Snapshot | Admission |
| Execution Input Snapshot | First Ownership Claim |
| Initial Permission | First Ownership Claim |
| History Boundary | First Ownership Claim |
| Model Request Snapshot | Invocation Preparation |
| Effective Sandbox Profile | Execution Registration |

外部文件不得在恢复时被重新读取并替换原有快照。

SOUL 与 HEARTBEAT 文件必须经过受控导入或版本化读取。

Ownership Claim 使用已验证的配置版本。

如果配置版本发生变化，重新构造快照或拒绝 Claim。

Secret Value 不进入普通快照。

仅保存 Credential Reference。

---

## 12. Bot Ownership

```mermaid
flowchart TB
    LOCK["Exclusive Gateway Instance"]
    BOT["Bot"]
    OWNER["active_run_id"]
    RUN["Owned Run"]
    TOOL["Current Tool Call"]
    EXEC["Current Execution"]
    AUTH["Launch Authorization"]
    ANCHOR["OS Resource Anchor"]

    LOCK --> BOT
    BOT --> OWNER
    OWNER --> RUN
    RUN --> TOOL
    TOOL --> EXEC
    EXEC --> AUTH
    EXEC --> ANCHOR

    classDef control fill:#2563eb,color:#fff,stroke:#1d4ed8
    classDef security fill:#15803d,color:#fff,stroke:#166534

    class BOT,OWNER,RUN control
    class AUTH,ANCHOR security
```

### 12.1 Ownership States

| Run State | Ownership Required |
|---|---|
| queued | No |
| running | Yes |
| awaiting_approval | Yes |
| cancelling | Yes |
| recovering | Yes |
| manual_review | Yes |
| completed | No |
| failed | No |
| aborted | No |
| abandoned | No |

### 12.2 Ownership Claim

```mermaid
sequenceDiagram
    autonumber

    participant R as Runtime
    participant S as Store
    participant D as SQLite

    R->>S: Claim eligible Run
    S->>D: Begin transaction
    S->>D: Validate system and Bot
    S->>D: Validate FIFO and queue deadline
    S->>D: Validate snapshot versions
    S->>D: Set Run running
    S->>D: Assign active_run_id
    S->>D: Persist snapshot and checkpoint
    S->>D: Persist Run deadline
    S->>D: Validate ownership invariant
    S->>D: Commit
    D-->>R: Ownership acquired
```

### 12.3 Ownership Settlement

```mermaid
flowchart TD
    START["Settlement Transaction"]
    TARGET["Validate Requested Terminal State"]
    EXEC{"All Execution Instances Closed"}
    LAUNCH{"All Launch Authorities Closed"}
    EFFECT{"Recovery Disposition Resolved"}
    PROTOCOL["Resolve Message Groups"]
    JOB["Settle Job Run"]
    FINAL["Set Run Terminal State"]
    CLEAR["Clear active_run_id"]
    EVENT["Append Terminal Event"]
    CHECK{"Invariants Valid"}
    COMMIT["Commit"]
    REJECT["Rollback / Recovery"]

    START --> TARGET
    TARGET --> EXEC

    EXEC -->|No| REJECT
    EXEC -->|Yes| LAUNCH

    LAUNCH -->|No| REJECT
    LAUNCH -->|Yes| EFFECT

    EFFECT -->|No| REJECT
    EFFECT -->|Yes| PROTOCOL

    PROTOCOL --> JOB
    JOB --> FINAL
    FINAL --> CLEAR
    CLEAR --> EVENT
    EVENT --> CHECK

    CHECK -->|Yes| COMMIT
    CHECK -->|No| REJECT
```

Settlement 开始时 Run 必须仍属于 Ownership-required 状态。

验证的是目标终态，而不是要求 Run 已经进入终态。

Run 终态、Ownership 清除、消息发布、Job Settlement 与 Terminal Event 必须原子提交。

### 12.4 Ownership Invariant

```text
For every Run R belonging to Bot B:

R.status IN OwnershipRequiredStates

IF AND ONLY IF

B.active_run_id = R.id
```

数据库唯一索引保证最多一个 Owned Run。

复合外键保证 Ownership 不跨 Bot。

双向不变量由 Store 在事务提交前验证。

---

## 13. Run Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Queued

    Queued --> Running
    Queued --> Aborted

    Running --> AwaitingApproval
    AwaitingApproval --> Running

    Running --> Cancelling
    AwaitingApproval --> Cancelling

    Running --> Recovering
    AwaitingApproval --> Recovering
    Cancelling --> Recovering

    Recovering --> Running
    Recovering --> ManualReview
    ManualReview --> Recovering

    Running --> Completed
    Running --> Failed

    Cancelling --> Aborted

    Recovering --> Completed
    Recovering --> Failed
    Recovering --> Aborted
    Recovering --> Abandoned

    Completed --> [*]
    Failed --> [*]
    Aborted --> [*]
    Abandoned --> [*]
```

所有进入终态的箭头均以 Settlement Contract 为前置条件。

不允许：

- Recovering 回到 Queued。
- 已开始 Run 重新获得完整 Deadline。
- ManualReview 直接释放 Ownership。
- 未关闭真实执行直接终止 Run。
- 修改已提交终态。
- 已存在 Cancellation Intent 时恢复普通推理。

Recovering 允许进入 Completed：

仅用于已经具备完整最终响应及安全结算证据的恢复场景。

---

## 14. Agent Loop

```mermaid
flowchart TD
    CONTEXT["Build Context"]
    TRUST["Persist Selected Content Taint"]
    LIMIT{"Model Budget Available"}
    MODEL["Invoke Model"]
    RESPONSE{"Complete Response"}
    COMMIT["Commit Model Response"]
    KIND{"Response Kind"}

    FINAL["Finalize"]
    TOOL["Evaluate Next Tool Call"]
    GOV{"Governance Decision"}

    APPROVAL["Await Approval"]
    EXEC["Execute Authorized Tool"]
    DENIED["Commit Logical Result"]
    RESULT["Consume Committed Result"]
    MORE{"More Tool Calls"}
    BOUNDS{"Run Limits Reached"}

    RECOVERY["Recovery Gate"]
    FAIL["Safe Failure Settlement"]

    CONTEXT --> TRUST --> LIMIT

    LIMIT -->|No| FAIL
    LIMIT -->|Yes| MODEL

    MODEL --> RESPONSE
    RESPONSE -->|No| RECOVERY
    RESPONSE -->|Yes| COMMIT

    COMMIT --> KIND

    KIND -->|Final| FINAL
    KIND -->|Tools| TOOL

    TOOL --> GOV

    GOV -->|Allow| EXEC
    GOV -->|Deny| DENIED
    GOV -->|Ask| APPROVAL

    APPROVAL -->|Valid| EXEC
    APPROVAL -->|Invalid| DENIED

    EXEC -->|Closed and committed| RESULT
    EXEC -->|Uncertain| RECOVERY

    DENIED --> RESULT
    RESULT --> BOUNDS

    BOUNDS -->|Yes| FINAL
    BOUNDS -->|No| MORE

    MORE -->|Yes| TOOL
    MORE -->|No| CONTEXT
```

同一 Model Invocation 可以生成多个 Tool Call。

P0 按 ordinal 串行执行。

前一个 Tool Call 未安全结束时不得执行下一个。

必须先持久化完整模型响应，再分发任何工具。

Run Limits 达到时：

- 停止创建新模型请求。
- 停止创建新普通工具执行。
- 为未执行工具记录明确逻辑处置。
- 不发布不完整的模型工具协议组。
- 若缺少有效最终响应，执行失败或中止结算。

---

## 15. Durable Checkpoint

```typescript
type AgentPhase =
  | "build_context"
  | "invoke_model"
  | "consume_model_response"
  | "evaluate_tool"
  | "await_approval"
  | "execute_tool"
  | "consume_result"
  | "finalize";

interface RunCheckpoint {
  version: number;
  runId: string;
  step: number;
  phase: AgentPhase;

  pendingInvocationId?: string;
  pendingToolCallId?: string;
  nextToolOrdinal?: number;

  updatedAt: number;
}
```

```mermaid
flowchart TD
    START["Recover Owned Run"]
    CHECKPOINT["Load Durable Checkpoint"]
    PHASE{"Persisted Phase"}

    CONTEXT["Rebuild from Existing Snapshot"]
    MODEL["Inspect Invocation Record"]
    APPROVAL["Inspect Approval Record"]
    TOOL["Inspect Execution Registry"]
    RESULT["Consume Committed Result"]
    FINAL["Complete Settlement"]
    RECOVERY["Recovery Gate"]

    START --> CHECKPOINT --> PHASE

    PHASE -->|Context| CONTEXT
    PHASE -->|Model| MODEL
    PHASE -->|Approval| APPROVAL
    PHASE -->|Tool| TOOL
    PHASE -->|Result| RESULT
    PHASE -->|Finalize| FINAL

    MODEL -->|Uncertain| RECOVERY
    TOOL -->|Uncertain| RECOVERY
```

Checkpoint 不重复保存：

- Model Count。
- Tool Count。
- Run Deadline。
- Cancellation Intent。
- Ownership。
- Execution Result。

这些数据由各自权威记录保存。

相关业务结果与 Checkpoint 推进必须在同一事务内完成。

---

## 16. Cancellation and Deadlines

```mermaid
flowchart TD
    REQUEST["Cancel / Deadline / Halt"]
    INTENT["Persist Cancellation Intent"]
    GATE["Close Ordinary Dispatch Gate"]

    MODEL["Cancel Model Request"]
    APPROVAL["Invalidate Approval"]
    LAUNCH["Close Launch Authority"]
    STOP["Stop Execution Resources"]

    VERIFY{"Closure Confirmed"}
    EFFECT{"Effects Resolved"}

    RECON["Read-only Recovery Reconciliation"]
    SETTLE["Aborted Settlement"]
    REVIEW["Manual Review"]

    REQUEST --> INTENT --> GATE

    GATE --> MODEL
    GATE --> APPROVAL
    GATE --> LAUNCH
    GATE --> STOP

    MODEL --> VERIFY
    APPROVAL --> VERIFY
    LAUNCH --> VERIFY
    STOP --> VERIFY

    VERIFY -->|No| REVIEW
    VERIFY -->|Yes| EFFECT

    EFFECT -->|Yes| SETTLE
    EFFECT -->|No| RECON

    RECON -->|Resolved| SETTLE
    RECON -->|Unresolved| REVIEW
```

取消后禁止：

- 重新开始正常 Agent Loop。
- 创建新的模型调用。
- 自动重试 Write、Edit、Bash。
- 自动恢复普通工具调用。
- 扩大原有权限。

取消后允许：

- 资源停止与回收。
- 回执导入。
- 受控只读对账。
- 预算处置。
- 安全结算。

### 16.1 Deadline Model

| Deadline | Start Point |
|---|---|
| Queue Deadline | Admission |
| Run Deadline | First Ownership Claim |
| Model Deadline | Invocation Dispatch |
| Approval Deadline | Approval Creation |
| Execution Deadline | Execution Registration |
| Cleanup Deadline | Cleanup Request |

Deadline 跨重启保留。

进程内计时使用单调时钟。

持久化截止时间用于跨重启恢复。

检测到无法可信处理的系统时钟变化时，禁止继续正常执行。

### 16.2 Effective Tool Timeout

```mermaid
flowchart TD
    AUTH["Authorized Tool"]
    LIMIT["Calculate Remaining Run Time"]
    RESERVE["Reserve Cleanup Time"]
    SLOT["Wait for Worker Slot"]
    PREPARE["Prepare Execution"]
    RECHECK["Recheck Deadline Before Launch"]

    ENOUGH{"Sufficient Time"}
    LAUNCH["Issue Launch Authorization"]
    CLOSE["Close Prepared Execution"]
    FAIL["Logical Timeout Failure"]

    AUTH --> LIMIT
    LIMIT --> RESERVE
    RESERVE --> SLOT
    SLOT --> PREPARE
    PREPARE --> RECHECK
    RECHECK --> ENOUGH

    ENOUGH -->|Yes| LAUNCH
    ENOUGH -->|No| CLOSE
    CLOSE --> FAIL
```

```text
EffectiveToolTimeout = min(
    ProfileMaxDuration,
    TriggerToolDurationCap,
    RemainingRunTime - CleanupReserve
)
```

Execution Profile 持久化后不可修改。

启动前重新计算剩余时间时，只允许收紧实际执行时限。

不得延长已授权的截止时间。

```yaml
timeouts:
  tool:
    cleanup_reserve: 15s
    min_effective_timeout: 5s

  trigger_tool_caps:
    interactive: null
    job: 60s
    heartbeat: 30s
```

null 表示没有额外 Trigger Cap，而非无限 Run 时间。

普通 Run Deadline 到期后仍允许安全清理。

Cleanup Deadline 到期不代表资源已经停止。

---

## 17. Multi-Bot Concurrency

```mermaid
flowchart TB
    subgraph BOTS["Independent Bots"]
        A["Bot A<br/>One Owned Run"]
        B["Bot B<br/>One Owned Run"]
        C["Bot C<br/>One Owned Run"]
    end

    MODEL["Model Concurrency Limiter"]
    TOOLS["Execution Concurrency Limiter"]

    subgraph POOL["Worker Pool"]
        W1["Worker 1"]
        W2["Worker 2"]
        W3["Worker 3"]
        W4["Worker 4"]
    end

    BOTS --> MODEL
    BOTS --> TOOLS
    TOOLS --> POOL

    W1 --> E1["Execution A"]
    W2 --> E2["Execution B"]
    W3 --> E3["Execution C"]
```

```yaml
runtime:
  concurrency:
    per_bot: 1
    model: 4
    execution: 4

  queue:
    max_pending_per_bot: 32
    max_pending_global: 256
    policy: fifo_per_bot
    cross_bot_fairness: round_robin

  limits:
    max_model_calls_per_run: 32
    max_tool_calls_per_run: 64

  tool_execution:
    parallel_within_run: false
```

未使用的 Worker Slot 不被等待审批的 Run 占用。

Ownership 在等待审批时仍然保留。

恢复工作拥有高于普通执行的调度优先级，但仍受资源限制。

---

# Part IV — Model and Context

## 18. Provider Architecture

```mermaid
flowchart LR
    RUNTIME["Agent Runtime"]
    REGISTRY["Provider Registry"]
    ROUTER["Model Router"]
    NORMAL["Request Normalizer"]

    subgraph ADAPTERS["Provider Adapters"]
        OPENAI["OpenAI"]
        ANTHROPIC["Anthropic"]
        GOOGLE["Google"]
        XAI["xAI"]
        COMPATIBLE["Compatible APIs"]
    end

    RESPONSE["Response / Usage Normalizer"]
    LLM["External LLM APIs"]

    RUNTIME --> REGISTRY
    REGISTRY --> ROUTER
    ROUTER --> NORMAL
    NORMAL --> ADAPTERS
    ADAPTERS <--> LLM
    ADAPTERS --> RESPONSE
    RESPONSE --> RUNTIME
```

P0 至少提供一个经过完整验证的 Provider Adapter。

其他 Provider 通过统一契约逐步增加。

Provider Failover 属于 P1。

---

## 19. Model Invocation

```mermaid
stateDiagram-v2
    [*] --> Prepared

    Prepared --> Invoking
    Prepared --> Cancelled

    Invoking --> Completed
    Invoking --> Failed
    Invoking --> Cancelled
    Invoking --> Unknown

    Unknown --> Reconciled

    Completed --> [*]
    Failed --> [*]
    Cancelled --> [*]
    Reconciled --> [*]
```

### 19.1 Invocation Contract

```mermaid
sequenceDiagram
    autonumber

    participant R as Runtime
    participant B as Budget
    participant D as Store
    participant P as Provider

    R->>B: Reserve budget
    B->>D: Commit invocation and reservation

    D-->>R: Prepared

    R->>D: Commit dispatch marker
    R->>P: Invoke model

    P-->>R: Streaming deltas

    R->>D: Persist bounded event batches

    alt Complete response
        P-->>R: Final response
        R->>D: Commit response, tool calls and checkpoint
    else Incomplete or uncertain response
        R->>D: Commit failure or uncertainty
    end

    R->>B: Settle known or unknown usage
```

必须分离：

- Response Status。
- Usage Status。
- Transport Status。

模型响应未知不等于存在未知本地工具执行。

P0 禁止对未知 Provider Request 自动重试。

如果没有真实工具执行遗留：

- 可安全将 Run 结算为 failed。
- 保留未知 Budget Reservation。
- 迟到模型响应只能作为审计证据。
- 不得触发新工具。

不因费用未知永久阻塞 Bot Ownership。

---

## 20. Budget and Usage

```mermaid
flowchart TD
    REQUEST["Prepare Invocation"]
    ESTIMATE["Estimate Budget Reservation"]
    CHECK{"Budget Available"}

    RESERVE["Persist Reservation"]
    INVOKE["Provider Request"]
    USAGE{"Usage Known"}

    SETTLE["Settle Actual Usage"]
    UNKNOWN["Retain Unknown Reservation"]

    DENY["Budget Denial"]
    LEDGER[("Budget Records")]

    REQUEST --> ESTIMATE --> CHECK

    CHECK -->|No| DENY
    CHECK -->|Yes| RESERVE

    RESERVE --> INVOKE
    INVOKE --> USAGE

    USAGE -->|Yes| SETTLE
    USAGE -->|No| UNKNOWN

    SETTLE --> LEDGER
    UNKNOWN --> LEDGER
```

```mermaid
stateDiagram-v2
    [*] --> Reserved

    Reserved --> Settled
    Reserved --> Unknown

    Unknown --> Settled

    Settled --> [*]
```

Invocation 与 Reservation 原子创建。

未开始且已确认未分发的 Invocation 可以零费用结算。

Unknown Reservation 持续计入预算占用，直到可信对账完成。

实际费用超过预留时必须记录真实费用。

不得通过截断实际费用伪造预算未超支。

P0 不承诺 Provider 费用具有绝对硬上限。

---

## 21. Context Builder

```mermaid
flowchart TD
    SNAPSHOT["Immutable Run Snapshot"]
    HISTORY["Eligible Public History"]
    STAGED["Current Run Staged Messages"]
    MEMORY["Memory Snapshot"]
    SOUL["Instruction Snapshot"]

    SELECT["Select Context"]
    RESOLVE["Resolve Tool References"]
    GROUP["Preserve Complete Protocol Groups"]
    LIMIT{"Within Token Limit"}
    TRUST["Aggregate Selected Content Trust"]
    REQUEST["Model Request"]

    ERROR["Context Limit Failure"]

    SNAPSHOT --> SELECT
    HISTORY --> SELECT
    STAGED --> SELECT
    MEMORY --> SELECT
    SOUL --> SELECT

    SELECT --> RESOLVE
    RESOLVE --> GROUP
    GROUP --> LIMIT

    LIMIT -->|Yes| TRUST
    TRUST --> REQUEST

    LIMIT -->|No| ERROR
```

P0 支持历史截断。

P1 支持 Context Compaction。

历史截断不得破坏完整工具调用组。

当前 Run 的未完成工具协议不得通过截断伪装为完整协议。

---

## 22. Memory

```mermaid
flowchart LR
    ADMIN["Trusted Memory Administration"]
    IMPORT["MEMORY.md Import"]

    STORE[("SQLite Memory Store")]

    EXPORT["MEMORY.md Export"]
    SNAPSHOT["Immutable Memory Snapshot"]
    CONTEXT["Context Builder"]

    AUTO["Automatic Extraction · P1"]

    ADMIN --> STORE
    IMPORT --> STORE

    STORE --> EXPORT
    STORE --> SNAPSHOT
    SNAPSHOT --> CONTEXT

    CONTEXT -.-> AUTO
    AUTO -.-> STORE
```

SQLite 为 Memory 权威来源。

MEMORY.md 仅用于导入导出。

Global Memory 与 Bot Memory 分离。

自动记忆提取属于 P1。

---

## 23. Content Trust

```typescript
type ContentTrust =
  | "trusted"
  | "untrusted"
  | "mixed"
  | "unknown";

type InstructionAuthority =
  | "system"
  | "authorized_user"
  | "data";

interface ContentMetadata {
  trust: ContentTrust;
  instructionAuthority: InstructionAuthority;
  provenance: string[];
}
```

```mermaid
flowchart TD
    SOURCE["Content Source"]
    META["Persistent Content Metadata"]

    STORE[("Messages · Memory · Results")]
    SELECT["Actual Selected Context"]
    TAINT["Run-local Taint"]
    POLICY["Sensitive Capability Policy"]

    ALLOW["Normal Policy"]
    ASK["Require Approval"]
    DENY["Deny"]

    SOURCE --> META
    META --> STORE
    STORE --> SELECT
    SELECT --> TAINT
    TAINT --> POLICY

    POLICY --> ALLOW
    POLICY --> ASK
    POLICY --> DENY
```

### 23.1 Trust Rules

- Content Trust 不等于 Instruction Authority。
- 工具读取内容默认视为数据。
- 模型输出不能自行提高 Instruction Authority。
- 来源未知的内容不得自动认定为 trusted。
- 模型生成内容必须保留其来源传播关系。
- 摘要不得洗白原始内容的 Trust。
- 当前 Run Taint 单向累积。
- 下一 Run 根据实际选中的内容重新计算。

### 23.2 Taint Policy

| Trigger | Trust | Sensitive Capability |
|---|---|---|
| Interactive | trusted | Normal Policy |
| Interactive | tainted | Ask or Deny |
| Job | trusted | Default Deny |
| Job | tainted | Deny |
| Heartbeat | trusted | Explicit Limited Policy |
| Heartbeat | tainted | Deny |

Run Taint 必须在相关内容进入模型请求前持久化。

Taint 不替代 Sandbox。

---

# Part V — Native Execution Plane

## 24. Native Execution Overview

```mermaid
flowchart TB
    subgraph CONTROL["Gateway"]
        DISPATCH["Tool Dispatcher"]
        REGISTRY["Execution Registry"]
        LAUNCH["Launch Coordinator"]
        RECOVERY["Recovery Coordinator"]
    end

    subgraph WORKER["Trusted Worker"]
        IPC["Node.js IPC Handler"]
        NAPI["N-API Adapter"]
        SANDBOX["Rust Sandbox"]
        SUPERVISOR["Execution Supervisor"]
    end

    subgraph BOUNDARY["Per-execution OS Boundary"]
        INIT["Namespace Init"]
        ENGINE["Rust Engine"]
        CHILDREN["Tool Subprocesses"]
        WORKSPACE["Workspace"]
    end

    RECEIPT["Protected Receipt Spool"]
    OS["Verified Linux Backend"]

    DISPATCH --> REGISTRY
    REGISTRY --> LAUNCH
    LAUNCH --> IPC

    IPC --> NAPI
    NAPI --> SANDBOX
    SANDBOX --> SUPERVISOR

    SUPERVISOR --> OS
    OS --> INIT
    INIT --> ENGINE
    ENGINE --> CHILDREN
    ENGINE --> WORKSPACE
    CHILDREN --> WORKSPACE

    SUPERVISOR --> RECEIPT
    RECOVERY --> RECEIPT
    RECOVERY --> OS

    classDef control fill:#2563eb,color:#fff,stroke:#1d4ed8
    classDef native fill:#c2410c,color:#fff,stroke:#9a3412
    classDef security fill:#15803d,color:#fff,stroke:#166534
    classDef storage fill:#475569,color:#fff,stroke:#334155

    class DISPATCH,REGISTRY,IPC,NAPI control
    class ENGINE,CHILDREN native
    class LAUNCH,RECOVERY,SANDBOX,SUPERVISOR,OS security
    class RECEIPT,WORKSPACE storage
```

Engine、Sandbox 与 Node Binding 是同一 Cargo workspace 内的三个 crate。Engine 作为进程交付，Sandbox 作为通用隔离库，双方分别构建和运行 Rust 测试。Node Binding 位于 `native/bindings/node/`，依赖 Sandbox 并承担 napi-rs 类型转换、异步接口与原生模块导出。OS 隔离与关闭证据由 Sandbox 后端和 Supervisor 提供，Node Binding 与 Worker 位于可信执行协调侧。

Sandbox 负责通用受限进程执行。

Engine 负责具体工具协议与工具实现。

---

## 25. Worker Pool

```mermaid
stateDiagram-v2
    [*] --> Starting

    Starting --> Idle
    Starting --> Failed

    Idle --> Reserved
    Idle --> Stopping

    Reserved --> Busy
    Reserved --> Cleaning
    Reserved --> Failed

    Busy --> Cleaning
    Busy --> Failed

    Cleaning --> Idle
    Cleaning --> Failed

    Stopping --> Stopped
    Failed --> Stopped

    Stopped --> [*]
```

```yaml
worker:
  pool:
    min_idle: 0
    max_workers: 4
    max_concurrent_executions_per_worker: 1
    idle_timeout: 60s
    reuse: true

  failure:
    replace_failed_worker: true
    require_execution_recovery: true

  ipc:
    bounded_queue: true
    reject_duplicate_dispatch: true
```

Worker Stopped 不代表所属 Execution 已关闭。

Worker 复用条件：

- 上一次 Execution 已安全结束。
- 启动授权已关闭。
- IPC 状态已清理。
- 不存在遗留控制请求。
- 不存在未确认资源。

---

## 26. Rust Engine

```mermaid
flowchart TB
    ENTRY["Engine Entrypoint"]
    JSONL["JSONL Protocol"]
    DISPATCH["Native Tool Dispatcher"]

    subgraph FS["Filesystem"]
        READ["Read"]
        WRITE["Write"]
        EDIT["Edit"]
        STAT["Stat"]
        LIST["List"]
    end

    subgraph SEARCH["Search"]
        GLOB["Glob"]
        GREP["Grep"]
    end

    subgraph SHELL["Process"]
        BASH["Bash"]
        OUTPUT["Bounded Output"]
    end

    SHARED["Structured Errors · I/O · Limits"]
    JOURNAL["Mutation Journal Client"]

    ENTRY --> JSONL --> DISPATCH

    DISPATCH --> FS
    DISPATCH --> SEARCH
    DISPATCH --> SHELL

    WRITE --> JOURNAL
    EDIT --> JOURNAL

    FS --> SHARED
    SEARCH --> SHARED
    SHELL --> SHARED
```

### 26.1 Engine Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Starting

    Starting --> Ready
    Starting --> Failed

    Ready --> Executing
    Ready --> Stopping

    Executing --> Reporting
    Executing --> Stopping

    Reporting --> Exiting
    Stopping --> Exiting
    Failed --> Exiting

    Exiting --> Exited

    Exited --> [*]
```

### 26.2 Rust Engine Dependencies

| Crate | Purpose |
|---|---|
| tokio | Async Runtime |
| serde | Serialization |
| serde_json | JSONL |
| thiserror | Structured Errors |
| globset | File Matching |
| ignore | File Traversal |
| grep-searcher | Search |
| grep-regex | Regex |
| similar | Text Diff |
| sha2 | Content Digest |
| tracing | Logging |

### 26.3 Bash Semantics

```text
Bash is non-persistent.

Each invocation uses a separate Execution Instance.

Shell variables, aliases, functions and working-directory
changes do not persist between invocations.

Background subprocesses must not survive execution closure.

Only authorized persistent filesystem effects may survive.

External network access is unavailable in P0.
```

Bash 不具备自动重放保证。

---

## 27. Independent Rust Sandbox

```mermaid
flowchart TB
    NAPI["Separate Node Binding"]
    MANAGER["Sandbox Manager"]
    PROFILE["Execution Profile"]
    VALIDATOR["Capability Validator"]

    SUPERVISOR["Execution-local Supervisor"]

    subgraph ENFORCEMENT["Security Enforcement"]
        FS["Filesystem"]
        PROCESS["Process"]
        NETWORK["Network"]
        RESOURCE["Resources"]
        ENV["Environment / FD"]
    end

    BACKEND["Verified Platform Backend"]
    PROBE["Capability Probe"]

    NAPI --> MANAGER
    MANAGER --> PROFILE
    PROFILE --> VALIDATOR
    VALIDATOR --> SUPERVISOR

    SUPERVISOR --> ENFORCEMENT
    ENFORCEMENT --> BACKEND

    PROBE --> BACKEND

    classDef security fill:#15803d,color:#fff,stroke:#166534
    class VALIDATOR,SUPERVISOR,BACKEND,PROBE security
```

### 27.1 Sandbox Profile

```typescript
interface SandboxExecutionProfile {
  version: number;

  filesystem: {
    workspaceRoot: string;
    readableRoots: string[];
    writableRoots: string[];
    runtimeRoots: string[];

    privateTemporaryDirectory: true;
    allowExternalFilesystem: false;
  };

  process: {
    allowProcessExecution: boolean;
    noNewPrivileges: true;
    isolatedPidNamespace: true;
  };

  network: {
    mode: "none";
    independentNamespace: true;
  };

  resources: {
    maxMemoryBytes: number;
    maxProcesses: number;
    cpuQuotaPercent: number;
    maxDurationMs: number;
    maxOpenFiles: number;
    maxSingleFileBytes: number;
  };

  environment: {
    inheritHostEnvironment: false;
    allowedVariables: Record<string, string>;
  };

  output: {
    maxStdoutBytes: number;
    maxStderrBytes: number;
    maxResultBytes: number;
  };
}
```

Sandbox Profile 为实际执行上限。

实际执行可被进一步限制，不得扩大已注册 Profile。

### 27.2 Default Limits

```yaml
sandbox:
  resources:
    max_memory_mib: 512
    max_processes: 64
    cpu_quota_percent: 100
    max_duration: 120s
    max_open_files: 256
    max_single_file_mib: 128

  output:
    max_stdout_bytes: 1048576
    max_stderr_bytes: 262144
    max_result_bytes: 1048576

  environment:
    inherit_host_environment: false
    inherit_unnecessary_fds: false

  security:
    fail_closed: true
    unrestricted_fallback: false
```

所有数值均为待 Spike 验证的初始工程参数。

---

## 28. Sandbox Backend and Feasibility

```mermaid
flowchart TD
    SPIKE["Sandbox Feasibility Spike"]

    ENV["Ubuntu 26.04 · AppArmor · User Manager"]
    CORE["Filesystem · Process Isolation"]
    LAUNCH["Anchor · Launch Closure"]
    RESOURCE["cgroups · Resource Cleanup"]
    NETWORK["Network None"]
    STORAGE["Capacity Protection"]
    JOURNAL["Receipt · Mutation Durability"]
    PERFORMANCE["Performance"]

    REPORT["Feasibility Report"]
    GATE["Capability Release Gate"]

    SPIKE --> ENV
    ENV --> CORE
    ENV --> LAUNCH
    ENV --> RESOURCE
    ENV --> NETWORK
    ENV --> STORAGE
    ENV --> JOURNAL
    ENV --> PERFORMANCE

    CORE --> REPORT
    LAUNCH --> REPORT
    RESOURCE --> REPORT
    NETWORK --> REPORT
    STORAGE --> REPORT
    JOURNAL --> REPORT
    PERFORMANCE --> REPORT

    REPORT --> GATE
```

### 28.1 Backend Candidates

| Component | Candidate |
|---|---|
| Filesystem Isolation | Bubblewrap / Linux Namespaces |
| Process Isolation | PID Namespace |
| Privilege Restriction | NNP / Seccomp |
| Resource Control | cgroups v2 / rlimit |
| Resource Management | systemd Transient Service / Scope |
| Network | Independent Network Namespace |
| Instance Lock | Local OS File Lock |

Backend 最终选择由 Spike 决定。

不将不同 Backend 的资源回收语义视为等价。

不得在验证失败时降低隔离强度。

### 28.2 Environment Requirements

- Ubuntu 26.04 LTS 参考环境。
- AppArmor 与非特权 User Namespace 兼容性。
- 经过验证的 systemd 用户管理器生命周期。
- 按需验证 linger。
- cgroup 控制器委派。
- 本地文件系统持久化语义。
- 控制平面容量保护。
- 可验证的执行资源身份。
- 可验证的启动授权关闭。

### 28.3 Capability Degradation

```mermaid
flowchart TD
    START["Feasibility Results"]
    CORE{"Core Isolation Passed"}
    CLOSE{"Launch and Cleanup Passed"}
    NET{"Network None Passed"}
    READ{"Read-only Capability Passed"}
    WRITE{"Write and Storage Passed"}
    BASH{"Bash Capability Passed"}
    PERF{"Profile Performance Passed"}

    CONTROL["Control Plane Only"]
    READONLY["Verified Read-only"]
    FULL["Verified Native None"]
    OPT["Optimize and Retest"]

    START --> CORE

    CORE -->|No| CONTROL
    CORE -->|Yes| CLOSE

    CLOSE -->|No| CONTROL
    CLOSE -->|Yes| NET

    NET -->|No| CONTROL
    NET -->|Yes| READ

    READ -->|No| CONTROL
    READ -->|Yes| WRITE

    WRITE -->|No| READONLY
    WRITE -->|Yes| BASH

    BASH -->|No| READONLY
    BASH -->|Yes| PERF

    PERF -->|Yes| FULL
    PERF -->|No| OPT
```

| Release Profile | Capability |
|---|---|
| Control Plane Only | Bot、Model、Scheduler，无真实工具 |
| Verified Read-only | 已验证的只读工具 |
| Verified Native None | 全部通过验收的 P0 原生工具 |

每个实际发布 Profile 均独立通过适用安全与性能验收。

---

## 29. Tool Capability Registry

| Tool | Capability | Network | Background |
|---|---|---|---|
| Read | Workspace Read | none | Allow by Policy |
| Glob | Workspace Read | none | Allow by Policy |
| Grep | Workspace Read | none | Allow by Policy |
| Stat | Workspace Read | none | Allow by Policy |
| List | Workspace Read | none | Allow by Policy |
| Write | Workspace Write | none | Default Deny |
| Edit | Workspace Write | none | Default Deny |
| Bash | Process / Possible Write | none | Default Deny |
| Patch | Workspace Write | P1 | Default Deny |
| PTY | Process Execution | P1 | Default Deny |

```mermaid
flowchart TD
    REQUEST["Tool Request"]
    DESCRIPTOR["Trusted Tool Descriptor"]
    POLICY["Effective Permission"]
    TRIGGER["Trigger Limits"]
    TRUST["Run Taint"]

    RESOLVE["Capability Resolver"]
    KIND{"Capability Kind"}

    READ["Read-only Profile"]
    WRITE["Write-capable Profile"]
    PROCESS["Process Profile"]

    STORAGE{"Required Storage Protection"}
    VERIFY["Verified Sandbox Profile"]
    DENY["Reject"]

    REQUEST --> RESOLVE
    DESCRIPTOR --> RESOLVE
    POLICY --> RESOLVE
    TRIGGER --> RESOLVE
    TRUST --> RESOLVE

    RESOLVE --> KIND

    KIND -->|Read| READ
    KIND -->|Write| WRITE
    KIND -->|Process| PROCESS

    READ --> VERIFY
    WRITE --> STORAGE
    PROCESS --> STORAGE

    STORAGE -->|Passed| VERIFY
    STORAGE -->|Unavailable| DENY

    RESOLVE -->|Unauthorized| DENY
```

Read-only 表示不会产生授权范围内的持久业务修改。

临时文件、日志、输出与回执仍必须受到容量控制。

---

## 30. Network Isolation

```mermaid
flowchart TB
    subgraph TRUSTED["Control Plane"]
        GATEWAY["Gateway"]
        PROVIDER["Provider Adapter"]
        SECRET["Secret Broker"]
    end

    LLM["External LLM"]

    subgraph RESTRICTED["Restricted Tool Environment"]
        ENGINE["Engine"]
        CHILDREN["Tool Subprocesses"]
        NETNS["Independent Network Namespace"]
    end

    DENIED["External Connectivity Denied"]

    GATEWAY --> PROVIDER
    SECRET --> PROVIDER
    PROVIDER <--> LLM

    ENGINE --> CHILDREN
    CHILDREN --> NETNS
    NETNS --> DENIED
```

```yaml
network:
  default_mode: none

  enabled_modes:
    - none

  independent_namespace: required
  host_network_fallback: false
  unrestricted_fallback: false

  external_connectivity: false
  inherited_network_sockets: false
  host_unix_socket_access: false

  inbound:
    enabled: false
```

### 30.1 P1 Network

```mermaid
flowchart LR
    AUTH["Explicit Authorization"]
    PROFILE["Network Profile"]
    MODE{"Mode"}

    NONE["None"]
    FULL["Full"]
    RESTRICTED["Restricted"]

    VERIFY["Verified Egress Enforcement"]
    ALLOWED["Authorized Destinations"]

    AUTH --> PROFILE --> MODE

    MODE --> NONE
    MODE --> FULL
    MODE --> RESTRICTED

    FULL --> VERIFY
    RESTRICTED --> VERIFY
    VERIFY --> ALLOWED
```

| Mode | Semantics | Phase |
|---|---|---|
| none | 无外部连通 | P0 |
| full | 显式授权的广泛出站能力 | P1 |
| restricted | 受控目的地访问 | P1 |

full 不表示无限制网络。

P1 必须经过独立安全设计与验证。

---

## 31. Execution Anchor

```mermaid
flowchart TD
    REQUEST["Authorized Execution"]
    ID["Allocate Execution Identity"]
    ANCHOR["Allocate Resource Identity"]
    REGISTER["Durable Pre-registration"]

    PREPARE["Prepare Controlled Resources"]
    VERIFY{"Resource Boundary Verified"}

    READY["Prepared Execution"]
    AUTH["Launch Authorization"]
    EXEC["Restricted Engine"]

    RECOVERY["Recovery Gate"]

    REQUEST --> ID
    ID --> ANCHOR
    ANCHOR --> REGISTER
    REGISTER --> PREPARE

    PREPARE --> VERIFY

    VERIFY -->|Yes| READY
    VERIFY -->|No or Unknown| RECOVERY

    READY --> AUTH
    AUTH --> EXEC
    AUTH -->|Failure or Uncertainty| RECOVERY
```

```typescript
interface ExecutionAnchorIdentity {
  deploymentId: string;
  executionId: string;
  backend: string;
  hostBootId: string;
  resourceGroupKey: string;
  workerIdentity: string;

  backendIdentity?: string;
  supervisorPid?: number;
  supervisorStartTime?: string;
  supervisorPublicKey: string;
}
```

Execution Anchor 必须在资源创建前注册。

Anchor Identity 不依赖单一 PID。

Resource Group Key 不得复用。

Anchor 缺失不自动证明资源已停止。

Supervisor evidence 必须由 Anchor 固定的 Ed25519 SPKI 公钥验证。签名覆盖协议版本、Execution ID、证据类型、创建时间及规范化 payload；Gateway 同时保存签名和 payload 摘要。历史上无签名的记录不得作为启动、进程或关闭证明。

---

## 32. Launch Authorization

```mermaid
stateDiagram-v2
    [*] --> Pending

    Pending --> Issued
    Pending --> Closed

    Issued --> Consumed
    Issued --> Revoking

    Consumed --> Revoking
    Consumed --> Closed

    Revoking --> Closed

    Closed --> [*]
```

```typescript
interface LaunchAuthorization {
  version: number;

  executionId: string;
  requestId: string;
  workerIdentity: string;

  requestDigest: string;
  permissionDigest: string;
  sandboxProfileDigest: string;

  latestStartAt: number;
  executionDeadlineAt: number;

  status:
    | "pending"
    | "issued"
    | "consumed"
    | "revoking"
    | "closed";

  issuedAt?: number;
  consumedAt?: number;
  closedAt?: number;
}
```

### 32.1 Launch Sequence

```mermaid
sequenceDiagram
    autonumber

    participant G as Gateway
    participant D as Store
    participant W as Worker
    participant S as Sandbox Supervisor

    G->>D: Commit execution registration
    G->>D: Commit prepare dispatch marker

    G->>W: Prepare execution
    W->>S: Prepare resource boundary

    S-->>G: Preparation evidence

    G->>G: Revalidate policy and deadline
    G->>D: Commit launch issuance

    D-->>G: Issuance committed

    G->>W: Single-use authorization
    W->>S: Consume authorization

    S->>S: Validate local launch gate

    S-->>G: Start evidence
    G->>D: Commit start evidence
```

### 32.2 Launch Revocation

```mermaid
sequenceDiagram
    autonumber

    participant A as Administrator
    participant G as Gateway
    participant D as Store
    participant S as Supervisor

    A->>G: Revoke permission
    G->>G: Close affected dispatch gate
    G->>D: Commit revocation intent

    G->>S: Request launch closure

    S->>S: Resolve launch and resource operations
    S->>S: Stop affected execution

    alt Closure verified
        S-->>G: Closure evidence
        G->>D: Commit evidence
        G-->>A: Revocation completed
    else Closure uncertain
        S-->>G: Uncertain closure
        G->>D: Persist recovery requirement
        G-->>A: Revocation pending recovery
    end
```

Closed 表示：

- 不再存在有效启动授权。
- 不再存在未决启动操作。
- 不再存在可能重新创建冲突执行的旧控制路径。

不能通过单独更新 SQLite 字段宣布 Closed。

Gateway 重启后不得重新发送旧 Launch Authorization。

Launch Authorization 不是 Execution Lease。

---

## 33. Execution Instance

```mermaid
stateDiagram-v2
    [*] --> Registered

    Registered --> Preparing
    Registered --> NotStarted
    Registered --> Unknown

    Preparing --> Prepared
    Preparing --> NotStarted
    Preparing --> Unknown

    Prepared --> Launching
    Prepared --> NotStarted
    Prepared --> Unknown

    Launching --> Active
    Launching --> NotStarted
    Launching --> Stopped
    Launching --> Unknown

    Active --> Stopping
    Active --> Stopped
    Active --> Unknown

    Stopping --> Stopped
    Stopping --> Unknown

    Unknown --> Stopped
    Unknown --> NotStarted
    Unknown --> ManualReview

    ManualReview --> Unknown

    Stopped --> [*]
    NotStarted --> [*]
```

### 33.1 Execution Purpose

```typescript
type ExecutionPurpose =
  | "tool_attempt"
  | "reconciliation";
```

tool_attempt：

实际执行模型提出的工具调用。

reconciliation：

恢复期间用于收集受限只读证据的独立执行。

Reconciliation：

- 不作为原工具的成功 Execution。
- 不覆盖原 Execution Outcome。
- 不计入普通 Tool Call 重试次数。
- 具有独立且有界的恢复执行预算。
- 必须遵守 Execution Registration 与 Launch Contract。
- 不允许修改业务目标文件。

### 33.2 Independent Execution Facts

```typescript
type StartStatus =
  | "not_started"
  | "started"
  | "unknown";

type ProcessStatus =
  | "not_applicable"
  | "active"
  | "stopped"
  | "unknown";

type ExecutionOutcome =
  | "pending"
  | "not_started"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "unknown";

type EffectStatus =
  | "none"
  | "confirmed"
  | "possible"
  | "unknown";
```

| Lifecycle | Start | Process | Outcome |
|---|---|---|---|
| registered | not_started | not_applicable | pending |
| preparing | not_started | not_applicable / active / unknown | pending |
| prepared | not_started | active / not_applicable | pending |
| launching | unknown | active / unknown | pending |
| active | started | active | pending / reported |
| stopping | started / unknown | active / unknown | pending / reported |
| stopped | started / unknown | stopped | terminal outcome except not_started |
| not_started | not_started | stopped / not_applicable | not_started |
| unknown | Evidence constrained | Evidence constrained | Evidence constrained |
| manual_review | Evidence constrained | Evidence constrained | Evidence constrained |

reported 不是数据库枚举。

reported 表示 succeeded、failed 或 cancelled 已被报告，但资源尚未完成关闭。

### 33.3 Monotonic Facts

- 已确认开始不得恢复为 not_started。
- 已确认停止不得再次启动同一 Execution。
- 已确认业务副作用不得无证据清除。
- 已采用工具结果不得被迟到结果覆盖。
- stopped 与 not_started 必须同时满足 Launch Closed。
- 资源已停止不等于业务结果已知。
- 业务结果已知不等于资源已停止。

---

## 34. Resource Closure

```mermaid
flowchart TD
    START["Execution Closure Request"]

    AUTH["Close Launch Authority"]
    PENDING["Resolve Pending Resource Operations"]
    ID["Validate Resource Identity"]
    STOP["Stop Execution Resources"]
    VERIFY{"Complete Closure Verified"}

    EVIDENCE["Persist Closure Evidence"]
    CLOSED["Execution Closed"]

    UNKNOWN["Uncertain Closure"]
    REVIEW["Manual Review"]

    START --> AUTH
    AUTH --> PENDING
    PENDING --> ID
    ID --> STOP
    STOP --> VERIFY

    VERIFY -->|Yes| EVIDENCE
    EVIDENCE --> CLOSED

    VERIFY -->|No| UNKNOWN
    UNKNOWN --> REVIEW
```

| Observation | Sufficient Alone |
|---|---|
| PID disappeared | No |
| Worker crashed | No |
| Engine returned | No |
| IPC disconnected | No |
| Timeout occurred | No |
| Unit name missing | No |
| cgroup currently empty | No |
| Database launch_status closed | No |
| Verified full closure evidence | Required |

完整资源关闭标准由具体 Backend 的验证契约定义。

必须确认旧执行不会再次产生冲突资源。

Supervisor 位于目标回收资源组之外。

---

## 35. Recoverable Receipts

```mermaid
flowchart LR
    ENGINE["Restricted Engine"]
    SUPERVISOR["Trusted Supervisor"]

    SPOOL["Protected Receipt Spool"]

    GATEWAY["Gateway"]
    STORE[("SQLite")]
    ACK["Durable Commit ACK"]

    ENGINE --> SUPERVISOR
    SUPERVISOR --> SPOOL
    SPOOL --> GATEWAY
    GATEWAY --> STORE
    STORE --> ACK
    ACK --> SUPERVISOR
```

```typescript
interface ExecutionReceipt {
  version: number;

  executionId: string;
  requestId: string;
  anchorDigest: string;
  profileDigest: string;

  outcome: ExecutionOutcome;
  effectStatus: EffectStatus;

  result?: unknown;
  resultDigest: string;

  evidenceReferences: string[];

  createdAt: number;
  signature: string;
}
```

`signature` 使用 Execution Anchor 固定的 Supervisor Ed25519 公钥验证，签名覆盖规范化 Receipt 中除 `signature` 外的全部字段。导入器还须逐项验证 `evidenceReferences` 指向同一 Execution 的已签名证据。

Receipt 不是独立业务数据库。

SQLite 是 Execution Result 的唯一业务权威来源。

Receipt 用于：

- 恢复传输。
- 结果补交。
- 补充可信执行证据。
- Mutation Journal。

Receipt Import 必须具备幂等性。

只有相关证据与结果已完成持久化采用，并且不存在未解决引用时，才能删除 Receipt。

Gateway 保留不可变 Receipt 摘要与签名审计记录。仅已关闭、结果已采用且不存在未解决引用时，才可确认 Protected Spool 中的 Receipt 已清理；Spool 删除不得删除 SQLite 审计记录。

---

## 36. Write / Edit Mutation Contract

### 36.1 Scope

P0 Mutation Journal 仅覆盖：

- 单个常规文件。
- 已验证的本地文件系统。
- 受控 Workspace 写入。
- 单次完整文件内容替换。
- 经过验证的文件元数据策略。

P0 不覆盖：

- 多文件事务。
- Bash 副作用。
- 外部服务副作用。
- 任意文件系统操作的 Exactly Once。
- 自动 Workspace Rollback。

### 36.2 Mutation Lifecycle

```mermaid
flowchart TD
    REQUEST["Write / Edit Request"]
    VALIDATE["Validate Target and Preconditions"]
    DIFF{"Actual Mutation Required"}

    NOOP["Logical No-op"]
    PLAN["Persist Mutation Plan"]
    ACK["Durable Mutation ACK"]
    REPLACE["Authorized Atomic Replacement"]
    DURABLE["Verify Required Durability"]
    APPLIED["Persist Applied Evidence"]
    RESULT["Structured Result"]

    RECOVERY["Recovery Required"]

    REQUEST --> VALIDATE
    VALIDATE --> DIFF

    DIFF -->|No| NOOP
    DIFF -->|Yes| PLAN

    PLAN --> ACK
    ACK --> REPLACE
    REPLACE --> DURABLE
    DURABLE --> APPLIED
    APPLIED --> RESULT

    NOOP --> RESULT

    ACK -->|Uncertainty| RECOVERY
    REPLACE -->|Uncertainty| RECOVERY
    DURABLE -->|Failure| RECOVERY
```

Mutation Plan 的 `planDigest` 使用规范化 JSON 的 SHA-256。摘要字段固定为 `executionId`、launch `requestId`、`toolCallId`、`botId`、`tool`、`relativePath`、`targetIdentityDigest`、前后内容摘要、前后元数据摘要及 `protocolVersion`。`requestId` 必须等于当前 Execution 注册并消费的一次性 Launch Authorization 所绑定的请求 ID。Gateway 在同一 Writer 事务持久化该计划后，发出的 ACK 必须携带完全相同的摘要；Worker 在转发 ACK 前校验它绑定当前待确认计划，Applied 响应也必须回显同一摘要。Rust Engine 与 TypeScript 共用同一 Plan/ACK/Applied JSONL fixture，并在解析边界拒绝未知字段、危险相对路径或无效摘要；Rust Engine 的 Session 状态机测试覆盖当前 Execution 的单一待确认 Plan、匹配 ACK、重复 ACK 和摘要冲突。重复或不匹配的 ACK 不得推进执行。Rust Engine dispatcher 现可为既存单个普通文件生成 Plan、等待 ACK、重验目标后同目录原子替换并执行文件与父目录 fsync；Gateway NativeMutationExecutor 现已接入执行生命周期：将 Engine Plan 经共享 Writer 持久化后才 ACK Worker，等待 Applied 后以 confirmed 关闭 Execution，并通过签名 Receipt 导入/采纳；No-op 走普通成功结果。当前已为 Write/Edit 接入独立 mutation Sandbox Profile：仅将 Bot workspace 绑定为可写，禁止进程和网络；Bash overlay 与 Read-only Profile 保持隔离。Supervisor 校验 RW mount 和授权工具；Native E2E 已验证单文件写入经过 durable Mutation Plan ACK、原子替换及签名 Receipt 导入/采纳。AgentLoop 尚未发布 Write/Edit，launch capability allowlist 仍仅允许 Read，因此模型尚不能调用真实写工具。Workspace usage snapshot 目前只提供带新鲜度和 stop threshold 的容量预检，不是物理硬配额；Workspace 硬配额、临时资源的内核强制边界、Mutation 恢复对账与生产故障矩阵仍待完成，写能力保持关闭。

### 36.3 Mutation Receipt

```typescript
interface MutationReceipt {
  version: number;

  executionId: string;
  requestId: string;
  anchorDigest: string;
  profileDigest: string;

  engineProtocolVersion: number;

  tool: "write" | "edit";

  target: {
    relativePath: string;
    identityDigest: string;
  };

  before: {
    contentDigest: string | "absent";
    metadataDigest?: string;
  };

  after: {
    contentDigest: string;
    metadataDigest?: string;
  };

  appliedMarker: boolean;
  createdAt: number;
}
```

Mutation Contract：

- 相同内容与相同目标元数据必须优先判定为 No-op。
- Receipt 必须绑定 Execution、Request、目标身份与 Profile。
- Mutation ACK 之前不得修改业务目标。
- 暂存文件属于执行资源，必须纳入清理契约。
- 目标文件替换使用已验证的同文件系统原子操作。
- 文件与父目录持久化要求必须经过实际验证。
- 无法证明协议版本兼容时不得自动对账。
- 不支持的目标类型必须拒绝。
- 不允许将字节哈希直接等同于完整文件系统状态。

Supervisor 必须将 Applied 中的 Mutation Receipt 与当前内存中的不可变 Plan 逐字段核对，确认 appliedMarker、目标、前后内容摘要和前后元数据摘要一致。随后 Mutation Receipt 作为 Execution Receipt 的 result 一部分，由 Supervisor 使用 Anchor 公钥对应的 Ed25519 私钥签名；执行结果标记为 succeeded/confirmed。单独的 Mutation Receipt 不作为 Gateway 的业务权威记录。 Gateway 导入成功写入 Receipt 时还必须重建并验证数据库中的不可变 Plan 摘要，绑定 Bot/Run/Tool Call、Execution、Launch Request、Worker、Permission Profile 与 Sandbox 摘要，并确认 Writer ACK 早于 Receipt。No-op Receipt 则要求工具为 Write/Edit、幂等类别为 conditional_idempotent，路径匹配请求且内容摘要等于请求内容。只有这些成功结果可进入工具结果采纳；缺少计划、身份不符或摘要冲突一律拒绝。该校验已接入 Receipt 导入与采纳；数据库迁移 031 更新采纳触发器，仅在只读结果或 conditional_idempotent Write/Edit 的 No-op/匹配 Mutation Plan 条件成立时允许 Receipt 被标记采纳。NativeMutationExecutor 已调用 Plan ACK 协调器并接入 Receipt 导入/采纳；执行前要求控制面容量保护报告 protected。控制面容量保护已覆盖 ext4 字节与 inode 预分配、紧急释放/恢复、符号链接拒绝及最低剩余空间门。Workspace mutation preflight 已同时检查 usage snapshot freshness/stop threshold 与 statfs 可用空间，确保临时替换增长后仍保留配置的全局剩余空间；这不构成 per-workspace OS 级物理配额；mutation Profile、RW mount 和真实写入 receipt 路径已有 Native E2E 覆盖。模型侧能力发布仍关闭；Workspace 硬配额、临时资源内核边界与 Mutation 恢复对账仍待完成。

### 36.4 Exclusive Workspace Mutation

Bot Ownership 仅保证 Gateway 内部执行串行。

它本身不能阻止外部程序修改 Workspace。

自动 Mutation Reconciliation 必须满足：

- 无冲突 Execution。
- 原 Execution 已完整关闭。
- Workspace 写入来源受控。
- 目标身份与元数据契约可验证。
- 不存在外部写入或其他证据冲突。

无法满足时降级为 ManualReview。

---

## 37. Mutation Reconciliation

```mermaid
flowchart TD
    START["Unknown Write / Edit Outcome"]
    CLOSE{"Execution Fully Closed"}
    EVIDENCE{"Valid and Consistent Evidence"}

    REVIEW["Manual Review"]

    STATE["Observe Current Target State"]
    MATCH{"State Classification"}

    BEFORE["Compatible with Before State"]
    AFTER["Compatible with Desired After State"]
    CONFLICT["Conflict or Ambiguity"]

    CANCEL{"Cancellation Intent Exists"}
    POLICY{"Retry Still Authorized"}

    RETRY["Bounded Safe Retry"]
    ADOPT["Adopt Reconciled Logical Result"]
    SETTLE["Safe Cancellation Settlement"]

    START --> CLOSE

    CLOSE -->|No| REVIEW
    CLOSE -->|Yes| EVIDENCE

    EVIDENCE -->|No| REVIEW
    EVIDENCE -->|Yes| STATE

    STATE --> MATCH

    MATCH -->|Before| BEFORE
    MATCH -->|After| AFTER
    MATCH -->|Other| CONFLICT

    CONFLICT --> REVIEW

    BEFORE --> CANCEL
    CANCEL -->|Yes| SETTLE
    CANCEL -->|No| POLICY

    POLICY -->|Yes| RETRY
    POLICY -->|No| SETTLE

    AFTER --> ADOPT
```

### 37.1 Reconciliation Matrix

| Evidence | Disposition |
|---|---|
| 已验证 No-op | Adopt Logical No-op |
| 有效 Receipt、目标与期望后状态一致、无冲突证据 | Adopt Reconciled Result |
| 有效 Receipt、目标与前状态一致、无已应用证据、满足受控写入前提 | Eligible for Bounded Retry |
| Receipt 缺失，但存在充分未应用证据 | Eligible for Bounded Retry |
| Receipt 缺失且缺乏充分证据 | ManualReview |
| Applied Marker 与当前目标状态冲突 | ManualReview |
| 目标身份或元数据冲突 | ManualReview |
| 无法排除外部写入 | ManualReview |
| 原执行或启动授权未关闭 | ManualReview |

Reconciliation 表达的是受限条件下的可采用业务状态。

不能仅凭当前文件哈希断言历史上从未发生过写入。

### 37.2 Retry Rules

- 普通工具自动重试最多一次。
- 重试必须重新评估当前 Policy。
- 重试必须满足原 Run Deadline。
- 重试不得扩大权限。
- Cancellation 后禁止业务重试。
- Reconciliation Execution 使用独立身份与执行预算。
- 证据不足时不得继续尝试写入。

Reconciled Result 不伪造原 Execution 的 succeeded 状态。

---

## 38. Native IPC

```mermaid
flowchart LR
    GATEWAY["Gateway"]
    WORKER["Worker"]
    NAPI["Node Addon"]
    SANDBOX["Rust Sandbox"]
    SUPERVISOR["Supervisor"]
    ENGINE["Engine"]

    GATEWAY <-->|Node.js IPC| WORKER
    WORKER <-->|N-API| NAPI
    NAPI --> SANDBOX
    SANDBOX --> SUPERVISOR
    SUPERVISOR <-->|stdio JSONL| ENGINE
```

```typescript
interface ExecutionEnvelope<T> {
  protocolVersion: number;

  requestId: string;
  executionId: string;

  botId: string;
  runId: string;
  toolCallId: string;

  purpose: ExecutionPurpose;

  permissionProfileId: string;
  sandboxProfileDigest: string;

  payload: T;
}
```

```text
worker.ready
engine.ready

execution.prepare
execution.prepared

execution.launch
execution.launch_consumed
execution.started

execution.output

execution.mutation_planned
execution.mutation_ack
execution.mutation_applied

execution.result

execution.revoke
execution.revoke_ack

execution.stop
execution.stop_evidence

execution.receipt_available
execution.commit_ack

execution.error
```

Gateway 侧的 `src/worker/client.ts` 封装请求、超时和断开事件。`src/worker/protocol.ts` 为双方定义并验证消息，`src/worker/host.ts` 在子进程内管理执行请求及原生调用，`src/worker/index.ts` 启动子进程。执行注册、持久事实与恢复协调遵循原有事务契约。

Worker 进程拥有自己的 `src/supervisor/index.ts` 子进程及 `src/supervisor/client.ts`。Gateway 只启动 Worker，并从受控的 `worker.ready` IPC 固定该 Worker 所报告的 Supervisor PID、Linux `/proc` 启动时刻、Host Boot ID 和公钥；Supervisor 通过 Ed25519 随机挑战完成身份握手。每个 Worker 同时只承载一个 Execution。Gateway 将 Anchor、授权和执行请求经 Worker IPC 交给该 Worker 的 Supervisor，Supervisor 负责真实 systemd/Bubblewrap Engine 生命周期。Worker 在 `execution.stop_evidence` 的关闭签名通过后仍保持占用，直到 `execution.receipt_available` 返回的 Supervisor 签名回执通过校验；Gateway 还须完成 Spool 持久化、导入和适用的结果采用后才释放 Worker。Worker 失联或回执/关闭不确定时不得复用。

独立 `runIsolationProbe()` 诊断接口仍可在固定参数下启动短命 systemd/Bubblewrap 合成进程，验证 namespace、NNP、资源限额和 cgroup 回收；它不接收 Execution ID，不消费 Registry 启动授权，也不向 Registry 写执行证据，不能替代生产资源操作。

IPC 必须验证：

- 协议版本。
- Execution Identity。
- Request Identity。
- Worker Identity。
- Profile Digest。
- 消息大小。
- 生命周期适用性。
- 重复消息处理。
- 有界输出与背压。

---

## 39. Complete Execution Sequence

```mermaid
sequenceDiagram
    autonumber

    participant R as Runtime
    participant G as Governance
    participant D as Store
    participant W as Worker
    participant S as Sandbox
    participant E as Engine

    R->>G: Evaluate tool request

    alt Denied
        G->>D: Commit logical denial
        G-->>R: Denied
    else Approval required
        G->>D: Commit approval and waiting state
        G-->>R: Await approval
    else Authorized
        G->>D: Register execution intent and profile

        R->>W: Prepare execution
        W->>S: Prepare resource boundary

        S-->>R: Preparation evidence

        R->>G: Revalidate authorization and deadline
        G->>D: Commit launch issuance

        R->>W: Issue authorization
        W->>S: Consume authorization
        S->>E: Start restricted Engine

        E-->>S: Structured result

        S->>S: Persist receipt
        S->>S: Verify execution closure

        alt Closure confirmed
            S-->>R: Result and closure evidence

            R->>D: Commit execution facts
            R->>D: Commit logical result and checkpoint

            D-->>R: Commit confirmed
            R-->>W: Commit ACK
        else Closure uncertain
            S-->>R: Recovery required
            R->>D: Persist recovering state
        end
    end
```

---

## 40. Logical Tool Call Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Proposed

    Proposed --> Evaluating
    Proposed --> Cancelled

    Evaluating --> Denied
    Evaluating --> AwaitingApproval
    Evaluating --> Authorized
    Evaluating --> Cancelled
    Evaluating --> Failed

    AwaitingApproval --> Evaluating
    AwaitingApproval --> Denied
    AwaitingApproval --> Cancelled

    Authorized --> IntentCommitted
    Authorized --> Cancelled
    Authorized --> Failed

    IntentCommitted --> Executing
    IntentCommitted --> Reconciling
    IntentCommitted --> Unknown

    Executing --> Succeeded
    Executing --> Failed
    Executing --> Cancelling
    Executing --> Unknown

    Cancelling --> Cancelled
    Cancelling --> Unknown

    Unknown --> Reconciling
    Unknown --> ManualReview

    Reconciling --> Evaluating
    Reconciling --> Succeeded
    Reconciling --> Failed
    Reconciling --> NotStarted
    Reconciling --> Cancelled
    Reconciling --> ManualReview
    Reconciling --> Abandoned

    ManualReview --> Reconciling

    Denied --> [*]
    Succeeded --> [*]
    Failed --> [*]
    NotStarted --> [*]
    Cancelled --> [*]
    Abandoned --> [*]
```

### 40.1 Idempotency

| Tool | Class |
|---|---|
| Read | read_only |
| Glob | read_only |
| Grep | read_only |
| Stat | read_only |
| List | read_only |
| Write | conditional_idempotent |
| Edit | conditional_idempotent |
| Bash | unknown |

### 40.2 Tool Attempts

```mermaid
flowchart TB
    CALL["Logical Tool Call"]

    ATTEMPT1["Tool Attempt 1"]
    RECON["Reconciliation Execution"]
    ATTEMPT2["Tool Attempt 2"]

    CURRENT["Current Execution"]
    SELECTED["Selected Result Reference"]

    CALL --> ATTEMPT1
    CALL --> RECON
    CALL --> ATTEMPT2

    CURRENT -.-> ATTEMPT2
    SELECTED -.-> ATTEMPT2
```

current_execution_id 可以指向当前受控执行，包括 reconciliation。

selected_execution_id 只能指向符合采用规则的普通 tool_attempt。

对账结论保存于 logical_result 与 execution_evidence。

---

# Part VI — Governance

## 41. Governance Pipeline

```mermaid
flowchart TD
    REQUEST["Tool Request"]

    AUTH["Principal Authorization"]
    SYSTEM["System State Gate"]
    CAP["Capability Check"]
    TRUST["Content Trust"]
    TRIGGER["Trigger Policy"]
    PERMISSION["Permission Evaluation"]
    BUDGET["Budget and Limits"]

    DECISION{"Final Decision"}

    ALLOW["Allow"]
    ASK["Approval Required"]
    DENY["Deny"]

    REQUEST --> AUTH
    AUTH --> SYSTEM
    SYSTEM --> CAP
    CAP --> TRUST
    TRUST --> TRIGGER
    TRIGGER --> PERMISSION
    PERMISSION --> BUDGET
    BUDGET --> DECISION

    DECISION --> ALLOW
    DECISION --> ASK
    DECISION --> DENY

    classDef security fill:#15803d,color:#fff,stroke:#166534
    classDef failure fill:#b91c1c,color:#fff,stroke:#991b1b

    class AUTH,SYSTEM,CAP,TRUST,TRIGGER,PERMISSION,BUDGET,ALLOW security
    class DENY failure
```

```text
Hard Deny > Deny > Ask > Allow > Abstain
```

最终 Abstain 转换为 Deny。

审批不得覆盖 Hard Deny。

---

## 42. Principal and Access Control

```mermaid
flowchart LR
    ADMIN["Admin Unix Socket"]
    CLIENT["Client HTTP"]
    INTERNAL["Internal Service"]

    AUTH["Channel Authentication"]
    SCOPE["Resource Authorization"]
    ACTION["Operation Authorization"]

    PRIVILEGED["Privileged Operations"]
    PUBLIC["Client Operations"]
    APPROVAL["Scoped Approval"]
    SERVICE["Internal Operations"]

    ADMIN --> AUTH
    CLIENT --> AUTH
    INTERNAL --> AUTH

    AUTH --> SCOPE
    SCOPE --> ACTION

    ACTION --> PRIVILEGED
    ACTION --> PUBLIC
    ACTION --> APPROVAL
    ACTION --> SERVICE
```

| Principal | Channel | Responsibility |
|---|---|---|
| admin | Admin Socket | 系统管理 |
| operator | Admin Socket | Bot 与 Job 管理 |
| approver | Scoped HTTP / Admin Socket | 指定范围审批 |
| client | Client HTTP | Bot 消息、Run 与事件 |
| system | Internal Service | 内部可信操作 |

不存在 agent Principal。

Principal 类型不能由请求正文自行声明。

全部资源访问必须验证实际 Bot 归属。

Client HTTP 不能访问管理、密钥、Restore 或 ManualReview 处置接口。

---

## 43. Approval Manager

```mermaid
stateDiagram-v2
    [*] --> Pending

    Pending --> Approved
    Pending --> Denied
    Pending --> Expired
    Pending --> Cancelled

    Approved --> Consumed
    Approved --> Invalidated
    Approved --> Expired
    Approved --> Cancelled

    Consumed --> [*]
    Denied --> [*]
    Expired --> [*]
    Cancelled --> [*]
    Invalidated --> [*]
```

### 43.1 Approval Transaction

```mermaid
sequenceDiagram
    autonumber

    participant R as Runtime
    participant G as Governance
    participant D as Store
    participant A as Approver

    R->>G: Request approval
    G->>D: Atomic approval creation and waiting transition

    A->>G: Resolve approval
    G->>G: Validate channel and scope
    G->>D: Commit decision

    G->>G: Revalidate current policy

    alt Valid and authorized
        G->>D: Consume approval and register intent atomically
        G-->>R: Authorized
    else Invalid or expired
        G->>D: Commit denial and resume disposition
        G-->>R: Denied
    end
```

Approval 创建与 Run、Tool Call 等待状态必须原子提交。

Approval Consumption 与 Execution Intent 创建必须原子提交。

```yaml
approval:
  interactive:
    enabled: true
    timeout: 60s
    min_timeout: 15s
    max_timeout: 10m

  background:
    behavior: deny

  channels:
    admin_socket: true
    client_http:
      enabled: true
      requires_principal_type: approver
      requires_bot_scope: true
      interactive_only: true

  limits:
    max_requests_per_run: 3
    max_denied_tool_calls_per_run: 3
    max_identical_denied_retries: 0

  single_consumption: true
  on_timeout: deny
```

---

## 44. Permission Profile

```mermaid
flowchart LR
    GLOBAL["Global Ceiling"]
    INITIAL["Run Initial Profile"]
    CURRENT["Current Bot Profile"]
    TRIGGER["Trigger Policy"]
    REQUEST["Requested Capability"]

    RESOLVER["Permission Intersection"]
    APPROVAL["Bound Approval"]

    EFFECTIVE["Effective Permission"]
    SANDBOX["Immutable Sandbox Profile"]

    GLOBAL --> RESOLVER
    INITIAL --> RESOLVER
    CURRENT --> RESOLVER
    TRIGGER --> RESOLVER
    REQUEST --> RESOLVER

    RESOLVER --> EFFECTIVE
    APPROVAL --> EFFECTIVE

    EFFECTIVE --> SANDBOX
```

```text
EffectivePermission =
    GlobalCeiling
    INTERSECT RunInitialProfile
    INTERSECT CurrentBotProfile
    INTERSECT TriggerPolicy
    INTERSECT RequestedCapability
```

Approval 仅解决 Ask。

Approval 不参与扩大 Permission Intersection。

### 44.1 Permission Revocation

```mermaid
flowchart TD
    UPDATE["Permission Update"]
    KIND{"Change Type"}

    EXPAND["Expansion"]
    FUTURE["Future Runs Only"]

    RESTRICT["Restriction or Mixed"]
    CLOSE["Close Affected Dispatch"]
    COMMIT["Persist Profile and Revocation Intent"]
    REVOKE["Revoke Pending Authorization"]
    STOP["Stop Affected Execution"]
    VERIFY{"Closure Verified"}

    RECOVERY["Recovery Gate"]
    REVIEW["Manual Review"]
    OPEN["Reopen Eligible Dispatch"]

    UPDATE --> KIND

    KIND -->|Expansion| EXPAND
    EXPAND --> FUTURE

    KIND -->|Restriction or Mixed| RESTRICT
    RESTRICT --> CLOSE
    CLOSE --> COMMIT
    COMMIT --> REVOKE
    REVOKE --> STOP
    STOP --> VERIFY

    VERIFY -->|Yes| RECOVERY
    VERIFY -->|No| REVIEW

    RECOVERY -->|Resolved| OPEN
    RECOVERY -->|Unresolved| REVIEW
```

权限扩张默认仅影响未来 Run。

权限收紧影响现有 Run。

Revocation 完成状态必须与实际关闭证据一致。

不能保证撤销之前已经发生的副作用被回滚。

### 44.2 Default Permission Profile

Gateway 在 `system_state` 保存带递增 revision 的默认 Permission Profile，初始为 `{}`。默认档案只是新建 Bot 的创建模板：创建时未显式提供 `permissionProfile` 才复制，复制结果成为该 Bot 独立的不可变权限修订。默认档案变化不会改写已有 Bot；创建时显式提供的权限覆盖默认值。更新默认档案通过 Storage Write Command Queue 提交，并保留审计记录。Admin Socket 的 `GET/PATCH /api/permission-defaults` 管理该模板，`GET /api/permission-tools` 发布当前配置的内置工具、插件工具及 `bash_process` / `plugins` 权限范围，供 WebUI 与 JSON 编辑器之间同步展示。

---

## 45. Secret Broker

```mermaid
flowchart LR
    ADMIN["Administrator"]
    KEY["Master Key Source"]

    STORE["Encrypted Secret Store"]
    BROKER["Provider Credential Broker"]
    PROVIDER["Provider Adapter"]

    ADMIN --> STORE
    KEY --> STORE
    STORE --> BROKER
    BROKER --> PROVIDER

    GRANT["Tool Secret Grant · P1"]
    ENGINE["Restricted Engine"]

    STORE -.-> GRANT
    GRANT -.-> ENGINE
```

P0：

- Provider Credential Management。
- Encrypted Secret Storage。
- Master Key Management。
- Credential Reference。
- Known Secret Redaction。

P1：

- Scoped Tool Secret Grant。
- Tool Secret Injection。

Provider Credential 不进入 Engine 环境。

日志脱敏属于 Best Effort，不构成数据防泄漏保证。

---

# Part VII — Recovery

## 46. Unified Recovery Gate

```mermaid
flowchart TD
    START["Crash · Timeout · Cancel · Revocation"]

    FREEZE["Freeze Affected Bot"]
    INSPECT["Inspect Durable Records"]

    CLOSE["Close Launch Authority"]
    STOP["Resolve and Stop Old Resources"]

    VERIFIED{"Closure Confirmed"}

    IMPORT["Validate and Import Receipts"]
    CLASSIFY["Classify Outcome and Effects"]

    CANCEL{"Cancellation Intent"}
    RESOLVE{"Recovery Disposition"}

    RESUME["Resume Existing Checkpoint"]
    RETRY["Bounded Authorized Retry"]
    RECON["Read-only Reconciliation"]
    TERMINAL["Safe Terminal Settlement"]
    REVIEW["Manual Review"]

    START --> FREEZE
    FREEZE --> INSPECT
    INSPECT --> CLOSE
    CLOSE --> STOP
    STOP --> VERIFIED

    VERIFIED -->|No| REVIEW
    VERIFIED -->|Yes| IMPORT

    IMPORT --> CLASSIFY
    CLASSIFY --> CANCEL

    CANCEL -->|Yes| RECON
    CANCEL -->|No| RESOLVE

    RESOLVE -->|Committed result| RESUME
    RESOLVE -->|Safe retry| RETRY
    RESOLVE -->|Mutation uncertainty| RECON
    RESOLVE -->|Known terminal| TERMINAL
    RESOLVE -->|Unresolved| REVIEW

    RECON -->|Resolved| TERMINAL
    RECON -->|Resume permitted| RESUME
    RECON -->|Retry permitted| RETRY
    RECON -->|Unresolved| REVIEW

    RETRY -->|Committed result| RESUME
    RETRY -->|Uncertain| REVIEW

    classDef security fill:#15803d,color:#fff,stroke:#166534
    classDef failure fill:#b91c1c,color:#fff,stroke:#991b1b

    class FREEZE,CLOSE,STOP,IMPORT,CLASSIFY,RECON security
    class REVIEW failure
```

Cancellation Intent 存在时，Resume 与 Retry 分支不可达。

Recovery Gate 可以处理没有真实 Execution 的模型调用恢复。

没有真实 Execution 时，资源关闭检查为不适用，而非未知。

### 46.1 Recovery Decision Matrix

| Situation | Action |
|---|---|
| 无已注册执行，Checkpoint 完整 | Resume Checkpoint |
| Model Response Unknown，无本地执行遗留 | Safe Failure |
| Usage Unknown，Response 已提交 | Continue without replay |
| 执行确认未开始 | Reevaluate if permitted |
| 持久取消意图 + 已导入且签名验证的 not_started Receipt + 关闭的 Launch Gate/资源 | Safe Abort；只跳过针对该确证未启动执行的 ManualReview 阻断，不触发工具重试 |
| 工具结果已提交 | Consume Result |
| 有效未采用 Receipt | Validate and Import |
| 已停止只读执行，结果丢失 | Bounded Retry |
| Write/Edit 满足对账前提 | Mutation Reconciliation |
| Write/Edit 证据冲突 | ManualReview |
| Bash 副作用未知 | ManualReview |
| Launch 无法关闭 | ManualReview |
| 资源无法确认关闭 | ManualReview |
| Cancellation 且所有影响已处置 | Safe Abort |
| Cancellation 且副作用仍未知 | Reconcile or ManualReview |

---

## 47. Manual Review

```mermaid
flowchart TD
    UNKNOWN["Unresolved Execution"]
    RECORD["Persist Recovery Review"]
    BLOCK["Retain Bot Ownership"]
    ALERT["Persistent Alert"]

    ACTION{"Authorized Resolution"}

    VERIFY["Supply Verification Evidence"]
    ABANDON["Request Abandonment"]
    WAIT["Remain Blocked"]

    GATE["Recovery Gate"]
    SAFE{"Closure and Disposition Valid"}

    RESUME["Resume or Settle"]
    HOLD["Keep Quarantined"]

    UNKNOWN --> RECORD
    RECORD --> BLOCK
    BLOCK --> ALERT
    ALERT --> ACTION

    ACTION --> VERIFY
    ACTION --> ABANDON
    ACTION --> WAIT

    VERIFY --> GATE
    ABANDON --> GATE

    GATE --> SAFE
    SAFE -->|Yes| RESUME
    SAFE -->|No| HOLD
```

Authorized Abandonment：

- 仅允许在资源与启动权限均确认关闭后执行。
- 表示管理员接受剩余未知业务影响。
- 不伪造成功或未发生副作用。
- 不自动回滚。
- 不自动重放。
- 必须持久化审计。

Evidence Reconciliation is available through `POST /api/ops/recovery/reviews/{reviewId}/reconcile`. The request contains an administrator reason; evidence is never accepted as caller-authored JSON. Gateway selects the matching Handoff from its protected local Receipt Spool, validates the pinned Supervisor signatures and closure facts with `importExecutionRecoveryHandoff`, then asks the Recovery Gate to reconcile the existing Run checkpoint and execution records. If startup already imported and removed the Handoff, the Gate may use those durable verified records. The Review is resolved only when the Gate returns `resume`; otherwise the Run remains `manual_review`, the Review remains active, and the action is audited as denied. Provider outcomes that remain unknown are not retried by this path. The current Handoff importer supports read-only tools only.

```yaml
recovery:
  require_previous_execution_closed: true
  require_previous_launch_closed: true

  auto_reconcile:
    read_only: true
    conditional_idempotent: true
    unknown: false
    non_idempotent: false
    max_tool_retries: 1
    max_reconciliation_attempts: 1

  manual_review:
    blocking_scope: bot
    retain_ownership: true
    persistent_alert: true
    review_reminder_after: 24h
    auto_abandon: false
    timeout_action: keep_quarantined
```

ManualReview 的 24h 为提醒时间，不是自动解除隔离的 Deadline。

---

## 48. Late Results and Evidence

```mermaid
flowchart TD
    REPORT["Execution Report"]

    ID{"Known Execution"}
    SCOPE{"Identity and Scope Match"}
    PROFILE{"Profile Digest Match"}
    STATE{"State Accepts Update"}

    COMMIT["Conditional Atomic Commit"]
    LATE["Append Validated Late Evidence"]
    REJECT["Reject Report"]
    RECOVERY["Recovery Evaluation"]

    REPORT --> ID

    ID -->|No| REJECT
    ID -->|Yes| SCOPE

    SCOPE -->|No| REJECT
    SCOPE -->|Yes| PROFILE

    PROFILE -->|No| REJECT
    PROFILE -->|Yes| STATE

    STATE -->|Yes| COMMIT
    STATE -->|No| LATE

    LATE --> RECOVERY
```

身份、归属或摘要不匹配的报告不得作为可信执行证据导入。

可以记录有界安全审计。

可信迟到证据可以追加。

不得直接覆盖已采用结果或已确认执行事实。

---

# Part VIII — Persistence

## 49. SQLite Architecture

```mermaid
flowchart TB
    SERVICES["Business Services"]
    STORE["Store Facade"]

    CRITICAL["Critical Transaction Queue"]
    STREAM["Bounded Streaming Buffer"]

    WRITER["Single Write Coordinator"]
    SQLITE[("SQLite WAL")]

    COMMIT["Commit Confirmed"]
    EVENTS["Event Bus Wakeup"]
    SSE["SSE Dispatcher"]

    SERVICES --> STORE

    STORE --> CRITICAL
    STORE --> STREAM

    CRITICAL --> WRITER
    STREAM --> WRITER

    WRITER --> SQLITE
    SQLITE --> COMMIT

    COMMIT --> EVENTS
    EVENTS --> SSE
```

SQLite 由 Gateway 唯一逻辑写入者管理。

Worker、Engine、Sandbox 不直接访问业务数据库。

可选 Storage Worker Thread 仍属于 Gateway。所有写请求必须使用有界、版本化的命令 IPC；SQL 回调不得跨线程传递。业务状态、提交账本与持久事件在同一事务提交，写入 ACK 后才唤醒 Event Bus。超时或 IPC 中断按提交结果未知处理，必须先根据事务内提交账本协调，禁止盲目重放外部副作用。详细协议、分阶段迁移及故障注入门见 [S7 Async Single Writer Contract](../../apps/gateway/docs/spikes/s7-async-writer-contract.md)。

---

## 50. Core Domain ER Diagram

```mermaid
erDiagram
    BOT ||--o{ RUN : owns
    BOT ||--o{ MESSAGE : contains
    BOT ||--o{ PERMISSION_PROFILE : versions
    BOT ||--o{ MEMORY_ENTRY : stores

    RUN ||--o{ MESSAGE : produces
    RUN ||--o{ MODEL_INVOCATION : invokes
    RUN ||--o{ TOOL_CALL : contains

    MODEL_INVOCATION ||--o{ TOOL_CALL : proposes

    TOOL_CALL ||--o{ EXECUTION_INSTANCE : attempts
    TOOL_CALL ||--o{ APPROVAL : requires

    EXECUTION_INSTANCE ||--o{ EXECUTION_EVIDENCE : records

    TOOL_CALL o|--o{ MESSAGE : referenced_by

    BOT {
        text id PK
        text name
        text lifecycle_status
        text workspace_path UK
        text model
        text active_run_id FK
        text current_permission_profile_id FK
        integer context_version
        integer history_revision
        integer next_admission_sequence
        integer created_at
        integer updated_at
    }

    RUN {
        text id PK
        text bot_id FK
        text permission_profile_id FK
        text job_run_id FK
        integer admission_sequence
        integer context_version
        text status
        text trigger_type
        text trigger_snapshot
        text input_snapshot
        text checkpoint
        text cancellation_intent
        integer queue_deadline_at
        integer deadline_at
        integer tainted
        text taint_sources
        integer model_call_count
        integer tool_call_count
        integer created_at
        integer updated_at
    }

    MESSAGE {
        text id PK
        text bot_id FK
        text run_id FK
        text tool_call_id FK
        text model_invocation_id FK
        integer message_ordinal
        text role
        text source
        text content
        text visibility
        text content_trust
        text instruction_authority
        text provenance
        integer created_at
    }

    TOOL_CALL {
        text id PK
        text bot_id FK
        text run_id FK
        text invocation_id FK
        text provider_tool_call_id
        integer ordinal
        text tool_name
        text arguments
        text request_digest
        text status
        text idempotency_class
        text logical_result
        text current_execution_id FK
        text selected_execution_id FK
        integer created_at
        integer updated_at
    }

    EXECUTION_INSTANCE {
        text id PK
        text bot_id FK
        text tool_call_id FK
        text request_id UK
        text purpose
        integer attempt_ordinal
        text permission_profile_id FK
        text effective_profile
        text effective_profile_digest
        text anchor_identity
        text anchor_key UK
        text launch_status
        text launch_authorization
        text lifecycle_status
        text start_status
        text process_status
        text outcome
        text effect_status
        text result
        text content_trust
        text provenance
        integer registered_at
        integer dispatched_at
        integer started_at
        integer stopped_at
    }

    EXECUTION_EVIDENCE {
        text id PK
        text execution_id FK
        text source
        text evidence_type
        text payload
        text digest
        integer created_at
        text signature
    }

    MODEL_INVOCATION {
        text id PK
        text run_id FK
        integer ordinal
        text provider
        text model
        text status
        text request_digest
        text request_snapshot
        text response
        integer created_at
        integer dispatched_at
        integer settled_at
    }

    APPROVAL {
        text id PK
        text tool_call_id FK
        text request_digest
        text permission_profile_id FK
        text policy_digest
        text status
        text resolved_by FK
        text resolved_channel
        integer expires_at
        integer resolved_at
        integer consumed_at
    }

    PERMISSION_PROFILE {
        text id PK
        text bot_id FK
        integer version
        text profile
        integer created_at
    }

    MEMORY_ENTRY {
        text id PK
        text bot_id FK
        text content
        text content_trust
        text instruction_authority
        text provenance
        integer created_at
    }
```

Message 统一归属 Run。

P0 不创建无 Run 归属的任意历史消息。

系统指令通过受控 Instruction Snapshot 注入。

---

## 51. Scheduler and Budget ER Diagram

```mermaid
erDiagram
    BOT ||--o{ JOB : schedules
    JOB ||--o{ JOB_RUN : triggers

    JOB_RUN o|--o| RUN : linked_to

    MODEL_INVOCATION ||--|| BUDGET_RESERVATION : reserves
    MODEL_INVOCATION ||--o| USAGE : reports

    RUN ||--o{ RECOVERY_REVIEW : requires
    BOT o|--o{ ALERT : concerns

    JOB {
        text id PK
        text bot_id FK
        text type
        integer revision
        text schedule
        text payload
        text status
        integer next_run_at
        integer created_at
    }

    JOB_RUN {
        text id PK
        text bot_id FK
        text job_id FK
        integer job_revision
        text dedup_key
        text status
        integer scheduled_at
        integer settled_at
    }

    BUDGET_RESERVATION {
        text id PK
        text invocation_id FK
        integer reserved_micros
        text currency
        text status
        integer created_at
        integer settled_at
    }

    USAGE {
        text id PK
        text invocation_id FK
        integer input_tokens
        integer output_tokens
        integer cost_micros
        text currency
        text usage_status
    }

    RECOVERY_REVIEW {
        text id PK
        text run_id FK
        text reason
        text status
        text resolution
        integer review_after
        integer resolved_at
    }

    ALERT {
        text id PK
        text bot_id FK
        text severity
        text status
        text payload
        integer created_at
    }
```

---

## 52. Identity and Audit ER Diagram

```mermaid
erDiagram
    PRINCIPAL ||--o{ API_KEY : holds
    PRINCIPAL ||--o{ IDEMPOTENCY_KEY : submits
    PRINCIPAL o|--o{ AUDIT_LOG : performs
    PRINCIPAL o|--o{ APPROVAL : resolves

    BOT o|--o{ AUDIT_LOG : concerns
    RUN o|--o{ AUDIT_LOG : concerns

    PRINCIPAL {
        text id PK
        text type
        text name
        text scope
        text status
        integer created_at
    }

    API_KEY {
        text id PK
        text principal_id FK
        text key_hash
        text status
        integer expires_at
        integer revoked_at
    }

    IDEMPOTENCY_KEY {
        text id PK
        text principal_id FK
        text operation
        text resource_scope
        text idempotency_key
        text request_digest
        text response_reference
        integer created_at
        integer expires_at
    }

    AUDIT_LOG {
        integer id PK
        text principal_id FK
        text bot_id FK
        text run_id FK
        text action
        text decision
        text payload
        integer created_at
    }

    APPROVAL {
        text id PK
        text tool_call_id FK
        text resolved_by FK
        text status
    }
```

---

## 53. Operations ER Diagram

```mermaid
erDiagram
    BOT o|--o{ EVENT : emits
    RUN o|--o{ EVENT : emits

    BOT ||--o| WORKSPACE_USAGE : measures

    EVENT {
        integer id PK
        text bot_id FK
        text run_id FK
        text type
        text payload
        integer created_at
    }

    WORKSPACE_USAGE {
        text bot_id PK
        integer estimated_bytes
        integer estimated_files
        text protection_status
        integer scanned_at
    }

    SYSTEM_STATE {
        text key PK
        text value
        integer updated_at
    }

    SECRET_REF {
        text id PK
        text name UK
        text storage_reference
        integer created_at
        integer updated_at
    }

    GLOBAL_MEMORY_ENTRY {
        text id PK
        text content
        text content_trust
        text instruction_authority
        text provenance
        integer created_at
    }

    SCHEMA_MIGRATION {
        integer version PK
        text checksum
        integer applied_at
    }
```

---

## 54. Database Constraints

### 54.1 Ownership Indexes

```sql
CREATE UNIQUE INDEX uq_runs_owned_bot
ON runs(bot_id)
WHERE status IN (
    'running',
    'awaiting_approval',
    'cancelling',
    'recovering',
    'manual_review'
);

CREATE UNIQUE INDEX uq_runs_bot_id
ON runs(bot_id, id);

CREATE UNIQUE INDEX uq_runs_admission_sequence
ON runs(bot_id, admission_sequence);
```

bots 表：

```sql
FOREIGN KEY (id, active_run_id)
REFERENCES runs(bot_id, id)
DEFERRABLE INITIALLY DEFERRED
```

### 54.2 Ownership Invariant Query

```sql
SELECT
    r.id AS violation_id,
    'owned_run_without_pointer' AS reason
FROM runs r
WHERE r.status IN (
    'running',
    'awaiting_approval',
    'cancelling',
    'recovering',
    'manual_review'
)
AND NOT EXISTS (
    SELECT 1
    FROM bots b
    WHERE b.id = r.bot_id
      AND b.active_run_id = r.id
)

UNION ALL

SELECT
    b.id AS violation_id,
    'pointer_without_owned_run' AS reason
FROM bots b
WHERE b.active_run_id IS NOT NULL
AND NOT EXISTS (
    SELECT 1
    FROM runs r
    WHERE r.id = b.active_run_id
      AND r.bot_id = b.id
      AND r.status IN (
          'running',
          'awaiting_approval',
          'cancelling',
          'recovering',
          'manual_review'
      )
);
```

所有影响 Ownership 的事务提交前执行。

结果必须为零行。

### 54.3 Terminal State Protection

```sql
CREATE TRIGGER trg_runs_terminal_immutable
BEFORE UPDATE OF status ON runs
WHEN OLD.status IN (
    'completed',
    'failed',
    'aborted',
    'abandoned'
)
AND NEW.status <> OLD.status
BEGIN
    SELECT RAISE(
        ABORT,
        'terminal run status is immutable'
    );
END;
```

Run.status 必须 NOT NULL 并具有完整枚举 CHECK。

状态不变量不依赖可延迟 Trigger。

### 54.4 Composite Ownership References

```sql
CREATE UNIQUE INDEX uq_profiles_bot_id
ON permission_profiles(bot_id, id);

CREATE UNIQUE INDEX uq_profiles_bot_version
ON permission_profiles(bot_id, version);

CREATE UNIQUE INDEX uq_tools_bot_id
ON tool_calls(bot_id, id);

CREATE UNIQUE INDEX uq_tools_run_id
ON tool_calls(run_id, id);

CREATE UNIQUE INDEX uq_invocations_run_id
ON model_invocations(run_id, id);

CREATE UNIQUE INDEX uq_execution_tool_id
ON execution_instances(tool_call_id, id);

CREATE UNIQUE INDEX uq_jobs_bot_id
ON jobs(bot_id, id);

CREATE UNIQUE INDEX uq_job_runs_bot_id
ON job_runs(bot_id, id);
```

跨表归属约束：

```text
runs(bot_id, permission_profile_id)
    -> permission_profiles(bot_id, id)

runs(bot_id, job_run_id)
    -> job_runs(bot_id, id)

messages(bot_id, run_id)
    -> runs(bot_id, id)

messages(run_id, tool_call_id)
    -> tool_calls(run_id, id)

messages(run_id, model_invocation_id)
    -> model_invocations(run_id, id)

tool_calls(bot_id, run_id)
    -> runs(bot_id, id)

tool_calls(run_id, invocation_id)
    -> model_invocations(run_id, id)

execution_instances(bot_id, tool_call_id)
    -> tool_calls(bot_id, id)

execution_instances(bot_id, permission_profile_id)
    -> permission_profiles(bot_id, id)

job_runs(bot_id, job_id)
    -> jobs(bot_id, id)
```

实现阶段按表归属逐步创建约束。messages(run_id, tool_call_id) -> tool_calls(run_id, id) 必须与 A4 的 tool_calls 表在同一迁移阶段启用；在父表不存在时，SQLite 即使面对 NULL 引用也会拒绝普通消息写入。A4 创建父表后恢复该复合外键。

SQLite 复合外键中存在 NULL 时可能不检查完整父记录匹配。

因此所有必需归属字段必须 NOT NULL。

可选引用必须通过独立 CHECK 或 Store Transaction Contract 约束。

Approval、Audit、Event 同样必须验证实际资源归属。

### 54.5 Message Constraints

```sql
CHECK (
    (
        role = 'tool'
        AND source = 'tool_reference'
        AND content IS NULL
        AND tool_call_id IS NOT NULL
    )
    OR
    (
        role IN ('user', 'assistant', 'system')
        AND source <> 'tool_reference'
        AND content IS NOT NULL
        AND tool_call_id IS NULL
    )
)
```

```sql
CREATE UNIQUE INDEX uq_message_run_ordinal
ON messages(run_id, message_ordinal);

CREATE UNIQUE INDEX uq_message_tool_reference
ON messages(tool_call_id)
WHERE tool_call_id IS NOT NULL;
```

messages.bot_id 与 messages.run_id 必须 NOT NULL。

role、source、visibility、content_trust 与 instruction_authority 必须有完整枚举约束。

### 54.6 Execution Reference Constraints

```sql
FOREIGN KEY (id, current_execution_id)
REFERENCES execution_instances(tool_call_id, id)
DEFERRABLE INITIALLY DEFERRED
```

```sql
FOREIGN KEY (id, selected_execution_id)
REFERENCES execution_instances(tool_call_id, id)
DEFERRABLE INITIALLY DEFERRED
```

```sql
CREATE UNIQUE INDEX uq_execution_attempt
ON execution_instances(
    tool_call_id,
    purpose,
    attempt_ordinal
);
```

selected_execution_id 对应的 Execution 必须满足：

- purpose = tool_attempt。
- Execution 已关闭。
- 结果已符合采用条件。
- 属于相同 Tool Call。

跨表条件由 Store 在事务提交前验证。

### 54.7 Execution Fact Constraints

```sql
CHECK (
    outcome <> 'not_started'
    OR (
        start_status = 'not_started'
        AND effect_status = 'none'
    )
)
```

```sql
CHECK (
    outcome NOT IN (
        'succeeded',
        'failed',
        'cancelled'
    )
    OR start_status = 'started'
)
```

```sql
CHECK (
    lifecycle_status <> 'stopped'
    OR (
        process_status = 'stopped'
        AND start_status IN ('started', 'unknown')
        AND outcome NOT IN ('pending', 'not_started')
        AND launch_status = 'closed'
    )
)
```

```sql
CHECK (
    lifecycle_status <> 'not_started'
    OR (
        start_status = 'not_started'
        AND process_status IN (
            'not_applicable',
            'stopped'
        )
        AND outcome = 'not_started'
        AND effect_status = 'none'
        AND launch_status = 'closed'
    )
)
```

所有事实字段必须 NOT NULL。

正式迁移必须覆盖完整合法状态组合。

### 54.8 Scheduler Constraints

```sql
CREATE UNIQUE INDEX uq_runs_job_run
ON runs(job_run_id)
WHERE job_run_id IS NOT NULL;

CREATE UNIQUE INDEX uq_job_runs_dedup
ON job_runs(job_id, dedup_key);
```

### 54.9 Budget Constraints

```sql
CREATE UNIQUE INDEX uq_budget_invocation
ON budget_reservations(invocation_id);

CREATE UNIQUE INDEX uq_usage_invocation
ON usage(invocation_id);
```

费用使用非负整数 micros。

未知费用使用明确状态与可空 Actual Value。

不得以零费用替代未知费用。

### 54.10 Idempotency Constraints

```sql
CREATE UNIQUE INDEX uq_idempotency_scope
ON idempotency_keys(
    principal_id,
    operation,
    resource_scope,
    idempotency_key
);
```

所有组成幂等范围的字段必须 NOT NULL。

### 54.11 Migration Requirements

上述 SQL 为关键约束片段，不是完整 Migration。

正式迁移必须补充：

- PRIMARY KEY。
- NOT NULL。
- 完整 CHECK。
- 全部 Foreign Key。
- 循环外键的合法创建方式。
- 状态枚举。
- 数据升级策略。
- 事务级不变量。
- Startup Integrity Check。
- Crash Injection。

---

### 54.12 Initial P0 Enum Sets

The initial P0 migration uses these closed sets; adding values requires a forward migration:

| Field | Values |
| --- | --- |
| `bots.lifecycle_status` | `enabled`, `paused`, `deleting`, `deleted` |
| `runs.status` | `queued`, `running`, `awaiting_approval`, `cancelling`, `recovering`, `manual_review`, `completed`, `failed`, `aborted`, `abandoned` |
| `runs.trigger_type` | `interactive`, `job`, `heartbeat` |
| `tool_calls.status` | `proposed`, `evaluating`, `denied`, `awaiting_approval`, `authorized`, `intent_committed`, `executing`, `succeeded`, `failed`, `cancelling`, `cancelled`, `unknown`, `reconciling`, `manual_review`, `not_started`, `abandoned` |
| `tool_calls.idempotency_class` | `read_only`, `conditional_idempotent`, `unknown` |
| `messages.role` | `user`, `assistant`, `system`, `tool` |
| `messages.source` | `client_input`, `provider_response`, `system_instruction`, `tool_reference`, `job_trigger`, `heartbeat` |
| `messages.visibility` | `public`, `staged`, `internal` |
| `messages.content_trust` | `trusted`, `untrusted`, `mixed`, `unknown` |
| `messages.instruction_authority` | `system`, `authorized_user`, `data` |
| `principals.type` | `user`, `agent`, `service` |
| `principals.status` | `active`, `disabled` |
| `model_invocations.status` | `prepared`, `invoking`, `completed`, `failed`, `cancelled`, `unknown`, `reconciled` |
| `model_invocations.transport_status` | `not_dispatched`, `dispatched`, `succeeded`, `failed`, `unknown` |
| `model_invocations.usage_status` | `not_reported`, `reported`, `unknown` |
| `budget_reservations.status` | `reserved`, `settled`, `unknown` |
| `usage.usage_status` | `known`, `unknown` |

`principals.type` is an identity category; administrator privilege remains in the scoped authorization data and is not a principal type. Unknown usage has no numeric actual values and is not coerced to zero.

## 55. Database Authority

| Data | Authority |
|---|---|
| Bot Lifecycle | bots.lifecycle_status |
| Bot Ownership | bots.active_run_id |
| Current Permission | bots.current_permission_profile_id |
| History Revision | bots.history_revision |
| Context Version | bots.context_version |
| Run Status | runs.status |
| Run Snapshot | runs.input_snapshot |
| Run Deadline | runs.deadline_at |
| Cancellation | runs.cancellation_intent |
| Checkpoint | runs.checkpoint |
| Taint | runs.tainted |
| Tool Status | tool_calls.status |
| Logical Result | tool_calls.logical_result |
| Current Execution | tool_calls.current_execution_id |
| Selected Execution | tool_calls.selected_execution_id |
| Execution State | execution_instances |
| Launch Status | execution_instances.launch_status |
| Execution Evidence | execution_evidence |
| Model Response | model_invocations.response |
| Budget Reservation | budget_reservations |
| Actual Usage | usage |
| Conversation | messages |
| Memory | memory_entries |
| Global Memory | global_memory_entries |
| System Mode | system_state |
| Data Epoch | system_state |

---

## 56. Table Inventory

### 56.1 P0 Tables

```text
SQLite
├── bots
├── messages
├── runs
├── tool_calls
├── execution_instances
├── execution_evidence
├── execution_receipts
├── approvals
├── permission_profiles
├── model_invocations
├── budget_reservations
├── usage
├── usage_reconciliations
├── jobs
├── job_runs
├── memory_entries
├── global_memory_entries
├── recovery_reviews
├── alerts
├── logical_models
├── channels
├── channel_revisions
├── channel_models
├── routing_policies
├── channel_health
├── model_attempts
├── model_attempt_usage
├── provider_states
├── model_pricings
├── principals
├── api_keys
├── idempotency_keys
├── secret_refs
├── events
├── audit_log
├── execution_mutation_plans
├── workspace_usage
├── system_state
└── schema_migrations
```

当前清单包含 39 张逻辑业务数据表。`model_attempt_usage` 保留每次供应商 Attempt 的独立用量与对账事实；`execution_mutation_plans` 持久化 Write/Edit 目标替换前获得确认的不可变计划。

以下表属于协议或运行容量支撑数据，不计入逻辑业务表数量：`storage_commit_ledger`、`model_invocation_response_staging`、`run_storage_reservations`、`workspace_storage_reservations`。它们仍受 SQLite 迁移、完整性检查与保留约束管理。Gateway 源码表清单包含上述 39 张业务表与 4 张支撑表，共 43 张。

SQLite 内部系统表不计入。

### 56.2 P1 Tables

```text
SQLite
├── context_summaries
├── breaker_state
└── tool_secret_grants
```

---

## 57. Store and WAL

```yaml
storage:
  sqlite:
    journal_mode: wal
    synchronous: full
    foreign_keys: true
    busy_timeout_ms: 3000

  write_coordinator:
    priority: critical_first
    critical_preempts_between_batches: true

  streaming:
    flush_interval_ms: 100
    max_batch_events: 64
    max_batch_bytes: 65536
    max_pending_bytes_per_run: 65536
    publish_after_commit: true
    flush_before_terminal_event: true
    overflow_policy: backpressure
```

```mermaid
flowchart TD
    DB[("SQLite / WAL")]
    MONITOR["WAL and Capacity Monitor"]

    STATE{"Storage State"}

    NORMAL["Normal"]
    CHECKPOINT["Bounded Checkpoint"]
    PRESSURE["Close New Dispatch"]
    ERROR["Storage Failure Recovery"]

    DB --> MONITOR
    MONITOR --> STATE

    STATE -->|Normal| NORMAL
    STATE -->|WAL threshold| CHECKPOINT
    STATE -->|Capacity pressure| PRESSURE
    STATE -->|I/O failure| ERROR
```

禁止长时间 SQLite Read Transaction。

SQLite Busy 重试必须有界。

Commit 结果不确定时不得重复执行外部副作用。

数据库写入失败时关闭新执行入口。

未完成清理工作仍需尽力安全处置。

---

# Part IX — Always On

## 58. Scheduler

```mermaid
flowchart LR
    INTERVAL["Interval"]
    HEARTBEAT["Heartbeat"]
    MANUAL["Manual Trigger"]

    SCAN["Due Job Scanner"]
    ADMIT["Transactional Admission"]
    QUEUE["Persistent Run Queue"]
    RUNTIME["Agent Runtime"]
    SETTLE["Run / Job Settlement"]

    INTERVAL --> SCAN
    HEARTBEAT --> SCAN
    SCAN --> ADMIT
    MANUAL --> ADMIT

    ADMIT --> QUEUE
    QUEUE --> RUNTIME
    RUNTIME --> SETTLE

    SETTLE -.->|Committed notification| SCAN
```

Scheduler 不执行独立 Agent Loop。

所有任务进入统一 Run Admission。

### 58.1 Job Deduplication

```text
Periodic:

job_id + job_revision + scheduled_occurrence
```

```text
Manual:

job_id + principal_id + idempotency_key
```

Job Run 创建、Run 创建、Dedup Record 与 next_run_at 更新必须原子提交。

Job 修改后使用新的 revision。

已创建 Run 保留原 Trigger Snapshot。

### 58.2 Job Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Enabled

    Enabled --> Paused
    Paused --> Enabled

    Enabled --> Deleted
    Paused --> Deleted

    Deleted --> [*]
```

```mermaid
stateDiagram-v2
    [*] --> Queued

    Queued --> Running
    Queued --> Aborted

    Running --> Completed
    Running --> Failed
    Running --> Aborted
    Running --> Abandoned

    Completed --> [*]
    Failed --> [*]
    Aborted --> [*]
    Abandoned --> [*]
```

Job Run 不单独拥有执行资源。

Job Run 的运行中状态包含所属 Run 的审批及恢复阶段。

实际恢复状态由关联 Run 派生。

### 58.3 Missed Occurrence Policy

P0 Interval Job 默认：

- 不无限补跑历史任务。
- 使用明确的 skip 或 coalesce 策略。
- Queue Full 时不创建不完整 Job Run。
- 定时任务跳过与延后必须有确定语义。
- 同一任务的 occurrence 不重复 Admission。

Cron 属于 P1。

---

## 59. Heartbeat

```mermaid
flowchart TD
    TIMER["Heartbeat Interval"]
    ELIGIBLE{"Enabled and Eligible"}
    OVERLAP{"Pending or Owned Heartbeat"}

    SKIP["Skip"]
    COALESCE["Coalesce"]

    SNAPSHOT["Snapshot HEARTBEAT Instructions"]
    ADMISSION["Run Admission"]
    RUNTIME["Agent Runtime"]
    CLASSIFY["Completion Classifier"]

    TIMER --> ELIGIBLE

    ELIGIBLE -->|No| SKIP
    ELIGIBLE -->|Yes| OVERLAP

    OVERLAP -->|Yes| COALESCE
    OVERLAP -->|No| SNAPSHOT

    SNAPSHOT --> ADMISSION
    ADMISSION --> RUNTIME
    RUNTIME --> CLASSIFY
```

### 59.1 Heartbeat Completion

```mermaid
flowchart TD
    COMPLETE["Heartbeat Completion"]

    UNKNOWN{"Unresolved Execution"}
    SUCCESS{"Successful Run"}
    SENTINEL{"Exact No-op Sentinel"}
    EFFECT{"Relevant Business Effect"}
    ALERT{"Action or Alert Required"}

    RECOVERY["Recovery Gate"]
    FAILURE["Failure Record"]
    SUMMARY["Publish Action Summary"]
    NOOP["Verified No-op"]

    COMPLETE --> UNKNOWN

    UNKNOWN -->|Yes| RECOVERY
    UNKNOWN -->|No| SUCCESS

    SUCCESS -->|No| FAILURE
    SUCCESS -->|Yes| SENTINEL

    SENTINEL -->|No| SUMMARY
    SENTINEL -->|Yes| EFFECT

    EFFECT -->|Yes or Unknown| SUMMARY
    EFFECT -->|No| ALERT

    ALERT -->|Yes| SUMMARY
    ALERT -->|No| NOOP
```

模型输出 HEARTBEAT_OK 不自动证明无副作用。

No-op 必须满足：

- Run 正常完成。
- 所有执行已关闭。
- 不存在未解决恢复。
- 不存在相关业务副作用。
- 不存在必须报告的 Alert。
- 最终响应符合精确 Sentinel 契约。

Heartbeat 分类必须与 Job Run 一同持久化：

```text
heartbeat_outcome: noop | action_required | failed | unknown | null
heartbeat_reason: string | null
heartbeat_completed_at: unix milliseconds | null
```

只有已完成 Run 才能成为 `noop` 或 `action_required`。失败记为 `failed`，取消或终态不明记为 `unknown`。运行期间尚未分类的 Job Run 保持 `null`。分类不得依赖进程内状态；Gateway 重启后应能读取最近一次结果。

### 59.2 Heartbeat Configuration

```yaml
heartbeat:
  enabled_by_default: false
  interval: 30m

  instruction_file: HEARTBEAT.md

  overlap_policy: coalesce
  missed_trigger_policy: skip
  max_pending_runs: 1

  max_run_duration: 180s
  max_tool_duration: 30s

  max_model_calls: 8
  max_tool_calls: 16

  approval_policy: deny

  default_toolset:
    - read
    - glob
    - grep
    - stat
    - list

  optional_workspace_write:
    enabled: false
    requires_explicit_policy: true
    deny_when_tainted: true

  prohibited_capabilities:
    - network_access
    - secret_access
    - gateway_administration
    - permission_modification

  noop_sentinel: HEARTBEAT_OK
  persist_noop_to_history: false
```

Heartbeat 为普通 Job 的特殊 Trigger Policy。

不拥有独立 Runtime。

---

## 60. Durable SSE

```mermaid
flowchart LR
    PRODUCER["Event Producer"]
    STORE[("Committed Event Log")]
    BUS["Wakeup Notification"]

    CURSOR["Client Cursor"]
    QUERY["Query Committed Events"]
    AUTH["Event Authorization"]
    SSE["SSE Delivery"]

    PRODUCER --> STORE
    STORE -.-> BUS

    CURSOR --> QUERY
    STORE --> QUERY
    BUS -.-> QUERY

    QUERY --> AUTH
    AUTH --> SSE
    SSE --> CURSOR
```

### 60.1 SSE Sequence

```mermaid
sequenceDiagram
    autonumber

    participant R as Runtime
    participant D as SQLite
    participant B as Event Bus
    participant S as SSE Dispatcher
    participant C as Client

    C->>S: Connect with cursor
    S->>S: Validate epoch and authorization
    S->>D: Query committed events

    D-->>S: Ordered event batch
    S-->>C: Authorized events

    R->>D: Commit new event batch
    D-->>R: Commit confirmed

    R->>B: Wakeup
    B-->>S: Notification

    S->>D: Query after current cursor
    D-->>S: Next event batch

    S-->>C: Authorized events
```

### 60.2 Cursor Contract

```typescript
interface EventCursor {
  dataEpoch: string;
  eventId: number;
}
```

```text
<data_epoch>:<event_id>
```

SSE 提供：

- Ordered Delivery。
- Replay。
- At-least-once delivery semantics。
- Client-side Deduplication。

不承诺网络传输 Exactly Once。

权限撤销后必须停止向对应连接继续发送未授权事件。

Data Epoch 改变后必须重新同步。

---

# Part X — API and Adapters

## 61. Access Architecture

```mermaid
flowchart TB
    CLIENT["Client"]
    APPROVER["Scoped Approver"]
    ADMIN["Administrator"]

    HTTP["Client HTTP Listener"]
    SOCKET["Admin Unix Socket"]

    CAUTH["Client Authentication"]
    AAUTH["Admin Authentication"]

    NATIVE["Native API"]
    APPROVAL["Scoped Approval API"]
    OPENAI["OpenAI Adapter"]
    ADMINAPI["Admin API"]

    CONTRACT["Authorized Domain Contracts"]

    CLIENT --> HTTP
    APPROVER --> HTTP
    ADMIN --> SOCKET

    HTTP --> CAUTH
    SOCKET --> AAUTH

    CAUTH --> NATIVE
    CAUTH --> APPROVAL
    CAUTH --> OPENAI

    AAUTH --> ADMINAPI

    NATIVE --> CONTRACT
    APPROVAL --> CONTRACT
    OPENAI --> CONTRACT
    ADMINAPI --> CONTRACT
```

### 61.1 Client API

```http
GET    /api/bots
GET    /api/bots/:id

POST   /api/bots/:id/chat
POST   /api/bots/:id/messages
GET    /api/bots/:id/messages

GET    /api/bots/:id/runs
GET    /api/runs/:id
POST   /api/runs/:id/stop

GET    /api/bots/:id/events

GET    /api/status
GET    /api/capabilities

GET    /health/live
GET    /health/ready
```

### 61.1.1 QorkBot Chat Request Semantics

`POST /api/bots/:id/chat` selects the Bot from the resource path and accepts `{ "message": "...", "requestId": "optional-stable-id", "stream": false }`. The Gateway resolves current history state and performs Admission; callers do not send a `model`, role/content message array, or history revision. A stable request ID replays an identical message and conflicts if reused with different text.

A non-streaming response is `{ "botId": "...", "runId": "...", "status": "completed", "reply": "..." }`. With `stream: true`, the endpoint emits `reply.delta` events with `{botId,runId,text}`, followed by `reply.completed` with the full committed reply; failed Runs emit `reply.failed`. Provider protocol adapters remain internal to the Gateway.

### 61.2 Scoped Approval API

```http
GET    /api/bots/:id/approvals
GET    /api/approvals/:id
POST   /api/approvals/:id/resolve
```

仅允许具有 approver 权限的 Principal。

仅允许其授权 Bot 的 Interactive Approval。

### 61.3 Admin API

```http
POST   /api/bots
PATCH  /api/bots/:id
DELETE /api/bots/:id

GET    /api/bots/:id/permissions
PATCH  /api/bots/:id/permissions
POST   /api/bots/:id/reset
POST   /api/bots/:id/runs

GET    /api/bots/:id/jobs
POST   /api/bots/:id/jobs
GET    /api/jobs/:id
PATCH  /api/jobs/:id
DELETE /api/jobs/:id
POST   /api/jobs/:id/run

GET    /api/bots/:id/heartbeat
PATCH  /api/bots/:id/heartbeat

GET    /api/bots/:id/memory
POST   /api/bots/:id/memory
PATCH  /api/bots/:id/memory/:entryId
DELETE /api/bots/:id/memory/:entryId

GET    /api/global/memory
POST   /api/global/memory
PATCH  /api/global/memory/:entryId
DELETE /api/global/memory/:entryId

GET    /api/approvals
GET    /api/approvals/:id
POST   /api/approvals/:id/resolve

GET    /api/reviews
POST   /api/reviews/:id/resolve

GET    /api/secrets
PUT    /api/secrets/:name
DELETE /api/secrets/:name

POST   /api/pause
POST   /api/resume
POST   /api/drain
POST   /api/halt

POST   /api/backups
GET    /api/backups
POST   /api/backups/:id/restore
```

特权管理接口仅通过 Admin Unix Socket 开放。

---

## 62. Gateway Native Chat API

The Client API uses QorkBot-owned resource and message semantics. A Bot is selected by its path, and a request sends `message`; it does not send a provider model selector or a provider-shaped conversation array.

```http
POST /api/bots/:id/chat
POST /api/bots/:id/messages
```

The synchronous chat body is `{ "message": "...", "requestId": "optional-stable-id", "stream": false }`. The response is `{ "botId": "...", "runId": "...", "status": "completed", "reply": "..." }`. With `stream: true`, the Gateway emits `reply.delta`, `reply.completed`, or `reply.failed` events. The low-level messages route accepts an optional `expectedHistoryRevision`; when omitted, the Gateway resolves current history state and handles concurrent admission. Stable request IDs make retries idempotent.

Provider protocol conversion remains internal to Gateway model adapters and is selected from the Bot's configured route.

---

## 63. Adapter Ecosystem

```mermaid
flowchart LR
    NATIVE["Native API"]
    OPENAI["OpenAI Adapter"]
    IM["IM Adapter"]

    MCP["MCP · P2"]

    CONTRACT["Unified Contracts"]
    RUNTIME["Agent Runtime"]

    NATIVE --> CONTRACT
    OPENAI --> CONTRACT
    IM --> CONTRACT

    MCP -.-> CONTRACT

    CONTRACT --> RUNTIME
```

所有 Adapter 共用：

- Principal Authorization。
- Bot Domain。
- Run Admission。
- Governance。
- Recovery。

Adapter 不得拥有独立权限绕过路径。

---

# Part XI — Operations

## 64. System Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Starting

    Starting --> Recovering
    Starting --> Failed

    Recovering --> Ready
    Recovering --> Paused
    Recovering --> Halting
    Recovering --> Halted
    Recovering --> RestoreQuarantine
    Recovering --> Failed

    Ready --> Paused
    Paused --> Ready

    Ready --> Draining
    Paused --> Draining
    Draining --> Stopped

    Ready --> Halting
    Paused --> Halting
    Draining --> Halting

    Halting --> Halted

    Halted --> Recovering
    RestoreQuarantine --> Recovering

    Failed --> [*]
    Stopped --> [*]
```

System Mode 与 Execution Safety State 独立。

Halted 表示业务执行入口关闭。

Halted 不自动证明所有资源已经回收。

### 64.1 System Mode Matrix

| Operation | Ready | Paused | Draining | Halting | Halted |
|---|---|---|---|---|---|
| Admission | Allow | Deny | Deny | Deny | Deny |
| Queue Claim | Allow | Deny | Allow | Deny | Deny |
| Existing Model | Allow | Allow | Allow | Stop | Deny |
| Existing Tool | Allow | Policy | Policy | Deny | Deny |
| Scheduler | Allow | Deny | Deny | Deny | Deny |
| Recovery | Allow | Allow | Allow | Allow | Allow |
| Admin | Allow | Allow | Allow | Allow | Allow |

Admin 可用不意味着所有管理操作均允许。

Restore、Backup 与资源变更仍需各自前置条件。

### 64.2 Persistent Halt

```mermaid
flowchart TD
    HALT["Halt Request"]
    INTENT["Persist Halt Intent"]
    CLOSE["Close Admission and Dispatch"]
    CANCEL["Cancel Owned Runs"]
    STOP["Revoke Launches and Stop Resources"]

    VERIFIED{"Resources Verified Closed"}

    SAFE["Halted / Resources Closed"]
    BLOCKED["Halted / Recovery Unresolved"]

    ALERT["Persistent Alert"]

    HALT --> INTENT
    INTENT --> CLOSE
    CLOSE --> CANCEL
    CANCEL --> STOP
    STOP --> VERIFIED

    VERIFIED -->|Yes| SAFE
    VERIFIED -->|No| BLOCKED

    BLOCKED --> ALERT
```

Halted / Resources Closed 与 Halted / Recovery Unresolved 为派生展示状态。

不新增独立业务生命周期枚举。

---

## 65. Gateway Instance Lock and Startup

```mermaid
flowchart TD
    START["Gateway Startup"]
    PATH["Resolve Canonical Data Directory"]
    LOCAL{"Verified Local Filesystem"}
    LOCK{"Acquire Exclusive Instance Lock"}

    GATE["Close All Dispatch"]
    MAINT["Inspect External Maintenance State"]
    INVENTORY["Inspect Existing Resource Inventory"]
    OLD["Resolve Old Execution Safety"]

    SAFE{"Migration Safe"}

    MIGRATE["Schema Migration"]
    CHECK["Database Integrity and Invariants"]
    PROBE["Capability Probe"]
    RECOVERY["Unified Recovery Gate"]

    RESTORE["Restore Queue and Scheduler Records"]
    MODE["Resolve Persistent System Mode"]

    READY["Ready or Restricted Mode"]
    REJECT["Reject Normal Startup"]

    START --> PATH
    PATH --> LOCAL

    LOCAL -->|No| REJECT
    LOCAL -->|Yes| LOCK

    LOCK -->|Failed| REJECT
    LOCK -->|Acquired| GATE

    GATE --> MAINT
    MAINT --> INVENTORY
    INVENTORY --> OLD
    OLD --> SAFE

    SAFE -->|No| REJECT
    SAFE -->|Yes| MIGRATE

    MIGRATE --> CHECK
    CHECK --> PROBE
    PROBE --> RECOVERY
    RECOVERY --> RESTORE
    RESTORE --> MODE
    MODE --> READY
```

Gateway Lock：

- 位于已验证本地文件系统。
- 所有 Gateway 实例使用相同规范化数据目录。
- Lock 生命周期覆盖 Gateway 全部运行时间。
- Lock 不允许被受限执行访问。
- 不使用网络文件系统作为 P0 锁与 SQLite 存储。

启动迁移不得破坏旧执行的恢复证据。

无法安全识别旧版本资源时进入受限维护状态。

不得直接覆盖旧数据后正常启动。

---

## 66. Capability Probe

```mermaid
flowchart TD
    START["Startup or Security Change"]

    PROBE["Capability Probe"]

    CORE["Core Isolation"]
    LAUNCH["Launch Closure"]
    CLEANUP["Resource Cleanup"]
    NETWORK["Network None"]
    STORAGE["Storage Protection"]
    JOURNAL["Mutation Durability"]

    RESULT["Capability Resolver"]

    FULL["Verified Native None"]
    READ["Verified Read-only"]
    CONTROL["Control Plane Only"]

    START --> PROBE

    PROBE --> CORE
    PROBE --> LAUNCH
    PROBE --> CLEANUP
    PROBE --> NETWORK
    PROBE --> STORAGE
    PROBE --> JOURNAL

    CORE --> RESULT
    LAUNCH --> RESULT
    CLEANUP --> RESULT
    NETWORK --> RESULT
    STORAGE --> RESULT
    JOURNAL --> RESULT

    RESULT --> FULL
    RESULT --> READ
    RESULT --> CONTROL
```

Capability Probe 失败时禁用对应工具。

安全关键配置发生变化后必须重新验证。

Probe 不是完整安全证明。

Release Acceptance 仍需完整测试。

当前 Gateway 在显式配置 `sandboxed_read` 时，于 Model 能力构造之前通过 Worker 请求 Supervisor 隔离探测；Gateway 校验 Supervisor 签名，并要求系统服务/cgroup、bubblewrap 命名空间、无新权限、资源上限、单次 Engine Read 和资源清理检查全部通过，同时要求控制面物理容量保护处于 `protected`。任一检查失败或报告无效时，本次运行将工具模式降为 `disabled`。该 Probe 仅发布只读工具，不构成 Write/Edit 开放条件。

---

## 67. Storage Protection

```mermaid
flowchart TB
    HOST["Host Storage"]

    subgraph CONTROL["Protected Control Plane Storage"]
        DB["SQLite / WAL"]
        RECEIPTS["Receipts"]
        EVIDENCE["Recovery Evidence"]
        CONFIG["Configuration / Secrets"]
        LOGS["Bounded Logs"]
    end

    subgraph AGENT["Bounded Agent Storage"]
        WS["Workspace"]
        TEMP["Temporary Files"]
        OUTPUT["Tool Output"]
    end

    MONITOR["Capacity and Inode Monitor"]
    GATE["Storage Safety Gate"]

    HOST --> CONTROL
    HOST --> AGENT

    CONTROL --> MONITOR
    AGENT --> MONITOR

    MONITOR --> GATE

    GATE --> NORMAL["Normal"]
    GATE --> LIMIT["Reject Write-capable Execution"]
    GATE --> STOP["Pause New Admission"]
```

当前实现已将工作区扫描结果接入 Runtime Admission 事务：最近一次扫描为 `stop_threshold` 或 `over_limit` 时拒绝该 Bot 的新 Run；已预留容量的 Run 可继续执行，`soft_limit`、`incomplete`、`unavailable` 或尚无扫描记录时沿用文件系统容量准入结果。扫描仍是 best-effort 周期观测，不能替代逐写入配额或物理隔离。

```yaml
workspace:
  protection:
    mode: best_effort
    soft_limit_bytes: 5368709120
    stop_threshold_bytes: 8589934592

    max_files: 200000
    max_single_file_bytes: 134217728

    scan_interval: 60s

  global:
    min_free_disk_bytes: 5368709120

storage_protection:
  control_plane:
    required_before_write_capability: true

    protect_sqlite: true
    protect_recovery_evidence: true
    protect_execution_receipts: true
    protect_mutation_receipts: true
    protect_inode_capacity: true

  temporary_files:
    bounded: true

  diagnostic_logs:
    bounded: true

  receipt_spool:
    bounded: true
```

Periodic Scan 仅用于 Accounting。

每个排队或拥有中的 Run 必须在创建/Claim 的同一 SQLite 事务中，为控制平面 Data Directory 与 Bot Workspace 所在文件系统预留配置字节数。两个路径位于同一设备时只计一份；设备不同时分别预留，任一观察、预留或恢复重建失败都拒绝新增工作。Run 进入终态后释放两类预留；启动恢复按 active Run 重建预留，并在运维状态分别报告 Data Directory 与 Workspace 的预留和未预留计数。

Run Reservation 是并发准入的逻辑磁盘余量，不是对外部 Workspace 写入者生效的物理配额。不能将软限制、该预留或扫描频率当作硬性容量隔离；启用写能力前，仍须验证 Workspace、临时文件、日志、输出、Receipt 与 WAL 的实际硬边界及 inode 保护。

Bash 开放前必须验证对应资源与容量保护。

控制平面剩余容量不足时，不得继续创建可能增加风险的执行。

---

## 68. Observability

```mermaid
flowchart LR
    RUNTIME["Runtime"]
    WORKER["Worker"]
    PROVIDER["Provider"]
    STORE["Store"]

    LOG["Structured Logging"]
    METRIC["Basic Metrics"]
    HEALTH["Health Evaluation"]
    ALERT["Persistent Alerts"]

    RUNTIME --> LOG
    WORKER --> LOG

    PROVIDER --> METRIC
    WORKER --> METRIC
    STORE --> METRIC

    STORE --> HEALTH
    WORKER --> HEALTH

    HEALTH --> ALERT

    LOG --> FILES["Bounded Local Logs"]
    METRIC --> API["Status API"]
    HEALTH --> API
    ALERT --> DB[("SQLite")]
```

### 68.1 Health Semantics

| Health Type | Meaning |
|---|---|
| Liveness | Gateway 可响应 |
| Readiness | 正常 Admission 可用 |
| Capability | 已验证工具能力 |
| Resource Safety | 旧执行关闭状态 |
| Storage Safety | 控制平面容量状态 |
| Recovery Status | 未解决恢复状态 |

Liveness 不代表 Readiness。

Readiness 不代表全部原生工具均可用。

---

## 69. Retention

```mermaid
flowchart TD
    TIMER["Retention Tick"]
    CANDIDATE["Cleanup Candidate"]

    REF{"Protected Reference"}
    RECOVERY{"Recovery Dependency"}
    DEDUP{"Required Dedup Record"}

    KEEP["Retain"]
    DELETE["Bounded Cleanup"]

    TIMER --> CANDIDATE
    CANDIDATE --> REF

    REF -->|Yes| KEEP
    REF -->|No| RECOVERY

    RECOVERY -->|Yes| KEEP
    RECOVERY -->|No| DEDUP

    DEDUP -->|Yes| KEEP
    DEDUP -->|No| DELETE
```

```yaml
retention:
  enabled: true

  streaming_events: 7d
  diagnostic_logs: 14d
  unreferenced_tool_output: 30d
  settled_job_runs: 30d

  backups:
    keep_last: 7

  protected:
    authoritative_messages: true
    referenced_execution_results: true
    unresolved_recovery_reviews: true
    unresolved_execution_evidence: true
    unresolved_execution_receipts: true
    unresolved_mutation_receipts: true
    active_runs: true
    pending_approvals: true
    unsettled_budget_reservations: true
    active_idempotency_references: true
    required_scheduler_dedup_records: true
```

Retention 时间不是无条件删除指令。

所有删除必须满足引用与恢复约束。

---

## 70. Quiescent Backup

```mermaid
flowchart TD
    REQUEST["Backup Request"]
    STATE["Persist Maintenance Intent"]

    CLOSE["Close Admission and New Dispatch"]
    PAUSE["Pause Scheduler"]
    QUIESCE["Reach Verified Quiescent Boundary"]

    SAFE{"Relevant Writers Quiescent"}

    DB["Consistent SQLite Snapshot"]
    FILES["Configuration / Workspace / Secrets"]
    EVIDENCE["Required Recovery Evidence"]
    MANIFEST["Backup Manifest"]
    ARCHIVE["Verified Backup Archive"]

    RESTORE["Restore Previous System Mode"]
    FAIL["Reject Consistent Backup"]

    REQUEST --> STATE
    STATE --> CLOSE
    CLOSE --> PAUSE
    PAUSE --> QUIESCE
    QUIESCE --> SAFE

    SAFE -->|No| FAIL

    SAFE -->|Yes| DB
    DB --> FILES
    FILES --> EVIDENCE
    EVIDENCE --> MANIFEST
    MANIFEST --> ARCHIVE

    ARCHIVE --> RESTORE
    FAIL --> RESTORE
```

P0 一致性备份要求：

- 不存在正在修改备份目标的执行。
- 不存在无法确认的相关 Writer。
- 不存在未关闭启动路径。
- 配置与 Workspace 在备份期间不被外部修改。
- SQLite 使用经过验证的一致性备份机制。
- 所需恢复证据纳入备份清单。

Maintenance Intent 独立于普通运行模式。

Gateway 崩溃后必须能够恢复或安全退出备份维护状态。

---

## 71. Restore Quarantine

```mermaid
flowchart TD
    REQUEST["Restore Request"]
    EXTERNAL["Persist External Restore State"]
    HALT["Enter Maintenance and Halt"]

    CLOSE["Close Current Executions"]
    SAFE{"Current Resources Closed"}

    VALIDATE["Validate Backup"]
    STAGE["Stage Restored Data"]
    INSTALL["Recoverable Installation"]
    EPOCH["Rotate Data Epoch"]

    QUARANTINE["Restore Quarantine"]
    DISPOSE["Resolve Historical Work"]
    PROBE["Revalidate Capabilities"]

    RESUME{"Authorized Resume"}

    READY["Ready"]
    HOLD["Remain Quarantined"]
    REJECT["Reject Restore"]

    REQUEST --> EXTERNAL
    EXTERNAL --> HALT
    HALT --> CLOSE
    CLOSE --> SAFE

    SAFE -->|No| REJECT
    SAFE -->|Yes| VALIDATE

    VALIDATE --> STAGE
    STAGE --> INSTALL
    INSTALL --> EPOCH
    EPOCH --> QUARANTINE

    QUARANTINE --> DISPOSE
    DISPOSE --> PROBE
    PROBE --> RESUME

    RESUME -->|Yes| READY
    RESUME -->|No| HOLD
```

### 71.1 Restore Contract

Restore State 必须位于被恢复数据替换范围之外。

安装过程具有可恢复阶段记录。

不能依靠一次文件复制完成多目录原子恢复。

恢复历史数据后：

- 禁止自动重放历史普通 Run。
- 禁止重新发送历史 Launch Authorization。
- 已恢复的非终态 Run 必须完成明确处置。
- 历史 Idempotency 与 Job Dedup 记录按恢复策略保留。
- 未知外部副作用不得自动重试。
- 必须生成新 Data Epoch。
- 必须经过管理员授权才能退出 Restore Quarantine。

### 71.2 Data Epoch

```mermaid
flowchart LR
    OLD["Original Dataset"]
    BACKUP["Backup"]
    RESTORE["Restore"]
    NEW["Restored Dataset"]

    A["Epoch A"]
    B["Epoch B"]

    CURSOR["Old Client Cursor"]
    RESET["Full Resynchronization"]

    OLD --> BACKUP
    BACKUP --> RESTORE
    RESTORE --> NEW

    OLD --> A
    NEW --> B

    A --> CURSOR
    CURSOR --> RESET
```

---

# Part XII — Project Structure

## 72. Monorepo

Gateway 位于 `apps/gateway/`，与 Web、CLI 同属应用层。Gateway 和 SDK 共同消费 `packages/gateway-contracts/` 的公开请求、响应、错误与事件 Schema。Gateway 内部领域与执行接口留在 `src/contracts/`，HTTP 层负责映射。工作区成员与完整产品目录由产品架构统一维护。 [QorkBot 产品架构](overview.md)

### 72.1 Gateway Directory Ownership

以下路径相对 `apps/gateway/`。

| 路径 | 所有权与职责 |
| --- | --- |
| `src/kernel/`、`src/plugins/` | Cordis 生命周期及物理插件装配。 |
| `src/modules/api/` | Client HTTP/SSE、Admin Unix Socket、OpenAI Adapter。覆盖原逻辑 HTTP 与 API 模块。 |
| `src/modules/bot/`、`src/modules/runtime/`、`src/modules/context/` | Bot 权威对话、Run 与上下文。 |
| `src/modules/model/`、`src/modules/execution/` | 分别承载原 Provider 和 Tools Service，包括模型调用及执行协调。 |
| `src/modules/recovery/`、`src/modules/governance/` | 恢复证据与处置规则，以及策略、许可、审批、预算和审计。Runtime 协调恢复流程。 |
| `src/modules/scheduler/`、`src/modules/store/`、`migrations/` | 持久调度、数据库事务和迁移。 |
| `src/modules/ops/`、`src/modules/observability/` | 实例锁、维护、备份恢复、留存与容量处置，以及日志、指标与状态投影。 |
| `src/worker/` | Node 子进程入口、IPC 协议、Gateway 客户端与进程侧执行管理。 |
| `native/crates/engine/`、`native/crates/sandbox/`、`native/bindings/node/` | Engine、Sandbox、Node Binding。同一 Cargo workspace，只有 Node Binding 同时参与根 pnpm workspace。 |
| `config/`、`scripts/`、`tests/`、`deploy/systemd/` | Gateway 配置、构建验证、模块测试和独立部署资产。 |
| `docs/` | API、运维、原生细节与 Spike 报告。Gateway 架构基线由产品仓库的 `docs/architecture/gateway.md` 维护。 |

P0-A 只创建用到的路径。根级工作区统一管理 Node 锁文件和 TypeScript 公共配置，Gateway 独立管理其 Cargo workspace 和 Rust 工具链。源码通过 WSL 2 直接在当前工作区中编辑；运行数据与原生验证夹具使用 Linux 文件系统路径。 [WSL 开发规范](../development/wsl.md)

---

## 73. Local Data Directory

```text
~/.qorkbot/
├── config.yaml
├── admin.sock
│
├── global/
│   ├── SOUL.md
│   └── MEMORY.md
│
├── bots/
│   ├── bot-a/
│   │   ├── SOUL.md
│   │   ├── HEARTBEAT.md
│   │   └── workspace/
│   │
│   └── bot-b/
│       ├── SOUL.md
│       ├── HEARTBEAT.md
│       └── workspace/
│
├── data/
│   ├── gateway.db
│   └── snapshots/
│
├── secrets/
│
├── run/
│   ├── gateway.lock
│   ├── maintenance-state.json
│   ├── restore-state.json
│   └── executions/
│       └── execution-id/
│           ├── identity.json
│           ├── mutation.receipt
│           ├── result.receipt
│           └── cleanup.receipt
│
├── logs/
├── backups/
└── tmp/
```

run/ 为逻辑持久化运行状态目录。

不能因为名称为 run 就部署于自动清除的临时文件系统。

实际 Receipt、Lock 与 Restore State 的持久性要求必须独立验证。

Restore State 不属于被恢复数据的替换范围。

---

## 74. Deployment Topology

```mermaid
flowchart TB
    CLIENT["Clients"]
    LLM["External LLM Providers"]

    subgraph HOST["Linux Host"]
        SYSTEMD["systemd / cgroups v2"]

        subgraph CONTROL["Trusted Control Plane"]
            GATEWAY["QorkBot Gateway"]
            ADMIN["Admin Socket"]
            WORKER["On-demand Worker Pool"]
            RECEIPTS["Protected Receipts"]
            DB[("SQLite WAL")]
        end

        subgraph EA["Execution Boundary A"]
            ENGINEA["Engine A"]
            WSA["Bot A Workspace"]
        end

        subgraph EB["Execution Boundary B"]
            ENGINEB["Engine B"]
            WSB["Bot B Workspace"]
        end
    end

    CLIENT <--> GATEWAY
    GATEWAY <--> LLM

    SYSTEMD --> GATEWAY
    SYSTEMD --> EA
    SYSTEMD --> EB

    GATEWAY --- ADMIN
    GATEWAY --> WORKER
    GATEWAY --> DB

    WORKER --> RECEIPTS
    WORKER --> ENGINEA
    WORKER --> ENGINEB

    ENGINEA --> WSA
    ENGINEB --> WSB

    classDef control fill:#2563eb,color:#fff,stroke:#1d4ed8
    classDef native fill:#c2410c,color:#fff,stroke:#9a3412
    classDef storage fill:#475569,color:#fff,stroke:#334155

    class GATEWAY,WORKER,ADMIN control
    class ENGINEA,ENGINEB native
    class DB,RECEIPTS,WSA,WSB,SYSTEMD storage
```

单 OS 用户属于 P0 参考部署方案。

不构成独立多租户安全边界。

---

## 75. Technology Stack

| Layer | Technology |
|---|---|
| Architecture | Modular Monolith |
| Control Plane | TypeScript |
| Runtime | Node.js |
| Microkernel | Cordis |
| Agent Runtime | Self-developed |
| Native Engine | Rust |
| Native Sandbox | Rust |
| Binding | napi-rs |
| Async Rust | Tokio |
| Validation | Zod |
| Configuration | YAML |
| Worker IPC | Node.js IPC |
| Engine Protocol | stdio JSONL |
| Database | SQLite WAL |
| Driver Candidate | better-sqlite3 / node:sqlite |
| Client API | HTTP / SSE |
| Admin API | HTTP over Unix Socket |
| Scheduler | Persistent Interval |
| Sandbox Candidate | Bubblewrap |
| Isolation | Linux Namespaces |
| Security | Seccomp / NNP |
| Resources | systemd / cgroups v2 / rlimit |
| Network P0 | Independent NetNS |
| Content Digest | SHA-256 |
| Logging | Pino / tracing |
| Package Management | pnpm / Cargo |
| Testing | Vitest / Cargo Test |
| Documentation | Markdown / Mermaid |

SQLite Driver 最终选型由 Spike 与实际测试决定。

所有运行依赖使用经过验证的版本并锁定。

### 75.1 Deployment Scale

| Component | Quantity |
|---|---|
| Gateway | 1 |
| SQLite Database | 1 |
| Reference OS Users | 1 |
| Rust Core Crates | 2 |
| Rust Node Binding Crates | 1 |
| Logical Modules | 11 |
| Initial Physical Plugins | 5 recommended |
| P0 Business Tables | 26 |
| External Required Middleware | 0 |
| Worker Pool | On demand |
| Default Max Workers | 4 |
| Execution per Worker | 1 |
| Engine per Execution | 1 |
| P0 Network Helper | 0 |

---

# Part XIII — Development and Release

## 76. Development Roadmap

```mermaid
flowchart TB
    START["Project Start"]

    CORE["P0-A<br/>Core Runtime"]
    SPIKE["Parallel<br/>Sandbox Spike"]

    GATE{"Feasibility Gate"}

    NATIVE["P0-B<br/>Native Execution"]
    AUTONOMY["P0-C<br/>Always On"]

    RELEASE{"Release Acceptance"}

    V1["v1.0<br/>Verified Native None"]
    DEGRADED["Validated Degraded Release"]

    P1["P1<br/>Advanced Autonomy"]
    P2["P2<br/>Ecosystem"]

    START --> CORE
    START --> SPIKE

    CORE --> GATE
    SPIKE --> GATE

    GATE -->|Passed| NATIVE
    GATE -->|Limited capability| DEGRADED
    GATE -->|Failed| SPIKE

    NATIVE --> AUTONOMY
    AUTONOMY --> RELEASE

    RELEASE -->|Passed| V1
    RELEASE -->|Failed| AUTONOMY

    V1 --> P1
    P1 --> P2

    classDef control fill:#2563eb,color:#fff,stroke:#1d4ed8
    classDef security fill:#15803d,color:#fff,stroke:#166534
    classDef storage fill:#475569,color:#fff,stroke:#334155

    class CORE,NATIVE,AUTONOMY,P1,P2 control
    class GATE,RELEASE,V1 security
    class DEGRADED storage
```

### 76.1 P0-A — Core Runtime

- Cordis Kernel。
- Bot Domain。
- Authoritative Conversation。
- SQLite Store。
- Ownership。
- Persistent Queue。
- Agent Loop。
- Provider Adapter。
- Model Invocation。
- Budget Reservation。
- Input Snapshot。
- Checkpoint。
- Cancellation。
- Native API。
- Basic Governance。
- Mock Tools。

Mock Tools 不得伪装为已验证真实工具。

P0-A 可作为 Control Plane Only 独立交付。

### 76.2 P0-B — Native Execution

- Independent Rust Engine。
- Independent Rust Sandbox。
- Worker Pool。
- Capability Resolver。
- Permission Profiles。
- Approval。
- Execution Registry。
- Execution Anchor。
- Launch Authorization。
- Recoverable Receipt。
- Unified Recovery Gate。
- ManualReview。
- Verified Resource Cleanup。
- Storage Protection。
- Mutation Journal。

真实写入工具开放前必须完成适用存储保护与恢复验证。

### 76.3 P0-C — Always On

- Scheduler。
- Heartbeat。
- Durable SSE。
- Budget Reconciliation。
- Operations。
- Quiescent Backup。
- Restore Quarantine。
- Retention。
- Workspace Accounting。
- Gateway Native Chat API。
- Stable Plugin Boundaries。

### 76.4 P1 — Advanced Autonomy

- Automatic Memory。
- Context Compaction。
- Cron。
- Patch。
- PTY。
- Full Network。
- Restricted Network。
- Tool Secret Grant。
- Provider Failover。
- Advanced Notifications。
- OpenAI Responses Adapter。
- Separate Worker User。
- Budget Overdraft Breaker。
- External Approval Channels。

### 76.5 P2 — Ecosystem

- Third-party Plugins。
- MCP。
- macOS。
- Windows。
- Optional Container Backend。
- Remote Worker Research。

---

## 77. Performance Benchmark

```mermaid
flowchart TD
    BENCH["Performance Benchmark"]

    IDLE["Idle Gateway"]
    READ["Read / Glob / Grep"]
    WRITE["Write / Edit"]
    BASH["Bash None"]
    DB["SQLite"]
    CONCURRENCY["Multi-Bot"]

    REPORT["Measured Report"]
    GATE{"Acceptance Passed"}

    PASS["Accept"]
    FAIL["Optimize and Retest"]

    BENCH --> IDLE
    BENCH --> READ
    BENCH --> WRITE
    BENCH --> BASH
    BENCH --> DB
    BENCH --> CONCURRENCY

    IDLE --> REPORT
    READ --> REPORT
    WRITE --> REPORT
    BASH --> REPORT
    DB --> REPORT
    CONCURRENCY --> REPORT

    REPORT --> GATE

    GATE -->|Yes| PASS
    GATE -->|No| FAIL
```

### 77.1 Benchmark Environment

```yaml
benchmark:
  reference_environment:
    os: ubuntu_26_04
    cpu_cores: 4
    memory_gib: 8
    storage: local_ssd

  concurrency:
    baseline: 1
    additional:
      - 2
      - 4

  samples:
    warmup: 20
    spike_measured: 200
    release_measured: 1000

  dataset:
    file_count: 1000
    total_size_mib: 16
    read_file_size_kib: 64

  worker:
    measure_cold_start: true
    measure_warm_reuse: true

  engine:
    reuse: false

  network:
    mode: none
```

### 77.2 Acceptance Targets

| Metric | Target |
|---|---|
| Idle Gateway RSS | <= 150 MiB |
| Idle Gateway CPU | < 1% of one core |
| Idle Workers after Timeout | 0 |
| Warm Read P95 | < 850ms |
| Warm Glob P95 | < 850ms |
| Warm Grep P95 | < 850ms |
| Critical Transaction P95 | < 20ms |
| Event Loop Delay P95 | < 20ms |
| P0 Network Helper Starts | 0 |
| Concurrent Execution per Worker | 1 |
| Engine Cross-execution Reuse | 0 |
| Settled Execution Residual Processes | 0 |
| Ownership Invariant Violations | 0 |
| Duplicate Actual Starts | 0 |
| Soak Test | >= 72h |

Tool Latency 包含：

- Worker Dispatch。
- Sandbox Preparation。
- Engine Startup。
- Tool Execution。
- Receipt Persistence。
- Resource Cleanup。
- Result Commit。

不包含等待人工审批时间。

Queue Wait 单独测量。

Cold Start、Write、Edit、Bash 必须实际测量。

对应性能目标由 Spike 报告确定，不预先伪造验收数值。

---

## 78. Test Architecture

Gateway 测试按 `tests/unit/`、`tests/integration/`、`tests/protocol/`、`tests/recovery/` 和 `tests/native/` 组织，共用确定性夹具。Rust crate 与 Node Binding 各自保存本地层测试。产品级 E2E 位于根 `tests/e2e/`。安全、性能、长稳和故障注入保留各自的运行与发布验收条件。

```mermaid
flowchart LR
    subgraph TESTS["Test Suites"]
        UNIT["Unit"]
        INTEGRATION["Integration"]
        PROTOCOL["Protocol"]
        SECURITY["Security"]
        RECOVERY["Recovery"]
        CRASH["Crash Injection"]
        PERFORMANCE["Performance"]
        SOAK["Soak"]
        DOCS["Mermaid"]
    end

    subgraph TARGETS["System Targets"]
        DOMAIN["Bot Domain"]
        RUNTIME["Runtime"]
        STORE["SQLite"]
        WORKER["Worker"]
        ENGINE["Engine"]
        SANDBOX["Sandbox"]
        API["API / SSE"]
    end

    GATE["Release Validation"]

    TESTS --> TARGETS
    TARGETS --> GATE
```

### 78.1 Crash Injection Boundaries

| Component | Crash Boundary |
|---|---|
| Admission | Before / After Commit |
| Ownership | Every Transaction Statement |
| Model | Before Dispatch / After Response |
| Budget | Reservation / Settlement |
| Approval | Creation / Resolution / Consumption |
| Execution | Registration / Preparation |
| Launch | Issuance / Consumption |
| Mutation | Plan / ACK / Replacement / Durability |
| Receipt | Persistence / Import / Deletion |
| Cleanup | Stop Request / Evidence |
| Result | Before / After Adoption |
| Settlement | Every Transaction Statement |
| Scheduler | Dedup / Job Run / Next Occurrence |
| Restore | Every Installation Phase |

```mermaid
flowchart LR
    INJECT["Inject Crash"]
    RESTART["Restart Gateway"]
    RECOVER["Recovery Gate"]
    VERIFY{"Invariants Preserved"}

    PASS["Pass"]
    FAIL["Block Release"]

    INJECT --> RESTART
    RESTART --> RECOVER
    RECOVER --> VERIFY

    VERIFY -->|Yes| PASS
    VERIFY -->|No| FAIL
```

### 78.2 Critical Invariants

测试必须验证：

- 每个 Bot 最多一个 Owned Run。
- Ownership 与 Run Status 一致。
- 没有跨 Bot 结果采用。
- 没有重复实际启动。
- 没有未经授权的工具调用。
- 未关闭执行不释放 Ownership。
- Cancellation 后不恢复普通执行。
- 已提交模型响应不被重复采用。
- 已采用结果不可被覆盖。
- Mutation Reconciliation 不伪造历史事实。
- 不完整工具协议组不进入模型上下文。
- 过期授权不能用于新执行。
- 资源不确定时保持隔离。
- Restore 不自动重放历史工作。
- SSE 不泄漏未授权 Bot 的事件。

---

## 79. Release Acceptance

```mermaid
flowchart TD
    BUILD["Release Candidate"]

    CORE{"Domain / Runtime / Database"}
    SECURITY{"Isolation / Network / Authorization"}
    EXEC{"Launch / Cleanup / Recovery"}
    STORAGE{"Capacity / Receipt / Mutation"}
    PERF{"Performance"}
    SOAK{"72-hour Soak"}
    DOCS{"Documentation Validation"}

    RELEASE["Verified Release"]
    BLOCK["Block Requested Release Profile"]

    BUILD --> CORE

    CORE -->|Yes| SECURITY
    SECURITY -->|Yes| EXEC
    EXEC -->|Yes| STORAGE
    STORAGE -->|Yes| PERF
    PERF -->|Yes| SOAK
    SOAK -->|Yes| DOCS
    DOCS -->|Yes| RELEASE

    CORE -->|No| BLOCK
    SECURITY -->|No| BLOCK
    EXEC -->|No| BLOCK
    STORAGE -->|No| BLOCK
    PERF -->|No| BLOCK
    SOAK -->|No| BLOCK
    DOCS -->|No| BLOCK

    classDef success fill:#15803d,color:#fff,stroke:#166534
    classDef failure fill:#b91c1c,color:#fff,stroke:#991b1b

    class RELEASE success
    class BLOCK failure
```

验收条件按请求发布的 Profile 确定。

Verified Read-only 不要求通过不适用的 Write/Edit 功能测试。

但不得省略其实际开放能力的隔离、启动、回收、容量与性能验证。

Verified Native None 必须通过全部 P0 安全关键验证。

---

## 80. Mermaid Validation

实施阶段在 `apps/gateway/scripts/validate-diagrams.mjs` 提供图表验证入口。脚本从仓库根定位本架构文档，提取所有 Mermaid 代码块，使用锁定版本的 Mermaid CLI 逐块渲染，并汇总产物、失败位置及退出状态。目标调用如下。

```bash
node apps/gateway/scripts/validate-diagrams.mjs docs/architecture/gateway.md
```

正式发布前实际渲染全部图表，检查节点、标签、流程连线、安全边界、宽度、深浅色可读性，以及状态机与文字契约的一致性。

---

# Part XIV — Architecture Manifest

## 81. Machine-readable Architecture

以下 YAML 为架构约束，不是完整运行配置。

```yaml
architecture:
  name: QorkBot Gateway
  version: "0.13"
  release_type: correctness_freeze

  pattern: modular_monolith

  lightweight: true
  plugin_first: true
  native_execution: true
  always_on: true

deployment:
  mode: single_host
  platform: linux

  reference_distribution: ubuntu_26_04
  reference_environment_validation: pending

  reference_os_users: 1

  exclusive_gateway_instance: required
  verified_local_filesystem: required

  systemd: reference_required
  cgroups_v2: reference_required

  docker_required: false
  redis_required: false
  external_database_required: false
  external_queue_required: false
  external_proxy_required: false

kernel:
  language: typescript
  runtime: nodejs
  framework: cordis

  logical_modules: 11
  initial_physical_plugins: 5

  progressive_plugin_split: true
  circular_dependencies: false

  untrusted_third_party_plugins: p2
  unsafe_hot_reload: false

domain:
  aggregate_root: bot

  session_entity: false
  chat_entity: false
  room_entity: false

bot:
  conversation: single
  history_owner: server

  workspace: single
  concurrency: 1

  permanent_taint: false
  availability: derived

  logical_delete: true
  id_reuse: false

  management:
    reset_requires_no_ownership: true
    reset_requires_no_unresolved_review: true

    reset_preserves_history: true
    reset_preserves_jobs: true
    reset_deletes_workspace: false

    delete_requires_no_ownership: true
    delete_requires_no_unresolved_review: true

    recoverable_workspace_cleanup: true

  ownership:
    persistent: true
    authority: bots.active_run_id

    atomic_claim: true
    atomic_settlement_and_release: true

    required_states:
      - running
      - awaiting_approval
      - cancelling
      - recovering
      - manual_review

    free_states:
      - queued
      - completed
      - failed
      - aborted
      - abandoned

    partial_unique_index: required
    composite_foreign_key: required

    precommit_invariant_query: required
    startup_invariant_query: required

    terminal_state_immutable: true

conversation:
  authority: messages

  logical_order:
    - context_version
    - admission_sequence
    - message_ordinal

  future_queued_input_in_context: false

  visibility:
    - public
    - staged
    - internal

  preserve_complete_protocol_groups: true
  tool_result_storage: reference

  streaming_is_authoritative: false

runtime:
  implementation: self_developed

  persistent_queue: true
  durable_checkpoint: true
  transactional_admission: true
  immutable_input_snapshot: true

  execution_lease: false
  fencing_token: false

  concurrency:
    per_bot: 1
    model: 4
    execution: 4

  recovery:
    preserve_checkpoint: true
    requeue_started_runs: false

  cancellation:
    persistent_intent: true

    resume_normal_inference_after_cancel: false
    business_retry_after_cancel: false

    readonly_reconciliation_after_cancel: true

  deadlines:
    persistent: true
    reset_on_restart: false
    monotonic_in_process_clock: true

  tool_timeout:
    cleanup_reserve: 15s
    min_effective_timeout: 5s

    bounded_by_run_deadline: true
    revalidate_before_launch: true

    extension_after_registration: false

model:
  independent_invocation_lifecycle: true

  reservation_before_dispatch: true
  complete_response_before_tool_execution: true

  response_and_usage_status_separate: true

  retry_unknown_request: false
  retain_unknown_budget_reservation: true

  unknown_usage_blocks_bot_forever: false

execution:
  worker:
    language: typescript
    transport: node_ipc

    reusable: true
    max_concurrent_executions: 1
    direct_database_access: false

    pool:
      min_idle: 0
      max_workers: 4
      idle_timeout: 60s

  workspace: apps/gateway/native
  node_binding:
    path: bindings/node
    technology: napi-rs
    depends_on: sandbox
  engine:
    path: crates/engine
    package: "@qorkbot/engine"
    language: rust
    protocol: stdio_jsonl

    lifecycle: per_execution
    cross_execution_reuse: false

    persistent_shell_state: false
    persistent_background_processes: false

    direct_database_access: false

  sandbox:
    path: crates/sandbox
    package: "@qorkbot/sandbox"
    language: rust

    independent_from_engine: true

    direct_database_access: false

    filesystem_isolation: required
    process_isolation: required
    network_isolation: required

    capability_probe: required

    backend_selection: feasibility_spike

    fail_closed: true
    unrestricted_fallback: false

    supervisor:
      execution_local: true
      independent_daemon: false
      outside_target_resource_group: required

    anchor:
      durable_registration_before_resources: true
      resource_identity_reuse: false

      pid_only_identity: false
      missing_anchor_means_stopped: false

    launch:
      single_consumption: true
      persistent_issuance: true

      bind_execution_identity: true
      bind_worker_identity: true
      bind_request_digest: true
      bind_profile_digest: true
      bind_permission_digest: true

      latest_start_deadline: required

      serialized_launch_and_revocation: required
      pending_operations_resolution: required

      replay_old_authorization: false
      closure_before_ownership_release: true

    cleanup:
      complete_resource_closure: required
      verified_stop_evidence: required

      process_exit_is_sufficient: false
      missing_unit_is_sufficient: false
      empty_resource_group_is_sufficient_alone: false

    receipts:
      recoverable: true
      bounded: true
      trusted_writer_only: true

      idempotent_import: true
      delete_only_after_durable_adoption: true

      business_authority: false

    network:
      p0:
        enabled_modes:
          - none

        independent_namespace: required
        network_helper: false

      p1:
        modes:
          - full
          - restricted

        explicit_authorization: required
        verified_egress_enforcement: required

      host_network_fallback: false

  purpose:
    - tool_attempt
    - reconciliation

  facts:
    independent_lifecycle: true
    independent_start_status: true
    independent_process_status: true
    independent_outcome: true
    independent_effect_status: true

    monotonic_confirmed_facts: required
    legal_state_combinations: required

mutation:
  enabled_for:
    - write
    - edit

  scope: single_regular_file

  journal_required: true
  durable_ack_before_target_mutation: true

  verified_atomic_replacement: required
  verified_durability: required

  hash_algorithm: sha256

  detect_noop_before_replace: true

  target_identity_validation: required
  metadata_contract: required

  exclusive_workspace_mutation_for_auto_reconcile: required

  conflicting_evidence: manual_review
  insufficient_evidence: manual_review

  automatic_rollback: false
  multi_file_transaction: false

  bash_idempotency: unknown

governance:
  default_deny: true
  fail_closed: true

  privileged_actions_channel: admin_unix_socket
  agent_principal: false

  permissions:
    immutable_profiles: true
    versioned: true

    initial_and_current_intersection: true

    expansion: future_runs
    restriction: scoped_revocation

    revoke_pending_launches: true
    verify_execution_closure: true

  approval:
    single_consumption: true

    atomic_waiting_transition: true
    atomic_consumption_and_intent: true

    release_worker_while_waiting: true
    retain_bot_ownership: true

    background_behavior: deny

    channels:
      admin_socket: true
      client_http_scoped: true

    client_http_requires_approver: true
    client_http_requires_bot_scope: true
    client_http_interactive_only: true

    external_approval_channels: p1

  secrets:
    encrypted_store: true
    provider_credentials_in_engine: false
    tool_secret_grants: p1
    output_redaction: best_effort

  content_trust:
    persistent_metadata: true
    separate_instruction_authority: true

    taint_scope: run
    monotonic_within_run: true
    recalculate_for_next_run: true

    tainted_sensitive_interactive: ask_or_deny
    tainted_sensitive_background: deny

recovery:
  unified_gate: true

  require_previous_launch_closed: true
  require_previous_execution_closed: true

  preserve_confirmed_facts: true
  automatic_non_idempotent_retry: false

  auto_reconcile:
    read_only: true
    conditional_idempotent: true

    max_tool_retries: 1
    max_reconciliation_attempts: 1

  manual_review:
    persistent: true
    blocking_scope: bot
    retain_ownership: true

    review_reminder_after: 24h

    auto_abandon: false
    timeout_action: keep_quarantined

  abandonment:
    requires_resource_closure: true
    requires_launch_closure: true
    requires_admin_authorization: true
    audit_required: true

scheduler:
  persistent: true

  interval: p0
  manual_trigger: p0
  cron: p1

  deterministic_deduplication: true
  versioned_job_configuration: true

  runtime_reverse_dependency: false

  heartbeat:
    phase: p0
    enabled_by_default: false

    default_toolset: read_only
    optional_workspace_write: explicit_policy

    deny_sensitive_when_tainted: true

    verify_noop_effects: true
    publish_noop_history: false

    max_run_duration: 180s
    max_tool_duration: 30s

context:
  history_truncation: p0
  compaction: p1

  immutable_snapshot: true
  preserve_original_history: true
  preserve_content_trust: true
  preserve_complete_tool_message_groups: true

memory:
  authority: sqlite
  basic_storage: p0
  automatic_extraction: p1

storage:
  engine: sqlite

  journal_mode: wal
  synchronous: full
  foreign_keys: true

  gateway_only_writer: true
  coordinated_writes: true

  p0_business_tables: 26

  optional_storage_worker_thread: true

  constraints:
    required_not_null: true
    state_enum_checks: true
    cross_bot_integrity: true

    composite_foreign_keys: true
    deferred_cyclic_foreign_keys: true

    nullable_reference_validation: true

    execution_fact_constraints: true
    ownership_invariant_query: true

    precommit_validation: true
    startup_validation: true

  wal:
    size_monitoring: required
    bounded_checkpoint: required
    long_read_transaction: prohibited

workspace:
  best_effort_accounting: true

  control_plane_capacity_protection:
    required_before_write_capability: true

  automatic_rollback: false

api:
  native: true

  listeners:
    client: http
    admin: unix_socket

  sse:
    durable_first: true
    replay: true
    at_least_once: true

    event_bus_role: wakeup_only
    data_epoch: required

    final_message_authoritative: true

  openai:
    chat_completions: p0
    responses: p1

    compatibility_mode: stateful
    history_owner: server

    strict_stateful: supported
    legacy_stateful: optional

    client_history_import: false
    client_system_override: false
    client_tool_registration: false

operations:
  instance_lock: required

  startup:
    close_dispatch_first: true
    inspect_external_maintenance_state: true
    inspect_old_resources_before_migration: true

  health_check: true
  capability_check: true

  structured_logging: true
  basic_metrics: true
  persistent_alerts: true

  persistent_halt_intent: true
  halted_implies_resource_closure: false

  backup:
    mode: quiescent
    recoverable_maintenance_state: true

  restore:
    quarantine: required

    external_restore_state: required
    recoverable_installation: required

    rotate_data_epoch: required
    historical_work_disposition: required

    automatic_resume: false
    automatic_historical_replay: false

performance:
  benchmark_required: true

  measure_cold_and_warm: true

  initial_targets:
    idle_gateway_rss_mib: 150
    idle_gateway_cpu_percent_of_one_core: 1

    warm_read_p95_ms_upper_bound: 850
    warm_glob_p95_ms_upper_bound: 850
    warm_grep_p95_ms_upper_bound: 850

    critical_transaction_p95_ms_upper_bound: 20
    event_loop_delay_p95_ms_upper_bound: 20

    idle_workers_after_timeout: 0

    duplicate_actual_starts: 0
    ownership_invariant_violations: 0
    settled_execution_residual_processes: 0

    soak_test_hours: 72

  security_downgrade_for_performance: false

release:
  preferred_p0_profile: verified_native_none

  degraded_profiles:
    - control_plane_only
    - verified_read_only

  profile_specific_acceptance: required

  sandbox_spike_required_for_native_tools: true

  crash_injection_required: true
  security_acceptance_required: true
  performance_acceptance_required: true
  soak_test_required: true

  mermaid_render_validation_required: true

  document_freeze_until_spike_report: true
  validation_status: pending
```

---

# Part XV — README Architecture

## 82. Compact Architecture Diagram

```mermaid
flowchart TB
    CLIENT["Web · CLI · SDK · API"]

    subgraph GW["QorkBot Gateway"]
        KERNEL["TypeScript + Cordis"]
        BOT["Persistent Bots"]
        RUNTIME["Agent Runtime"]
        SERVICES["Context · Provider · Scheduler"]
        GOV["Governance · Recovery"]
        DB[("SQLite WAL")]
    end

    subgraph NATIVE["Native Execution"]
        WORKER["Worker Pool"]
        SANDBOX["Rust Sandbox"]
        ENGINE["Rust Engine"]
    end

    WORKSPACE["Bot Workspace"]
    LLM["External LLM"]

    CLIENT --> KERNEL
    KERNEL --> BOT
    BOT --> RUNTIME

    RUNTIME --> SERVICES
    RUNTIME --> GOV
    RUNTIME --> DB

    SERVICES <--> LLM

    GOV --> WORKER
    WORKER -->|N-API| NODE_BINDING["Node Binding"]
    NODE_BINDING --> SANDBOX
    SANDBOX --> ENGINE
    ENGINE --> WORKSPACE

    classDef control fill:#2563eb,color:#fff,stroke:#1d4ed8
    classDef native fill:#c2410c,color:#fff,stroke:#9a3412
    classDef security fill:#15803d,color:#fff,stroke:#166534
    classDef storage fill:#475569,color:#fff,stroke:#334155

    class KERNEL,BOT,RUNTIME,SERVICES,WORKER control
    class ENGINE native
    class GOV,SANDBOX security
    class DB,WORKSPACE storage
```

---

## 83. Horizontal Architecture Diagram

```mermaid
flowchart LR
    CLIENT["Client"]
    GATEWAY["Gateway"]
    RUNTIME["Agent Runtime"]
    GOV["Governance"]
    WORKER["Worker"]
    SANDBOX["Sandbox"]
    ENGINE["Engine"]
    WS["Workspace"]

    CLIENT --> GATEWAY
    GATEWAY --> RUNTIME
    RUNTIME --> GOV
    GOV --> WORKER
    WORKER -->|N-API| NODE_BINDING["Node Binding"]
    NODE_BINDING --> SANDBOX
    SANDBOX --> ENGINE
    ENGINE --> WS

    DB[("SQLite")]
    LLM["LLM"]

    RUNTIME --> DB
    RUNTIME <--> LLM

    classDef control fill:#2563eb,color:#fff,stroke:#1d4ed8
    classDef native fill:#c2410c,color:#fff,stroke:#9a3412
    classDef security fill:#15803d,color:#fff,stroke:#166534
    classDef storage fill:#475569,color:#fff,stroke:#334155

    class GATEWAY,RUNTIME,WORKER control
    class GOV,SANDBOX security
    class ENGINE native
    class DB,WS storage
```

---

## 84. Process Structure

```text
QorkBot Gateway
│
├── Cordis Microkernel
│
├── Bot Domain
│   ├── Authoritative Conversation
│   ├── Bot Ownership
│   └── Structured Memory
│
├── Agent Runtime
│   ├── Persistent Queue
│   ├── Agent Loop
│   ├── Durable Checkpoint
│   ├── Cancellation
│   └── Settlement
│
├── Provider / Context
├── Scheduler / Heartbeat
│
├── Governance
│   ├── Policy
│   ├── Permission
│   ├── Approval
│   ├── Budget
│   └── Secret Broker
│
├── Execution Coordination
│   ├── Execution Registry
│   ├── Launch Coordinator
│   └── Recovery Coordinator
│
├── Store / SQLite
├── Operations
│
└── On-demand Worker Pool
    │
    ├── Worker A
    │   ├── Node Binding
    │   ├── Rust Sandbox
    │   ├── Execution-local Supervisor
    │   └── Managed Execution Boundary A
    │       ├── Namespace Init
    │       └── Rust Engine
    │
    └── Worker B
        ├── Node Binding
        ├── Rust Sandbox
        ├── Execution-local Supervisor
        └── Managed Execution Boundary B
            ├── Namespace Init
            └── Rust Engine
```

该图表示逻辑组件及资源归属，不表示严格 OS 父子进程树。

Supervisor 位于目标执行回收资源组之外。

---

## 85. Product Positioning

QorkBot Gateway 是一个轻量级、插件化、单机部署的 AI Agent Gateway。

通过：

- Bot-only Domain Model。
- TypeScript + Cordis。
- Self-developed Agent Runtime。
- Independent Rust Engine。
- Independent Rust Sandbox。
- SQLite Persistence。

实现有界、可审计、可恢复、可长期运行的 Agent。

核心产品语义：

- 一个 Bot 对应唯一权威对话。
- 同一 Bot 串行执行。
- 不同 Bot 并行执行。
- Gateway 负责控制、治理与持久化。
- Engine 负责原生工具执行。
- Sandbox 负责 OS 隔离。
- Worker 按需创建并复用。
- Engine 使用独立执行生命周期。
- 所有真实工具经过明确授权。
- 所有不确定执行进入统一 Recovery Gate。
- Scheduler 与 Heartbeat 共用 Runtime。
- 不依赖外部中间件。

P0 仅开放经过验证的 none 网络工具。

Heartbeat 默认关闭，显式启用后默认只读。

Always On 表示持续运行、可靠调度和故障恢复。

Always On 不表示无限自主权限。

---

## 86. Known Limitations

- 单机架构不提供跨主机高可用。
- SQLite 具有单写入者限制。
- 单 OS 用户不构成独立多租户安全边界。
- 不承诺抵御全部内核漏洞。
- 不承诺任意副作用 Exactly Once。
- 不承诺所有 Provider 费用具有绝对硬上限。
- Gateway 崩溃后可能存在旧执行残余窗口。
- Execution ID 无法阻止已存在进程继续产生 OS 副作用。
- Launch Authorization 不替代 OS 资源回收。
- Receipt 无法消除全部执行不确定性。
- Recovery Gate 不撤销已发生的文件变化。
- Mutation Journal 不提供通用文件事务。
- Mutation Journal 依赖正确的 Engine 协议实现。
- 文件哈希不能独立证明全部历史副作用。
- 外部 Workspace 写入可能使自动对账失效。
- Bash 不支持默认自动重试。
- Workspace Protection 不提供自动回滚。
- Content Taint 不替代权限治理和 Sandbox。
- 后台 tainted Run 可能无法自主执行敏感操作。
- Client Approval 扩大授权接口面。
- P0 不开放真实工具外部网络。
- P1 Full Network 不提供数据防泄漏保证。
- OpenAI Adapter 不具备完整无状态兼容语义。
- Halted 不自动证明资源完全回收。
- ManualReview 可能长期保留 Bot Ownership。

---

## 87. v0.13 Revision Summary

相对 v0.12：

1. 修正 Ownership Settlement 前置条件与终态原子性冲突。
2. 完善 Run 状态机，允许合法恢复完成结算。
3. 明确 Cancellation 后禁止普通推理与业务重试。
4. 区分模型响应未知与费用未知。
5. 避免未知费用永久阻塞 Bot。
6. 增加权威对话逻辑排序。
7. 明确排队输入的 Context Boundary。
8. 完善不可变快照与配置版本契约。
9. 修正 ContentMetadata 缺少 Instruction Authority。
10. 增加 Execution Purpose，区分实际尝试与恢复对账。
11. 明确 selected_execution_id 采用约束。
12. 修正 Mutation Journal 前后哈希相同的歧义。
13. 增加 Mutation No-op、目标身份与元数据契约。
14. 增加自动对账的受控 Workspace 写入前提。
15. 不再仅凭哈希断言历史副作用。
16. 修正 Receipt 缺失时的自动重试判定。
17. 增加 Launch Latest Start Deadline。
18. 增加实际启动前 Deadline 复核。
19. 完善 Launch Closure 的证据要求。
20. 分离系统 Halted 与资源关闭状态。
21. 修正跨 Bot 复合外键与 NULL 约束。
22. 完善 Job Run 归属外键。
23. 增加 Approval 等待状态与消费事务原子性。
24. 修正 Gateway Startup 与 Migration 顺序。
25. 明确 Backup 与 Restore 的独立维护状态。
26. 禁止 Restore 自动重放历史工作。
27. 明确 SSE 的 At-least-once 传输语义。
28. 完善 Profile-specific Release Acceptance。
29. 统一 Mermaid 配色、组件边界及图表层次。
30. 删除不必要的重复全景图与重复状态解释。

未新增：

- 独立常驻服务。
- 分布式组件。
- Execution Lease。
- Fencing Token。
- 新的 P0 业务数据表。

---

## 88. Validation Status

2026-12-12 在 WSL2 Ubuntu 26.04 执行了 S1–S6 环境、systemd/seccomp、网络隔离、合成 Launch Gate、Receipt 持久性和单文件 Mutation Spike；均通过各自断言。另以 `QORKBOT_NATIVE_INTEGRATION=1` 运行生产 Read-only Worker/Supervisor/Engine/Receipt 路径，7/7 通过；Gateway 启动 Capability Probe 后的 API 集成通过 3/3。启动探测现在还会观察 8 MiB `/tmp` tmpfs 上限，并要求 namespace、特权和挂载事实来自同一 cgroup 进程；17 项探测门、真实 Supervisor 探测（1/1）、Capability Resolver（3/3）及 Worker 探测期间 IPC 独占回归均通过。OpenAI Chat/Responses 与 Google GenerateContent 的拒绝和结束原因转换补齐，相关协议测试 17/17 通过。最近一次完整 `pnpm test`（新增 tmpfs 探测字段前）为 49 个文件通过、1 个跳过，296 通过、18 跳过；加入该字段后 `pnpm check`、`pnpm build` 和相关原生/API 集成均通过。S1 发现 standalone `unshare --net` 不可用、AppArmor 未启用，但 bubblewrap 网络隔离通过。S4–S6 是合成 Spike，不代表生产 Mutation 与恢复链路已验收。2026-12-13 校正 Engine 二进制位置后的 WSL2 ext4 4 并发完整 HTTP 基准，每工具 1,000 样本，Native Executor P95 Read/Glob/Grep 为 370.69/380.23/438.22 ms，仍未达到 300 ms；3240/3240 执行、唯一资源组和 Receipt 清理不变量全部通过。当前配置的 DeepSeek 模型真实流式 smoke 3 次首字为 697/754/1,624 ms（中位数 754 ms），客户端首字较 Adapter 文本增量晚 8–12 ms；此前 NVIDIA free 路由为 2.5–3.9 秒，因模型不同不能作为性能对照。网关 Mock HTTP 首段正文 P95 50.54 ms、完整流 69.87 ms。参考主机验收与 72 小时 Soak 仍待完成。详细结果和限制见[验证记录](validation-wsl-2026-12-12.md)。

SSE 回放与授权已通过 WSL2 集成测试，覆盖断点续传、跨 Bot 隔离、在线撤权、慢连接有序回放，以及写入阻塞时切换数据版本后停止发送旧事件与游标。

离线 Restore 安装器测试 29/29 通过，其中 17 项使用独立进程 SIGKILL 验证中断恢复与隔离。

Run Admission、Claim、Settlement 的 11 个 SIGKILL 场景通过，验证状态、活动指针、事件与消息原子性，并验证 Admission 幂等重试。完整 pnpm test 为 49/50 文件通过、462 项通过、18 项跳过；原生集成子集在重建 Engine 后 70/70 通过。Runtime 崩溃测试复跑 17/17 通过。Mutation Journal、Execution Registry、ACK 和 Supervisor Receipt 联合测试 33/33 通过。

Backup 创建已有 10 个 SIGKILL 场景分批通过，包括以 paused 模式在嵌套工作区复制中途及完整归档后中断，覆盖请求、静默、复制、工作区映射、快照、清单、完成记录和恢复运行模式后的中断。

SQLite v1–v31 每版均通过迁移记录插入前、插入后未提交、提交后 3 个 SIGKILL 场景。共 93 项，存储测试共通过 140 项。

2026-12-12 最新复验：根目录 pnpm check 通过；完整 `pnpm test` 为 49/50 个文件通过、473 项通过、18 项跳过；启用 `QORKBOT_NATIVE_INTEGRATION=1` 后，API、Gateway 与 Native Read 集成 23/23 通过，覆盖 Read/Stat/List/Glob/Grep、Approval 和 SSE、真实 Gateway/Worker/Supervisor 同时 SIGKILL 后的 Manual Review 恢复，以及完整进程重启恢复。`cargo test --workspace --locked` 的 Engine、Sandbox 与绑定 crate 通过。生产 Mutation 尚未开放，因此这些结果不等于生产写入验收。

2026-12-13 当前工作区复验：根目录 `pnpm check` 通过；完整 `pnpm test` 为 49 个文件通过、1 个 Native Read 集成文件环境门控跳过，515 项通过、18 项跳过。随后单独设置 `QORKBOT_NATIVE_INTEGRATION=1` 重跑该文件，真实 Worker/Supervisor/Engine/Receipt 路径 7/7 通过，覆盖 Read/Stat/List/Glob/Grep、授权后取消与 Receipt adoption。Ubuntu 26.04/WSL2；生产 Mutation、AppArmor 宿主环境及宿主掉电持久性仍不在这些验证范围内。

2026-12-12 当前工作区复验：登录 shell 中的 Ubuntu 26.04/Linux Node 26.13.0/pnpm 12.25.1 工具链恢复可用。根目录 `pnpm check` 通过；完整 `pnpm test` 通过 49 个文件、1 个文件环境门控跳过，478 项通过、18 项跳过（约 312 秒）。生产 Mutation 与其他发布门槛仍未通过。

2026-12-12 WSL 性能测量：Gateway HTTP → Admission → AgentLoop → Native Read → Worker/Supervisor/Engine → Receipt → Settlement，4 并发、每种工具 1,000 个实测样本（另有 20 波预热），使用 ext4 临时数据目录与 Mock Provider。3,240/3,240 Execution 均关闭成功，资源组唯一且 Receipt 均 adoption 并清理。Native Executor P95：Read 524ms、Glob 713ms、Grep 710ms；均未达到 300ms。HTTP P95 分别为 1,065ms、1,578ms、1,768ms；事件循环延迟 P95 为 2.23ms。该 WSL2 结果不代表参考 4 核/8 GiB/本地 SSD 主机上的发布验收；正式主机性能验收与 72 小时 Soak 仍未完成。完整原始数据见 `apps/gateway/native/spikes/s7-performance/results-wsl-http-full-toolchain-concurrent-4-1000-2026-12-12.json`。

随后定位到 `ModelInvocation` 每次路由都通过 Storage Writer 清理已过期 Retry-After 状态，虽 `resolve()` 已按绝对 cooldown 截止时间即时过滤候选，仍重复提交 SQLite 写事务。现将清理按 catalog 实例合并并限制为最多每秒一次；过期状态仍会立即参与路由，持久健康状态最多延迟一秒归一化。模型路由测试新增并发合并与过期时即时路由用例，焦点套件 49/49、根目录 `pnpm check` 通过。4 并发、20 波预热、200 测量波的初步诊断（各工具 800 样本）显示改善，随后以相同的发布样本数复测（Read/Glob/Grep 各 1,000 样本）：Native Executor P95 为 475/501/802ms，对应旧基线 524/713/710ms；HTTP P95 为 962/1,172/1,977ms，对应旧基线 1,065/1,578/1,768ms。限流清理 Writer 命令从每工具 2,000 次降至 178/232/254 次；3,240/3,240 Execution 均关闭成功，所有 Receipt 均 adoption 并清理。Read/Glob 有改善，Grep P95 退化，三者都未达到 300ms；事件循环 P95 为 2.22ms。新旧结果均为 WSL Mock Provider，不能替代参考主机验收。Grep 阶段 Alert/Retention 命令分别只有 11/5 个样本，队列 P95 为 2.1/3.3 秒；这证实观察期间存在写队列延迟，但样本不足以将其认定为根因。原始数据见 `apps/gateway/native/spikes/s7-performance/results-wsl-http-full-toolchain-concurrent-4-rate-limit-coalesce-20x250-2026-12-12.json`。

Provider protocol 后续检查修复 SSE 边界：按每个完整帧的 UTF-8 字节数限长，允许单个网络读取块包含多个合法帧，并正确处理 CR、LF、CRLF 及跨读取块拆分的 CRLF。包含 Gateway protocol、四类 Provider Adapter、DeepSeek 默认配置和模型路由的焦点回归通过 33/33，根目录 pnpm check 通过；完整 Provider Adapter 验收仍未完成。

随后扩展 Provider Adapter 完整性检查：OpenAI Chat 的 [DONE] 必须伴随 choice finish_reason，Anthropic 的 message_stop 必须先有 message_delta.stop_reason，否则通过统一 ModelGateway 终态检查报告 stream_interrupted；OpenAI Chat、OpenAI Responses、Google 的工具调用仅在明确的 tool_calls 终态后进入 QMP，避免 length/unknown 等结果携带部分工具调用；各协议遇到不支持的非文本嵌套 Tool Result 内容会拒绝，不再静默丢弃；OpenAI Chat 同一工具消息中的多个 Tool Result 逐个转换。Provider/模型路由/调用/State 聚焦套件通过 61/61，根目录 pnpm check 通过。仍需补齐每协议完整映射矩阵和真实 Provider 验收。

Google GenerateContent 后续审计补齐无候选项的 `promptFeedback.blockReason` 终态映射，避免提示级拦截被记成缺少终态的流中断；并将 LANGUAGE 与图像类候选过滤原因映射为 `content_filter`。Provider Adapter、Gateway protocol 与模型路由聚焦回归 42/42，根目录 `pnpm check` 通过。该修复补齐了已识别的 Google 结束原因路径，但全协议映射矩阵和真实上游成功返回仍待验收。

根据 Google 当前 GenerateContent 参考中的候选终止枚举，进一步覆盖 `CONTINUATION`、`ESCALATION`、`PUP_LIMITED_DISABLED` 及图像生成结果；`FINISH_REASON_UNSPECIFIED` 不再被当作成功终态，进入统一缺少终态失败路径。Google 结束原因表扩展为文档枚举覆盖和未知值回退；Provider Adapter/Gateway protocol/模型路由仍为 42/42，根目录 `pnpm check` 通过。OpenAI、Anthropic 的完整表格化映射审计及 Provider 上游验收尚未完成。

OpenAI Chat 适配器也补上仍由官方文档标为 deprecated、但仍可出现在 Chat Completions 流中的 `function_call` 增量解析，并沿用完成原因校验后才发布 QMP 工具调用。OpenAI Responses 的 `max_messages` 和 `steered` 不完整原因分别映射为 `length` 和 `continuation_required`；Anthropic 七种文档 stop reason 均有逐值映射用例。Google prompt block 五种文档原因也已逐项覆盖，`BLOCK_REASON_UNSPECIFIED` 走缺少终态失败路径。Adapter/Gateway protocol/模型路由焦点套件通过 44/44，根目录 `pnpm check` 通过。官方列出的四协议结束原因映射矩阵已有逐值 fixture 覆盖；真实 Provider 成功响应、上游兼容行为和非文本协议特性仍待验收。

随后执行本轮完整 workspace 回归：49 个测试文件通过、1 个原生 Read 集成测试文件因 `QORKBOT_NATIVE_INTEGRATION` 未启用而跳过；488 项通过、18 项跳过（304 秒）。根目录 `pnpm check` 通过。此结果验证当前 fixture 与本地集成覆盖，不替代真实 Provider 成功响应、AppArmor 启用主机、Native Mutation 生产链路、参考主机性能或 72 小时 Soak 验收。

随后启用 `QORKBOT_NATIVE_INTEGRATION=1`，当前代码下 API、Gateway 和 Native Read 集成通过 24/24：包含 Worker/Supervisor/Engine 的真实 Read/Stat/List/Glob/Grep、Receipt adoption、授权后取消清理、Gateway/Worker/Supervisor 同时 SIGKILL 后的 Manual Review，以及审批等待和 recovering Run 的 Gateway 重启恢复。未覆盖生产 Native Mutation、AppArmor 启用环境与宿主掉电持久性。

恢复矩阵继续补充 Manual Review 二次重启：真实 Gateway 首次启动将带有 unknown Execution 的拥有中 Run 置为 `manual_review` 并打开 Recovery Review；SIGTERM 关闭后再次从同一 Data Directory 启动，Run/Review 保持开放，工具仍为 `executing`、当前 Execution 仍锚定，Bot `active_run_id` 保留且 `model_invocations` 数仍为 1。Gateway 定向进程测试通过，根目录 `pnpm check` 通过。这验证了复核状态重启后重新进入与不自动重放；逐个崩溃提交边界矩阵及管理员验证证据后安全解除隔离仍待实现/验收。

Run 恢复矩阵新增审批等待场景：Agent Loop 重启后 Recovery Gate 保留 pending Approval、Run 所有权与 `awaiting_approval` 状态，不重新 dispatch Provider。Agent Loop 测试 20 项通过、4 项按环境跳过；根目录 pnpm check 通过。完整 Gateway 进程的所有 Run 状态与崩溃点矩阵仍待完成。

随后将该场景扩展到真实 Gateway 子进程：首次由 scripted Provider 生成并持久化 Ask Approval；子进程从同一 Data Directory 启动后遭 SIGKILL，再以真实入口重启并经 SIGTERM 正常停止。每次重启后检查 Run、Tool Call、Approval 继续等待、Bot 仍持有 active Run，model_invocations 数仍为 1，证明不重新 dispatch Provider。Gateway 定向测试通过，根目录 `pnpm check` 通过。

随后补齐 `recovering` 状态路径：Recovery Gate 开始复核前，经 Storage Writer 将拥有 Bot 的 `running` Run 持久化为 `recovering`；安全恢复时在同一事务中转回 `running`，事件不确定时转 `manual_review`；取消命令可从 `recovering` 接受。Gateway 真实入口重启测试覆盖已提交响应从 `recovering` 完成、`cancelling` Run 安全终止；Agent Loop 两项聚焦回归通过，Gateway 重启用例通过，根目录 `pnpm check` 通过。结合已有的 `running`、`awaiting_approval`、`manual_review` 场景，五种 owned Run 状态均已有重启恢复样例；所有中断位置与 Manual Review 重新处理仍未完整覆盖。`config.yaml` 的默认提供商为 `deepseek`，默认模型为 `deepseek-flash`。

全部 Mermaid 图表已通过 `pnpm run validate:diagrams` 实际渲染：`docs/architecture/gateway.md` 101/101、`docs/architecture/model-gateway-v0.1.md` 19/19、`docs/plans/action-plan.md` 101/101，总计 221/221。使用固定版本 Mermaid CLI 12.2.0，脚本核对每份 Markdown 的源代码块数和生成 SVG 数；联系表逐批目视检查，极宽图另按原尺寸检查，未发现空图或裁切。临时 SVG 和联系表不纳入项目目录。详见[WSL 验证记录](validation-wsl-2026-12-12.md)。

较早一次 DeepSeek 真实 Provider smoke 曾收到 HTTP 402 并正确映射为 `billing`，当时未取得模型回答；后续默认 DeepSeek 配置已通过多轮真实 Gateway 成功 smoke，包括本日 10 次短回复与两组交错协议测量中的 10 次长回复。该历史 402 不再表示当前渠道仍被账单门阻断。A6 仍为 403 authentication；其他供应商/协议的真实上游覆盖尚未完成。Smoke 对上游失败只记录状态码，不输出错误正文。

以下验证仍未完成：

- 生产 Gateway 的完整 Ubuntu 26.04 集成测试；当前 `QORKBOT_NATIVE_INTEGRATION=1` 下 API/Gateway/Native Read 集成 23/23 通过，但完整生产 Mutation、AppArmor 启用环境和宿主级安全验收仍未完成。
- AppArmor 启用环境兼容性测试未完成。2026-12-13 当前 WSL2 Ubuntu 26.04 的 systemd/cgroup v2 可用，内核编译含 AppArmor，但启动后模块状态为 `N`、策略接口不可用且 `apparmor.service` inactive；该 WSL 实例不能作为 enforced AppArmor 验收主机。
- 生产 systemd/cgroup 生命周期、Launch Coordination、Launch Revocation 竞态与 Resource Closure 验证。
- Mutation Journal 事务崩溃测试已通过提交边界验证；Engine 单文件原子替换新增 3 个子进程 SIGKILL 边界，证明替换后至 Applied 响应前的中断不会发出成功回执；Recovery Gate 已新增 Mutation Plan 存在但 Execution 结果 unknown、Applied Receipt 缺失时转入 Manual Review 并保留 Run Ownership 的验证。Receipt 恢复新增三个 SIGKILL 边界：预留文件硬链接发布后、adoption 提交后及 spool 删除后但 spool_deleted_at 提交前；Gateway 重启均可幂等恢复。非预留 Receipt 临时文件 fsync 后/硬链接前及硬链接后/临时名删除前的 SIGKILL 恢复已验证。损坏 Receipt 临时文件会保留、继续计入容量，并在启动时输出不含路径/内容的 unresolved 数量告警；Admin Socket 提供按 SHA-256/字节数/错误类型查询、摘要确认隔离、摘要确认丢弃，并对隔离和丢弃写入 requested/allow 审计。隔离区复用 Receipt Spool 的字节数/条目上限（默认 64 MiB/65,536 项），不自动过期或清除；管理员可核对哈希库存后显式处置。隔离阶段硬链接发布后、源和目标目录同步后、源名删除后三个 SIGKILL 场景均通过重启复核/重试验证。Receipt Spool 测试 20/20（含最终 Receipt 三个隔离崩溃边界）、Admin Socket 测试 22/22（含最终 Receipt 审查/隔离/审计处置）、根目录 `pnpm check` 通过。宿主掉电持久性、完整生产 Mutation 恢复对账及自动重试仍待验收。
- Full Gateway restart coverage for every crash point and Manual Review re-entry. Real Gateway recovery samples now cover all five owned states: `running`, `awaiting_approval`, `cancelling`, `recovering`, and `manual_review`.
- 生产 Receipt Durability 与完整 Storage Protection 测试。
- 真实 Provider 的成功返回、上游兼容行为与非文本协议特性验收仍未全部完成。四协议结束原因 fixture 映射矩阵已逐值覆盖；DeepSeek Flash 的 Anthropic Messages、OpenAI Chat 与 OpenAI Responses 均已通过交错 Gateway 长回复成功调用（Responses 使用 `reasoning.effort: none`），默认 Anthropic 另有 10/10 短回复 smoke；CLI Proxy Chat 3/3 成功。A6 `deepseek-v4.1-flash-1017` 仍为 403 authentication，Google 与其他供应商的真实上游及非文本协议验收仍缺。
- 参考主机上的 release-scale (1,000 samples) 性能验收和 72-hour Soak Test；当前 WSL2 ext4 的 1 并发、每工具 1,000 样本 Native Executor P95 低于 300ms，但不等同参考主机验收。双并发仅 Read 达标。校正 Engine 二进制确实位于 ext4 后，v35 四并发完整样本 Native Executor P95 Read/Glob/Grep 为 370.69/380.23/438.22 ms，仍都超过 300ms；HTTP P95 为 723.60/832.49/1,005.32 ms，事件循环延迟 P95/P99/最大值为 2.04/3.41/29.57 ms。两项 systemd 核验非阻塞实验均未达到性能目标，已撤回：v36 并发提前查询导致工具 P95 412.36/428.55/479.29 ms；v37 握手后异步查询为 374.32/386.77/469.56 ms，Grep 更慢且事件循环最大延迟升至 123.80 ms。三个样本的执行关闭与 Receipt 不变量均通过，完整数据在验证记录。模型本地 Mock HTTP 首段正文/完整响应 P95 为 50.54/69.87 ms。当前 OpenAI Chat、Anthropic Messages、OpenAI Responses 适配器均在上游终态后排空 SSE，HTTP 传输自然 EOF 时不再取消响应体；本地回归确认三种适配器的连续请求均复用 1 条 TCP 连接。默认 DeepSeek 修改后的真实连续 smoke 首字/完整流中位数为 417/451 ms，与前一轮紧邻样本 417/448 ms 接近，暂未证明模型返回变快；进一步分解的一次请求中，Provider 首帧 449 ms、原始文本增量 739 ms、规范化增量 742 ms、客户端首字 744 ms，主要等待位于 Provider 生成阶段。`cli-proxy-api/gpt-6-luna` 真实首字为 5,564/3,013/2,103 ms，无旧实现同期对照；`a6-api/deepseek-v4.1-flash-1017` 当前返回 403 authentication。网关转发额外等待很小。具体样本与限制见 [WSL 验证记录](validation-wsl-2026-12-12.md)。仍需降低四并发工具延迟、继续测量模型延迟、在参考主机复验并完成 72 小时 Soak。

- Model Gateway 同模型延迟基准现支持 1–10 个样本，在同一进程和 Gateway 中连续请求、使用唯一提示引用并报告 P50/P95。默认 DeepSeek 三个唯一引用样本首 Provider 文本 P50/P95 为 421/529 ms、规范增量 438/536 ms、客户端首字 440/546 ms、完整流 470/570 ms；同一次响应中规范事件晚于上游正文 7–17 ms，客户端再晚 1–10 ms。完全重复提示的样本明显更快但受缓存影响，不作为唯一提示基线的对照；当前没有证明模型推理已提速。A6 1017 请求返回 403 authentication。详见 [WSL 验证记录](validation-wsl-2026-12-12.md)。
- 更新的默认 DeepSeek 10 样本唯一提示基线：Provider 首文本 P50/P95 546/836 ms、客户端首字 554/849 ms、完整流 574/880 ms；规范事件相对上游文本中位晚约 13 ms，HTTP 客户端再晚约 1 ms。此前 3 样本 440 ms 首字 P50 和本次 554 ms 显示上游延迟有显著波动，当前缺少同期旧实现对照，不能声称代码优化提速。
- 模型返回延迟继续分解：默认 DeepSeek 约 120 字回答 2 样本 Provider 首文本 P50/P95 为 2,084/2,596 ms、客户端首字为 2,280/2,771 ms；Provider 首文本到终态还需 175/193 ms，终态到 Gateway 文本事件为 0/1 ms，说明等待主要发生在上游首字前。Anthropic 适配器等待 `message_stop` 后才发布文本，以保留 midstream refusal 丢弃已生成片段的语义。后续交错协议实测显示 Responses 可将首字提前约 550 ms、完整流中位差约 +5 ms；用户要求继续提高模型返回性能后，默认 DeepSeek 已切换为 Responses 流式协议，允许终态前展示增量正文，晚到 refusal 无法撤回此前已展示的内容。当前较长回答复验为 5/5 完成，首字 P50/P95 268/592 ms、完整流 733/1,113 ms；相对历史 Anthropic 对照只能作参考，尚非同期对照。具体数据见[WSL 验证记录](validation-wsl-2026-12-12.md)。
- 随后利用 DeepSeek Flash 官方支持的非思考模式改善上游首字：同提示、交替顺序的 3 组直连对照中，默认 high-effort 思考首文本/完整流为 948–1,065/1,296–1,401 ms，`thinking.type=disabled` 为 186–214/640–784 ms。当前 YAML 已为默认 `deepseek-flash` 设置该模型级选项；Gateway 约 120 字回答 3 样本首字 P50/P95 为 851/991 ms、完整流为 878/1,034 ms，对比此前默认思考模式 2 样本首字/完整流 P50 2,280/2,323 ms，约降低 63%。短固定回复没有测出改善，收益主要在更复杂的提示。该模式会降低复杂推理能力；Anthropic Messages 和 OpenAI Chat adapter 仅允许 `thinking.type` 这一经过校验的选项。焦点协议、配置、路由测试 36/36、Gateway check 通过，当前模型真实 Gateway 短/长回复 6/6 完成且持久化文本一致；模型性能的更大样本与参考主机复验仍待完成。

本文档中的 SQL 为关键约束片段。

本文档中的 TypeScript 为架构契约。

本文档中的 YAML 为架构约束及初始配置示意。

本文档中的 Mermaid 为目标架构图表代码。

不得将本文档描述为已经完成生产级安全验证的实现。

---

2026-12-13 Responses 与 Chat 同 Gateway 10 对交错长回复对照：Provider smoke 新增临时 Responses→Chat 比较，20/20 Run 完成且 SSE 与持久化文本一致。Responses 首字/完整流 P50/P95 为 255/333 ms、663/797 ms；Chat 为 257/714 ms、665/1,066 ms。逐对 Chat−Responses 首字差 P50/P95 −43/+381 ms、完整流差 −18/+329 ms。上游首文本到 Gateway 首增量为 0–1 ms，未见可观的 Gateway 转发开销或 Chat 整体提速；Chat 长尾更差，生产协议维持 Responses。样本 10 对、输出约 50–79 tokens，延迟来自实时 Provider 且非参考主机验收。后续仍需模型输出质量/晚到 refusal 验证与参考主机复验。

2026-12-13 复核最新 WSL2 ext4 4 并发、每工具 1,000 样本的 Native HTTP 阶段指标：Read/Glob/Grep Executor P95 为 394/429/488 ms；Worker 池获取等待 P95 约 0.05 ms，Worker `execution.prepare` 为 160/168/174 ms，`execution.stop` 为 61/58/62 ms，Gateway Event Loop P95 约 2 ms。剩余工具尾延迟主要位于 Worker 启动/关闭的安全生命周期；此前 systemd overlap v36/v37 已因回归撤回。该 WSL 测量仍不满足 <300 ms 目标，不能代替 4 核/8 GiB 参考主机验收。

## 89. Architecture Freeze

v0.13 完成后进入架构冻结。

Spike 报告产出前，仅允许：

- 修复明确内部矛盾。
- 修正错误的技术假设。
- 修正状态机缺失路径。
- 修正数据约束。
- 修正图表表达错误。

暂不增加：

- 新领域实体。
- 新核心服务。
- 新权限模型。
- 新执行网络模式。
- 新运行时抽象。
- 新分布式能力。

P0-A 可以立即开始实现。

P0-B 的真实工具能力必须由 Spike 结果决定。

后续架构版本以实际实现与测试结果驱动，不再仅通过文档推演扩大设计。

---

# QorkBot Gateway

## Architecture v0.13

### Correctness Freeze & Implementation Baseline

Bot-only Domain Model

Single Authoritative Conversation

TypeScript Control Plane

Cordis Microkernel

Self-developed Agent Runtime

Independent Rust Engine

Independent Rust Sandbox

Native N-API Binding

Persistent Bot Ownership

Transactional Admission

Atomic Settlement

Durable Checkpoint

Immutable Input Snapshot

Single-execution Worker Pool

Per-execution Engine Lifecycle

Durable Execution Anchor

Single-use Launch Authorization

Verified Execution Closure

Recoverable Execution Receipts

Conditional Mutation Reconciliation

Unified Recovery Gate

Persistent Manual Review

Default-deny Governance

Scoped Client Approval

Run-local Content Taint

Network None First

Read-only Default Heartbeat

Persistent Scheduler

Durable-first Streaming

SQLite Persistence

Protected Control Plane Storage

Quiescent Backup

Restore Quarantine

Single-host Deployment

Zero Required External Middleware

---

**Lightweight · Plugin First · Native Execution · Always On**


2026-12-13 Anthropic 用量映射现保留 DeepSeek `cache_read_input_tokens` 与 `cache_creation_input_tokens`，并将缓存 token 分解加入真实 Provider smoke 指标。Gateway 检查与协议聚焦测试 22/22 通过；默认模型短提示 3/3 返回有效且持久化一致，客户端首字 P50/P95 324/406 ms、完整流 346/438 ms，缓存读命中为 0。约 3,000 字符稳定前缀样本缓存读命中由 0 增至 512/1,152 token，比例 P50/P95 40.5%/60.3%。上下文长度不同，不构成速度 A/B；现阶段仅完成缓存命中观测和缓存成本归一化，真实模型延迟优化仍待同上下文对照与更大样本。


稳定记忆前缀优化：`ContextBuilder` 保持原有上下文裁剪选择、taint 来源与 included message IDs，只调整输出顺序为 system、Bot/global Memory、对话历史。固定记忆现在位于多轮消息之前，以便形成稳定 Provider 前缀；新增 `context-builder.test.ts` 锁定该顺序，Gateway check 与该用例通过。当前真实 smoke Bot 未含 Memory，因此此项尚无同一 Gateway 含记忆的延迟实测，不能宣称已提速。

另做 DeepSeek 同长度缓存对照 10 组：每次总输入均为 470 token，缓存组与变体组两边都报告 256 个缓存命中 token；首字 P50/P95 为 260/426 ms 与 186/331 ms，完整流为 316/532 ms 与 271/379 ms。两组没有形成缓存未命中对照，延迟也未显示缓存组更快，因此该测量无效于判断缓存对首字延迟的因果影响；需先建立可确认的 0-hit 同长度组，再比较。


真实 Gateway 稳定记忆前缀复验：Provider smoke 新增 `QORKBOT_PROVIDER_SMOKE_MEMORY_CHARS=0..4000`，通过临时 Bot 的 Admin Memory 接口注入记忆，SQLite 与 Bot 均随 smoke 清理，不输出记忆正文。当前 WSL 下用 3,000 字符可信 Bot Memory、默认 DeepSeek Flash 连续请求 4 次，4/4 Run completed 且 SSE 与持久化回复一致。缓存读命中依次为 0、512、640、768 token，命中输入比例 P50/P95 71.0%/85.0%；客户端首字 P50/P95 331/408 ms，完整流 363/426 ms。该数据验证记忆前缀的实际 Provider 请求、缓存用量落库和指标输出；没有旧排序的同期对照，不能将延迟变化归因于排序优化。

2026-12-13 协议测试补齐 OpenAI Responses `response.failed` 中途失败覆盖，确保上游错误详情不泄漏；Provider adapter 聚焦测试 22/22、Gateway check 通过。真实默认 DeepSeek Gateway smoke 10 次均成功；客户端首字 P50/P95 306/470 ms、完整流 325/489 ms、Provider 终态后 Gateway 附加等待 0/1 ms。Provider 首文本 P50/P95 233/388 ms，首文本到终态 63/164 ms。该 smoke 连续复用同一 Bot，输入上下文从 66 增长到 859 tokens，缓存命中也随轮次变化，故该组只定位当前延迟区段，不与旧数据构成同上下文 A/B。现有非思考配置是当前可用的模型级首字优化；进一步安全地提前释放 Anthropic 文本会破坏晚到 refusal 时丢弃正文的语义。模型侧进一步提速仍需取得同上下文、同模型的可靠对照或更快可用模型。


Provider smoke 已改为每个样本创建独立临时 Bot，避免历史上下文在连续样本间增长。默认 DeepSeek Flash 新的 10 样本真实基线均成功；输入保持 59–67 tokens，客户端首字 P50/P95 275/692 ms、完整流 294/710 ms、Provider 首文本 193/640 ms、终态后网关等待 0/1 ms，缓存读命中为 0。该固定单轮长度基线显示 P95 长尾来自 Provider；无同模型旧实现同期 A/B，不能声称模型已提速。


同模型缓存冷/热实测：Provider smoke 新增校验后的 QORKBOT_PROVIDER_SMOKE_MEMORY_NONCE，以每组独立 3,000 字符记忆前缀建立冷样本，再对相同前缀测热样本；样本均使用新 Bot、唯一用户引用且完整回答/落库一致。5 对全部成功，热侧均命中 384 个输入 tokens，冷侧均 0；热侧客户端首字在 5 对中 4 对更快，配对首字差值中位数为 -70 ms（冷首字 424–548 ms，热首字 333–467 ms），完整流配对差值中位数 -81 ms。由于顺序固定为冷后热且样本量为 5，这只是缓存降低首字等待的初步证据，尚不能作为稳健因果或发布性能门槛；后续已追加 5 组交替顺序的不同 nonce 探索复测；其非完全匹配结果见后文，严格因果验证仍未完成。


2026-12-13 DeepSeek 稳定记忆前缀冷/热对照扩至 5 组完全匹配前缀：每对冷请求先运行，随后以相同唯一 Memory nonce、不同 Bot 和唯一用户引用运行热请求。冷/热缓存读均确认分别为 0/384 tokens；热请求首字在 5 对中 4 对更快，逐对首字差值中位数 -70 ms，完整流差值中位数 -81 ms。另做 5 组交替顺序的同长度前缀探索，因冷/热使用不同 Memory nonce，不并入匹配对照；热请求 3/5 更快，配对差值中位数 -94 ms，体现 Provider 波动和提示内容差异仍会影响结果。前一组顺序固定为冷后热，现有证据支持“固定上下文可命中缓存且有潜在延迟收益”，不足以设为稳健提速结论或发布门槛。


2026-12-13 最终根目录 pnpm check 通过：doctor、lint、Gateway contracts build 与全部 workspace check 均通过；环境缺少 shellcheck，仓库 lint 脚本按既定路径用 bash -n 检查 shell 语法。


2026-12-13 性能结论校正：先前跨进程缓存配对每次都会启动新 Gateway，连接建立状态不一致，不能用于归因缓存收益；更正为单一 Gateway/复用同一连接内的 5 组新前缀冷/热配对。冷/热仍分别命中 0/384 输入 tokens，但热首字仅 2/5 更快，逐对热减冷首字差中位数为 +127 ms（热样本更慢），未测出稳定首字或完整响应收益。之前 +70 ms 的跨进程结论撤销，不将缓存作为延迟优化结论。

DeepSeek Flash 临时协议对照（各 10 个真实 Gateway 单轮样本，未修改 config.yaml）：OpenAI Chat 下短提示客户端首字 P50/P95 为 179/389 ms，Anthropic Messages 为 289/795 ms；约 80 词回答下分别为 182/509 ms 与 639/883 ms。长回答时上游首文本 P50 分别为 181/200 ms，而 Anthropic 客户端要等到完成后再输出，Chat 适配器则即时转发；这主要改善首字可见时间，完整流 P50 为 635/669 ms、P95 为 1,074/913 ms，未证明整段响应更快。测试样本未交错，仍受 Provider 波动影响。DeepSeek 安全文档说明安全拒答可在完整输出审核后到达，已流出的文本无法撤回；Chat 流可能先显示文本再以 content_filter 结束。故保留当前 Anthropic 默认与晚到拒绝时丢弃正文行为，协议提速方案暂不进入生产默认，除非后续客户端能可靠处理撤回/隐藏。真实内容安全应答路径仍需独立验收。


2026-12-13 当前实现完整 workspace 回归：根目录 pnpm test 通过，50 个测试文件通过、1 个 Native Read 集成文件因未启用 QORKBOT_NATIVE_INTEGRATION 跳过；521 项通过、18 项跳过。包含真实 Gateway/Admin Socket 重启恢复与备份 SIGKILL 矩阵、Store 156 项、Provider Adapter 22 项。Native integration 按独立门槛继续复验。

2026-12-14 当前工作区全量回归：`QORKBOT_NATIVE_INTEGRATION=1 pnpm test` 通过 51/51 个文件、583/583 项；SDK 9/9 项通过。包含真实 WSL2 systemd/cgroup 隔离探测、Worker/Supervisor/Engine 关闭与崩溃恢复、Bash 运行取消、启动前撤权及 Receipt adoption。该验证不覆盖 AppArmor enforced 发布主机、物理 Workspace 配额、生产 Mutation 和 72 小时 Soak。


2026-12-13 重新启用 QORKBOT_NATIVE_INTEGRATION 后，生产 Native Read/Stat/List/Glob/Grep、Receipt adoption 与授权消费后/launch 前取消关闭门测试 7/7 通过；随后完整 pnpm test 的 7 项 Native Read 集成路径因此由环境跳过转为显式通过。该项仅覆盖只读工具，不证明 Mutation、AppArmor 或参考主机安全验收。


2026-12-13 多供应商实测更新：A6 的 deepseek-v4.1-flash-1017 仍返回 HTTP 403 authentication，无可用回答。CLI Proxy API 的 nvidia/nemotron-3.5-lightning:free 真实 smoke 3/3 成功，客户端首字 P50/P95 3.87/4.16 s、完整流 3.94/4.22 s；模型对要求的短固定回复返回 272–350 output tokens，因此该组不能当作同输出长度的性能 A/B，也未胜过默认 DeepSeek Flash。当前配置保持原样。


同进程 4,000 字符前缀、固定六 token 短回复复测 5 对：冷/热 cache_read 分别为 0/640 tokens；客户端首字冷→热分别 381→633、353→797、317→420、257→421、518→259 ms，热侧仅 1/5 更快，配对差中位数 +164 ms；Provider 首文本热侧 5/5 更慢，中位差 +110 ms。相较长回答配对结果，缓存收益不稳定；当前仅确认缓存读取，不计入模型延迟改进。

2026-12-13 Anthropic 流式发布尾部经 10 次真实 DeepSeek Flash Gateway 样本分解：客户端首字 P50/P95 293/375 ms，完整流 323/403 ms；Provider 首文本 227/322 ms，stop reason 到 `message_stop` 仅 0/1 ms，Gateway 在终态后到首文本事件也仅 0/1 ms。首字等待主要仍在 Provider 首文本之前；缓冲到终态的安全策略没有可观的尾部空间可优化。随后交错协议测试显示更早显示增量文本可改善可见 TTFT；按用户继续提高模型返回性能的要求，DeepSeek 默认已切换到 Responses，接受晚到 refusal 时无法撤回先前文本的行为差异。Smoke 计时改动后根目录 `pnpm check` 通过；此前 10/10 真实 Run 完成且持久化内容一致。

2026-12-13 较长 DeepSeek Flash 提示的协议复测（各 5 个真实 Gateway 单轮样本，协议分批未交错）：Anthropic 首字 P50/P95 733/851 ms、完整流 764/883 ms；临时 OpenAI Chat 首字 499/608 ms、完整流 1,067/1,143 ms。Chat 收到 Provider 首文本后约 0/1 ms 转发；Anthropic 为晚到 refusal 语义等到终态后释放。Chat 首字更早但本轮上游首文本时间更晚、完整流更长，不能据此断言整体性能更好。之后默认改为 Responses，并于同一 Gateway、相同约 120 字提示模板、唯一引用、交替顺序完成 5 对 Responses/Anthropic 实测：10/10 Run 成功且流与持久化回复一致。Responses/Anthropic 客户端首字 P50/P95 为 213/1,146 ms 与 718/784 ms；逐对 Anthropic−Responses 首字差 P50/P95 +505/+520 ms，完整流差 −7/+102 ms。两协议 Provider 首文本 P50 为 213/197 ms，说明改善来自 Responses 终态前转发正文，而不是上游生成更快；晚到 refusal 仍可能在正文显示后到达。默认 DeepSeek 的 5 样本 Responses smoke 与根目录 `pnpm check` 均通过；仍需拒绝边界和参考主机复验。

同协议模型候选复测：smoke 可仅在内存配置中临时加入 DeepSeek V4 Pro，Flash/Pro 各 5 次交替运行，均通过 Anthropic Messages、thinking disabled；10/10 Run 成功。逐对 Pro−Flash 首字差 P50/P95 +757/+908 ms，完整流 +746/+915 ms，5/5 Pro 均更慢，输出 token 数相近。Pro 峰时输出价为 $3.96/百万 token，高于 Flash 的 $1.20；该替代模型不作为性能方案。当前 Flash 已是这一官方模型列表中实测更快的选项；在模型生成层，现有优化包括关闭 thinking，缓存实测未显示稳定短上下文延迟收益。可见首字通过默认 Responses 路径已提前转发；剩余工作是扩大同提示交错样本、检查模型输出质量和晚到 refusal 边界，并在参考主机复验。

2026-12-13 交错对照补测：Provider smoke 现可在单 Gateway 内为同一 DeepSeek 模型建立临时 Chat 路由，按顺序交替 Anthropic→Chat 与 Chat→Anthropic 共 5 对，并逐协议、逐对输出 P50/P95。每个请求均 completed，响应与持久化内容一致。长回答首字配对差（Chat−Anthropic）中位数 −482 ms、P95 −365 ms，5/5 Chat 更早；完整流配对差中位数 +61 ms、P95 +224 ms，Chat 未显示整段完成提速。Provider 首文本中位数近似相同（Anthropic 173 ms、Chat 169 ms），首字收益来自协议可见策略。此数据把先前分批对照提升为交错配对证据，但仅 5 对，且 Chat 的提前显示会暴露后到拒绝前的文本；生产协议保持 Anthropic，需用户明确策略取舍后方可继续更改。

DeepSeek Responses API 性能路径：OpenAI Responses adapter 现以严格 provider option 支持 `reasoning.effort` 的 `none/low/high/max`，为官方 API 的 `none` 关闭思考模式提供配置通道；无关选项、未知 effort 与其他协议命名空间均拒绝。模型协议单测 23/23、根目录 `pnpm check` 通过。同 Gateway 长回答交错 5 对真实调用中，Responses 的首字配对差中位数为 −550 ms（更早），完整流差 +5 ms（略慢）；Provider 首文本 P50 为 175 ms，Anthropic 为 221 ms。首字增益来自 Responses 的终态前增量输出，完整模型生成未见显著加速，并具有和 Chat 相同的晚到拒绝可见性风险；生产 YAML 不变。官方依据：[Responses API](https://api-docs.deepseek.com/guides/responses_api/) · [Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/)。


---

## 89. Gateway Remaining Work Plan

本表汇总当前网关实现与发布验收工作。按依赖顺序推进；只有达到表内验收条件才更新为完成。已通过的 Mermaid 渲染、只读原生工具及既有局部回归不重复列为新计划。

| ID | 优先级 | 计划 | 当前状态 | 依赖 / 顺序 | 完成验收条件 |
|---|---|---|---|---|---|
| GW-08 | P1 | 按 Native Execution 架构接入自研 Bash Tool：由 Tool Registry 注册，经现有 Agent Runtime、Worker、Native Bridge、Supervisor、Native Engine 和单一 Sandbox 执行 | 已接入并通过本轮验证；Bash crate 使用 QorkBot 派生 Parser/AST，不引入 QorkBot Runtime 或第二套 Sandbox | 当前已完成；兼容性继续按实际支持语法逐步扩展 | `qorkbot-bash` 与 Engine 离线 Rust 测试通过；模型发起的 Bash Tool 经 AgentLoop 到 Receipt adoption 端到端通过；普通模式与显式授权的外部进程模式均受限；权限撤销、取消关闭、输出与非零退出码可验证；未支持语法明确失败，不宣称完整 GNU Bash 兼容 |
| GW-09 | P1 | 将自研 Bash Engine 完成到 Agent 日常可用水平：扩展 QorkBot Parser/AST 对应的 Shell 语义、变量与算术展开、条件/循环/函数、常用 Builtins、Pipeline/Redirection 和外部命令接入；保留显式权限、Sandbox 资源边界与明确不支持错误 | 进行中；算术引擎直接适配 QorkBot 19.4.9 arith.rs 编译器/求值器，覆盖 64 位 Bash 包装运算、任意进制常量、指数/位运算/短路/三元/逗号/复合赋值和索引数组更新；for ((...))、算术扩展、算术命令与 let 共用该核心、`case`（`;;`/`;&`/`;;&`）、`[[ ]]` 逻辑/字符串模式/数值比较子集、GNU 风格基础索引数组（复合/稀疏赋值、索引读写与追加、`[@]` 引用展开、元素计数、数组 for 循环及 `unset`、位置参数的 `"$@"`/`"$*"` 与数组 `[@]`/`[*]` 多字段展开及双引号前后缀拼接、函数内 `local name[=value]` 与 `local -a name[=value]` 局部变量/索引数组、QorkBot vars::shift 对应的位置参数移动（含默认/显式计数、--、零计数及越界状态）、QorkBot vars::set 对应的 set -- 位置参数替换（函数内执行后恢复调用者参数），并支持 QorkBot flow::return_ 对应的 return [n] 函数级控制流（退出当前函数而不退出整个脚本）、以及 QorkBot flow::break_ 对应的 break/continue 循环控制和嵌套层数；QorkBot io::read 可复用语义映射为 read [-r] [--] NAME、read -a ARRAY、IFS 拆分/转义/续行、EOF 状态与 stdin 游标；函数结束时恢复被遮蔽绑定）、`${var#pattern}`/`${var##pattern}`/`${var%pattern}`/`${var%%pattern}` 前后缀移除、`${var:offset:length}` 字符串切片、`${var/pattern/replacement}` 的首个/全局/前缀/后缀模式替换与替换串 `&` 匹配文本展开；模式比较设有计算预算，负偏移按字符计数。数组和参数展开用例已加入 GNU Bash 差分；数组、切片、模式删除与全局替换由真实 Gateway→Worker→Supervisor→Native Engine 只读 Sandbox / Receipt adoption 集成用例覆盖。case、[[ ]] 与参数模式比较已直接复用 QorkBot 的 Bash matcher 和 POSIX 字符类实现，并支持 UTF-8 字符匹配；QorkBot 为匹配循环和递归加入每次 2,000,000 步预算及 128 层栈深限制，耗尽时明确返回资源错误；基础 shopt -s/-u extglob 已接入 case 和参数模式匹配，[[ ]] 按 Bash 始终启用 extglob；pathname expansion 的 extglob 已接入 QorkBot 有界 matcher，遵守路径分隔符与隐藏文件规则，累计模式×路径字节长度工作预算为 2,000,000，单次 matcher 另受 2,000,000 步上限约束；真实 Gateway→Worker→Supervisor→Native Engine Sandbox E2E 覆盖交替分支、扩展后缀组合、引号字面量及嵌套路径隔离；保留引用模式字面语义；`[[ ]]` 和 `test`/`[` 的 `-e/-f/-d/-s` 文件条件通过共享 Native Engine workspace 安全打开并拒绝符号链接。本次 Native Rust workspace 测试、toolchain 发布构建和目标 Gateway Sandbox E2E 通过；根目录 `pnpm check` 已通过；完整 Gateway 集成套件通过：51 个文件、594 项；2026-12-14 Native Read 集成文件 19/19 通过（真实 Native Write/Bash、取消关闭及 Read/Stat/List/Glob/Grep Receipt 路径）；本轮新增 `local -a` 的 GNU Bash 差分 4/4、Native 构建及 Gateway 全量集成均通过。本轮 printf 数值格式/宽度/精度/重放语义、read -d/-n/-N 与索引数组 unset 元素/全清空的 GNU Bash 差分、Bash crate 测试、pnpm check、Native toolchain 发布构建/Engine smoke 与 Gateway Sandbox E2E 通过；unset 支持 name[index]、name[@]/name[*]，稀疏槽位保留且显式拒绝非整数下标；printf %q 已按 QorkBot quote 语义实现并加入 GNU Bash 差分；动态宽度与精度按 QorkBot printf 取参语义实现，并通过 GNU Bash 差分及真实 Gateway Native Sandbox E2E；`%n` 按 QorkBot 的逐轮字节数语义写入通过标识符校验的 Shell 变量，GNU Bash 差分覆盖 ASCII、多字节 UTF-8 和格式重放，Native Sandbox E2E 已加入；`%e/%f/%g/%a` 及大写变体直接复用 QorkBot 的纯 Rust 解析和格式化辅助函数，通过 GNU Bash 差分和 Native Sandbox E2E；浮点下溢/溢出明确 fail-closed，有限常规值和 `inf`/`nan` 按 QorkBot 解析规则格式化，尾随非数值文本明确拒绝；%b 支持常用转义和 `\c` 截止；echo 已支持组合 `-n/-e/-E` 选项、Bash 转义及 `\c` 截止，GNU Bash 差分和 Native Sandbox 对照通过；read 的 `-p` 已识别并按 GNU Bash 非 TTY 语义不输出提示；`-t0` 与 `-u0` 复用有界 stdin，正数 timeout 对已物化输入立即读取；非零 FD 与交互 TTY 提示仍未实现；仍缺完整参数展开、更多内置命令及完整 Bash 语义；GNU 模式仍需 `bash_process` 权限 | GW-02；按 Agent 常见脚本语料逐项实现，不以 GNU 模式可用替代自研解释器完成 | Agent 常用命令和脚本语义有可复现的 GNU Bash 兼容矩阵；外部命令、管道、重定向和取消/超时均经过真实 Sandbox 验证；宿主文件不被 Bash overlay 持久修改；所有未实现语法明确报错；权限撤销和资源组关闭证据完整；不宣称完整 GNU Bash 兼容，除非兼容套件证明
| GW-10 | P1 | 将客户端聊天入口统一为 QorkBot 自有请求与响应语义；Bot ID 使用资源路径，简化消息字段，并提供可读 JSON/SSE 结果 | 已实现 `POST /api/bots/:id/chat` 的 `message`、`requestId`、可选 `stream` 与 `{botId,runId,status,reply}`；`POST /messages` 也改用 `message`，历史修订可省略并由网关重试并发冲突；移除 `/v1/models` 与 `/v1/chat/completions` 入站路由和对应共享契约；Provider smoke、延迟基准、SDK 及文档迁至原生 API。ContextBuilder 保留所有历史 assistant 消息的对话角色，不将内部 `provider_response` 等来源标签包装进正文；污点追踪仍保留，用户不可信输入和工具结果继续隔离标记 | 继续验证公开 API/SDK 合约，保持供应商协议只存在于 Gateway 出站模型适配器 | Client HTTP 与 Admin Socket 都使用 QorkBot 自有路径、camelCase 数据和清晰结果；同步/流式消息、幂等、并发 Admission、授权与错误语义均有测试；外部调用不依赖 OpenAI 请求字段 |
| GW-01 | P0 | 完成 Ubuntu 26.04 生产 Gateway 集成基线：以真实配置启动 Gateway，覆盖 API、Admin、Provider、Worker、Supervisor、Native Engine 和 Store 的组合路径 | 2026-12-15 WSL2 Ubuntu 26.04 全量 `QORKBOT_NATIVE_INTEGRATION=1 pnpm test` 通过：Gateway 53 文件、647 项，419.73 秒；SDK 9/9 项通过。包含真实 Gateway/Admin Socket、Provider 协议适配、Worker/Supervisor/Native Engine/Store、恢复、QorkBot 算术核心 Sandbox Bash 调用与授权 Write/Receipt adoption 路径。仍非完整发布主机验收；该套件不证明真实远端 Provider 成功、AppArmor enforced、生产 Workspace project quota 或 72 小时 Soak |
| GW-02 | P0 | 验证 systemd/cgroup 执行生命周期、Launch Coordination、Launch Revocation 竞态与 Resource Closure | WSL2 真实 systemd/cgroup Integration 通过；全量套件覆盖正常成功、Bash 取消关闭、Worker/Supervisor 崩溃恢复、准备后启动前撤权、Gateway 重启与 Manual Review。生产主机及更多 launch 竞态矩阵仍未验收 | GW-01 | 在目标主机验证成功、取消、超时、撤权、启动失败和 Gateway 关闭场景；所有 Worker、Supervisor、Engine、cgroup 与临时资源均按预期关闭，未知结果进入恢复治理 |
| GW-03 | P0 | 完成生产 Mutation：受控可写 Sandbox Profile、Workspace 物理配额与临时资源边界；接通 Gateway NativeMutationExecutor、Worker 白名单、Agent Tool Registry 与权限治理 | mutation Sandbox Profile、Supervisor RW mount 校验和 NativeMutationExecutor 已完成；Supervisor 现对 Mutation Engine 应用 64 KiB `RLIMIT_FSIZE`，启动前验证 `/proc/<pid>/limits` 并将上限写入签名准备证据；真实 WSL Native E2E 验证了最大 64 KiB 单文件写入及 Mutation Plan 持久 ACK、原子替换、签名 Receipt 导入/采纳和安全结算。Workspace mutation preflight 已检查 usage freshness、单文件上限、stop threshold，并以 statfs 保留配置的全局最低空闲空间；新增 NativeMutationExecutor 拒绝路径集成测试，验证 Workspace 余量不足及 Control Plane capacity 未保护时均不会启动 Execution、修改文件或推进 Tool Call。新增独立 `sandboxed_mutation` 配置档：启动时必须取得签名隔离报告中的 `mutationWorkspaceWritable` 成功证据且 Control Plane capacity 受保护，否则关闭能力；AgentLoop/Tool Registry 仅在该档发布 Write/Edit，Bot 权限仍需逐工具明确允许。新增真实授权模型 Write 的 AgentLoop→NativeMutationExecutor→Worker/Supervisor/Sandbox→签名 Receipt adoption E2E；修正 Write/Edit Tool Call 幂等分类为 `conditional_idempotent`。NativeMutationExecutor 每次执行仍逐项校验 Bot/规范工作区路径绑定的 project-quota manifest 与用量余量，校验缺失即 fail closed。WSL2 的 `/dev/sdd` ext4 未启用 project/quota 特性且挂载无 prjquota，未改动磁盘或挂载；临时 ext4 镜像已验证 project quota 可硬拒绝超限写入，`deploy/linux/provision-workspace-quota.sh` 可配置唯一 project ID、字节/inode 硬限额并以 statfs 回读验证，另用 quota-tools 与 `Q_SETQUOTA` 适配器在临时镜像完成实测。真实 Bot workspace 的 project quota 部署、Bot-ID/project-ID 生产绑定和生产恢复矩阵仍未完成；因此当前写入档仅供受门控开发/验收，不代表生产 Mutation 已验收。 | GW-02；先验证 fail-closed 与目标身份约束 | Write/Edit 在明确授权下通过现有 Native Engine 和 Sandbox 完成受限单文件操作；越界、竞争修改、容量不足、取消和未支持能力均拒绝或进入恢复流程；Read/Stat/List/Glob/Grep 回归保持通过 |
| GW-04 | P0 | 完成 Mutation 的生产故障恢复与 Storage Protection：Plan/ACK/Applied/Receipt adoption 全链路、自动对账与 Manual Review、Writer/Receipt 持久性及损坏数据处置 | Mutation Plan 持久化与 tool-call intent_committed→executing 在同一 Writer 事务完成；SIGKILL BEFORE/AFTER/COMMITTED INSERT 恢复用例通过，真实写入 Receipt/adoption 路径已通过单文件 Native E2E。现已支持 Worker 丢失后导入签名 Mutation Receipt，并在持久 Plan 匹配且 Recovery Gate 完成安全采纳时恢复 Run；新增跨层故障用例验证 Write 已启动但无 Applied Receipt 时以 unknown 进入 Manual Review、保留执行引用且不重试。Engine 的 test-only SIGKILL 子进程矩阵覆盖 Plan 发出未 ACK、ACK 后且临时文件创建前、临时文件 fsync 后且 rename 前、文件替换后目录 fsync 前、目录 fsync 后 Applied 前、Applied 响应写出前；目标内容均符合替换前/后的预期。fsync 后、rename 前的故障会留下临时文件；现由持久 executionId 派生每次执行独立命名空间；Supervisor 在 cgroup 为空后调用 Native openat/O_NOFOLLOW 清理精确临时路径，拒绝符号链接且不扫描其他执行文件。Gateway 导入已验证闭合证据的恢复交接后，也会按持久 Mutation Plan 和同一 executionId 派生命名空间清理孤儿临时文件；确认 Receipt 后正常采纳，无 Receipt 时仍进入 Manual Review 且不重试。Gateway startup 现新增 Mutation Receipt spool 发布后 SIGKILL 的恢复用例：真实 Gateway 启动时导入已签名 Receipt、校验持久 Mutation Plan、采纳执行结果并先于 Run recovery 完成，同时验证 Receipt spool 清理与 Store 完整性；真实 Native Write/Receipt 执行路径另有集成覆盖。宿主掉电持久性、生产主机 Mutation 状态对账与受控自动重试、容量耗尽端到端仍待验收。Gateway startup 现使用逐项校验的 `scanForRecovery()`：单个 JSON/结构损坏或文件名不匹配的最终 `.receipt` 会按 SHA-256 与字节数计入启动告警并保留，其他有效回执继续导入；符号链接、权限异常和超限文件仍 fail-closed。新增启动集成回归验证有效回执被采纳且损坏证据仍在。Admin Socket 已提供最终回执 SHA-256 清单、隔离库存查询、显式隔离与带理由的审计丢弃；新增真实进程级 Native E2E：Read 经 Gateway→Worker→Supervisor→Engine 完成并持久化签名 Receipt 后暂停 Worker，SIGKILL Gateway/Worker 并确认 systemd Supervisor Execution 关闭；重启导入并采纳 Receipt，Run 完成、该 Run 仍只有一次 Native Execution，后续 Provider 调用仅续跑助手回复。该测试验证进程崩溃，不代表宿主掉电持久性。 | GW-03 | 对文件替换前后、ACK、Applied、Receipt 写入/采用及重启边界执行进程崩溃矩阵；重启后结果只被确认、受控重试或转 Manual Review；Receipt 与数据库状态一致，容量硬门与审计均生效；单个损坏 Receipt 不得阻断其他有效回执恢复，损坏证据须保留并可审计处置 |
| GW-05 | P1 | 达成 S7 网关执行性能指标并验证模型流式延迟：优化 Read/Glob/Grep 全链路及写入排队；保留协议安全与执行治理语义 | 继续中；后台维护写入降为 streaming，并在空闲时让出一轮 Event Loop；Grep 对 workspace 根目录只打开一次并复用受限目录 FD，避免每个候选文件重复打开根目录，同时固定本次扫描的根身份。WSL2/ext4 4 并发、20 轮预热、每工具 1,000 样本正式复测 P95 Read/Glob/Grep 为 310.09/312.45/325.67 ms，三项均严格低于 350 ms；本次 Grep P95 比前一正式样本 364.49 ms 低 38.82 ms。另行开启事务诊断后，61,567 笔 Critical Writer Transaction body 的总体 P95 为 17.59 ms，低于 20 ms；单类 `model.invocation.prepare` 和 `execution.receipt.import_and_adopt` P95 分别为 25.42/21.05 ms，仍有操作类别长尾。Event Loop P95 1.87 ms。3,240/3,240 执行关闭，唯一资源组、Receipt 采用和清理均通过 | 继续压低高长尾事务类别并在参考主机、真实 Provider 流式场景验收；WSL 和 Mock Provider 测量不替代发布主机验收 | 参考环境下每工具至少 1,000 个测量样本；Warm Read/Glob/Grep Native Executor P95 均 <350ms，聚合 Critical Transaction P95 <20ms，Event Loop Delay P95 <20ms；执行、资源组、Receipt 清理不变量全部通过；模型首字和完整流按同模型/提示/协议报告并说明 Provider 波动 |
| GW-06 | P1 | 完成 Provider Adapter 协议与真实上游验收，包括错误/拒绝/截断/工具调用/多模态内容边界及供应商兼容性 | 协议夹具已覆盖 Chat/Responses/Anthropic/Google 的终态、usage、拒绝、不完整工具调用及非文本拒绝；2026-12-14 最新全量 Gateway 集成回归 53/53 个文件、633/633 项通过，SDK 9/9 项通过。默认 DeepSeek Flash / Responses 连续文本 smoke 5/5 成功，首字 P50/P95 288/622 ms、流结束 425/705 ms、Provider 首正文到 Gateway 增量 P50/P95 0/1 ms。Gateway Read smoke 1/1 成功且 `nativeReadVerified=true`，真实模型经工具执行后完成回复。其他远端 Adapter 和非文本上游路径仍未实测 | 按实际可用供应商逐项真实验收，不把 Fixture 结果当作远端兼容证据 | 所有已宣称支持的协议逐项通过完整帧、终态、usage、拒绝、不完整响应、工具调用及不支持内容拒绝测试；可用真实 Provider 成功完成 Gateway smoke，失败渠道明确记录，不宣称已验证 |
| GW-07 | P0 | 完成发布主机安全与长稳验收：启用 AppArmor 的环境、参考 4 核/8 GiB/本地 SSD 主机、72 小时 Soak、备份/恢复和关闭流程 | 未完成 | GW-01 至 GW-06 的可发布候选 | AppArmor 实际 enforced；参考主机安全、资源、性能与恢复门均通过；72 小时运行无资源泄漏、队列持续增长、状态不变量破坏或未处置错误；发布检查单与证据归档齐全 |

GW-03 本轮进度补充：Gateway 新增 root-owned quota manifest verifier，按 Bot ID 与 canonical workspace 路径摘要绑定配额，并校验 ext4/project ID/继承标记、字节及 inode 硬限额和临时增长余量。NativeMutationExecutor 在 usage 扫描和 Control Plane 检查前执行验证，缺失或不匹配时 fail closed；拒绝路径测试确认不会扫描容量、启动 Execution 或改写文件。Gateway package check 与 2 个聚焦测试文件（6 项）通过。随后在临时 ext4 project-quota 镜像上安装并实测 quota-tools：正式 provisioner 成功设置 16 MiB/64 inode，`repquota`、`lsattr` 与 `statfs` 均读回对应 project ID 和限额；Gateway TypeScript verifier 对 1 KiB 余量返回通过、对 32 MiB 需求返回拒绝。临时镜像已清理。真实 Bot workspace 仍在不支持 project quota 的 /dev/sdd，未作磁盘更改；Write/Edit 仍关闭。目标主机部署和生产恢复矩阵仍待完成。
GW-03 启动门控补充：Mutation 模式启动时，Gateway 现在一次读取可信 quota manifest，并以有界并发验证所有 enabled Bot 的工作区路径、project ID、继承标记和物理余量；任何 Bot 失败或没有 enabled Bot 均不发布 Write/Edit。每次 Mutation 执行仍会再次校验目标 Bot，覆盖启动后配置漂移。两份聚焦测试共 9/9 通过，`pnpm check` 通过。真实工作区配额部署和生产恢复矩阵仍未完成。
GW-03 按 Bot 发布补充：每次有权使用 Write/Edit 的模型调用前再次验证对应 Bot 仍启用且其工作区 quota manifest 有效；Bot 在网关启动后新增、启用或配额丢失时，该次模型请求不包含 Write/Edit。未获 mutation 权限的 Bot 不触发 quota 文件探测。真实 Mutation 执行前仍重复校验配额和用量。相关 Gateway 测试 53 项通过、6 项跳过，根目录 `pnpm check` 通过；真实工作区配额部署及生产恢复矩阵仍未完成。
GW-09 本轮进度补充：Bash builtin printf 新增 QorkBot 语义适配的 -v 赋值，支持 scalar 和数字索引数组目标；数组已有绑定时保留其他元素。GNU Bash 差分新增 4 个用例，Bash crate 61 项单测、5 项兼容测试、2 项文档测试通过；Native Rust workspace 100 项测试通过，Gateway→Worker→Supervisor→Native Engine Sandbox E2E 新增覆盖标量与数组目标（1 项通过）。其他 Shell 缺项及 <350 ms 性能目标仍需分别验收。
GW-09 后续增量：条件表达式新增 `[[ -v variable ]]`，区分空值已设置与未设置；索引数组支持算术下标（含变量下标）、稀疏槽检测及 `[@]`/`[*]` 非空检测，数组名本身按 GNU Bash 返回 false。新增 GNU Bash 差分用例及真实 Native Sandbox 路径覆盖；Bash crate 61/5/2 项和 Gateway E2E 1 项通过。完整参数展开、其他常见 Builtin 及 `<350 ms` Bash 延迟仍未验收。
GW-09 后续增量：默认 evaluator 新增 `[[ string =~ regex ]]` POSIX ERE 子集，按 Shell 源码引号处理 regex 字面量、允许变量提供 regex，并维护 `BASH_REMATCH` 捕获数组（未匹配时清空）。使用工作区现有通用 grep-regex 依赖，不调用 Native Grep Tool，也不引入 QorkBot Runtime；GNU Bash 差分和 Native Sandbox E2E 覆盖基本匹配、分组、UTF-8、引号及未匹配复位。非法 regex 明确返回不支持错误；Bash 全兼容和 <350 ms 延迟仍未达标/验收。
GW-09 后续增量：按 QorkBot Bash VM 的 `export` 与 simple-command 行为，加入 invocation-local 导出属性、`export NAME=VALUE` / `export -n NAME`，以及仅对外部命令生效的 `NAME=VALUE command` 临时环境赋值。Host 只提供明确的 Sandbox 环境；Native Engine 在清空宿主环境后叠加 Shell 子进程变量，并校验标识符、NUL 与 64 KiB 总量上限。Bash 与内置命令的前置赋值目前明确拒绝，未做完整环境作用域兼容。GNU Bash 语义测试、Native Sandbox E2E 和 `pnpm check` 通过；整体 Bash 兼容及 `<350 ms` 仍未验收。
GW-05 长会话跟进：修正 `context-history-phases.mts`，使合成历史查询与当前 `BotRuntime.claimNextInTransaction` 一致，并保存 `EXPLAIN QUERY PLAN`。WSL2 临时 SQLite、750 轮固定数据、每轮 2 条入选对话消息、80,000 字符预算下，50/250/512/750 深度 SQL 中位数为 0.49/2.30/2.56/2.59 ms，ContextBuilder 为 1.30/3.17/2.99/2.14 ms，最终快照约 214 KiB；Claim 总耗时 12.18 ms。查询计划显示 runs、messages 和 tool_calls 均通过对应索引查找，没有对这些表的全表扫描；仍使用临时 B-tree 做分组和排序。该固定合成夹具没有复现此前约 700 轮后的长尾变慢，不能替代长时间、高并发/多工具真实 Gateway Soak。结果见 `apps/gateway/native/spikes/s7-performance/results-context-history-phases-1797214766421.json`。
GW-09 性能复验：当前 Native Bash 候选在 WSL2 Ubuntu 26.04.1/ext4、单 Worker 下，经 20 次预热和 1,000 次完整 NativeReadExecutor→Worker→Supervisor→Bubblewrap→Engine→Receipt adoption 调用，Warm Bash P50/P95/P99 为 118.69/134.64/142.67 ms，最大值 152.72 ms；1,021 次执行全部关闭、回执采纳并清理，Engine 未跨 Execution Instance 复用。该代表性变量赋值/条件/正则/printf 命令通过 `<350 ms` warm P95 指标。冷 Worker 首次 Read 为 3,486 ms，未满足冷启动同等时延；本结果不证明并发负载、完整 Bash 语义、参考发布主机或 72 小时 Soak。原始数据见 `apps/gateway/native/spikes/s7-performance/results-wsl-bash-current-2026-12-14.json`。
GW-01 最新候选全量复验：WSL2 上执行 `QORKBOT_NATIVE_INTEGRATION=1 pnpm test`，Gateway 53 个测试文件、633 项全通过，SDK 9 项全通过，总运行时 405.65 秒。覆盖本轮 Native Bash 调用栈、真实进程取消和资源组关闭、AgentLoop→Worker→Supervisor→Engine→Receipt、API/Admin、Store 迁移崩溃点和恢复。该结果不覆盖启用 AppArmor 的发布主机、真实工作区 project quota、真实 Provider 组合或 72 小时 Soak；这些发布门仍未通过。
GW-09 Shell 选项增量：`set -o pipefail` / `set +o pipefail` 已按 QorkBot `OptId::Pipefail` 与 pipeline result 语义接入自研 evaluator。管道现在保留各 stage 退出码，并在开启时返回最右侧非零码，再按 Shell 规则应用 `!`；默认关闭。GNU Bash 差分通过，Bash crate 61 单测、6 兼容测试、2 文档测试通过，Native Sandbox E2E 通过，Native release 构建、artifact 校验和 `pnpm check` 通过。`errexit`、`nounset` 和其他 Shell options 仍未实现，Bash 完整兼容尚未验收。
GW-09 Shell 选项增量：`set -u` / `set +u`、`set -o nounset` / `set +o nounset` 已接入；未设置的标量、位置参数、索引数组元素、数组长度引用及算术变量会以 `bash_unbound_variable` 明确失败；`${var:-word}`、`${var:=word}` 和已设置为空的标量保留 GNU Bash 语义。Bash 差分、61 单测/7 兼容测试/2 文档测试通过；Native Sandbox E2E、release 构建和 Gateway 检查仍在本轮复验后记录。`errexit`、组合短选项和其他未实现 Shell options 仍缺失。
GW-09 Shell 选项增量：新增 `set -e` / `set +e`、`set -o errexit` / `set +o errexit`。非零命令按 GNU Bash 规则停止当前 Shell；`if`/循环条件、`&&`/`||` 链中受豁免的命令、`!` 和非末级管道段不会误触发退出，管道最终状态仍受 `pipefail` 控制。GNU Bash 差分及 `set -e` 与 `pipefail` 组合的 Native Sandbox E2E 通过；Bash crate 61 单测/7 兼容测试/2 文档测试、Native release 构建、artifact 校验和 `pnpm check` 通过。`set -e` 的全部 GNU Bash 边界语义以及组合短选项如 `set -euo pipefail` 尚未实现/验收。
GW-09 Shell 选项组合增量：`set` 现支持 `set -euo pipefail` 及分开的短选项/`-o` 选项，按 QorkBot 的选项扫描方式设置当前实现的 `errexit`、`nounset`、`pipefail`；`set -- ...` 与普通参数形式 `set value ...` 会替换位置参数。其他 Bash 选项仍明确不支持。GNU Bash 差分通过；Bash crate 61/7/2 测试、真实 Native Sandbox 组合选项 E2E、Native release artifact 验证及 `pnpm check` 通过。
GW-09 Shell 语义增量：命令替换现在按 Bash 默认行为清除继承的 `errexit`，但替换脚本内显式 `set -e` 仍生效并将失败状态传回外层。两条 GNU Bash 差分和一条 Gateway→Worker→Supervisor→Native Sandbox E2E 通过；Bash crate 61 单测/7 兼容测试/2 文档测试，Native release workspace 构建、artifact 校验和 Engine smoke 通过。仅验证该命令替换边界，不代表 `errexit` 全部边界已完整兼容；整体 Bash 兼容及 <350 ms 冷启动目标仍未验收。
GW-09 Shell builtin 增量：参考 QorkBot `crates/shell/src/bash/vm/builtins/dir.rs::pwd`，为自研 evaluator 增加 `pwd [-LP]`，在固定 Workspace Host 中输出 `/workspace/bot`；无 `cd` 时逻辑/物理路径相同，未知选项与参数明确拒绝。GNU Bash 的 5 种选项写法差分、真实 Sandbox E2E（Gateway→Worker→Supervisor→Native Engine→Receipt）通过；Bash crate 61 单测/8 兼容测试/2 文档测试、Native release 构建/产物校验/Engine smoke、根目录 `pnpm check` 通过。该命令只报告 Sandbox 内工作目录；GW-09 的完整 Shell 语义与发布目标仍在进行。
GW-09 Shell builtin 增量：按 QorkBot `builtins/vars.rs::unset` 适配 `unset -f`、`unset -v`、组合 `-fv` 的失败状态、`--` 和无选项时“先变量、再函数”的删除规则；函数与数组仍使用 QorkBot 自己的 invocation-local `State`。5 条 GNU Bash 差分与 Native Sandbox E2E 通过；Bash crate 61 单测/9 兼容测试/2 文档测试，Native release 构建/产物校验/Engine smoke 通过。其他 QorkBot nameref/readonly 行为未引入；整体 Shell 兼容和发布门仍未完成。
GW-09 本轮增量：参考 QorkBot 19.4.9 `builtins/names.rs::command_v`，实现自研 `command -v/-V/-p` 的 builtin/function/keyword/external 分类、标准 PATH 与当前 Shell PATH 查找；外部命令启动也改为由 Native Engine 按 Shell PATH 在 Sandbox workspace 中解析，并以解析后可执行文件调用进程，同时保留 argv[0]。QorkBot 查找依赖 `Ctx/type_/kinds`，因此仅适配语义，复用 QorkBot Native Host，不复制 QorkBot VM/命令缓存；另按 QorkBot `names.rs::type_` 增加 `type -t/-p/-P` 查询子集，完整格式与未支持选项 fail closed。Bash 兼容文件 11/11 测试函数通过，其中 command lookup 8 条、type lookup 6 条 GNU 差分；Bash 61 单测、Engine 26 项及 Sandbox 6 项通过；Native release 构建、产物校验和 Engine smoke 通过；真实 Gateway→Worker→Supervisor→Sandbox E2E 及根目录 pnpm check 通过。GNU Bash 兼容仍是受限子集，<350 ms 及发布主机验证仍未验收。
GW-03 路径身份增量：WorkspaceProjectQuotaVerifier 现拒绝工作区最终目录为符号链接，以及通过符号链接父目录访问已登记工作区的别名路径；配额清单路径摘要只能匹配规范绝对路径。新增两类回归用例，workspace-project-quota.test.ts 4/4 通过，根目录 pnpm check 通过。此项收紧执行前身份校验，不替代内核物理配额；目标工作区部署和生产主机验收仍未完成。
GW-03 能力接线增量：新增独立 `sandboxed_mutation` 配置档；启动时须取得签名隔离报告中的 `mutationWorkspaceWritable` 成功证据，并确认 Control Plane capacity 受保护，否则 Write/Edit 能力关闭。该档才会向 Agent Tool Registry 暴露 Write/Edit，普通 `sandboxed_read` 保持只读。新增真实授权模型写入路径 E2E，覆盖 AgentLoop → NativeMutationExecutor → Worker/Supervisor/Sandbox → 签名 Receipt adoption，并修正 Write/Edit Tool Call 的幂等分类为 `conditional_idempotent`。`NativeMutationExecutor` 每次执行仍必须通过现有 Bot/规范工作区路径 project-quota manifest 校验和用量余量检查；因此本轮接通的是受门控的开发/验收能力，并未替代真实 Bot workspace 的 project quota 部署、生产身份绑定及 GW-04 恢复矩阵。真实 Sandbox 可写探针、AgentLoop 写入 E2E、能力测试、根目录 `pnpm check` 和全量 `QORKBOT_NATIVE_INTEGRATION=1 pnpm test`（Gateway 53 文件/633 项，SDK 9 项）均已通过。
GW-09 本轮 Shell 工作目录增量：参考 QorkBot 19.4.9 dir.rs 的 cd/logical 语义，实现 cd [-L|-P] [--] [dir|-]、HOME/OLDPWD/PWD 更新和 cd - 输出。cwd 存在每次 Bash 调用的解释器状态中；子 Shell/管道阶段隔离其目录状态。相对文件、Glob、重定向、文件条件、PATH 查找与外部命令 cwd 统一解析在 Bot workspace 内；外部进程通过 openat2 打开的目录 FD 在 exec 前 fchdir，拒绝符号链接和逃出工作区。GNU Bash 差分、Bash 61 单测/12 兼容测试、Native Rust workspace 测试、release artifact/Engine smoke、Gateway Native Sandbox E2E、根目录 pnpm check 均通过。CDPATH、symlink-following 的物理/逻辑目录、完整 Bash 目录栈仍未支持；GW-09 与生产发布门继续进行。
GW-09 Shell builtin 初始增量：参考 QorkBot 19.4.9 `flow.rs::source/source_text/source_args` 实现 `source file [args]`、`. file [args]` 与 `--`。脚本由 Native Host 在现有 workspace Sandbox 边界内读取，在当前 evaluator State 执行；显式参数只在脚本期间替换位置参数，脚本内 `return [n]` 结束当前 sourced file。后续增量已实现 QorkBot `sourcepath` 与 `source -p path` 搜索，以及 `BASH_SOURCE`/`FUNCNAME` 动态数组；本轮再按 QorkBot `vm/callstack.rs::array` 增加 `BASH_LINENO`，通过 GNU Bash 差分和真实 Sandbox 调用栈 E2E。源码仍复用 QorkBot-derived Parser/AST 并接入 QorkBot evaluator/Native Host，不引入 QorkBot Runtime；脚本 64 KiB、递归 24 层上限和 QorkBot 详细 source 诊断差异保留。当前 Bash crate 68 单测、30 GNU Bash compatibility 测试、2 文档测试通过，Native release artifact 和真实 Gateway E2E 通过；完整 Bash 兼容仍未宣称。
GW-09 Shell builtin 增量：参考 QorkBot 19.4.9 `flow.rs::eval` 实现 `eval [--] arg…`，将已展开参数用单个空格拼接后在同一个 invocation-local Shell State 中重新解析执行；函数、变量、循环控制和 Sandbox Host 均沿现有 evaluator 路径处理。嵌套动态文本限制为 64 KiB 与 24 层；QorkBot frame 和 `$LINENO` 跟踪未引入。Bash 兼容用例与真实 Gateway→Worker→Supervisor→Native Engine Sandbox E2E 验证变量/函数可见及正常输出，Native release 和根目录 check 随后复验；GW-09 的更广 Bash 语义及发布验收继续进行。
GW-09 参数展开增量：按 QorkBot `expand.rs::indirect` 实现标量 `${!name}`：先取 reference 变量文本，校验目标标识符，再从 invocation-local Shell State 读取标量或数组首元素；空值与 `nounset` 遵循当前 unset 规则。GNU Bash 差分及 Native Sandbox E2E 覆盖；索引 indirection、special/positional indirection、`${!prefix*}` 名称枚举和 nameref 仍未实现，完整参数展开继续进行。
GW-09 参数展开增量：按 QorkBot `expand.rs::OpIr::Error` 实现 `${name?word}` 与 `${name:?word}`。前者仅对 unset 报错，后者对 unset 或空值报错；消息扩展沿用当前 evaluator，诊断走 Host，错误以稳定 `bash_parameter_error` 返回。聚焦用例、GNU Bash 有效值差分及真实 Gateway Native Sandbox E2E 通过；其余 Bash 参数展开和诊断格式边界仍待补齐。
GW-09 参数转换增量：参考 QorkBot 参数转换与 `bash/vm/quote.rs`，加入 `${name@Q}`、`@U`、`@L`、`@u`。`@Q` 复用项目已有的 QorkBot-derived shell quoting helper 并使用 Bash 单引号表示法，控制字符仍采用 ANSI-C quoting；大小写转换由 Unicode 字符映射执行。GNU Bash 差分及真实 Native Sandbox E2E 覆盖安全引号和大小写用法；数组转换、区域设置精确兼容和其他转换仍未支持。
GW-09 参数大小写增量：按 QorkBot `ParamOp::Case` 增加 `${name^}`、`${name^^}`、`${name,}`、`${name,,}`、`${name~}`、`${name~~}`，支持标量首字符或整串 Unicode 大小写转换/切换。GNU Bash 差分和真实 Native Sandbox E2E 通过；模式选择、数组目标和 locale 精确行为仍未支持。
GW-09 参数大小写增量：扩展上述大小写运算符以接受逐字符 glob pattern，并复用既有 QorkBot-derived matcher、引号语义及 matcher 预算；支持的 extglob 状态沿用 `shopt`。GNU Bash 差分覆盖字符类、首字符和整串选择；Native Sandbox E2E 随后验证，数组目标及 locale 精确行为仍未支持。
GW-09 参数大小写增量：`${array[index]^^pattern}` 等转换现复用当前已展开的索引元素值；whole-array `[@]`/`[*]` 仍明确拒绝。GNU Bash 差分覆盖模式匹配的 indexed-array 元素，Gateway→Native Sandbox E2E 也已加入相同路径验证。

GW-09 Shell builtin 增量：参考 QorkBot 19.4.9 `builtins/vars.rs::let_`，接入 invocation-local 算术 evaluator，实现 `let [--] expression...`、逐表达式变量写回和“最后表达式为零则状态为 1”的 Bash 状态规则。GNU Bash 差分、Gateway→Worker→Supervisor→Native Sandbox E2E、Native release 构建/Engine smoke 与 `pnpm check` 均通过；复杂算术语法仍受自研 evaluator 子集约束，GW-09 与发布验收继续进行。

GW-09 条件测试增量：按 QorkBot 19.4.9 `builtins/test.rs` 将 `test -v name` / `[ -v name ]` 接入自研 Shell State，检查已设置标量、数组索引元素和位置参数；索引表达式使用现有有界算术 evaluator。GNU Bash 差分、真实 Native Sandbox E2E、Native release/Engine smoke 与 `pnpm check` 均通过；整体 Shell 兼容与发布验收继续进行。

GW-09 参数语义增量：$0 与 ${#0} 现映射到固定调用名 bash，与 bash -c SCRIPT bash 的命令名行为一致，避免 Gateway 的内联 Bash 请求表现为未支持参数。GNU Bash 差分、真实 Native Sandbox E2E、Native release/Engine smoke 与 `pnpm check` 均通过；完整 Bash 参数语义仍在推进。

GW-09 参数语义增量：特殊参数 $- 现按 invocation-local 状态返回已启用的 e/u 标志，对应 QorkBot ParamRef::Flags；未实现的启动器、交互和作业控制标志不伪报。GNU Bash 选项开关差分、Native Sandbox E2E、Native release/Engine smoke 与 pnpm check 均通过；Shell 其他选项与发布门仍未完成。

GW-09 参数展开增量：按 QorkBot OpIr::PrefixNames 实现 ${!prefix*} / ${!prefix@}，从 invocation-local 标量与索引数组表筛选变量名；star 形式使用当前 IFS 首字符连接，双引号 at 形式保留多字段展开。名称按字典序输出以保持可复现。GNU Bash 差分、Native Sandbox E2E、Native release/Engine smoke 与 pnpm check 均通过；关联数组与完整 Bash 变量属性模型仍未支持。

GW-09 Shell word-splitting 增量：按 QorkBot 19.4.9 bash/vm/expand.rs::Fields::split_with 实现未引用参数/命令替换的 IFS 拆分；空白 IFS 字符合并并吸收非空白分隔符两侧空白，非空白分隔符保留中间空字段，空 IFS 禁止拆分。GNU Bash 差分覆盖连续/前后分隔符、混合空白分隔符和空 IFS，Gateway→Native Sandbox E2E 覆盖逗号分隔及空字段。Native release 构建、Engine smoke 与 pnpm check 均通过；GW-09 仍在进行。

GW-09 Shell 词法展开增量：直接复用 QorkBot 的 crates/shell/src/bash/ir/brace.rs 花括号展开实现（参考提交 67e3ac158b31c811b126d7e0e201ce62c60001b7），保留上游许可文本并限定单词展开上限为 1,024。接入自研 invocation-local evaluator，默认启用 braceexpand，支持 set -B/+B，在参数/命令替换、字段拆分与 glob 之前展开列表、嵌套及数值/字符序列；不引入 QorkBot VM/执行运行时。GNU Bash 差分、Native Sandbox E2E、Rust 全量 Native workspace 测试/release artifact/Engine smoke 与 pnpm check 均通过。此为 Bash 子集增量，整体兼容及 Gateway 生产发布验收仍未完成。

GW-09 Bash 通配符增量：参考 QorkBot 19.4.9 bash/vm/glob.rs 与 OptId::Nullglob/Failglob，接入 shopt -s/-u/-q nullglob/failglob。未匹配路径在默认模式保留字面量，nullglob 删除该参数，failglob 输出匹配失败诊断并中止触发该展开的 Shell 执行（两选项并开时 failglob 优先）；匹配仍走 QorkBot Native Host 与现有 Sandbox。Bash crate 19 个兼容测试（包括 GNU Bash 差分）、Native Sandbox nullglob and failglob E2E、全量 Native 构建/Engine smoke 与 pnpm check 通过。此为 Shell 兼容增量，GW-09 和 Gateway 发布门继续进行。

GW-09 pathname expansion 控制增量：参考 QorkBot OptId::Noglob 与 expand.rs，接入 set -f/+f、set -o/+o noglob 和 $- 的 f 标志。关闭时保留未引用通配符文本、不调用 Native glob Host；花括号展开保持独立并继续工作。GNU Bash 差分、Bash crate 测试、真实 Native Sandbox E2E、Native workspace 测试/release artifact/Engine smoke 与 pnpm check 均通过。Shell 兼容与 Gateway 发布验收继续进行。
GW-09 pathname expansion 增量：参考 QorkBot OptId::Dotglob，接入 `shopt -s/-u/-q dotglob`。开启后通配符匹配包含工作区隐藏项；关闭时隐藏项仍遵循 Bash 规则，仅显式以点号开头的路径段可匹配。扫描继续经过现有有界 Native Engine glob Host 与 Sandbox。GNU Bash 差分、Gateway→Native Sandbox E2E、Native workspace 测试/release artifact/Engine smoke 与 `pnpm check` 均通过。GW-09 兼容性与 Gateway 发布验收继续进行。
GW-09 pathname expansion 增量：参考 QorkBot `OptId::Globstar` 与 `GlobOpts`，接入 `shopt -s/-u/-q globstar`。仅当启用时，作为独立路径段的 `**` 才跨任意目录层级匹配；关闭时按 Bash 规则作为单层 `*` 处理。递归扫描继续由现有有界 Native Engine workspace glob 在 Sandbox 内执行。GNU Bash 差分覆盖默认、递归、选项查询和关闭复位；Gateway→Native Sandbox E2E、Native release 构建/产物校验/Engine smoke 与 `pnpm check` 通过后记录。GW-09 兼容性与 Gateway 发布验收继续进行。
GW-09 pathname expansion 增量：参考 QorkBot `OptId::Nocaseglob`/`GlobOpts::nocase` 和 `PatOpts::shell`，接入 `shopt -s/-u/-q nocaseglob`。通过共享 `GlobOptions` 把 extglob/dotglob/nocase 一并交给 Native glob Host；常规模式使用 globset 的大小写不敏感匹配，extglob 复用 QorkBot-derived matcher 的 `CASEFOLD` 并保持 dotfile 规则。GNU Bash 差分、Native matcher 选项用例、真实 Sandbox 大小写与组合选项 E2E、Native release/Engine smoke 与 `pnpm check` 均通过后记录；其他 Bash glob 选项和整体 Gateway 发布验收仍进行中。
GW-09 glob 回归修复：全量 Native Read/Tool 执行回归发现 `@(.hidden|alpha).txt` 的显式隐藏匹配被通用过滤器误删；过滤仅应用于 globset 普通模式，extglob 改由 QorkBot-derived matcher 的 PERIOD/DOTGLOB 规则裁决。失败的真实 Gateway→Native Sandbox 用例修复后通过；Native Read/Tool 执行文件 37/37 全通过，Native 全 workspace 测试、release artifact/Engine smoke 与 `pnpm check` 通过。
GW-09 Shell expansion 增量：按 QorkBot `bash/vm/expand.rs::lit_tilde` 为未引用的首部 `~` 和 `~/path` 使用调用环境的 `HOME` 展开；展开路径先经 Native Engine workspace boundary 校验，之后再作为参数传递，不能通过 `~` 访问 Bot 工作区以外路径。带用户名的 `~user`、赋值语境和跨引号/参数片段的 tilde-prefix 不支持。GNU Bash 差分、真实 Native Sandbox 中 `cat ~/hello.txt` E2E、Native workspace 测试/release artifact/Engine smoke 与 `pnpm check` 均通过；GW-09 和 Gateway 发布验收继续进行。
GW-09 Shell option 增量：参考 QorkBot `OptId::Nocasematch`，接入 `shopt -s/-u/-q nocasematch`。已启用时 `[[ ==/!= ]]`、`[[ =~ ]]`、`case` 和参数模式替换均执行大小写折叠匹配，关闭后恢复区分大小写；文件 pathname expansion 仍由独立的 `nocaseglob` 控制。GNU Bash 差分、QorkBot matcher 用例、真实 Native Sandbox E2E（模式比较、ERE、case 和参数替换）、Native workspace 测试/release artifact/Engine smoke 与 `pnpm check` 均通过；GW-09 和 Gateway 发布验收继续进行。
GW-09 Shell expansion 增量：扩展 QorkBot `bash/vm/expand.rs::lit_tilde` 语义，在普通命令参数及简单标量变量赋值中，支持未引用首部 `~`、`~/path`、`~+/path`、`~-/path` 和赋值文本的 `:~` 目录前缀；目录分别来自显式 `HOME`、当前 `PWD`、旧 `OLDPWD`，所有路径经 Native workspace boundary 校验。GNU Bash 差分覆盖 `FILE=~/file`、`PATH=~/bin:~/sbin`、`~+`/`~-` 与跨引用片段的字面量行为；真实 Native Sandbox E2E 通过 `cd` 验证当前/旧目录展开并读取工作区文件。Native workspace 测试/release artifact/Engine smoke 与 `pnpm check` 均通过。命名用户、目录栈和更复杂的 assignment-like builtin 参数仍未支持；GW-09 和 Gateway 发布验收继续进行。
GW-02 Native Read/Tool 完整回归：在 dotglob/globstar/nocaseglob/nocasematch 与 HOME/assignment-tilde 增量后，运行 `QORKBOT_NATIVE_INTEGRATION=1 pnpm exec vitest run tests/native-read-executor.test.ts`，40/40 通过，耗时 171.44 s。覆盖完整文件中的 Native Bash、Sandbox overlay、权限撤销、取消/cgroup 回收、Write receipt、Read/Stat/List/Glob/Grep 和 Worker 启动路径；该结果不替代 Gateway 全集、发布主机 AppArmor/quota 或长时间 Soak 验收。
GW-09 read 内置命令增量：参考 QorkBot 19.4.9 `bash/vm/builtins/io.rs::read`，为 QorkBot 有界非 TTY Bash 输入接入终端选项 `-s/-e/-E/-i`。这些选项按 GNU Bash 语义消费；`-i` 会消费初始文本参数，而静默/Readline 效果在 Native Bash Tool 没有 TTY 时不生效。GNU Bash 差分通过；重建并验证 Native 发布产物后，真实 Gateway→Worker→Supervisor→Native Engine Sandbox 集成通过。本次未引入终端、Readline、文件描述符或超时子系统；GW-09 仍在进行。
GW-09 read 选项解析增量：参照 QorkBot `builtins/mod.rs::opts`，支持 Bash `read` 的组合短选项和参数附着写法，并适配 `-i/-p/-a/-d/-n/-N` 参数消费及 `-r/-s/-e/-E` 标志。GNU Bash 差分覆盖组合与附着参数；Native Sandbox E2E 验证 `-rse`、`-Ei`、`-iattached` 及 stdin/输出行为。Bash crate 全量 68 单测、26 兼容测试、2 文档测试，Native release 产物验证和根目录 `pnpm check` 通过；GW-09 仍在进行。
GW-09 read 输入控制增量：参考 QorkBot `io.rs::read` 的 readiness 与 FD 语义，支持 `read -t0` 在不消费输入、不赋值时返回成功；正数 timeout 在本项目的完整有界 stdin 上立即读取，不等待后续输入；`-u0` 复用 stdin，其他 FD 明确拒绝。GNU Bash 差分、真实 Native Sandbox E2E、Native release artifact 校验通过；Bash crate 全量测试与根目录 `pnpm check` 随后复验。非零 FD、TTY 与等待异步输入仍不支持。
GW-09 source PATH 搜索增量：适配 QorkBot `flow.rs::source` 的 `sourcepath` 默认选项，`source`/`.` 对无斜杠脚本名先按 `$PATH` 查找，再查当前工作目录；`shopt -s/-u/-q sourcepath` 控制搜索。每个候选路径先经 Native workspace boundary 验证，工作区外 PATH 项不会触发 Host 读取；不引入 QorkBot Probe/VM。GNU Bash 行为差分、Native Sandbox E2E、Bash source 聚焦测试通过；后续已完成 `source -p` 搜索。
GW-09 source `-p` 搜索增量：适配 QorkBot `flow.rs::source` 的 `source -p path file`，在显式冒号分隔路径中查找且不回退到 `$PATH` 或当前目录；文件名包含 `/` 时仍按显式文件路径解析。每个候选路径先经 Native workspace boundary 校验，工作区外路径不会触发 Host 读取。GNU Bash 差分覆盖 PATH、`-p`、sourcepath 开关和找不到文件；真实 Native Sandbox E2E 覆盖工作区内成功路径及工作区外路径拒绝。后续已实现 `BASH_SOURCE`、`FUNCNAME` 和 `BASH_LINENO` 的动态调用栈数组；QorkBot 详细诊断格式仍未实现。
GW-09 Bash 调用行号增量：参考 QorkBot `vm/callstack.rs::CallKind::{Function,Source}` 与 `array(BASH_LINENO)`，在 QorkBot State 中跟踪调用行和函数体源码偏移，展开时以最近调用优先生成动态索引数组；函数/source/eval 退出后恢复调用方源码行上下文。GNU Bash 差分验证嵌套函数与 source 混合栈 `2 7 2 4`，真实 Gateway→Worker→Supervisor→Native Engine Sandbox E2E 验证同一调用链；Bash crate 全量 68/68 单测、30/30 compatibility、2/2 doctest 和 Native release artifact 通过。完整行号诊断、BASH_ARGC/ARGV 及其他 Bash 语义仍待补齐。
GW-09 Shell 选项增量：参考 QorkBot 19.4.9 `OptId::InheritErrexit` 与命令替换执行规则，加入 `shopt -s/-u/-q inherit_errexit`；默认关闭，开启后仅在 `errexit` 也开启时让命令替换继承 `-e`。GNU Bash 差分覆盖默认状态、查询、复位和失败退出；Bash crate 68/68 单测、30/30 compatibility、2/2 doctest、Native release 构建/产物校验/Engine smoke、真实 Gateway→Worker→Supervisor→Native Engine Sandbox E2E 与根目录 `pnpm check` 通过。其他 POSIX 模式及完整 errexit 边界仍待实现/验收。
GW-09 Shell 选项查询增量：按 QorkBot `vars.rs::shopt` 输出语义新增 `shopt -p name...`，输出可重放的 `shopt -s/-u name` 命令；无参数形式仅列出自研引擎明确支持的选项子集。GNU Bash 差分、Bash crate 68/68 单测、30/30 compatibility、2/2 doctest、Native release/Engine smoke、真实 Sandbox E2E 与 `pnpm check` 通过；完整 Bash `shopt` 选项表仍未实现。
GW-09 Shell 选项查询增量：按 QorkBot `vars.rs::set` 输出语义新增 `set -o` 和 `set +o`，列出自研引擎支持的 `braceexpand/errexit/noglob/noclobber/nounset/pipefail` 状态及可重放命令。Bash crate 68/68 单测、31/31 compatibility、2/2 doctest通过；Gateway E2E 与根目录检查将在本轮完成后复验。GNU Bash 的其余 Shell 选项仍未实现。
GW-09 here-document 增量：复用 QorkBot 派生 Parser/AST 的 `<<`、`<<-`、quoted delimiter、queued body 和制表符裁剪；未引用 delimiter 正文按 QorkBot TextMode::HereDoc 解析，再由 QorkBot 当前 Shell State/Host 展开变量、算术和命令替换并作为 stdin。多个 heredoc 按源码顺序展开，最终 stdin 重定向生效。Bash crate 68 单测、33 compatibility（含 GNU Bash 差分）、2 doctest；Native workspace 测试/release 构建/artifact 校验/Engine smoke、真实 Gateway→Worker→Supervisor→Native Engine Sandbox E2E（1 通过，49 按过滤跳过）及 pnpm check 均通过。混合多重重定向和显式 FD 仍未支持。
GW-09 mapfile callback 增量：参考 QorkBot 19.4.9 mapfile.rs，接入 mapfile/readarray 的 -C callback 与 -c quantum，默认 quantum 为 5000；到达 quantum 时先在当前 Shell State 执行回调，再存放该行。回调按有界输入批次推进，回调内 read 消费 stdin 后，后续 mapfile 从新游标续读，符合 QorkBot 的 run/resume 语义。支持带空格及单引号内容的行参数引用，沿用 1024 项、64 KiB 动态源码和 24 层 eval 上限；mapfile -u0 映射已有 stdin；非零 FD 仍拒绝。Bash crate 68 单测、33 compatibility（含 GNU Bash 差分）、2 doctest；Native workspace 测试、release 构建、artifact 校验、Engine smoke、真实 Gateway→Worker→Supervisor→Native Engine Sandbox E2E（1 通过，50 按过滤跳过）和根目录 pnpm check 均通过。
GW-09 redirection 增量：参考 QorkBot 19.4.9 `OptId::Noclobber` 与 `bash/vm/redir.rs::open_flags`，接入 `set -C/+C`、`set -o/+o noclobber`、`$-` 的 C 标志及 `>|` 强制覆盖。策略只由现有 Native Host 执行：工作区内 `>` 在 noclobber 开启时用 `O_CREAT|O_EXCL` 原子拒绝已存在路径并返回 Shell 状态 1 与诊断，普通命令链及 `errexit` 规则继续生效；`>|` 用原有截断模式覆盖；append 不受影响，写入仍处于现有 Sandbox overlay。Bash crate 68 单测、34 compatibility、2 doctest，Native release 构建/产物校验/Engine smoke、两个真实 Gateway→Worker→Supervisor→Native Sandbox E2E 与 WSL `pnpm check` 通过。其余 Bash 重定向语义和 GW-09 发布验收仍在进行。

GW-09 pipeline 状态增量：参考 QorkBot bash/vm/exec.rs 的 stage status 发布与 bash/vm/expand.rs 的动态数组读取，利用 evaluator 已保存的阶段退出码暴露 PIPESTATUS 标量、索引、长度及 [@]/[*] 展开；pipefail 继续独立决定 $?。GNU Bash 差分覆盖两段管道、pipefail 与单命令状态；真实 Gateway→Worker→Supervisor→Native Sandbox E2E 覆盖数组展开；Bash crate 68 单测、35 compatibility、2 doctest，Native release/Engine smoke 与 WSL pnpm check 通过。可写入特殊变量的完整约束及异步/作业管道仍未实现，GW-09 继续进行。

GW-09 LINENO 增量：参考 QorkBot 的动态参数展开做法，使用当前解析命令 AST span 和 source line base 计算 LINENO；函数体重新解析时保留首条命令的原始行偏移，修正内联函数中 LINENO 与 BASH_LINENO 的行号偏差。标量长度及默认值运算符按动态标量工作，索引/数组形式明确拒绝。GNU Bash 差分覆盖顶层、内联函数和子 Shell；真实 Gateway→Worker→Supervisor→Native Sandbox E2E 的两个 LINENO/callstack 用例通过。Bash crate 68 单测、36 compatibility、2 doctest，Native 全 workspace 测试/release/artifact/Engine smoke 与 WSL pnpm check 通过。GW-09 Bash 兼容范围、性能门槛及 Gateway 发布验收仍需继续完成。

GW-09 算术核心增量：将固定 QorkBot 19.4.9 的 Bash arithmetic 编译器/求值器从 vm/arith.rs 直接提取至自研 Bash crate，使用 std HashMap/Mutex 替代 QorkBot hashbrown/parking_lot，并以窄 Env adapter 读写 QorkBot 调用级标量与索引数组；算术展开、(( ))、for (( ))、let 和数组下标共用该核心，缓存、递归与数组元素数保持有界。新增 GNU Bash 差分覆盖复合赋值、指数、位运算、逻辑短路、三元/逗号表达式和数组更新；真实 Gateway→Worker→Supervisor→Native Sandbox E2E 覆盖相同算术路径。Bash crate 68 单测、37 compatibility、2 doctest，Native workspace 测试/release/artifact/Engine smoke、定向 Sandbox E2E 与根目录 pnpm check 通过；完整 Bash 算术诊断、关联数组和完整 Bash 兼容仍未实现。

GW-05/GW-09 性能复验：算术核心替换后在 WSL ext4 上通过单 Worker、20 次预热、每项 1,000 样本的完整 NativeReadExecutor→Worker/Supervisor/Bubblewrap/Engine/Receipt 链路；Read/Glob/Grep/Bash P95 分别为 126.66/120.57/130.39/120.55 ms，均低于 350 ms，4,081/4,081 执行成功关闭、Receipt adopt/spool 清理完成，未复用跨执行 Engine。结果保存在 `apps/gateway/native/spikes/s7-performance/results-wsl-bash-current-1000-2026-12-15.json`。冷 Worker 首次执行 2,782 ms，故该数据仅验证 warm latency；本轮 4 并发复验在 Receipt spool 报 `io_failure` 后中止，未通过/未取得有效样本，需单独定位后重跑。参考主机和 72 小时 Soak 验收仍未完成。

GW-05 并发回执竞态修复：容量盘点会遇到 Worker 在共享 Receipt Spool 中原子替换 reservation/temp 文件名，旧目录快照里的文件随即消失；原实现将这类 `lstat ENOENT` 误报为 I/O 故障。盘点现有限次重读快照，非瞬时文件系统错误仍 fail closed。修复后 WSL2 ext4、4 并发、20 波预热、每工具 1,000 个样本：Read/Glob/Grep P95 为 266.55/251.24/252.83 ms，均低于 `<350 ms`；3,240/3,240 Execution 关闭、资源组唯一、Receipt 采纳并清理全部通过，Harness Event Loop P95 为 10.01 ms。基准脚本门槛同步为 `<350 ms`。Receipt Spool/启动恢复 21/21、根目录 `pnpm check` 与完整 Gateway/SDK 回归（53 文件 647 项 + 9 项）通过。该为直接 NativeReadExecutor WSL 基准，不包含 HTTP/Agent/Provider，不替代参考主机和 72 小时 Soak 验收；详情见 [WSL 验证记录](validation-wsl-2026-12-12.md)。

GW-09 QorkBot `umask` 增量：直接复用固定 QorkBot 19.4.9 `builtins/dir.rs::symbolic_mode` 权限解析器及其 Bash goldens，适配 `umask [-p] [-S] [mode]` 到 invocation-local Shell State。State 的 mask 传入 Native Engine 的工作区重定向创建 mode 和外部命令 pre-exec；没有修改 Engine 进程全局 umask，subshell 使用克隆 State 后独立改变 mask。GNU Bash 差分覆盖八进制/符号模式、可重放输出与 subshell 恢复；真实 Gateway→Worker→Supervisor→Native Engine Sandbox E2E 验证 `umask 027` 下重定向文件为 0640、子进程继承 0027、subshell 0077 不泄漏到父 Shell。Bash crate 69 单测、38 compatibility、2 doctest；Engine 26 测试、Native release artifact 验证与 Sandbox E2E 通过，根目录 `pnpm check` 和完整 Gateway/SDK 回归（53 文件 648 项 + 9 项）通过。

GW-09 QorkBot 调用栈增量：按固定 QorkBot 19.4.9 `callstack.rs::{array,argcv}` 适配 `shopt -s/-u/-q/-p extdebug` 与动态数组 `BASH_ARGC`、`BASH_ARGV`。仅在调用时启用 `extdebug` 的函数/source frame 记录参数；首次调用保存调用方位置参数作为基帧，展示顺序遵循 GNU Bash 的内层优先与 `BASH_ARGV` 参数逆序。GNU Bash 差分覆盖嵌套函数、关闭 extdebug 与基帧参数；真实 Gateway→Worker→Supervisor→Native Engine Sandbox E2E 验证完整参数栈。Bash crate 测试、Native release 构建/产物校验、定向 Sandbox E2E 与 `pnpm check` 通过；其他 Bash 兼容和 Gateway 发布门仍未完成。

GW-07 Soak Harness 修正：上下文轮换改为经 Gateway Admin Socket 的 `runtime.bot.context.reset` 写入队列，避免直接写只读 Gateway Store；每个 Bot 每 3 波重置模型上下文，限制每次请求携带的历史。该操作不删除运行记录、Execution 或 Receipt，数据库仍随执行数增长。35 秒 smoke 完成 192/192 次工具调用、64 次上下文重置；Read/Glob/Grep Native Executor P95 为 284.14/256.52/269.65 ms，均低于 `<350 ms`，Event Loop P95 1.43 ms，数据库约 30.8 MiB。该 smoke 只验证 Harness 与短时路径，不计入 72 小时目标。

GW-07 soak 试跑未通过：WSL2 ext4、4 并发、Native Read/Glob/Grep、Mock Provider、每 Bot 每 3 波经 Admin Socket 重置上下文。运行约 12.2 分钟时，Grep 窗口 P95 达 397.66 ms，超过 `<350 ms`；随后窗口回落到 308.29 ms，但历史超限仍保留，因此中止该运行且不计入 Soak。累计 4,920 次执行、1,640 次上下文重置，数据库约 775 MiB；上下文重置只限制模型可见历史，不会删除持久记录或降低数据库增长。独立分阶段诊断的 Read/Glob/Grep Native Executor P95 为 278.79/259.65/274.36 ms，Worker acquire P95 低于 0.11 ms，未复现超限。后续三分钟诊断窗口 P95 均低于 350 ms，同时发现旧 Harness 在采样波次内并发执行的 `runtime.bot.context.reset` 写入 P95 约 121 ms，可能干扰其他 Bot 的并行样本。

GW-07 Soak Harness v2：上下文重置移至整波工具请求完成之后；Gateway→Worker→Supervisor→Native Engine 短时 smoke 完成 120/120 执行、40 次重置，证明每三波四个 Bot 均被轮换，且重置不与该波计时样本重叠。短测 Read P95 3,737 ms 来自首轮冷启动，不作为 warm P95 证据。直接 Node 进程 SIGINT 测试写入 `failed/AbortError` 终态（12 波、48 次执行），随后确认临时数据库目录已清理；通过 `tsx` CLI 父子进程组中断仍可能无法写终态，长测改用直接 Node + TSX loader 启动。增加整波重置顺序测试后，Soak Harness 定向测试 7/7 通过。阶段诊断旧运行已停止；新版本正式 72 小时 Soak 尚未重启，参考主机和 AppArmor enforced 验收仍未完成。

GW-07 Soak 诊断复跑未通过：WSL2 ext4、4 并发、Mock Provider、每 Bot 每 3 波经 Admin Socket 重置上下文，直接 Node + TSX loader 运行 10.6 分钟后中止；前 10 个完整窗口中 Read P95 在最后一窗升至 467.03 ms，超过 `<350 ms`，Glob/Grep 为 270.90/272.04 ms。累计 4,316 次执行、1,436 次上下文重置；SQLite 主文件从约 63 MiB 增长到 656 MiB，约 60–70 MiB/分钟。分阶段诊断里 `runtime.bot.context.reset` 单次窗口 P95 从 50 ms 上升至最高 402 ms，`ops.event_retention.reconcile` 从 231 ms 上升至最高 513 ms。进程收到 SIGINT 后以 `AbortError` 写入 `failed` 记录，临时目录由 finally 清理。此次不是 72 小时验收，也不计作通过；结果原始 JSONL 为 `apps/gateway/native/spikes/s7-performance/soak-wsl2-postreset-diagnostic-2026-12-15.jsonl`。下一步为 Harness 加入按表记录行数/载荷字节的只读增长诊断，找出数据库增长来源，再分别验证生产记录保留策略、稳定态工具延迟和 72 小时磁盘容量；不得通过缩短保留期或删除审计数据掩盖增长问题。

GW-07 Soak 按 SQLite 对象增长诊断：Harness 每个窗口使用 SQLite `dbstat` 记录表/索引分配页、payload 字节、页数及总量前 32 项，不逐表 `COUNT(*)` 扫描，避免诊断额外读完整大表；缺少 dbstat 时保留明确的不可用原因。35.8 秒 Gateway→Worker→Supervisor→Native Engine smoke 完成 192/192 次执行与 64 次上下文重置，数据库约 30.9 MiB；dbstat 成功核算 32.3 MB。最大对象为 `model_invocations`（6.16 MB 分配/5.66 MB payload）、`model_attempts`（5.64/5.38 MB）、`execution_instances`（5.42/5.07 MB）、`execution_receipts`（4.85/4.75 MB）、`tool_calls`（4.79/4.65 MB）。这一结果将增长范围收敛到每次 Agent/Native 执行的持久快照、尝试、执行与回执记录，尚未区分各列载荷和记录数，也不是稳定态/72 小时性能验收。后续需进一步追踪这些记录的字段来源、保留与清理条件，确认容量消耗是否符合审计/恢复语义，再复验窗口延迟。

GW-07 数据保留源码审查：`model_invocations` 持久保存 `request_snapshot` 和 provider `response`，`model_attempts` 持久保存每次 attempt 的 `request_snapshot` / `response_snapshot`；执行记录含不可变回执 payload，`storage_commit_ledger.result_json` 虽有单行 64 KiB 上限但逐命令增长。当前 `EventRetentionService` 只裁剪事件、部分已结算 JobRun 和无引用 Tool 输出，并不裁剪上述模型请求/响应快照、attempt、Execution、Receipt 或 commit ledger。Receipt migration 明确有 immutable/no-delete trigger，因此不能用通用删除代替专门的审计与恢复保留设计。容量策略需逐类证明幂等重放期限、未决恢复引用和审计要求后再做可验证的归档/裁剪；在此之前长稳 soak 的数据库增速属于未解决发布门。

GW-09 Bash builtin 增量：补齐普通 `type name` / `type -- name` 查询，不再仅接受 `-t`、`-p`、`-P`；按 Shell 内建、关键字、函数及外部文件分别给出默认描述，未知名称返回失败状态，保留既有路径查询和 terse 模式。GNU Bash 差分覆盖内建、关键字、`--` 和无参数调用；Bash crate 69/69 单测、40/40 compatibility、2/2 doctest 通过。新增真实 Gateway→Worker→Supervisor→Native Engine→Receipt adoption Sandbox 集成用例通过，Native release artifact 构建与校验通过，根目录 `pnpm check` 通过。完整 GNU Bash 兼容、Gateway 发布主机与 72 小时 Soak 仍未验收。

GW-07 存储增长优化：首次 Model Attempt 与父 Model Invocation 使用同一个 canonical request，因此 `model_attempts.request_snapshot` 改存 `{kind:"invocation_request_ref",invocationId}`，同时保留 Attempt 的 `request_digest` 并令其与父 Invocation digest 一致；查询时可沿稳定 Invocation ID 取回完整请求。后续 failover Attempt 仍持久化各自真实请求快照。应用源码无读取该 Attempt 列的恢复/API 路径；测试验证引用/digest 关联、初始快照体积超过引用 5 倍，且 failover 实际请求仍完整。Gateway 模型测试 16/16、根目录 `pnpm check` 通过。此优化只降低新写入的首次 Attempt 重复载荷；既有行不迁移或删除，Receipt、幂等、恢复和历史保留策略未改变；仍需通过长时容量复测确认实际数据库增长率。

GW-07 成功响应去重：成功 Attempt 的 `response_snapshot` 过去复制父 Invocation `response` 中的生成文本与 Tool Calls；当前保存 `{kind:"invocation_response_ref",invocationId,attemptNumber}`，父 Invocation 响应仍保留完整文本、Tool Calls、usage 和 Provider State 引用。失败 Attempt 的 provider failure 快照保持原样；应用中无 `response_snapshot` 读取或恢复路径。模型持久化/响应分帧/Provider State 全部 16 项测试及根目录 `pnpm check` 通过。此优化适用于新成功 Attempt，未改写历史行；长时数据库与真实回放/运维审计使用仍待容量 soak 验收。

GW-07 soak 列级复核：新增 `QORKBOT_S7_STORAGE_DETAIL=1` 后，仅在 Soak 完成或失败后对最大 12 个表一次性扫描精确行数和 TEXT/BLOB 列字节，不计入工具窗口。25.5 秒 Gateway smoke 完成 120/120 执行、40 次 context reset；`model_invocations` 与 `model_attempts` 各 240 行，请求快照分别占 3.44 MB 与 3.28 MB；`execution_instances` 120 行，其中 `result` 占 2.87 MB；`tool_calls` 120 行，其中 `logical_result` 占 2.87 MB；`execution_receipts` 120 行，其中不可变 `payload` 占 2.95 MB。三处执行结果副本在此规模下合计约 8.69 MB，额外还存在每次 Provider 调用的请求/响应审计快照。该 Harness 的 Read 夹具每三次请求包含一次 64 KiB 文件读取，因此这是高输出压力容量样本，不能直接外推成常规平均负载，但有效证明了持久化副本会随执行数线性累积。清理逻辑用“无任何 message 引用”保留历史输出，而 Gateway 对已结算上下文中的 tool-reference 消息仍保留引用；目前还没有在历史查询、ContextBuilder、回执校验和恢复路径间证明可安全去重/回收的完整策略，因此先不改数据语义。下一步需要通过明确的历史/审计保留策略压缩或引用化重复结果，并验证旧 Run 展示、幂等重放、恢复和不可变 Receipt 一致性，再开展超过 10 分钟的延迟与容量复验。

GW-05/GW-07 执行结果去重：源码核对确认 `execution_instances.result` 在 Gateway 其余模块中仅被 retention 当作可清理输出检查；恢复与 AgentLoop 分别使用已签名 `execution_receipts.payload` 和 `tool_calls.logical_result`。Receipt 的签名 payload 本身含完整 result，故 Receipt 与当前/历史 Tool 结果副本继续保留，只停止在 Execution 行再复制一份。相同 120 次 Native 执行 smoke 的 SQLite 主文件从 20.38 MB 降至 17.39 MB（约减少 14.7%）；列级统计确认 `execution_instances.result` 新样本为零，同时 `tool_calls.logical_result` 与 Receipt payload 均完整。执行 Registry/Receipt 恢复测试 19/19 通过；真实 Bash Tool Gateway→Worker→Supervisor→Engine→Receipt adoption 集成 1/1 通过（同文件其余 33 项按过滤跳过）。短窗口 Read 包含冷 Worker 样本，延迟不用于 `<350 ms` 验收；完整 Gateway 回归和长稳 Soak 仍待运行。

GW-05/GW-07 大型 Tool 结果引用化：Receipt adoption 对超过 1,024 字节的 canonical Tool 结果仅在 `tool_calls.logical_result` 写入 `{kind:execution_receipt_ref,executionId}`，完整结果仍由不可变签名 Receipt 保存；不超过阈值的短结果保持内联。ContextBuilder 通过选定且已 adoption 的 Receipt 解析引用，并校验 execution ID 与 payload；缺失或不匹配时失败关闭。真实 Gateway→Worker→Supervisor→Native Engine→Receipt 集成测试使用 2 KiB Read 输出，确认下一轮 Provider 上下文收到原始文件内容，同时 Tool 结果引用低于 128 字节并小于 Receipt 结果；焦点集成 1/1、根目录 `pnpm check` 通过。随后完整 `pnpm test` 为 52 个文件通过、1 个条件套件跳过，580 项通过、72 项跳过（未设置 Native 集成开关的条件用例不计入全量执行）。该优化针对大输出副本，不能解决模型快照/Attempt/Receipt 等保留记录的线性增长；稳定态 `<350 ms`、发布主机验收和 72 小时 Soak 仍待完成。

GW-07 大结果引用后 10 分钟 Soak 诊断：WSL2 Ubuntu 26.04 / ext4、Mock Provider、4 并发、每 Bot 每 60 波轮换上下文，1,149 波、4,596 次 Gateway→Native 执行、76 次 context reset，Soak verifier 检查通过，无执行/资源组/Receipt 计数不变量失败。10 个测量窗口中 Native Executor 最差分钟 P95 Read/Glob/Grep 为 338.2/278.3/284.9 ms，事件循环 P95 峰值 1.65 ms；末窗口 HTTP Read P95 为 746.9 ms，故这不证明端到端 HTTP `<350 ms`。DB 由首分钟约 47.5 MB 增至末窗口约 550.1 MB，峰值 576.9 MB，WAL 峰值 8.6 MB，约 55 MB/min；不是 72 小时或发布主机验收。退出列级统计（4,596 Runs / Receipts）显示 `model_invocations.request_snapshot` 176.7 MB、不可变 `execution_receipts.payload` 107.6 MB、`runs.input_snapshot` 102.6 MB、`runs.checkpoint` 14.4 MB、`runs.taint_sources` 12.7 MB、`storage_commit_ledger.result_json` 9.8 MB；`tool_calls.logical_result` 降至约 0.4 MB，说明大结果副本引用有效，但历史模型/Run 快照仍是主增长项。原始记录：`apps/gateway/native/spikes/s7-performance/soak-wsl2-large-result-ref-2026-12-15.jsonl`。下一步 GW-07：将新 Run 中重复嵌入的既有历史消息载荷改为稳定 message ID 引用，在 ContextBuilder 组装请求时从不可变消息记录解析；保留旧 v1 snapshot 读取路径，缺失/不匹配引用失败关闭，并以多轮历史回放、恢复和同负载 DB 体积对照验证。此后仍需设计满足幂等/审计/恢复要求的保留策略并完成 72 小时 Soak。

GW-07 Run 历史快照引用化：在首次 `model.invocation.prepare` 的 Writer 事务中，把旧格式 Run snapshot 的历史消息转换为带 SHA-256 的 canonical message ID 引用，Heartbeat 合成消息保留为带摘要的受限 inline 项；ContextBuilder 前按 ID 从同 Bot 的持久消息表解析。旧 `messages` 内联格式仍可读并在首次准备时惰性压缩；缺失/跨 Bot/重复 ID、摘要不匹配、引用格式错误或 inline Heartbeat 不匹配均失败关闭。模型测试覆盖 24 KiB 历史内容压至 2 KiB 以下、Provider 收到完整内容、第二轮消息前缀一致，以及摘要/ID/引用格式损坏拒绝派发；Gateway 重启恢复、签名 Worker handoff 恢复和真实 Native Read Receipt 集成通过。全量 `pnpm test` 为 52 个文件通过、1 个条件套件跳过，581 项通过、72 项跳过；`pnpm check` 通过。相同 4 并发、每 Bot 每 60 波 reset 的 10 分钟 WSL2/ext4 Mock Soak 完成 972 波、3,888 执行、64 resets，Verifier `overLimit=[]`；Native Executor 最差分钟 P95 Read/Glob/Grep 329.1/307.5/333.9 ms、事件循环 P95 峰值 1.64 ms，但末窗口 HTTP Read P95 为 824 ms。DB 峰值 430.6 MB、WAL 峰值 7.7 MB；因吞吐分别为 3,888/4,596，按每次执行归一后总 DB 字节约降低 12%，Run `input_snapshot` 从 22.3 KiB 降至 8.5 KiB/Run（约降低 63%）。Provider request snapshot 与不可变 Receipt 仍各约 149.3 MB / 91.0 MB；Run `checkpoint` 与 `taint_sources` 也仍累积，因此不能据此判定长期容量或 HTTP 延迟目标通过。原始记录：`apps/gateway/native/spikes/s7-performance/soak-wsl2-history-ref-2026-12-15.jsonl`。下一步 GW-07：按恢复/审计期限设计并验证模型请求快照、Receipt、Checkpoint、Taint Source 与 Storage Commit Ledger 的长期容量策略，再复测端到端 HTTP 延迟、目标发布主机能力和 72 小时 Soak。

GW-07 Model Invocation request snapshot 无损压缩：新写入超过 4 KiB 且 Deflate 能减少至少 10% 的快照改用带版本、原始长度和 SHA-256 的压缩封套；旧 JSON 继续可读，解码对编码、解压大小和摘要失败关闭。Provider 派发和 Provider State 历史前缀验证均通过同一解码器读取完整快照；Node 内置 zlib，无新增依赖或数据库迁移。模型测试 18/18、`pnpm check` 通过；全量 `pnpm test` 为 52 个文件通过、1 个条件套件跳过，582 项通过、72 项跳过。相同 4 并发、每 Bot 每 60 波 reset 的 10 分钟 WSL2/ext4 Mock Soak 完成 981 波、3,924 次执行、64 次 reset，Verifier `overLimit=[]`；Native Executor 最差分钟 P95 Read/Glob/Grep 313.95/325.84/316.86 ms，事件循环 P95 峰值 1.64 ms，末窗口 Read/Glob/Grep HTTP P95 817/789/792 ms，测量区间最差 HTTP P95 818/854/794 ms，端到端 `<350 ms` 仍未达成。DB 峰值 297.1 MB、WAL 峰值 7.4 MB；列级 `model_invocations.request_snapshot` 为 16.15 MB（159.90 MB 对照，降低约 89.9%），但不可变 Receipt 仍为 97.17 MB，Run checkpoint、taint sources 与 commit ledger 仍持续增长。原始记录：`apps/gateway/native/spikes/s7-performance/soak-wsl2-request-snapshot-deflate-2026-12-15.jsonl`。这只是 10 分钟负载比较，不代表长期保留容量或 72 小时验收通过；下一步仍需按幂等、审计和恢复期限设计并验证数据保留/归档策略，定位端到端 HTTP 长尾，并完成目标宿主机与 72 小时 Soak。

GW-07 Gateway HTTP 长尾阶段诊断：4 并发、50 个测量波次/工具的 WSL2/ext4 短基准完成 660/660 执行并满足关闭、Receipt adoption/清理不变量；Native Executor P95 Read/Glob/Grep 291/274/292 ms，HTTP 端到端 P95 552/600/674 ms。Critical Writer transaction 总体 P95 15.44 ms；`model.invocation.prepare` P95 25.34 ms，与早先 25.42 ms 基线持平；单次 Worker `execution.prepare` 往返 P95 78–84 ms，Worker 池 acquire 等待 P95 低于 0.1 ms。Writer command wall time 显著高于事务时间，排队/IPC 传输占主要增量；维护任务单次 `ops.alert.reconcile` 258 ms 是孤立样本，不能代表稳态。配套 2 分钟阶段 Soak 完成 207 波、828 次执行、12 次上下文 reset，末窗口 HTTP P95 Read/Glob/Grep 为 576/561/553 ms，指标方向一致但样本仅用于定位、不作验收。Receipt payload 暂不直接压缩：恢复代码要基于解压后的 canonical payload 验证签名，数据库 adoption trigger 还通过 JSON1 直接查询 `outcome`、`effectStatus`、`result.noOp/path/planDigest`；若要压缩，需明确兼容这些 SQL 查询的表示/投影并覆盖迁移、验签和重启恢复。结果：`apps/gateway/native/spikes/s7-performance/results-wsl-http-writer-profile-2026-12-15.json`、`apps/gateway/native/spikes/s7-performance/soak-wsl2-http-phase-profile-2026-12-15.jsonl`。下一步先拆分 Worker prepare 内部阶段和 Writer 排队来源，再基于实测减少 IPC/排队往返；保留每个执行阶段的持久化与授权顺序，然后复测稳定态端到端延迟和完整负载。

GW-07 Worker/Supervisor 准备阶段继续拆分：4 并发、25 个测量波次/工具的 WSL2/ext4 基准完成 336/336 次执行并满足持久关闭及 Receipt 采纳/清理不变量，Native Executor P95 Read/Glob/Grep 为 294/285/273 ms，HTTP P95 为 550/562/571 ms。`SandboxedEngineSession.prepare` 的 336 次计时显示 profile 验证 P95 0.35 ms、路径验证 0.15 ms、cgroup/进程边界核验 0.73 ms；启动 systemd transient service 并等到 sandbox Engine ready 占 P50 46.15 ms、P95 81.53 ms，是 prepare 的主要直接耗时。当前实现按执行创建新 systemd unit、bwrap namespace 和 Engine 进程；不得用跨执行复用的 Engine/会话来规避该开销。阶段证据：`apps/gateway/native/spikes/s7-performance/results-wsl-http-prep-stage-profile-2026-12-15.json`，端到端/Writer 报告：`apps/gateway/native/spikes/s7-performance/results-wsl-http-writer-profile-2026-12-15.json`。下一步评估保留每次独立 cgroup、Sandbox 与进程关闭保证的前提下，缩短 systemd transient unit 建立和 CLI/IPC 启动路径；完成定向实现后必须重新测真实 Gateway 路径、故障清理和并发隔离，并以当前 `<800 ms` 端到端目标复验。

GW-07 Execution Receipt 大文本无损压缩：Receipt 持久层对 `result.content/stdout/stderr` 中大于 4 KiB 且压缩至少 10% 的文本存入带版本、长度与 SHA-256 的 Deflate/Base64 封套；其它 Receipt 字段保持原有 JSON 结构，数据库 JSON1 adoption trigger 可继续读取 `outcome/effectStatus/result.noOp/path/planDigest`。读取时兼容旧普通 JSON，只在解码后按完整原始 canonical Receipt 验签；ContextBuilder 也先恢复压缩字段，损坏封套失败关闭。无 schema 迁移或新增依赖。Codec 测试 2/2、16 KiB Native Read 经 Gateway→Worker→Supervisor→Receipt 验签/采纳→下一轮 Provider 上下文集成 1/1、`pnpm check` 通过；全量 `pnpm test` 为 53 个文件通过、1 个条件套件跳过，584 项通过、72 项跳过。相同 4 并发、每 Bot 每 60 波 reset 的 10 分钟 WSL2/ext4 Mock Soak 完成 978 波、3,912 次执行、64 次 reset，Verifier `overLimit=[]`；Native Executor 最差分钟 P95 Read/Glob/Grep 337.3/311.6/323.4 ms、事件循环 P95 1.66 ms，但测量区间最差 HTTP P95 Read/Glob/Grep 为 799.9/767.8/805.4 ms，端到端 `<350 ms` 未达成。DB 峰值 210.6 MB、WAL 峰值 6.5 MB；`execution_receipts.payload` 从近似同负载前测 97.17 MB 降至 11.01 MB（约下降 88.7%），总 DB 峰值对照 297.1 MB（约下降 29.1%）。此为 10 分钟 Mock Soak，不证明保留策略、发布主机容量或 72 小时稳定性。原始记录：`apps/gateway/native/spikes/s7-performance/soak-wsl2-receipt-compression-2026-12-15.jsonl`。后续仍需处理 HTTP 长尾、为 Receipt/Run checkpoint/taint source/commit ledger 制定可审计的长周期保留或归档策略，并完成目标宿主机及 72 小时验收。

GW-07 性能验收线更新：用户将 Gateway 工具 HTTP 端到端 P95 目标调整为 `<800 ms`；性能目标表与结构化计划阈值已同步。最近一次 10 分钟 Mock Soak 的 Read/Glob/Grep 最差 HTTP P95 为 799.9/767.8/805.4 ms，因此 Read 与 Glob 在该样本中低于新阈值，Grep 高出 5.4 ms，整体尚未通过；该短测仍不替代参考主机验收和 72 小时 Soak。历史 `<350 ms` / `<300 ms` 测量记录保留为当时目标下的历史结果，不作为当前门槛。

GW-07 Writer 有界并行派发：`AsyncStorageWriteQueue` 增加 `maxConcurrent`，默认保持 1；Gateway 的独立 Storage Writer 启用 4 个在途命令槽。Writer 子进程仍是唯一 SQLite 写入者，IPC 按派发顺序到达并在该进程内逐条执行；既有输入校验、有限队列、关键写优先、操作 ID 幂等和故障恢复路径保留。队列并发与 Writer 子进程恢复定向测试 13/13、根目录 `pnpm check` 通过。相同 4 并发、每 Bot 每 60 波 reset 的 10 分钟 WSL2/ext4 Mock Soak 完成 996 波 / 3,984 次执行 / 64 次 reset，唯一资源组、成功关闭、Receipt 采纳和 Spool 清理全部满足；Event Loop P95 峰值约 1.65 ms。HTTP 最差单窗 P95 Read/Glob/Grep 为 799.4/809.7/807.2 ms，仍未全项达到 `<800 ms`；DB 峰值约 215 MB、WAL 约 8.1 MB。这是短时 Mock 测量，不能代表参考主机或 72 小时验收。原始记录：`apps/gateway/native/spikes/s7-performance/soak-wsl2-p95-800-pipelined-2026-12-15.jsonl`。

GW-07 Writer 延迟阶段拆分：同为 4 并发的定向 Writer 测量显示，常见命令事务本身 P95 约 5.6–13.6 ms，队列等待加 IPC 往返 P95 多为 18.5–33.8 ms；单请求在模型准备、派发、工具治理、Execution、Receipt 和 Run 结算中顺序等待多条 Writer 命令。独立 10 分钟阶段诊断中命令 wall P95 均值随 DB 从约 21 MB 增长至 211 MB，从约 33.5 ms 升至峰值约 82.5 ms；Worker 池 acquire P95 低于 0.1 ms，Gateway Event Loop P95 约 1.5–1.7 ms。当前主要后续是减少安全顺序允许范围内的 Writer 往返，并为持续增长的 Run/Invocation/Ledger 数据设计经审计、可恢复的容量与归档策略。阶段证据：`apps/gateway/native/spikes/s7-performance/soak-wsl2-p95-800-writer-split-2026-12-15.jsonl`、`apps/gateway/native/spikes/s7-performance/soak-wsl2-p95-800-phases-2026-12-15.jsonl`。

GW-07 Restore Readiness 竞态修复：Admin Socket 的 Restore Resume 现在等待 WAL Maintenance 恢复检查完成后才返回，避免 Restore Quarantine 已清除但 readiness 仍因 WAL 状态尚未初始化而短暂为 false。Restore Quarantine 定向测试通过；完整 `pnpm test` 为 53 个文件通过、1 个条件套件跳过，585 项通过、72 项跳过；`pnpm check` 通过。复测仍显示 `<800 ms` 的末窗 P95 门槛未全项达成，参考主机验收、正式保留/归档策略和 72 小时 Soak 继续开放。

GW-07 Run `input_snapshot` 无损压缩：新建及更新的大快照使用符合 SQLite `json_valid` 约束的版本化 Deflate/Base64 JSON 封套，包含原始字节数与 SHA-256；仅在超过 4 KiB 且压缩后至少节省 10% 时启用。所有 Runtime、Model、审批恢复及测试读取路径共用解码器，旧普通 JSON 仍可读取，损坏或超限数据失败关闭。没有 schema 迁移或新增依赖。编解码器覆盖大数据往返、旧格式和摘要损坏；针对性模型/Agent/Admin 测试 69 项通过；`pnpm check` 通过；全量 `pnpm test` 为 53 个文件通过、1 个条件套件跳过，586 项通过、72 项跳过。相同 4 并发、每 Bot 每 60 波 reset 的 10 分钟 WSL2/ext4 Mock Soak 完成 990 波、3,960 次执行、64 次 reset；所有 Receipt 采纳、资源关闭及 Spool 清理核验通过。`runs.input_snapshot` 结束时为 21.38 MB，早先相近负载诊断约 34 MB；整体 DB 结束时约 200.5 MB。HTTP 各分钟 P95 在末窗升至 Read/Glob/Grep 889.6/841.8/827.6 ms，未达到 `<800 ms`。末尾 `runs.checkpoint` 为 12.90 MB、`runs.taint_sources` 为 11.37 MB，持续增长是下一轮需定位的存储与 Writer 压力来源；不能将这次压缩视为延迟验收通过。原始记录：`apps/gateway/native/spikes/s7-performance/soak-wsl2-p95-800-input-snapshot-compression-2026-12-15.jsonl`。目标发布主机测量、经审计的长期容量/归档方案及 72 小时 Soak 仍开放。

GW-07 Checkpoint 去重：移除仅被写入、无读取调用点的 `checkpoint.includedMessageIds` 重复列表；完整消息 ID 和上下文仍保存在不可变 Model Invocation 请求快照与 Run 历史引用中。定向模型测试验证 checkpoint 不再持有该副本，19/19 通过；`pnpm check` 通过。2 分钟 4 并发 WSL2/ext4 Mock 对照完成 216 波 / 864 次执行 / 12 次 reset，末窗 HTTP P95 Read/Glob/Grep 为 553/558/552 ms；`runs.checkpoint` 结束列字节约 0.74 MB（约 0.85 KiB/Run），同样 864 Runs 的压缩前快照 Soak 线性折算约 2.8 MB（约 3.3 KiB/Run）。该短测说明写入载荷明显减少，但不足以验收 `<800 ms` 的 10 分钟持续负载。原始记录：`apps/gateway/native/spikes/s7-performance/soak-wsl2-p95-800-compact-checkpoint-2026-12-15.jsonl`。下一步需对完整 10 分钟负载复验，再处理 Writer/账本持续增长造成的长尾并完成参考主机与 72 小时验收。

GW-07 Checkpoint 去重持续负载复验：同样 4 并发、每 Bot 每 60 波 reset 的 10 分钟 WSL2/ext4 Mock Soak 完成 999 波 / 3,996 次执行 / 64 次 reset，所有执行收据、资源关闭、采纳和 Spool 清理不变量通过。数据库末值约 192.9 MB；`runs.checkpoint` 为 3.40 MB（约 0.85 KiB/Run），相较上一轮约 12.90 MB / 3,960 Runs 明显降低。Event Loop P95 约 1.6 ms，Native Executor 分工具窗口 P95 约 290–352 ms；HTTP P95 随数据库增长，末窗 Read/Glob/Grep 为 901.5/761.2/789.8 ms，整体仍因 Read 未满足 `<800 ms`。原始记录：`apps/gateway/native/spikes/s7-performance/soak-wsl2-p95-800-compact-checkpoint-2026-12-15-full.jsonl`。后续应启用阶段计时定位 HTTP 与 Native Executor 间的 Writer、Worker/Supervisor、持久化/清理等待，再做针对性优化和完整负载复验；正式主机与 72 小时验收仍开放。

GW-07 长尾阶段诊断（Checkpoint 去重后）：2 分钟 4 并发 WSL2/ext4 Mock Soak 完成 213 波 / 852 次执行 / 12 次 reset，HTTP P95 Read/Glob/Grep 为 558/536/561 ms，Native Executor 约 260–275 ms，Event Loop P95 约 1.63 ms。Writer command P95 较高项为 `ops.alert.reconcile` 96 ms、`ops.event_retention.reconcile` 81 ms；常用 Run/Model/Receipt 命令约 33–37 ms。Worker Pool acquire P95 低于 0.1 ms，Worker `execution.prepare` 往返 P95 约 75–85 ms。该短诊断不能证明它们是 10 分钟末窗 Read 长尾的唯一成因；原始数据：`apps/gateway/native/spikes/s7-performance/soak-wsl2-p95-800-phase-postcheckpoint-2026-12-15.jsonl`。下一步评估对低优先级后台维护写入实行有界优先调度，同时保证关键写入抢占和后台最终进展；随后复测长稳态 HTTP P95。

GW-07 Writer 后台优先级：扩展 IPC priority 为 `critical`、`streaming`、`background` 三档；critical 始终先派发，流式命令连续派发最多 16 次后若有后台任务则让出一个槽，后台队列保持 FIFO 且有界。Alert reconcile 与 Event Retention 使用 background；正在执行的写入不被抢占，关键命令可继续抢先，后台任务可在持续流量下取得进展。队列调度/优先级/IPC/Alert/Retention 定向测试 33/33 通过，`pnpm check` 通过。2 分钟 4 并发 WSL2/ext4 Mock Soak 完成 216 波 / 864 次执行 / 12 次 reset，末窗 HTTP P95 Read/Glob/Grep 为 552/552/552 ms；Receipt、执行关闭和 Spool 清理不变量全部通过。阶段计时中 Alert reconcile P95 从前一诊断约 96 ms 降至约 34 ms，Event Retention 仍约 69 ms；短测不能据此判定 10 分钟 `<800 ms` 通过。原始记录：`apps/gateway/native/spikes/s7-performance/soak-wsl2-p95-800-background-writer-2026-12-15.jsonl`。后续需完成 10 分钟 Soak，再依据末段阶段计时决定是否调整低频后台任务或 Worker/Supervisor 往返。

GW-07 性能验收线调整：用户先后将 Gateway 工具 HTTP 端到端 P95 目标从 `<800 ms` 调整为 `<830 ms`，再调整为 `<850 ms`；性能目标表与结构化计划阈值已同步为 850。此前在 `<800 ms`、`<830 ms` 门槛下完成的测量、判断与记录保留为当时门槛下的历史结果，后续复验以 `<850 ms` 为准。

GW-07 工具授权与最终结算写入合并：`runtime.tool.authorize` 支持在同一 Writer 事务内完成 evaluate→authorize→intent_committed；`model.invocation.commit_response` 支持在响应事务中以 savepoint 方式结算最终 Run，结算失败只回滚该 savepoint 并保留已提交的模型响应。AgentLoop 改用合并授权，模型服务在无工具调用的最终响应中请求合并结算。新增最终结算成功、结算失败保留响应及合并授权测试；`pnpm check` 通过，Model/AgentLoop 定向测试通过。60 秒合并冒烟完成 105 波 / 420 次执行，HTTP P95 Read/Glob/Grep 为 505.5/512.2/511.7 ms，全部执行不变量通过；2 分钟工具授权合并对照完成 216 波 / 864 次执行，HTTP P95 分别为 570.7/521.2/587.7 ms 与 569.2/559.4/547.2 ms。原始记录：`apps/gateway/native/spikes/s7-performance/soak-wsl2-p95-800-merged-settlement-smoke-2026-12-15.jsonl`、`apps/gateway/native/spikes/s7-performance/soak-wsl2-p95-800-tool-batch-2026-12-15.jsonl`。该短测不能单独作为长稳态验收。

GW-07 Native 授权与 Execution Anchor 事务合并及 10 分钟复验：`execution.prepare.register` 支持 `authorize: true`，在同一 Writer 事务内完成工具 evaluate→authorize→intent_committed、Execution Anchor 注册与准备阶段开始，随后才进入 Sandbox 准备；Native Read/Mutation Executor 声明 `supportsAuthorizationMerge`，AgentLoop 不再为启用该能力的执行器预先提交单独的 `runtime.tool.authorize` 命令。`pnpm check` 通过；AgentLoop/Model/Native Executor/Execution Registry/Runtime/Receipt Spool 定向测试 111 项通过（Native Read 条件套件 59 项跳过），新增测试验证执行器被调用时工具仍为 `proposed` 且收到 `authorizeTool: true`。相同 4 并发、每 Bot 每 60 波 reset 的 10 分钟 WSL2/ext4 Mock Soak 完成 1056 波 / 4224 次执行 / 68 次 reset，Receipt 采纳、执行关闭与 Spool 清理不变量全部通过；DB 末值约 190.6 MB，Event Loop P95 峰值约 1.72 ms，最差单窗 HTTP P95 Read/Glob/Grep 为 783.6/781.6/799.2 ms，均低于当前 `<850 ms` 验收线。原始记录：`apps/gateway/native/spikes/s7-performance/soak-wsl2-p95-850-native-auth-merge-2026-12-15.jsonl`。此次 10 分钟 Mock Soak 不替代正式参考主机验收和 72 小时 Soak，二者仍开放。

GW-07 运维 Retention 扩展：`EventRetentionService` 在原有事件、已结算 Job Run 与无引用 Tool 输出清理外，新增清理已过期的 Idempotency Key、已过期的 Provider State，以及超过 `operation_ledger` 期限（默认 7 天，可配置 1–3650 天）的 `storage_commit_ledger` 行；事件、已结算 Job Run 与无引用 Tool 输出每 tick 各最多处理 500 行；幂等键、Provider State 与操作账本每 tick 各最多处理 10,000 行，均通过 background 优先级写入。新增迁移 037 为 `idempotency_keys.expires_at` 与 `provider_states.expires_at` 建立索引。Admission 幂等键 TTL 为 24 小时且与 Admission 结果账本在同一事务写入，操作账本期限最小 1 天，因此清理旧账本不会删除仍可能用于幂等重放的记录；原始 Run/消息、模型请求快照与不可变 Execution Receipt 的长期归档/裁剪仍未实现。`pnpm check` 通过；event-retention 9/9、config-default-provider 1/1、store 迁移与崩溃测试 164/164 通过（包含新增迁移 v37 的 BEFORE/AFTER/COMMITTED SIGKILL 场景）。下一步仍需完成权威历史数据的归档/保留策略及长期容量复验。

GW-07 Run Taint Sources 压缩：`runs.taint_sources` 对大数组写入版本化 Deflate/Base64 封套，外层仍是 JSON 数组以满足 SQLite CHECK；保存原始长度与 SHA-256，读取时严格校验，旧数组格式继续可读，损坏或超限内容失败关闭。无 schema 迁移。模型测试覆盖数组形状、无损往返、旧格式与摘要错误拒绝；`pnpm check`、`pnpm build` 通过；全量 `pnpm test` 中 SDK 9/9 通过、Gateway 53 个文件通过、1 个条件文件跳过，596 项通过、72 项跳过；真实 Native Read 集成 59/59 通过。相同 4 并发、每 Bot 每 60 波轮换上下文的 10 分钟 WSL2/ext4 Mock Soak 完成 1,125 波 / 4,500 次执行 / 72 次轮换，Verifier `overLimit=[]`；HTTP P95 Read/Glob/Grep 最差窗口 781.5/763.4/731.5 ms，Native Executor P95 314.0/324.6/310.4 ms，事件循环 P95 峰值 1.63 ms，数据库末值/峰值 199.3/208.9 MB、WAL 峰值 9.0 MB。`runs.taint_sources` 从相近负载 12.15 MB / 4,224 Runs 降到 8.64 MB / 4,500 Runs，按 Run 归一减少约三分之一。该结果只验证短时工作负载；参考主机验收、长期容量/归档策略和 72 小时 Soak 仍未完成。

GW-07 Retention 清理吞吐复查：10 分钟压力 Soak 的 `storage_commit_ledger` 增至 67,619 条（约 6,750 条/分钟），高于原每分钟 5,000 条的 operational 清理上限；在保留期过后，这一差额会使账本继续积压。已把幂等键、Provider State 与操作账本每 tick 上限提高到 10,000 条，保留期限与写入优先级不变。修改后 event-retention 定向测试 9/9 通过（新增 10,001 条过期账本 fixture，首轮删除 10,000 条、第二轮清除余量），根目录 `pnpm check` 在 Ubuntu 26.04 WSL/Linux 工具链通过；该单测不模拟持续写入时的队列延迟，仍需在 Soak 中复验。

GW-07 Soak 容量观测：HTTP Soak 起始记录包含配置的全局最小剩余空间 5 GiB 及 SQLite/WAL/文件系统容量基线；Verifier 按每个测量窗口核验余量，72 小时报告缺少余量或起始快照时拒绝验收。观测至少 10 分钟后报告 DB 每小时增长、72 小时体积及预计剩余空间；若预计剩余空间低于 5 GiB 则报 `projectedDiskReserve`，短 smoke 不提供投影。脚本测试 8/8 通过；当前格式的 10 分钟 WSL2/ext4 Mock Soak 完成 10/10 窗口、1,122 波 / 4,488 执行 / 72 次 reset，DB 由 0.80 MB 增至 208.3 MB，最低可用空间约 1,007 GB，线性估算 1.242 GB/小时、72 小时 DB 约 89.4 GB，剩余约 918 GB，HTTP P95 Read/Glob/Grep 最差 753.4/755.4/759.5 ms，Verifier `overLimit=[]`。原始数据在 `apps/gateway/native/spikes/s7-performance/soak-wsl2-capacity-growth-2026-12-16.jsonl`。投影只计算 DB 增长，饱和 Mock 负载不是生产流量模型；运行中磁盘压力注入、目标容量预算与 72 小时参考主机长稳验收仍未完成。

GW-01 CI 回归门槛：Linux workspace workflow 原先只执行 build 与 check，没有运行测试套件；现加入 `pnpm test`，使常规 Gateway/SDK 回归成为 CI 必需步骤。Workflow YAML 已用项目 YAML parser 解析，确认 baseline job 含测试步骤；WSL2 执行 `CI=true pnpm test` 通过，Gateway 53 个文件/596 项通过、1 个条件文件跳过，SDK 9/9 通过，用时约 321 秒。本次 workflow 变更尚无 GitHub Actions 运行结果；`QORKBOT_NATIVE_INTEGRATION=1` 的主机依赖集成仍需在具备目标 systemd/cgroup/AppArmor 条件的发布验收环境单独完成。

GW-07 Soak 性能门校正：Verifier 原先统计了 HTTP 延迟却只按 Native Executor `<350 ms` 判断，遗漏 Gateway HTTP `<850 ms` 门槛；现已按两种边界分别统计 Read/Glob/Grep 的最差窗口 P95，并增加精确等于阈值时拒绝的 HTTP 回归。`http-soak` / `verify-soak` 在 WSL2 8/8 通过。架构验收表及结构化目标此前仍写 `<350 ms` HTTP，现已同步到用户最新确定的 `<850 ms`；Native Executor `<350 ms` 目标独立保留。4 并发 WSL2 72h 候选在 9.1 分钟、9 窗口、3,936 次执行后因 HTTP 与 Native Executor P95 超限而停止，不计通过。另一个 3 分钟全新数据目录阶段诊断的 HTTP P95 最高 531.5 ms、Native Executor P95 最高 272.2 ms；需以更长增长诊断确定持续负载退化点后才能重启 72h 候选。

GW-07 Writer 随数据增长的阶段诊断：4 并发、10 分钟的内存阶段采样完成 10/10 窗口、4,488 次执行，HTTP 最差 P95 Read/Glob/Grep 为 783.5/743.6/769.5 ms，Native Executor 为 312.1/294.5/309.1 ms，Verifier `overLimit=[]`。数据库峰值 198.6 MiB；`model.invocation.prepare` Writer 墙钟 P95 从 38.8 ms 升至约 151 ms，`dispatch` 从 33.6 ms 升至约 113 ms。随后启用逐命令事务拆分的诊断中，prepare P95 106.9 ms = executeFrame 39.8 ms + queue/IPC 75.3 ms，dispatch 79.6 ms = 7.8 ms + 75.7 ms。逐命令同步日志诊断出现 HTTP Glob 977.3 ms 超限，可能受测量扰动，不能作为性能验收；但它显示 queue/IPC 是主要耗时项，需要低扰动复测。报告分别为 `soak-wsl2-phase-growth-diagnostic-2026-12-16.jsonl`、`soak-wsl2-writer-fullphase-diagnostic-2026-12-16.jsonl`；详见 WSL 验证记录。

GW-07 Writer 拆分低扰动复验：把逐命令诊断日志改写到 WSL `/dev/shm` 后，4 并发、10 分钟完成 1,122 波 / 4,488 次执行；Verifier `overLimit=[]`，HTTP P95 Read/Glob/Grep 最差为 745.4/739.5/731.8 ms，Native Executor 为 320.1/296.1/315.2 ms，Event Loop P95 峰值 1.61 ms，数据库峰值 198.9 MiB。Writer P95 仍显示 queue/IPC 大于事务本体：`model.invocation.prepare` 107.2 ms（39.8 + 76.8）、`dispatch` 79.6 ms（7.9 + 75.7）、`commit_response` 40.4 ms（14.0 + 29.9）。虽然本次窗口时延达标，结果仍为带诊断的 WSL2 短测，`duration72h=false`；不能替代参考发布主机样本或 72 小时 Soak。原始报告 `soak-wsl2-writer-tmpfs-diagnostic-2026-12-16.jsonl`。

GW-07 当前 Provider 配置复验：默认 DeepSeek 文本 smoke 返回 HTTP 402 billing，默认渠道尚不可用于生产；已配置 `cli-proxy-api/gpt-6-luna` 的真实文本和 Native Read 工具 smoke 均成功（工具路径 `nativeReadVerified=true`，临时工作区已清理）。这只验证一条真实 Provider 路径，不构成生产供应商/SLO 验收。正式发布前需修复默认渠道计费或确认生产默认渠道及预算，并完成目标主机、隔离、迁移、恢复与完整 72 小时 Soak 验收。详见 `docs/plans/validation-wsl-2026-12-12.md`。

GW-07 systemd 服务隔离收紧：Gateway unit 新增 `RemoveIPC=true`、`ProtectHostname=true`、`ProtectProc=invisible`、`ProcSubset=pid` 与 `RestrictNamespaces=true`，限制残留 SysV IPC、进程信息暴露、非进程 `/proc` 访问、命名空间创建及主机名变更；不限制 Provider 网络、Node JIT 或内存/CPU额度。Ubuntu 26.04 systemd 259 对临时 mode 0644 副本执行 `systemd-analyze verify` 无报错，离线静态 exposure 评分由此前 3.8 降至 2.8。WSL AppArmor 当前为 `N`，所以该结果不代替实际服务启动、受限运行及强制 AppArmor 宿主验收。

GW-07 部署说明与现行 Backup/Restore 能力对齐：源码已提供暂停式 quiescent Backup、版本化清单、离线分阶段 Restore、新 Data Epoch、排队 Run 终止、历史拥有中 Run 进入 `manual_review`、Restore Quarantine 与受审计恢复；部署说明已改为准确描述这些路径。保留未验收边界：跨主机/干净 systemd 主机尚未实测、工作区任意外部写入无法锁定、归档不加密、Restore 能力重探测和全量崩溃/掉电覆盖未完成；Backup 保留为手动计划与审计裁剪，不是自动排程。

GW-01 干净 checkout 的生产配置入口：根 `config.yaml` 被 `.gitignore` 排除，原 systemd 步骤从该本机文件安装导致干净克隆无法照文档部署。新增受版本控制的 `deploy/config.production.yaml.example`（DeepSeek Responses、无密钥、Native Tools disabled、`/var/lib/qorkbot`），部署步骤改从模板安装并用 `sudoedit` 建立 root:qorkbot 0640 的 `gateway.env`。Gateway `loadConfig` 对模板成功解析，确认 provider/model/tools/dataDir；模板仍需由 release owner 按生产 Provider 决策和真实 smoke 结果调整。

GW-07 新一轮 WSL2/ext4 72 小时长稳候选（运行中）：基于 10 分钟低扰动诊断窗口达标后的代码状态，启动 4 并发、每 Bot 每 60 波轮换上下文、Mock Provider、5 GiB 预留；JSONL 输出写至 ext4 `/home/qingxuanjun/soak-wsl2-72h-candidate-2026-12-16.jsonl`。启动记录 `2026-12-15T20:14:10Z`，初始 DB/WAL 798,720/103,032 字节，可用空间约 1,006.5 GB。进程仍运行，尚无窗口与结束证据，不计通过；WSL AppArmor 未启用，不能替代参考生产主机验收。

GW-07 WSL 长稳候选首窗：114 波 / 456 次执行、每工具 152 个样本；所有执行/Receipt 核验通过。Native Executor P95 Read/Glob/Grep 266.5/256.5/266.6 ms，HTTP 457.3/445.5/457.6 ms，Event Loop P95 1.53 ms，首窗均低于当前门槛；Read 稀疏长尾 P99/最大值 3,988/7,684 ms，继续观察。DB/WAL 21.7/4.3 MB，可用空间约 1,006 GB。仅完成 1/4,320 窗口，长稳候选仍在运行且不是参考主机验收。

GW-07 WSL 候选运行进展（截至 `2026-12-15T20:17:13Z`）：3 窗 / 378 波 / 1,512 执行，三窗最差 P95 Executor Read/Glob/Grep 284.1/270.2/269.2 ms、HTTP 527.7/521.7/521.7 ms，Event Loop P95 峰值 1.61 ms、DB 峰值 70.3 MB，所有已观测窗均低于门槛。仅约 3 分钟、尚无终态记录，继续运行，不计验收。

GW-07 WSL 候选四窗进展（截至 `2026-12-15T20:18:13Z`）：4 窗 / 498 波 / 1,992 执行 / 32 次上下文轮换；已观测执行和 Receipt 不变量通过。最差 Executor P95 Read/Glob/Grep 284.1/272.0/293.2 ms，HTTP 567.6/551.6/563.5 ms，Event Loop P95 峰值 1.61 ms，DB 峰值 92.5 MB，剩余约 1,006.4 GB；无 completed 记录，继续运行且不计验收。

GW-07 WSL 候选六窗进展（截至 `2026-12-15T20:20:15Z`）：6 窗 / 708 波 / 2,832 执行 / 44 次上下文轮换。最差 Executor P95 Read/Glob/Grep 295.9/289.5/295.2 ms，HTTP 625.4/651.6/635.9 ms，Event Loop P95 峰值 1.61 ms，均低于 `<350 ms` / `<850 ms`；Receipt/执行检查通过。DB 峰值 131.5 MB、剩余空间约 1,006.3 GB；仍运行，无终态记录。

GW-07 WSL 候选七窗进展（截至 `2026-12-15T20:21:16Z`）：7 窗 / 816 波 / 3,264 执行。最差 Executor P95 Read/Glob/Grep 296.0/291.5/295.2 ms，HTTP 681.3/683.6/659.3 ms，Event Loop P95 峰值 1.61 ms；均低于门槛，执行/Receipt 检查通过。DB 峰值 151.3 MB，剩余空间约 1,006.3 GB；仍运行，无终态记录。

GW-07 72 小时 WSL 候选提前终止：9 个窗口、1,021 波 / 4,084 已核验执行 / 68 次上下文轮换后，两个 Read Native Executor 窗口 P95 超 `<350 ms`（351.8、488.4 ms）而人工 SIGINT 停止；同期 HTTP P95 745.4/729.5 ms、Event Loop max 16.3/6.9 ms，未超各自门槛。其它 Read 窗口及 Glob/Grep 均未超；数据库/WAL 峰值 189.1/8.1 MB，最低可用空间 1,006.3 GB。终态是人工终止写入的 `failed/AbortError`，无 `completed`；Verifier 拒绝，不能计验收。进程退出后确认无 Worker/Supervisor/Engine 残留，开发 Gateway 仍运行。原始日志当前位于 WSL ext4 home；下一步用 `/dev/shm` 低扰动阶段计时拆解 Worker 请求、Writer 队列/IPC 与 Engine 生命周期，确定 Read P95 尖峰来源。

GW-07 长稳候选状态更正：上一条“仍运行”的 72 小时候选已在 9 个窗口后人工 SIGINT 终止，进程当前不在运行；`failed/AbortError` 终态及 Read P95 超限原因见验证日志。

GW-07 告警扫描降载：低扰动 10 分钟诊断发现 8,940 条活跃告警下 `ops.alert.reconcile` 事务 P95 273.6 ms，并伴随 HTTP Glob P95 880.98 ms 超限。未知 usage/cost 告警现每 5 分钟扫描一次；关键 Run/provider 条件和存储检查仍每 30 秒执行。非 usage 扫描不会把未重新查询的 usage 告警误标为已恢复。Admin API 标明 warning 可滞后至多 5 分钟。定向测试 4/4 与 Gateway 类型/写入清单检查通过。改动后 2 分钟 WSL 复测 249 波 / 996 次执行，Executor P95 最差 268.5/260.3/266.2 ms，HTTP 493.4/479.6/497.5 ms，事件循环 1.60 ms；告警 reconcile 事务 P95 7.9 ms、Writer command P95 26.4 ms，Verifier `overLimit=[]`。样本和告警规模不足验收；下一步恢复 10 分钟低扰动复测，需在规模增长后确认尾延迟。

GW-07 告警扫描节流 10 分钟规模复测：4 并发、每 Bot 每 60 波轮换上下文，完成 10/10 窗口、1,125 波 / 4,500 次执行，终态包含 9,000 条 Alerts；Verifier `overLimit=[]`。最差 Native P95 Read/Glob/Grep 313.5/301.5/314.9 ms，HTTP 739.2/749.7/773.4 ms，Event Loop P95 1.62 ms。21 次 `ops.alert.reconcile` 事务 P95/最大值 125.9/241.9 ms，Writer wall P95/最大值 139.6/256.7 ms；DB/WAL 峰值 209.0/9.0 MB，72 小时 DB 增长投影约 89.9 GB、余量约 916.6 GB。10 分钟窗口达到储存增长观察长度但 `duration72h=false`，不作 72 小时或生产主机验收；WSL AppArmor `N`。报告：`apps/gateway/native/spikes/s7-performance/soak-wsl2-alert-throttle-10m-2026-12-16.jsonl`。下一步运行新的 72 小时本地候选，同时继续处理 Provider/强制 AppArmor 主机/干净 systemd 部署和恢复验收阻塞。

GW-07 新告警节流候选已启动（WSL2/ext4）：2026-12-15T21:06:58Z start，4 并发、60 波上下文轮换、Mock Provider、5 GiB 余量，初始 DB/WAL 798,720/103,032 字节、可用约 1,006.5 GB。10 分钟规模复测通过后启动；目前只确认 start/进程，尚无首窗或终态。72 小时结果不替代 AppArmor 强制主机生产验收。

GW-07 WSL 72 小时候选首个进展（运行中）：2 窗 / 246 波 / 984 执行 / 16 次上下文轮换，最差 Executor P95 Read/Glob/Grep 306.0/266.7/298.1 ms，HTTP 544.1/555.3/575.1 ms；数据库 44.7 MB，均低于当前性能门槛。候选仍运行，无终态记录，不计验收。

GW-01 当前制品发布启动 smoke：WSL 当前源码 `pnpm --filter @qorkbot/gateway build` 和生产部署目录 `pnpm --filter @qorkbot/gateway deploy --prod --legacy` 通过。standalone artifact 在临时 Data Directory（`/tmp` 可用空间仅 3.89 GB）下 readiness 503，capacity gate 按 5 GiB reserve 拒绝；切换 ext4 home 后 readiness 200、tools=mock、realExecutionEnabled=false；SIGINT 后端口已关闭。这不覆盖 systemd install、真实 Provider 流量或参考主机验收。

GW-07 72 小时新候选进展（约 9 分钟）：9 窗 / 1,029 波，最差 Executor P95 Read/Glob/Grep 312.2/294.3/304.6 ms，HTTP 725.2/753.9/729.4 ms，Event Loop P95 1.61 ms，DB/WAL 峰值 188.8/7.0 MB，最低可用空间 1,006.25 GB；均在门槛内。运行中，无终态，不计验收。

GW-01 发布候选全套本地验证：WSL `pnpm check`、Gateway build 通过；完整 `pnpm test` 在 `QORKBOT_NATIVE_INTEGRATION=1` 下 54 文件 / 669 tests 全部通过，无 skip。`pnpm test:native` 完成 Cargo workspace tests、release Engine/N-API build、artifact validation、Engine JSONL smoke、Node binding self-test；`pnpm audit --prod` 无已知漏洞；Mermaid 验证 219/219 图渲染成功。最新 standalone artifact 在 ext4 临时数据目录 ready 200、`realExecutionEnabled=false`，包内 Engine SHA-256 与源码构建产物一致；SIGINT 后端口已关闭。真实生产 Provider、systemd clean-host、AppArmor enforcing 主机与跨主机 Restore 仍未验收。

GW-07 并行测试期间的耐久候选中止：累计 16 窗 / 1,629 波 / 6,516 执行，最差 Executor P95 456.2/397.4/456.2 ms、HTTP 1,031.4/1,019.5/1,047.0 ms；越线窗口与全套测试并行，且停止时 JSONL 未写 `completed`/`failed` 终态，因此 Verifier 拒绝，不计长稳通过。测试结束后重新启动候选：`2026-12-15T21:40:38Z`，4 并发、每 Bot 60 波上下文轮换、Mock Provider、DB/WAL 798,720/103,032 字节、可用空间约 1,005.5 GB；目前只有 start 与进程存活，无首窗或终态，WSL AppArmor 未启用。

GW-07 当前发布候选首窗：1 窗 / 114 波 / 456 执行；Native Executor P95 Read/Glob/Grep 272.0/257.5/268.2 ms，HTTP 459.4/449.5/458.2 ms，均在门槛内。候选仍运行，尚无长稳终态。

GW-01 standalone artifact 的 systemd 用户级生命周期 smoke：WSL `systemctl --user` manager 可用，sudo 无非交互授权，AppArmor=`N`。以隔离 Mock 配置 `systemd-run --user` 后 unit active，readiness 200、realExecutionEnabled=false；stop 后 inactive 且端口关闭。生产 Provider 配置缺少 API 凭据时按设计 fail-closed。仅为用户级生命周期检查，不替代目标 system unit、hardening、journald 或 Provider 验收。

GW-07 当前耐久候选进度（约 8 分钟）：8 窗 / 939 波 / 3,756 执行，最差 Executor P95 Read/Glob/Grep 299.4/292.1/304.0 ms，HTTP 703.2/693.7/677.6 ms，均低于门槛；仍运行、无终态，不计长稳通过。

GW-07 Write/Edit 原生基准覆盖：扩展 `full-toolchain.mjs`，可选测量 Read/Glob/Grep/Bash/Write/Edit；Write/Edit 走 `NativeMutationExecutor`、真实 Worker/Supervisor/Mutation Plan ACK/Engine/签名 Receipt 路径，fixture 提供成功的 quota/headroom/capacity 结果，避免误称为实际硬配额验收。六工具同批 WSL2/ext4 基准每项 200 个测量样本、20 warmup，共 1,321 个 execution；P95 Read/Glob/Grep/Bash/Write/Edit 为 124.5/124.5/128.6/122.4/144.6/142.5 ms，均低于 350ms 单工具门槛。所有 execution 均成功关闭，Receipt 已采纳且 spool 清理，1 秒后 Worker 已退出，未复用 Engine resource group。冷首次 Read 约 3,178ms。该脚本直接调用已授权工具，不覆盖 Gateway HTTP、并发 admission、真实项目硬配额/容量保护、生产主机或 72 小时 Soak；不是发布验收。JSON 报告：`/home/qingxuanjun/soak-wsl2-full-toolchain-six-tools-200-2026-12-16.json`。当前已通过 pnpm check、基准脚本 node --check、模型/运行时定向测试 40/40，以及 Gateway build 和 standalone deploy；完整 pnpm test、2/4 并发与生产 host soak 尚未重跑/验收；模型 Provider、systemd clean-host、AppArmor enforced 和跨主机 Restore 仍未验收。

GW-07 发布候选状态更正：检查 WSL 当前进程列表无 `concurrent-http-toolchain`；最新 72 小时候选报告以 `failed` 终态结束（约 20.2 分钟、1,965 波 / 7,860 执行、128 resets），不是运行中候选。此终态为人工中止的 AbortError，不能计长稳通过；新的长稳候选需在性能根因修复后另行启动。

GW-07 持续活跃 Usage 告警集合扫描优化：未知 usage 的活跃发现/更新改用 SQLite 集合操作，延期扫描跳过 usage 告警集合；全量扫描保持解决和重开事件语义。正向回归验证 reopen、occurrence 和 opened/reopened 事件，告警测试 5/5、Gateway `check` 通过。尚未做 9,000 条告警的性能复验，不能推断其降低了写入墙钟或恢复 HTTP 尾延迟；下一步按之前的 4 并发、每 60 波上下文轮换、10 分钟和 9,000 条终态告警规模复跑，检查 HTTP/Executor P95、Writer `ops.alert.reconcile` 事务和墙钟 P95、Verifier 与数据库增长，再决定长稳候选。

GW-07 Usage 告警 stale 查询索引修复和规模验证：首个 9,000 Alerts 10 分钟诊断中，`ops.alert.reconcile` 事务 P95/最大值 9.59/16.21 秒，`EXPLAIN` 证明 stale 告警查询对每条 alert 都扫描 usage 表。通过从 dedup key 提取 invocation ID、改走 usage.invocation_id 唯一索引，将查询计划从相关 `SCAN usage` 改为逐项 `SEARCH ... (invocation_id=?)`。同负载复验 10.02 分钟、10 窗/1,128 波/4,512 执行，Verifier `overLimit=[]`；最差 HTTP Read/Glob/Grep P95 745.5/751.6/743.7ms，Executor 306.6/296.7/311.6ms，Event Loop 1.64ms。告警事务 P95/最大值 301/394ms，Writer wall P95/最大值 301/442ms，队列 P95 45.8ms。告警测试 5/5、Gateway check/build/standalone deploy 通过。报告 `soak-wsl2-alert-batch-10m-indexed-2026-12-16.jsonl`；这不是 72 小时或生产主机验收，真实 Provider、AppArmor enforcing、正式 systemd 主机和 Restore 验收仍待完成。

GW-07 修复版 72 小时 WSL2/ext4 候选已启动：`2026-12-16T01:05:50Z`，4 并发、每 60 波上下文轮换、Mock Provider、9,000 条初始 unknown-usage Alerts、5 GiB 空间余量。初始 DB/WAL 为 16.1/4.2 MB，可用空间约 1,005.3 GB。当前只确认 start 记录和进程存活，尚无首窗/终态，不计长稳验收；WSL AppArmor 仍为 `N`。

GW-07 72 小时修复版候选首五窗进展：5 窗 / 624 波 / 2,496 执行 / 40 次上下文轮换。最差 HTTP P95 Read/Glob/Grep 为 579.7/578.0/601.6ms，Executor 为 279.9/273.5/272.1ms，Event Loop P95 峰值 1.61ms；DB/WAL 峰值 131.4/11.9MB，均低于当前门槛。候选仍运行，无终态；此 WSL 候选不能替代 72 小时受强制 AppArmor 的生产主机验收。

GW-07 72 小时修复版 WSL 候选第十窗进展：10 窗 / 1,152 波 / 4,608 执行 / 76 次上下文轮换。累计最差 HTTP P95 Read/Glob/Grep 为 719.5/745.5/749.8ms，Executor 为 324.1/299.6/321.3ms，Event Loop P95 峰值 1.61ms，当前均未超门槛。候选 PID 1281110 仍运行，尚无终态；报告 `/home/qingxuanjun/soak-wsl2-72h-after-alert-index-r3-2026-12-16.jsonl`。WSL AppArmor 未启用，结果不代表正式主机验收。

GW-01 受限 systemd 生产形态部署冒烟：新增 `scripts/deploy-smoke.sh`（root 运行，可用 `QORKBOT_SMOKE_USER`/`QORKBOT_SMOKE_RELEASE`/`QORKBOT_SMOKE_QUOTA_*` 覆盖本机默认值）。脚本以独立账户通过 `systemd-run` 套用生产单元的隔离属性启动 standalone release，在临时 ext4 loop 镜像上配置 1 GiB project quota，等待 `sandboxed_mutation` 能力探针（`verified:true`、`workspaceQuotas.verified:true`、`checkedBotCount:1`），再经 HTTP 准入触发真实 `write`。冒烟结果：Run `completed`，`model_call_count=2`、`tool_call_count=1`，`tool_calls.write=succeeded`，`execution_instances.outcome=succeeded/effect_status=confirmed`，`execution_receipts.adopted_at` 与 `spool_deleted_at` 均非空，`target.txt` 由 `before` 变为 `after`，退出码 0。复跑两次均通过（含改用环境变量与合并配置后的复跑）。该证据覆盖受限 systemd 生命周期、真实项目配额、HTTP 准入、真实 Write 执行与 Receipt 采纳/清理；仍未覆盖目标机 AppArmor enforced、真实 Provider、异机恢复和 72 小时长稳。部署参考已新增 “Reproducible acceptance smoke” 一节并更新验收边界。

GW-01 交付前主机门槛与清单：新增只读 `deploy/linux/host-preflight.sh`，检查 Ubuntu/systemd/AppArmor/bubblewrap/quota 工具/cgroup v2/linger 与 user manager bus/本地 flock/ext4 项目配额；WSL 实测 5 项 FAIL（AppArmor=N、未启用 linger、workspace 无 prjquota/project/quota 与 quota inode），确认 WSL 不能代替目标主机。`scripts/lint.sh` 现同时校验 `scripts/*.sh` 与 `deploy/linux/*.sh`。新增 `docs/operations/release-checklist.md`，把本地已通过项与目标机待执行项分开，列出 preflight、安装启动、项目配额、真实 Provider、真实工具链路、重启/崩溃恢复、异机 Restore 与 72 小时长稳的验收命令和证据要求。同时删除 CI 中重复的 `pnpm test` 步骤。配额 provisioner 不再强制把注册目录改为 0755，保留文档要求的 `root:qorkbot 0750`，并在配额文档中说明清单权限。

GW-01 当前工作区最终本地复验（2026-12-16）：全量 `QORKBOT_NATIVE_INTEGRATION=1 pnpm --dir apps/gateway test` 为 54 个文件 / 670 项全部通过（434.83 s）；根 `pnpm check`、Gateway `check`（含 storage-write inventory）、`pnpm build`、`pnpm validate:diagrams`（219/219）均退出码 0；`@qorkbot/sdk` 测试 9/9。重命名并参数化后的 `scripts/deploy-smoke.sh` 以 root 复跑通过：能力探针 `verified:true`、`workspaceQuotas.verified:true/checkedBotCount:1`，Run `completed`、`model_call_count=2`、`tool_call_count=1`，`write` 成功、Receipt adopted/spoolDeleted 非空、`target.txt=after`。`deploy/linux/host-preflight.sh` 在 WSL 上按设计报 5 项 FAIL（AppArmor=N、linger 未启用、workspace 无 prjquota、ext4 缺 project/quota、quota inode 未初始化），证明 WSL 不能替代目标主机；在 512 MiB ext4 loop 镜像启用 `project,quota`+`prjquota` 并临时启用 linger 后复跑，除 AppArmor 外全部 PASS（含 quota inode、flock、user bus），唯一 FAIL 仍为 AppArmor=N。同步修正 README 中「Heartbeat、备份与恢复、人工恢复处置、审批仍待完成」的过时表述，与 A7 能力表一致。当前仍未获得目标主机与生产 Provider 决策；正式交付仍受目标机 AppArmor/systemd/配额、真实 Provider、异机 Restore 与 72 小时全能力长稳阻塞。工作区已提交为 `release: prepare gateway 0.1.0 delivery candidate`（`d1270a4`），包含此前未跟踪的源码、测试、native crates、部署资产与文档。

WebUI 流式输出开关（2026-12-21）：`@qorkbot/sdk` 的 `chat()` 现支持 `stream: true`、分块 SSE 解析与 `onDelta`，在 `reply.completed` 返回完整回复，将 `reply.failed` 映射为 `GatewayRequestError`，无完成帧时抛出 `GatewayProtocolError`；`stream: false` 的 JSON 路径保持不变。WebUI 设置新增“流式输出”滑块开关，默认开启，仅显式 `false` 时关闭并保存到浏览器本地；开启时按增量显示临时助手消息，完成后以权威回复替换并刷新历史，停止或非确定失败时移除未提交的临时内容并保持保守恢复提示。SDK 类型检查及 13 项测试通过，WebUI 类型检查及 25 项测试通过，Web 生产构建通过；浏览器已验证开关默认开启以及关闭/开启后刷新保持，真实 Provider 流式 smoke 未执行。

### Bot 所有权与人工审查

Run 进入 manual_review 时释放 Bot 所有权和该 Run 的存储预留。后续请求可正常排队；旧 Run 的执行证据和审查记录保留，未知操作不会自动重放。管理员仅可在 Bot 空闲且恢复证据通过校验时重新取得所有权并恢复旧 Run。
### Gateway 工具模式设置

本地 Admin API 的 GET/PATCH /api/settings/tool-mode 读取和保存 tools.mode。保存时校验配置文件版本，重启 Gateway 后加载。实际能力仍由启动隔离探针、工作区配额和 Bot 权限决定。

当前修复：迁移 048 释放已删除 Bot 的工作区路径，保留历史和文件；创建及修改前检查路径冲突、目录安全和旧执行状态。写入配额按 Bot 验证。生命周期回归覆盖创建、对话、删除、复用及隔离历史。
## 当前工具系统调整

`shell` 通过 Linux 系统 `/bin/sh` 在隔离环境中执行，默认断网。Native Engine 的 Bash 调用链已移除，移出的源码保存在 `del/`。权限支持三种模式、规则优先级、审批授权和运行中收紧。`task` 使用同一 Run 的预算和审批链，限制子代理工具范围。工作区外文件经单次审批后绑定解析目标与挂载目录身份；凭据文件单次审批，系统凭据目录禁止访问。TypeScript 与 Rust 编译检查通过，目标 Linux 主机的隔离与恢复验收仍需执行。
当前 Bot 删除保留工作区和恢复证据，允许无活动 Run 的 Bot 完成删除。
# Client transport

The Client SDK defaults to the authenticated WebSocket transport for chat,
history, events and approvals. The Gateway reuses Client API authorization
and durable Run handling. Direct HTTP clients remain supported.

Client 分发改为进程内调用，Bot 查询、鉴权、事件流和聊天流已拆分。WebUI 将连接、历史加载、发送和审批状态移至独立 hooks。运行指标按操作汇总并记录关联 ID；心跳无操作判定与计费告警分离，未知用量告警按 Bot 聚合。目标 Linux 主机的隔离验收仍按发布清单执行。

普通定时任务支持五段 Cron 和 IANA 时区；设置页及 schedule 插件使用 Cron。迁移 049 保留旧间隔任务，编辑保存时转换。Heartbeat 的独立间隔配置保持有效。
task 支持父代理通过 permissions 为每次委派启用或禁用工具；子代理不能获得父代理以外的权限，也不能再次委派。

Gateway SSE 唤醒优化：同一事件循环轮次内合并多次提交通知，保留版本计数与持久游标，避免重复唤醒；关闭流时取消待执行唤醒。Gateway TypeScript 静态检查通过，未测吞吐收益。

Gateway 调度扫描优化：游标存在时生成明确的范围谓词，避免可空 OR 条件妨碍 jobs(status,next_run_at,id) 索引范围扫描；无游标时省略该条件。Gateway TypeScript 静态检查通过，未测查询耗时。

Storage Writer 关闭路径优化：并发 close 复用同一关闭操作，避免重复发送 stop 和覆盖确认回调；启动期间的关闭拒绝不缓存。Gateway TypeScript 静态检查通过，未运行动态关闭场景。

本地记忆任务关闭优化：停止时不再开始后续模型调用或写入重试；仅收到明确完成帧才结算本地调用，非正常结束的已完成调用仍记录用量。Gateway TypeScript 静态检查通过。

上下文构建优化：历史内容的文本和媒体提取共用一次 JSON 解码，避免重复解析含内联媒体的大消息。Gateway TypeScript 静态检查通过，尚未测量耗时。

Bot 历史读取优化：仅为关联模型调用的助手消息查询工具列表，按调用序号输出；其他消息跳过工具聚合和 JSON 解析。Gateway TypeScript 静态检查通过。

上下文 token 拟合优化：预计算各历史组的序列化计数和媒体成本，合并时处理 ASCII 边界，二分搜索复用前缀计数。最终仍执行原有 token 上限检查。Gateway TypeScript 静态检查通过，尚未测量性能收益。

快照格式简化：Run 输入与 Model Invocation 共用压缩封套编码、解码和完整性校验，分别保留格式标识、上限及旧 JSON 兼容。Gateway TypeScript 静态检查通过。

工作区用量扫描优化：暂停或停止时中断目录遍历，丢弃未完成扫描；提前恢复时等待旧扫描退出后重新扫描。Gateway TypeScript 静态检查通过。

工作区写入预检优化：仅扫描目标 Bot，相同目标的并发预检共享扫描；路径变化或扫描中断时拒绝，较旧扫描不得覆盖较新用量记录。Gateway TypeScript 静态检查通过，隔离环境下的动态配额行为尚未验证。

Bot 工作区初始化与人格文件接入：创建或改绑工作区时建立 `workspace/` 并补齐 7 个默认 Markdown 模板，保留已有内容；文件工具、Shell、审批与恢复清理统一使用该子目录，旧 Bot 无子目录时继续兼容根目录。六个人格与背景文件在模型调用准备时有界读取并冻结到请求快照，`HEARTBEAT.md` 与 Gateway 固定心跳安全策略组合。清空工作区仅删除 `workspace/` 内容，保留根目录人格文件。
