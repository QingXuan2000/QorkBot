# QorkBot 产品架构

```mermaid
flowchart TB
    CLIENT["Web · CLI · SDK · IM"]
    subgraph CP["TypeScript Control Plane"]
        API["Gateway API · SSE"]
        KERNEL["Cordis · Bot Domain"]
        AGENT["Agent Runtime · Context · Provider"]
        POLICY["Tool Registry · Run Permissions · Approval"]
        REGISTRY["Execution Registry · Single-use Authorization"]
        WORKER["Worker"]
        STORE[("SQLite · Durable Runs · Tool Calls · Receipts")]
        API --> KERNEL --> AGENT
        AGENT --> POLICY
        AGENT --> STORE
        POLICY --> REGISTRY --> WORKER
    end
    subgraph CONTROL["Native Execution Coordination"]
        BINDING["Node N-API Bridge"]
        SUPERVISOR["Supervisor · Launch · Cancel · Cleanup"]
        BINDING --> SUPERVISOR
    end
    subgraph SANDBOX["One OS Sandbox · Per-execution Engine"]
        ENGINE["Rust Native Engine · stdio JSONL"]
        ROUTER["Authorized Tool Dispatcher"]
        NATIVE["Read · Stat · List · Glob · Grep · Write · Edit"]
        BASH["Bash Tool"]
        PARSER["OMP-derived Bash Parser · AST"]
        EXEC["Expansion · Shell State · Builtins"]
        IO["Pipelines · Redirection · Process Adapter"]
        ENGINE --> ROUTER
        ROUTER --> NATIVE
        ROUTER --> BASH --> PARSER --> EXEC --> IO
        FS["Workspace Filesystem Adapter"]
        PROC["External Processes · isolated PID namespace"]
        TMP["Private bounded temporary filesystem"]
        NATIVE --> FS
        IO --> FS
        IO --> PROC
        IO --> TMP
    end
    OS["Linux · systemd · cgroups v2 · bubblewrap"]
    LLM["External Model Providers"]
    CLIENT --> API
    POLICY --> BINDING
    WORKER --> BINDING
    SUPERVISOR -->|authorized launch · stdio| ENGINE
    SUPERVISOR --> OS
    SANDBOX --> OS
    AGENT <--> LLM
    SUPERVISOR -. "signed lifecycle evidence" .-> STORE
    ENGINE -. "result · exit status" .-> SUPERVISOR
```

QorkBot 采用产品级 Monorepo。Web、CLI 和 Gateway 各自拥有运行入口。Gateway 是单机部署的模块化单体，使用 TypeScript、Cordis 和 SQLite 运行控制平面，在受限执行环境中启动 Rust Engine。应用通过 API 使用 Gateway，公共协议和 SDK 由产品工作区统一管理。 [Gateway v0.13 架构基线](gateway.md)

## 1. 目标目录

目录按实施阶段建立。产品根目录维护共享构建入口和工作区，应用分别维护自身的构建、测试和部署资产。

```text
QorkBot/
├── README.md
├── LICENSE
├── .gitignore
├── .gitattributes
├── .editorconfig
├── .npmrc
├── .node-version
├── .env.example
├── package.json
├── pnpm-workspace.yaml
├── pnpm-lock.yaml
├── tsconfig.base.json
├── .github/workflows/
│   ├── ci.yml
│   └── release.yml
├── apps/
│   ├── web/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── src/
│   │   ├── public/
│   │   └── tests/
│   ├── cli/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── src/
│   │   └── tests/
│   └── gateway/
│       ├── README.md
│       ├── package.json
│       ├── tsconfig.json
│       ├── src/
│       │   ├── index.ts
│       │   ├── kernel/
│       │   │   ├── context.ts
│       │   │   ├── config.ts
│       │   │   ├── bootstrap.ts
│       │   │   └── lifecycle.ts
│       │   ├── contracts/
│       │   │   ├── bot.ts
│       │   │   ├── runtime.ts
│       │   │   ├── execution.ts
│       │   │   ├── governance.ts
│       │   │   └── persistence.ts
│       │   ├── modules/
│       │   │   ├── api/
│       │   │   ├── bot/
│       │   │   ├── runtime/
│       │   │   ├── model/
│       │   │   ├── context/
│       │   │   ├── execution/
│       │   │   ├── governance/
│       │   │   ├── recovery/
│       │   │   ├── scheduler/
│       │   │   ├── store/
│       │   │   ├── ops/
│       │   │   └── observability/
│       │   ├── plugins/
│       │   └── worker/
│       │       ├── index.ts
│       │       ├── protocol.ts
│       │       ├── client.ts
│       │       └── host.ts
│       ├── native/
│       │   ├── Cargo.toml
│       │   ├── Cargo.lock
│       │   ├── rust-toolchain.toml
│       │   ├── crates/
│       │   │   ├── engine/          # Cargo.toml、src/、tests/
│       │   │   └── sandbox/         # Cargo.toml、src/、tests/
│       │   └── bindings/
│       │       └── node/            # Cargo.toml、package.json、build.rs、src/、tests/
│       ├── config/
│       │   ├── default.yaml
│       │   ├── example.yaml
│       │   └── profiles/
│       ├── migrations/
│       ├── tests/
│       │   ├── unit/
│       │   ├── integration/
│       │   ├── protocol/
│       │   ├── recovery/
│       │   ├── native/
│       │   └── fixtures/
│       ├── scripts/
│       ├── deploy/systemd/
│       └── docs/
│           ├── api/
│           ├── operations/
│           ├── native/
│           └── spikes/
├── packages/
│   ├── gateway-contracts/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── src/
│   │   │   ├── requests/
│   │   │   ├── responses/
│   │   │   ├── events/
│   │   │   ├── schemas/
│   │   │   └── index.ts
│   │   └── tests/
│   └── sdk/                        # package.json、tsconfig.json、src/、tests/
├── tests/e2e/
├── scripts/
│   ├── bootstrap.sh
│   ├── doctor.sh
│   └── release.sh
├── deploy/
└── docs/
    ├── architecture/
    │   ├── overview.md
    │   ├── gateway.md
    │   └── decisions/
    ├── plans/action-plan.md
    ├── development/wsl.md
    └── release/
```

## 2. 公开依赖与客户端接入

| 关系 | 依赖或运行接口 |
| --- | --- |
| Web、用户 CLI、外部调用方 → SDK | 由 SDK 封装请求、错误映射、SSE 重连与事件去重。外部调用方也可直接使用公开 HTTP/SSE。 |
| SDK 和 Gateway → `packages/gateway-contracts/` | 双方使用同一组公开 Schema。应用间通过公开包入口引用契约。公共契约的依赖终止于 Schema 校验等基础设施。 |
| SDK → Gateway（运行时） | 通过 Client HTTP/SSE 连接已运行的 Gateway。SDK 构建不导入 Gateway 应用。 |
| 管理员 CLI → Gateway（运行时） | 在 Gateway 所在主机使用 Admin Unix Socket，以管理员或操作员身份按权限调用。 |
| Gateway → Worker → Node Binding | Gateway 通过 Node IPC 管理按需 Worker。Worker 通过 N-API 调用 Sandbox。 |
| Sandbox → Engine（运行时） | Sandbox 管理每次执行的资源边界，启动 Engine 进程并通过 stdio JSONL 交换数据。Rust 代码依赖中 Engine 与 Sandbox 各自独立，Node Binding 的 Rust 依赖指向 Sandbox。 |

公开契约只承载版本化 API 请求、响应、错误、公开 Run 状态和 SSE 事件。Gateway 的 `src/contracts/` 定义服务接口、领域类型、不变量、内部运行状态及持久化端口。API 边界负责公开数据与内部模型之间的映射。数据库行、内部事件、Worker IPC、原生协议及通用工具函数归各自实现目录。依赖检查应覆盖跨应用源码导入、公共包依赖应用或内部契约，以及 Gateway 内部的依赖环。

## 3. Gateway 内部与原生工程

| 目录 | 职责 |
| --- | --- |
| `src/kernel/` | 读取并校验配置、创建 Cordis 上下文、控制启动和关闭。 |
| `src/modules/` | 承载领域与基础设施实现。API 收口 HTTP 和 Admin 接入，Model 承载 Provider，Execution 承载原 Tools Service。Runtime 拥有恢复工作流，Recovery 提供证据判定和处置规则。Ops 管理锁、维护、备份恢复和留存，Observability 提供日志、指标及状态投影。 |
| `src/plugins/` | 注册服务、依赖注入与生命周期装配。P0-A 以 access、core、store、provider、tools 装配多个模块。 |
| `src/worker/` | `protocol.ts` 定义并校验 IPC 消息，`client.ts` 封装 Gateway 侧请求和超时，`host.ts` 管理 Worker 侧执行与 N-API 调用，`index.ts` 是子进程启动入口。 |
| `native/crates/engine/` | 独立 Rust 工具执行程序。实现文件操作、搜索和工具协议；一次执行对应一个 Engine。 |
| `native/crates/sandbox/` | 独立 Rust 隔离与监督库。实现策略、能力探测、启动控制、OS 边界、资源回收和受保护证据。 |
| `native/bindings/node/` | Node.js 绑定包与 Cargo crate。处理 napi-rs 导出、参数和结果转换、异步调用以及错误映射。 |

N-API 提供语言互操作。进程、文件、网络和资源安全由验证通过的 Sandbox 后端执行。Worker 和绑定运行于可信执行协调侧，Engine 与工具子进程进入受限边界。隔离、启动授权关闭和资源回收证据按 Gateway 基线的 Spike 与发布标准验收。 [Gateway v0.13 架构基线](gateway.md)

## 4. 工作区、构建与交付

目标 pnpm 工作区成员如下。Cargo workspace 位于 `apps/gateway/native/`，负责 Engine、Sandbox 和 Node Binding，使用一个 `Cargo.lock`。根 `pnpm-lock.yaml` 管理 Node 依赖；根 `tsconfig.base.json` 管理共享严格性，应用与包在自己的配置中选择目标平台、库和输出。

```yaml
packages:
  - "apps/*"
  - "packages/*"
  - "apps/gateway/native/bindings/node"
```

| 根命令 | 目标行为 |
| --- | --- |
| `pnpm dev` | 启动当前开发切片。P0-A 默认启动 Control Plane Only 的 Gateway，已接通的客户端按配置启动。 |
| `pnpm build` | 按工作区依赖顺序构建 TypeScript 应用和共享包。原生发布构建显式运行 `pnpm build:native`。 |
| `pnpm check` | 类型检查、依赖方向检查和适用的文档链接检查。 |
| `pnpm lint` | 运行仓库的代码规范检查。 |
| `pnpm test` | 运行确定性的单元、集成和协议测试，以及当前环境支持的恢复用例。 |
| `pnpm test:e2e` | 使用隔离的测试环境运行产品端到端用例。 |
| `pnpm build:native` | 使用固定 Rust 工具链构建 Engine 和 Node Addon，产物声明目标平台、架构及兼容要求。 |
| `pnpm run doctor` | 调用 `scripts/doctor.sh` 检查 Linux 工作区和工具链，支持单独检查原生环境。 |

pnpm 与 Cargo 负责依赖和构建。CI 在 Linux 上执行锁文件安装、检查、构建和自动化测试。原生能力及发布 Profile 的验收使用具备对应主机能力的 Ubuntu 26.04 环境。发布工作流以同一构建候选的测试、Spike 和长稳证据决定可发布范围。 [实施行动方案](../plans/action-plan.md)

## 5. 测试、部署与文档归属

- 应用或包测试放在对应目录。Gateway 的模块测试按单元、集成、协议、恢复和原生分层；跨应用、SDK 与 Gateway 的产品场景放在根 `tests/e2e/`。Rust crate 和 Node Binding 在各自目录维护本地测试。
- `deploy/` 管理各应用联合部署，`apps/gateway/deploy/systemd/` 管理 Gateway 独立部署。SQLite、Socket、回执、密钥和运行数据使用独立的 Linux 数据目录。
- 本文是产品结构的权威说明。Gateway v0.13 详细行为以 `docs/architecture/gateway.md` 为准。应用文档维护 API、操作手册、原生实现细节与 Spike 报告，引用架构基线。实施顺序以 `docs/plans/action-plan.md` 为准，开发环境以 `docs/development/wsl.md` 为准。

[Gateway v0.13 架构基线](gateway.md) · [实施行动方案](../plans/action-plan.md) · [WSL 开发规范](../development/wsl.md)
