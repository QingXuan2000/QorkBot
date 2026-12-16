# QorkBot — Model Gateway Architecture v0.1

> Unified Protocol · Multi-Provider · Channel Management
>
> 统一模型协议、双向协议转换、动态渠道管理、能力感知路由。

---

# Part I — Architecture Foundation

## 1. 架构目标

Model Gateway 是 QorkBot Gateway 内部的统一模型访问子系统。

负责：

- 多供应商协议转换。
- 统一内部模型协议。
- 统一消息结构。
- 统一流式事件。
- 统一工具调用。
- 多模态内容转换。
- 模型渠道管理。
- 模型映射。
- 动态路由。
- 渠道健康检测。
- 请求重试与故障转移。
- Token 用量统计。
- 模型费用统计。
- API Key 安全管理。
- Web UI 可视化管理。

Model Gateway 不负责：

- Agent Runtime。
- Bot 生命周期。
- Bot Ownership。
- 权威对话管理。
- 本地工具执行。
- Sandbox。
- 用户工具审批。
- 独立的业务状态持久化权威。

---

## 2. 核心架构决策

| Category | Decision |
|---|---|
| Architecture | Embedded Modular Subsystem |
| Language | TypeScript |
| Plugin System | Cordis |
| Internal Protocol | QorkBot Model Protocol |
| Protocol Conversion | Canonical Protocol |
| Adapter Architecture | Bidirectional |
| Channel Management | Dynamic |
| Configuration Storage | SQLite |
| Runtime Configuration | Immutable Snapshot |
| Stream Interface | AsyncIterable |
| HTTP Transport | Fetch / Undici |
| Runtime Validation | Zod |
| Channel Routing | Capability-aware |
| Credential Management | Secret Broker |
| Administration | Web UI + Admin API |
| Deployment | Embedded in Gateway |

---

## 3. 支持的外部协议

| Protocol ID | Protocol | Endpoint |
|---|---|---|
| openai-chat | OpenAI Chat Completions | /v1/chat/completions |
| openai-responses | OpenAI Responses | /v1/responses |
| anthropic-messages | Claude Messages | /v1/messages |
| google-generate-content | Gemini GenerateContent | /v1beta/models/{model}:generateContent |
| google-generate-content | Gemini Streaming | /v1beta/models/{model}:streamGenerateContent |

说明：

- Google GenerateContent 的普通请求与流式请求属于同一种协议。
- 协议类型与模型供应商不是同一个概念。
- 第三方供应商可以实现 OpenAI Chat Completions 兼容协议。
- 一个供应商可以同时支持多个协议。
- 同一个模型可以通过不同渠道访问。
- 具体 API Version 由渠道配置和 Adapter 决定。
- Google Interactions API 可作为后续独立 Adapter 扩展。

---

## 4. 核心设计原则

- 不采用任何第三方协议作为内部权威协议。
- 不直接进行外部协议之间的两两转换。
- 所有外部协议统一转换为内部协议。
- 内部协议与供应商 SDK 解耦。
- 协议转换与 HTTP Transport 解耦。
- 渠道管理与协议转换解耦。
- 渠道路由与 Agent Runtime 解耦。
- 渠道配置支持运行时更新。
- 不为每个渠道创建独立进程。
- 不在 Adapter 中实现 Agent Loop。
- 不静默丢弃影响请求语义的字段。
- 不伪造供应商特有的推理签名。
- 不允许模型调用绕过 Gateway Governance。

---

# Part II — Overall Architecture

## 5. 整体架构

```mermaid
flowchart TB
    subgraph Clients["Client Layer"]
        Web["QorkBot Web UI"]
        CLI["QorkBot CLI"]
        External["External Clients"]
    end

    subgraph Gateway["QorkBot Gateway"]
        direction TB

        subgraph Access["Access Layer"]
            AdminAPI["Admin API"]
            PublicAPI["Public API"]
            Inbound["Inbound Protocol Adapters"]
        end

        Runtime["Agent Runtime"]
        Governance["Governance"]

        subgraph ModelGateway["Model Gateway"]
            direction TB

            Service["Model Service"]
            Canonical["QorkBot Model Protocol"]

            subgraph Control["Channel Control Plane"]
                Registry["Channel Registry"]
                Catalog["Model Catalog"]
                Capabilities["Capability Registry"]
                Health["Health Monitor"]
            end

            subgraph Data["Model Data Plane"]
                Router["Channel Router"]
                Invoker["Model Invoker"]
                AdapterRegistry["Protocol Registry"]

                subgraph Adapters["Protocol Adapters"]
                    Chat["OpenAI Chat"]
                    Responses["OpenAI Responses"]
                    Claude["Claude Messages"]
                    Gemini["Gemini GenerateContent"]
                end

                Transport["HTTP Transport"]
            end

            Usage["Usage Collector"]
            Secrets["Secret Broker"]
        end

        Store["Gateway Store"]
    end

    DB[("SQLite")]

    subgraph Providers["Upstream Providers"]
        OpenAI["OpenAI"]
        Anthropic["Anthropic"]
        Google["Google"]
        Compatible["Compatible Providers"]
    end

    Web --> AdminAPI
    Web --> PublicAPI
    CLI --> PublicAPI
    External --> Inbound

    Inbound --> PublicAPI
    PublicAPI --> Runtime

    Runtime --> Governance
    Governance --> Service

    Service --> Canonical
    Canonical --> Router

    AdminAPI --> Registry
    AdminAPI --> Catalog

    Router --> Registry
    Router --> Catalog
    Router --> Capabilities
    Router --> Health
    Router --> Invoker

    Invoker --> AdapterRegistry

    AdapterRegistry --> Chat
    AdapterRegistry --> Responses
    AdapterRegistry --> Claude
    AdapterRegistry --> Gemini

    Chat --> Transport
    Responses --> Transport
    Claude --> Transport
    Gemini --> Transport

    Transport --> OpenAI
    Transport --> Anthropic
    Transport --> Google
    Transport --> Compatible

    Invoker --> Usage
    Invoker --> Secrets

    Registry --> Store
    Catalog --> Store
    Usage --> Store
    Secrets --> Store

    Store --> DB

    classDef control fill:#6366f115,stroke:#6366f1
    classDef data fill:#0d948815,stroke:#0d9488
    classDef adapter fill:#d9770615,stroke:#d97706
    classDef resource fill:#64748b10,stroke:#64748b

    class Registry,Catalog,Capabilities,Health,AdminAPI control
    class Service,Canonical,Router,Invoker,Transport data
    class Chat,Responses,Claude,Gemini,AdapterRegistry adapter
    class Store,DB,Secrets resource
```

---

## 6. Model Gateway 内部结构

```mermaid
flowchart TB
    Caller["Agent Runtime / Approved API Request"]

    Service["Model Service"]

    Validator["Canonical Request Validator"]
    Router["Channel Router"]
    Snapshot["Channel Snapshot"]

    Invoker["Invocation Coordinator"]

    Encoder["Request Encoder"]
    Transport["HTTP Transport"]
    Decoder["Response Decoder"]
    Normalizer["Stream Normalizer"]

    Output["Canonical Model Events"]

    Caller --> Service
    Service --> Validator
    Validator --> Router
    Router --> Snapshot
    Snapshot --> Invoker

    Invoker --> Encoder
    Encoder --> Transport
    Transport --> Decoder
    Decoder --> Normalizer
    Normalizer --> Output
```

---

# Part III — Canonical Protocol

## 7. 内部统一协议

内部协议命名：

QMP — QorkBot Model Protocol

初始版本：

QMP v1

内部协议由以下部分组成：

| Contract | Responsibility |
|---|---|
| ModelRequest | 统一模型请求 |
| ModelResponse | 统一模型响应 |
| ModelMessage | 统一消息 |
| ContentPart | 统一内容块 |
| ToolDefinition | 工具定义 |
| ToolCall | 模型工具调用请求 |
| ToolResult | 工具执行结果 |
| ModelEvent | 统一流式事件 |
| ModelUsage | Token 用量 |
| ModelError | 统一错误 |
| ProviderState | 供应商专有续接数据 |

QMP 是内部 TypeScript 与运行时 Schema 契约。

P0 不需要将 QMP 实现为独立网络 RPC 协议。

---

## 8. 协议转换拓扑

```mermaid
flowchart LR
    Chat["OpenAI Chat Completions"]
    Responses["OpenAI Responses"]
    Claude["Claude Messages"]
    Gemini["Gemini GenerateContent"]

    QMP["QorkBot Model Protocol"]

    Chat <--> QMP
    Responses <--> QMP
    Claude <--> QMP
    Gemini <--> QMP

    Runtime["Agent Runtime"]

    Runtime <--> QMP

    classDef external fill:#64748b15,stroke:#64748b
    classDef canonical fill:#0d948815,stroke:#0d9488

    class Chat,Responses,Claude,Gemini external
    class QMP canonical
```

禁止使用以下结构：

```text
OpenAI → Claude
OpenAI → Gemini
Claude → Gemini
Gemini → Responses
```

统一使用：

```text
Source Protocol
       ↓
Canonical Protocol
       ↓
Target Protocol
```

通过中心协议避免随着供应商增加而产生大量两两转换实现。

---

## 9. Internal Message Model

```typescript
type MessageRole =
  | "system"
  | "developer"
  | "user"
  | "assistant"
  | "tool";

interface ModelMessage {
  id: string;
  role: MessageRole;
  content: ContentPart[];
  providerStateRef?: string;
}
```

内部消息采用有序 ContentPart 数组。

不采用单一 content: string 作为统一结构。

---

## 10. Content Parts

```typescript
type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

type MediaSource =
  | {
      type: "asset";
      assetId: string;
    }
  | {
      type: "inline";
      mediaType: string;
      data: string;
    }
  | {
      type: "url";
      url: string;
    };

type ContentPart =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "image";
      source: MediaSource;
    }
  | {
      type: "audio";
      source: MediaSource;
    }
  | {
      type: "video";
      source: MediaSource;
    }
  | {
      type: "file";
      source: MediaSource;
      name?: string;
    }
  | {
      type: "reasoning_summary";
      text: string;
    }
  | {
      type: "tool_call";
      call: ToolCall;
    }
  | {
      type: "tool_result";
      result: ToolResult;
    }
  | {
      type: "refusal";
      text?: string;
      reason?: string;
    };
```

原则：

- 保留 ContentPart 原始顺序。
- 支持多模态内容扩展。
- 不要求所有供应商支持所有 ContentPart。
- 不支持的能力必须明确拒绝或执行已声明的降级策略。
- URL 类型资源不得绕过媒体访问策略。
- 推理摘要与供应商私有续接数据分离。
- 不将隐藏推理内容作为普通用户消息暴露。

---

## 11. ModelRequest

```typescript
interface ModelRequest {
  protocolVersion: "1";

  requestId: string;

  invocationId: string;

  model: string;

  messages: ModelMessage[];

  tools?: ToolDefinition[];

  toolChoice?: ToolChoice;

  generation?: GenerationConfig;

  reasoning?: ReasoningConfig;

  responseFormat?: ResponseFormat;

  requiredCapabilities?: ModelCapability[];

  providerOptions?: ProviderOptions;
}
```

model 字段使用 QorkBot Logical Model ID。

Agent Runtime 不需要知道：

- Upstream Model ID。
- API Base URL。
- API Key。
- Protocol ID。
- Channel ID。

这些信息由 Model Gateway 在路由阶段解析。

---

## 12. GenerationConfig

```typescript
interface GenerationConfig {
  maxOutputTokens?: number;

  temperature?: number;

  topP?: number;

  topK?: number;

  stopSequences?: string[];

  seed?: number;
}
```

GenerationConfig 表示统一参数语义。

Adapter 负责检查目标供应商和模型是否支持对应参数。

不能假设相同名称的参数在不同供应商中具有完全一致的行为。

---

## 13. ReasoningConfig

```typescript
interface ReasoningConfig {
  mode: "auto" | "enabled" | "disabled";

  effort?:
    | "minimal"
    | "low"
    | "medium"
    | "high"
    | "max";

  budgetTokens?: number;

  includeSummary?: boolean;
}
```

ReasoningConfig 表示调用方意图。

具体映射由 Adapter 和模型能力决定。

不允许：

- 将不兼容的 reasoning effort 强行映射。
- 伪造供应商推理签名。
- 将所有供应商推理数据转换为纯文本。
- 将私有推理数据暴露至公共 SSE 或日志。

---

## 14. ResponseFormat

```typescript
type ResponseFormat =
  | {
      type: "text";
    }
  | {
      type: "json";
    }
  | {
      type: "json_schema";
      name: string;
      schema: Record<string, JsonValue>;
      strict?: boolean;
    };
```

Structured Output 需要考虑：

- 不同 JSON Schema 子集。
- strict 模式支持情况。
- Schema 复杂度限制。
- Schema 转换损失。
- 模型拒绝响应。
- 输出截断。

不能将普通 JSON 输出宣称为严格 Schema 保证。

---

## 15. ModelResponse

```typescript
interface ModelResponse {
  requestId: string;

  invocationId: string;

  model: string;

  message: ModelMessage;

  finishReason: FinishReason;

  usage?: ModelUsage;

  providerStateRef?: string;
}
```

---

## 16. FinishReason

```typescript
type FinishReason =
  | "stop"
  | "length"
  | "tool_calls"
  | "content_filter"
  | "refusal"
  | "continuation_required"
  | "cancelled"
  | "error"
  | "unknown";
```

原始供应商结束原因由内部诊断数据保留。

不允许将未知结束原因直接转换为 stop。

---

# Part IV — Tool Calling

## 17. 统一工具协议

```typescript
interface ToolDefinition {
  name: string;

  description?: string;

  inputSchema: Record<string, JsonValue>;

  strict?: boolean;
}

interface ToolCall {
  id: string;

  name: string;

  arguments: Record<string, JsonValue>;
}

interface ToolResult {
  callId: string;

  content: ContentPart[];

  isError: boolean;
}

type ToolChoice =
  | { type: "auto" }
  | { type: "none" }
  | { type: "required" }
  | {
      type: "specific";
      name: string;
    };
```

ToolCall.id 使用 QorkBot 内部唯一标识。

供应商原始 Tool Call ID 由 Provider State 维护映射。

---

## 18. 工具协议映射

| QMP | OpenAI Chat | OpenAI Responses | Claude | Gemini |
|---|---|---|---|---|
| ToolDefinition | tools | tools | tools | functionDeclarations |
| ToolCall | tool_calls | function_call | tool_use | functionCall |
| ToolResult | tool message | function_call_output | tool_result | functionResponse |
| ToolCall ID | id | call_id | id | id 或内部关联映射 |
| Tool Arguments | JSON String | JSON String | Object | Object |
| Tool Schema | parameters | parameters | input_schema | parameters / parametersJsonSchema |

不同版本和模型的实际支持情况由 Adapter 验证。

Gemini 返回的函数调用未必包含可直接使用的唯一 ID。

缺少供应商 ID 时，由 Adapter 结合消息位置、调用顺序及内部 ID 建立稳定映射。

不能仅使用工具名称关联工具结果。

---

## 19. 工具调用执行流程

```mermaid
sequenceDiagram
    participant Runtime
    participant ModelGateway
    participant Provider
    participant Governance
    participant Execution

    Runtime->>ModelGateway: ModelRequest
    ModelGateway->>Provider: Encoded Request

    Provider-->>ModelGateway: Tool Call
    ModelGateway-->>Runtime: Canonical ToolCall

    Runtime->>Governance: Authorize ToolCall

    alt Allowed
        Governance-->>Runtime: Allow
        Runtime->>Execution: Governed Execution
        Execution-->>Runtime: ToolResult
    else Denied
        Governance-->>Runtime: Deny
    end

    Runtime->>ModelGateway: Next ModelRequest
    ModelGateway->>Provider: Encoded ToolResult
    Provider-->>ModelGateway: Model Response
    ModelGateway-->>Runtime: Canonical Response
```

Model Gateway 只负责 ToolCall 转换。

所有工具调用均由 Agent Runtime 接收并经过 Governance。

默认不启用供应商内置的远程工具执行能力。

---

# Part V — Provider State

## 20. 供应商专有状态

外部协议之间并非完全无损兼容。

以下信息需要单独保存：

- OpenAI Responses Reasoning Items。
- OpenAI Responses Encrypted Content。
- OpenAI Response ID。
- OpenAI Function Call ID。
- Claude Thinking Blocks。
- Claude Thinking Signature。
- Claude Tool Use ID。
- Gemini Thought Signature。
- Gemini Function Call 元数据。
- Gemini 原始 ContentPart 顺序。
- 供应商特有的续接 Token。

这些信息不直接进入普通公共消息协议。

---

## 21. ProviderState Contract

```typescript
interface ProviderState {
  id: string;

  botId: string;

  invocationId: string;

  contextVersion: number;

  channelId: string;

  channelRevision: number;

  protocol: ProtocolId;

  upstreamModel: string;

  upstreamResponseId?: string;

  historyDigest?: string;

  payload: JsonValue;

  createdAt: number;

  expiresAt?: number;
}
```

payload 是由对应 Adapter 校验和解释的专有数据。

Agent Runtime 不解析 payload。

---

## 22. Provider State 管理原则

- Provider State 不属于公共消息。
- Provider State 不属于用户可编辑内容。
- Provider State 不作为独立 Session。
- Provider State 不具有对话权威性。
- 与 Bot、Context Version、Invocation 关联。
- 必须保持原始签名及所需内容顺序。
- 不跨供应商盲目复用。
- 不写入普通日志。
- 不通过公共 SSE 暴露。
- 根据敏感性进行加密存储。
- Bot Reset 或 Delete 时按策略清理。
- Context Compaction 时进行兼容性检查。

QorkBot 自身的 Conversation 仍然是唯一权威对话来源。

---

## 23. 跨供应商续接

```mermaid
flowchart TD
    Start["Next Model Invocation"]

    Compatible{"Provider State Compatible?"}

    Replay["Replay Provider State"]

    Portable{"Canonical History Portable?"}

    Rebuild["Rebuild From Canonical History"]

    Denied["Reject Incompatible Continuation"]

    Invoke["Invoke Target Provider"]

    Start --> Compatible

    Compatible -->|Yes| Replay
    Compatible -->|No| Portable

    Portable -->|Yes| Rebuild
    Portable -->|No| Denied

    Replay --> Invoke
    Rebuild --> Invoke
```

兼容性判断至少考虑：

- Protocol。
- Provider。
- Upstream Model。
- Channel Revision。
- 凭证与供应商项目作用域。
- Context Version。
- 历史消息完整性。
- Provider State 的有效期。
- 供应商实际续接要求。

P0 优先在同一模型工具调用循环中保持 Channel Affinity。

---

# Part VI — Unified Streaming

## 24. 内部流式事件

所有供应商响应统一转换为：

AsyncIterable<ModelEvent>

内部不直接使用 OpenAI SSE 格式。

```typescript
interface ModelEventBase {
  invocationId: string;

  sequence: number;

  timestamp: number;
}

type ModelEvent = ModelEventBase & (
  | {
      type: "response.started";
      responseId: string;
    }
  | {
      type: "content.started";
      partId: string;
      partType: string;
    }
  | {
      type: "text.delta";
      partId: string;
      text: string;
    }
  | {
      type: "reasoning_summary.delta";
      partId: string;
      text: string;
    }
  | {
      type: "tool_call.started";
      callId: string;
      name: string;
    }
  | {
      type: "tool_call.arguments.delta";
      callId: string;
      delta: string;
    }
  | {
      type: "tool_call.completed";
      call: ToolCall;
    }
  | {
      type: "content.completed";
      partId: string;
      content: ContentPart;
    }
  | {
      type: "usage.updated";
      usage: ModelUsage;
    }
  | {
      type: "response.completed";
      response: ModelResponse;
    }
  | {
      type: "response.failed";
      error: ModelError;
    }
  | {
      type: "response.cancelled";
    }
);
```

非流式上游响应也通过相同事件契约返回。

---

## 25. 流式转换映射

| QMP Event | OpenAI Chat | OpenAI Responses | Claude | Gemini |
|---|---|---|---|---|
| response.started | 首个有效 Chunk | response.created | message_start | 首个有效响应 |
| text.delta | delta.content | response.output_text.delta | text_delta | parts.text |
| tool_call.started | tool_calls 初始化 | function_call item | content_block_start | functionCall |
| tool_call.arguments.delta | function.arguments | function_call_arguments.delta | input_json_delta | 参数增量或完整对象 |
| tool_call.completed | 聚合并校验 | function_call 完成事件 | content_block_stop | 完整函数调用 |
| usage.updated | usage | response usage | message usage | usageMetadata |
| response.completed | finish_reason + 流结束 | response.completed | message_stop | 合法结束 |
| response.failed | error / 异常结束 | failed / error | error | error |

该表为语义映射。

具体事件名称、增量格式和终止条件由各 Adapter 按协议版本实现。

---

## 26. Streaming Pipeline

```mermaid
flowchart LR
    Upstream["Upstream Stream"]

    Parser["Transport Parser"]

    Decoder["Protocol Decoder"]

    Accumulator["Event Accumulator"]

    Validator["Event Validator"]

    Normalizer["Canonical Event Normalizer"]

    Consumer["Agent Runtime"]

    Upstream --> Parser
    Parser --> Decoder
    Decoder --> Accumulator
    Accumulator --> Validator
    Validator --> Normalizer
    Normalizer --> Consumer
```

---

## 27. Streaming Invariants

- 每次成功启动的调用具有明确的 Invocation ID。
- Sequence 单调递增。
- 每个 ContentPart 具有稳定 ID。
- 每个 ToolCall 具有稳定 ID。
- 允许多个工具调用交错生成。
- 不要求一个网络 Chunk 对应一个完整事件。
- 不允许执行未完成的 ToolCall。
- ToolCall 完成前必须通过 JSON 解析和 Schema 校验。
- 每次调用只能产生一个终态事件。
- 流意外中断不得伪装为成功结束。
- 消费者取消时向上游传播 AbortSignal。
- 实现有界缓冲区与背压。
- 限制 SSE Frame、工具参数和响应体大小。

---

# Part VII — Protocol Adapter Architecture

## 28. Adapter Registry

```mermaid
flowchart TB
    Registry["Protocol Registry"]

    subgraph Builtin["Built-in Adapters"]
        A["openai-chat"]
        B["openai-responses"]
        C["anthropic-messages"]
        D["google-generate-content"]
    end

    subgraph Future["Future Extensions"]
        E["google-interactions"]
        F["Local Model Protocol"]
        G["Custom Protocol Adapter"]
    end

    Registry --> A
    Registry --> B
    Registry --> C
    Registry --> D

    Registry -.-> E
    Registry -.-> F
    Registry -.-> G
```

Adapter 通过 Cordis 插件或启动阶段注册。

渠道配置不能自动加载任意第三方代码。

---

## 29. Protocol ID

```typescript
type ProtocolId =
  | "openai-chat"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generate-content";
```

P0 使用内置协议集合。

后续可演进为具备版本约束的扩展协议注册表。

---

## 30. ProtocolAdapter Interface

```typescript
interface ProtocolAdapter {
  readonly id: ProtocolId;

  readonly version: string;

  validateConfig(
    config: unknown
  ): AdapterConfig;

  validateCompatibility(
    request: ModelRequest,
    context: AdapterContext
  ): CompatibilityResult;

  encodeRequest(
    request: ModelRequest,
    context: AdapterContext
  ): EncodedRequest;

  decodeResponse(
    response: TransportResponse,
    context: AdapterContext
  ): ModelResponse;

  decodeStream(
    stream: AsyncIterable<TransportFrame>,
    context: AdapterContext
  ): AsyncIterable<ModelEvent>;

  decodeError(
    error: unknown,
    context: AdapterContext
  ): ModelError;
}
```

Adapter 不直接访问数据库。

Adapter 不直接读取 Secret。

Adapter 不决定渠道路由。

Adapter 不执行网络请求。

Adapter 不执行工具。

---

## 31. Inbound Protocol Adapter

如果 QorkBot 对外提供多协议兼容 API，则单独定义 Inbound Adapter。

```typescript
interface InboundProtocolAdapter {
  readonly id: ProtocolId;

  decodeRequest(
    request: unknown
  ): CanonicalApiRequest;

  encodeResponse(
    response: ModelResponse
  ): JsonValue;

  encodeStream(
    events: AsyncIterable<ModelEvent>
  ): AsyncIterable<EncodedFrame>;

  encodeError(
    error: ModelError
  ): JsonValue;
}
```

Inbound Adapter 与 Outbound Adapter 共享协议 Schema 和纯转换函数。

但不强制使用同一个实现对象。

原因：

- 客户端请求与上游请求具有不同的信任边界。
- 客户端响应与上游响应具有不同的错误语义。
- 两者的能力支持范围可能不同。
- 不是所有字段都可以双向无损转换。

---

## 32. 双向协议转换

```mermaid
flowchart LR
    Client["External Client"]

    Inbound["Inbound Adapter"]

    QMP1["Canonical Request"]

    Admission["Gateway Admission"]

    Runtime["Agent Runtime / Model Service"]

    QMP2["Canonical Model Request"]

    Outbound["Outbound Adapter"]

    Provider["Upstream Provider"]

    Client --> Inbound
    Inbound --> QMP1
    QMP1 --> Admission
    Admission --> Runtime
    Runtime --> QMP2
    QMP2 --> Outbound
    Outbound --> Provider

    Provider -.-> Outbound
    Outbound -.-> Runtime
    Runtime -.-> Inbound
    Inbound -.-> Client
```

示例：

```text
Claude Client
      ↓
Claude Inbound Adapter
      ↓
QMP
      ↓
Gateway Admission
      ↓
Model Gateway
      ↓
OpenAI Responses Outbound Adapter
      ↓
OpenAI Provider
```

外部协议客户端不因此获得直接修改 Bot 历史的权限。

---

## 33. Bot-only 与外部协议兼容

QorkBot v0.13 采用 Bot-only 领域模型。

因此需要区分：

### Bot API

- 使用 Bot 的权威对话。
- 经过 Bot Admission。
- 遵守 Bot Ownership。
- 同一个 Bot 串行处理 Run。
- 不接受客户端直接覆盖完整历史。
- 由 Gateway 管理上下文与工具执行。

### Model Proxy API（可选）

- 提供独立的无状态模型请求代理。
- 使用客户端提交的消息作为本次请求输入。
- 不修改任何 Bot Conversation。
- 不隐式创建 Session。
- 不自动执行本地工具。
- 仍经过身份认证、预算和模型调用治理。

P0 建议优先实现内部 Model Service 和 Bot API。

完整的外部多协议 Model Proxy 可以在后续阶段开放。

---

# Part VIII — Channel Architecture

## 34. 核心领域实体

Model Gateway 包含以下实体：

| Entity | Responsibility |
|---|---|
| Protocol Adapter | 外部协议实现 |
| Channel | 上游访问配置 |
| Channel Revision | 渠道不可变配置版本 |
| Credential | 上游认证凭证 |
| Logical Model | 内部统一模型标识 |
| Channel Model | 渠道模型映射 |
| Capability Profile | 模型能力 |
| Routing Policy | 路由规则 |
| Channel Health | 渠道运行状态 |
| Model Invocation | 逻辑模型调用 |
| Model Attempt | 实际上游请求尝试 |
| Usage Record | 用量与费用记录 |

---

## 35. 领域关系

```mermaid
erDiagram
    CHANNEL ||--o{ CHANNEL_REVISION : versions
    CREDENTIAL ||--o{ CHANNEL_REVISION : authenticates
    CHANNEL_REVISION ||--o{ CHANNEL_MODEL : exposes
    LOGICAL_MODEL ||--o{ CHANNEL_MODEL : maps
    CHANNEL_MODEL ||--|| CAPABILITY_PROFILE : declares
    LOGICAL_MODEL ||--o{ ROUTING_POLICY : routes
    CHANNEL ||--o| CHANNEL_HEALTH : tracks
    MODEL_INVOCATION ||--o{ MODEL_ATTEMPT : attempts
    CHANNEL_REVISION ||--o{ MODEL_ATTEMPT : serves
    MODEL_ATTEMPT ||--o| USAGE_RECORD : accounts
```

---

## 36. Channel

Channel 表示一个独立的上游访问渠道。

一个渠道包含：

- Base URL。
- Protocol。
- Authentication。
- Credential Reference。
- 模型映射。
- 超时配置。
- 并发限制。
- 重试策略。
- 优先级。
- 权重。
- 启用状态。
- 健康状态。

相同供应商可以拥有多个 Channel。

相同 Base URL 可以通过不同协议创建独立 Channel。

---

## 37. Channel Contract

```typescript
interface Channel {
  id: string;

  name: string;

  protocol: ProtocolId;

  providerLabel: string;

  baseUrl: string;

  credentialRef?: string;

  enabled: boolean;

  priority: number;

  weight: number;

  timeoutMs: number;

  maxConcurrentRequests: number;

  retryPolicy: RetryPolicy;

  revision: number;

  createdAt: number;

  updatedAt: number;
}
```

providerLabel 用于展示和诊断。

不得使用 providerLabel 代替 Protocol ID 进行协议判断。

---

## 38. Channel Revision

```typescript
interface ChannelRevision {
  channelId: string;

  revision: number;

  protocol: ProtocolId;

  baseUrl: string;

  credentialRef?: string;

  adapterConfig: AdapterConfig;

  createdAt: number;
}
```

每次配置更新创建新 Revision。

正在运行的 Model Attempt 使用固定的配置快照。

新请求使用最新生效版本。

Credential 被紧急撤销时，不受普通快照保留机制限制。

---

## 39. 渠道配置示例

```yaml
channels:
  - id: openai-primary
    name: OpenAI Primary
    protocol: openai-responses
    baseUrl: https://api.openai.com/v1
    credentialRef: secret://openai-primary
    enabled: true
    priority: 100
    weight: 100

  - id: openai-compatible
    name: Compatible Provider
    protocol: openai-chat
    baseUrl: https://provider.example.com/v1
    credentialRef: secret://compatible-primary
    enabled: true
    priority: 50
    weight: 100

  - id: anthropic-primary
    name: Anthropic Primary
    protocol: anthropic-messages
    baseUrl: https://api.anthropic.com
    credentialRef: secret://anthropic-primary
    enabled: true
    priority: 100
    weight: 100

  - id: google-primary
    name: Google Primary
    protocol: google-generate-content
    baseUrl: https://generativelanguage.googleapis.com
    credentialRef: secret://google-primary
    enabled: true
    priority: 100
    weight: 100
```

配置文件仅作为初始导入或开发示例。

生产环境动态渠道以 SQLite 持久化记录为准。

API Key 不直接写入 YAML。

---

# Part IX — Model Catalog

## 40. Logical Model

Logical Model 是 QorkBot 内部使用的统一模型 ID。

例如：

```text
qork/general
qork/reasoning
qork/vision
qork/fast
qork/coding
```

这些属于模型别名，不是供应商真实模型名称。

---

## 41. 模型映射结构

```mermaid
flowchart LR
    Runtime["Agent Runtime"]

    Logical["qork/general"]

    A["Channel A"]
    B["Channel B"]
    C["Channel C"]

    M1["OpenAI Upstream Model"]
    M2["Claude Upstream Model"]
    M3["Gemini Upstream Model"]

    Runtime --> Logical

    Logical --> A
    Logical --> B
    Logical --> C

    A --> M1
    B --> M2
    C --> M3
```

不同模型映射是否允许自动切换，由 Routing Policy 决定。

不能因为模型属于同一个 Logical Model 就认为其能力和行为完全相同。

---

## 42. Model Contracts

```typescript
interface LogicalModel {
  id: string;

  name: string;

  enabled: boolean;

  requiredCapabilities: ModelCapability[];
}

interface ChannelModel {
  id: string;

  channelId: string;

  channelRevision: number;

  logicalModelId: string;

  upstreamModelId: string;

  enabled: boolean;

  priority: number;

  weight: number;

  capabilities: CapabilityProfile;
}
```

---

## 43. Capability Profile

```typescript
type ModelCapability =
  | "text"
  | "image_input"
  | "audio_input"
  | "video_input"
  | "file_input"
  | "tool_calling"
  | "parallel_tool_calls"
  | "structured_output"
  | "strict_json_schema"
  | "reasoning"
  | "reasoning_summary"
  | "streaming"
  | "provider_state_replay";

interface CapabilityProfile {
  supported: ModelCapability[];

  contextWindow?: number;

  maxOutputTokens?: number;

  supportedParameters: string[];

  source: "manual" | "adapter" | "discovery";

  verifiedAt?: number;
}
```

能力信息来源：

- Adapter 默认能力。
- 模型能力配置。
- 管理员配置。
- 供应商模型发现。
- 实际兼容性验证。

模型列表发现不能自动证明模型支持全部能力。

---

# Part X — Channel Router

## 44. 路由架构

```mermaid
flowchart TD
    Request["ModelRequest"]

    Resolve["Resolve Logical Model"]

    Candidates["Collect Channel Candidates"]

    Enabled["Enabled Filter"]

    Capability["Capability Filter"]

    Policy["Governance Filter"]

    Health["Health Filter"]

    Affinity["Provider State Affinity"]

    Capacity["Concurrency Filter"]

    Rank["Priority and Weight"]

    Select["Select Channel Revision"]

    Invoke["Model Invoker"]

    Request --> Resolve
    Resolve --> Candidates
    Candidates --> Enabled
    Enabled --> Capability
    Capability --> Policy
    Policy --> Health
    Health --> Affinity
    Affinity --> Capacity
    Capacity --> Rank
    Rank --> Select
    Select --> Invoke
```

如果没有符合要求的渠道，返回明确的 NoAvailableChannel 错误。

不得静默移除请求所需的模型能力。

---

## 45. 路由策略

| Strategy | Responsibility | Phase |
|---|---|---|
| fixed | 固定渠道 | P0 |
| priority | 优先级路由 | P0 |
| weighted | 同优先级加权选择 | P0 |
| failover | 故障转移 | P0 |
| round_robin | 轮询 | P1 |
| least_latency | 最低延迟 | P1 |
| least_cost | 最低成本 | P1 |

---

## 46. RoutingPolicy

```typescript
interface RoutingPolicy {
  id: string;

  logicalModelId: string;

  strategy:
    | "fixed"
    | "priority"
    | "weighted";

  fixedChannelId?: string;

  allowFailover: boolean;

  allowCrossProviderFailover: boolean;

  maxAttempts: number;

  preserveChannelAffinity: boolean;
}
```

默认：

- Priority 优先。
- 同优先级按 Weight 选择。
- 默认保留工具调用循环中的 Channel Affinity。
- 默认禁止跨供应商无条件切换。

---

# Part XI — Reliability

## 47. Model Invocation 与 Model Attempt

```mermaid
flowchart TD
    Invocation["Model Invocation"]

    A1["Attempt 1 · Channel A"]
    A2["Attempt 2 · Channel B"]
    A3["Attempt 3 · Channel C"]

    Completed["Invocation Completed"]
    Failed["Invocation Failed"]

    Invocation --> A1

    A1 -->|Success| Completed
    A1 -->|Retryable and Eligible| A2

    A2 -->|Success| Completed
    A2 -->|Retryable and Eligible| A3

    A3 -->|Success| Completed
    A3 -->|Failure| Failed
```

Model Invocation：

一次逻辑模型调用。

Model Attempt：

一次实际发送至上游的请求。

一次 Invocation 可以对应多个 Attempt。

所有 Attempt 均独立记录：

- Channel Revision。
- Upstream Model。
- 开始时间。
- 请求结果。
- Token Usage。
- 可能产生的费用。
- 上游请求 ID。

---

## 48. 重试与故障转移

| Condition | Default Action |
|---|---|
| Connection Failure | 条件重试 |
| HTTP 429 | 尊重 Retry-After，条件切换 |
| HTTP 500/502/503/504 | 条件重试 |
| HTTP 401/403 | 停止使用异常渠道并告警 |
| Invalid Request | 不重试 |
| Unsupported Capability | 不重试 |
| Content Filter / Refusal | 不通过换渠道规避 |
| Provider State Invalid | 检查是否允许安全重建 |
| Stream Interrupted | 标记失败或部分响应 |
| User Cancelled | 不重试 |

必须区分：

- Confirmed Not Sent。
- Sent。
- Response Started。
- Output Committed。
- Unknown。

请求可能已经被供应商接受时，重试可能产生重复费用。

P0 仅允许在未提交可见输出、未产生不可逆副作用且符合重试策略时自动切换。

流式内容一旦提交至 Runtime 或客户端，不得将另一渠道的响应直接拼接到原响应。

---

## 49. Channel Health

```mermaid
stateDiagram-v2
    [*] --> Unknown

    Unknown --> Healthy: Probe Success
    Unknown --> Unhealthy: Probe Failure

    Healthy --> Degraded: Failure Threshold
    Healthy --> RateLimited: HTTP 429

    Degraded --> Healthy: Recovery
    Degraded --> Unhealthy: Repeated Failures

    RateLimited --> Unknown: Cooldown Expired
    Unhealthy --> Unknown: Retry Probe
```

Channel Health 与 Channel Administrative State 分离。

Administrative State：

- Enabled。
- Disabled。
- Deleted。

Health State：

- Unknown。
- Healthy。
- Degraded。
- RateLimited。
- Unhealthy。

Disabled 渠道不参与新请求路由。

---

# Part XII — Web UI Management

## 50. Web UI 信息架构

```text
QorkBot Web UI
│
├── Overview
│
├── Bots
│
├── Model Gateway
│   ├── Overview
│   ├── Channels
│   │   ├── Channel List
│   │   ├── Create Channel
│   │   ├── Edit Channel
│   │   ├── Model Mapping
│   │   ├── Connection Test
│   │   └── Health Status
│   │
│   ├── Models
│   │   ├── Logical Models
│   │   ├── Model Mappings
│   │   └── Capabilities
│   │
│   ├── Routing
│   │   ├── Routing Policies
│   │   ├── Priorities
│   │   └── Failover
│   │
│   ├── Credentials
│   │
│   ├── Usage
│   │   ├── Requests
│   │   ├── Tokens
│   │   └── Costs
│   │
│   └── Logs
│
└── Settings
```

---

## 51. 渠道管理界面

```text
┌─────────────────────────────────────────────────────────────┐
│ Model Gateway                                               │
├─────────────┬───────────────────────────────────────────────┤
│ Overview    │ Channels                       + Add Channel   │
│ Channels    │                                               │
│ Models      │ Total: 4    Healthy: 3    Unhealthy: 1         │
│ Routing     │                                               │
│ Credentials │ Name       Protocol     Status       Priority │
│ Usage       │ ───────────────────────────────────────────── │
│ Logs        │ OpenAI     Responses    Healthy       100     │
│             │ Claude     Messages     Healthy       100     │
│             │ Gemini     Generate     Healthy       100     │
│             │ Custom     Chat         Unhealthy      50     │
│             │                                               │
│             │ [Edit] [Test] [Disable] [Delete]              │
└─────────────┴───────────────────────────────────────────────┘
```

渠道列表展示：

- 渠道名称。
- 协议类型。
- 供应商。
- Base URL。
- 启用状态。
- 健康状态。
- 优先级。
- 权重。
- 模型数量。
- 请求数量。
- 平均延迟。
- 错误率。
- 最近检测时间。

---

## 52. 创建渠道界面

```text
┌───────────────────────────────────────────────┐
│ Create Channel                                │
├───────────────────────────────────────────────┤
│ Channel Name                                  │
│ [ OpenAI Primary                          ]   │
│                                               │
│ Protocol                                      │
│ [ OpenAI Responses                       v]   │
│                                               │
│ Base URL                                      │
│ [ https://api.openai.com/v1                ]   │
│                                               │
│ Authentication                                │
│ [ API Key                                v]   │
│                                               │
│ API Key                                       │
│ [ •••••••••••••••••••••••••               ]   │
│                                               │
│ Priority               Weight                 │
│ [ 100       ]          [ 100              ]   │
│                                               │
│ Timeout                Max Concurrency        │
│ [ 120000 ms ]          [ 5                ]   │
│                                               │
│ Enabled                       [ ON ]          │
│                                               │
│ [ Test Connection ]       [ Save Channel ]    │
└───────────────────────────────────────────────┘
```

切换 Protocol 时：

- 加载对应 Adapter 配置 Schema。
- 自动填充默认 Base URL。
- 显示对应认证方式。
- 显示对应 API Version。
- 显示协议专有选项。
- 校验必填字段。
- 清理不再适用的配置。

UI 不需要针对每一个供应商实现完整独立页面。

---

## 53. 模型映射管理界面

```text
┌──────────────────────────────────────────────────────┐
│ Model Mapping                                        │
├──────────────────────────────────────────────────────┤
│ Logical Model: qork/general                          │
│                                                      │
│ Channel       Upstream Model     Priority    Enabled │
│ ──────────────────────────────────────────────────── │
│ OpenAI        model-a               100       Yes    │
│ Claude        model-b                90       Yes    │
│ Gemini        model-c                80       Yes    │
│                                                      │
│ Capabilities                                         │
│ [x] Text                                             │
│ [x] Tool Calling                                     │
│ [x] Streaming                                        │
│ [x] Image Input                                      │
│ [ ] Audio Input                                      │
│                                                      │
│ [ Add Mapping ]               [ Save ]               │
└──────────────────────────────────────────────────────┘
```

管理员可以：

- 创建 Logical Model。
- 手动添加上游模型。
- 从渠道发现模型。
- 创建或删除模型映射。
- 配置模型能力。
- 调整模型优先级。
- 设置渠道权重。
- 启用或停用模型。

---

## 54. 管理面架构

```mermaid
flowchart LR
    Web["Web UI"]

    SDK["QorkBot SDK"]

    Admin["Model Admin API"]

    Auth["Admin Authorization"]

    Service["Channel Management Service"]

    Validator["Configuration Validator"]

    Store["Gateway Store"]

    DB[("SQLite")]

    Registry["Runtime Registry"]

    Web --> SDK
    SDK --> Admin

    Admin --> Auth
    Auth --> Service

    Service --> Validator
    Validator --> Store

    Store --> DB
    Store --> Registry
```

Web UI 不直接访问上游供应商。

Web UI 不直接读取 SQLite。

Web UI 不直接读取已保存的 API Key。

Web UI 不直接修改 Gateway 运行时对象。

所有管理操作通过 Admin API 完成。

---

## 55. 动态配置更新流程

```mermaid
sequenceDiagram
    participant WebUI
    participant AdminAPI
    participant Registry
    participant Store
    participant Runtime

    WebUI->>AdminAPI: Update Channel + Expected Revision

    AdminAPI->>AdminAPI: Authenticate and Validate
    AdminAPI->>Registry: Prepare New Configuration
    Registry-->>AdminAPI: Validated Snapshot

    AdminAPI->>Store: Transactional Update
    Store-->>AdminAPI: Commit New Revision

    AdminAPI->>Registry: Publish Snapshot
    Registry-->>Runtime: New Configuration Available

    AdminAPI-->>WebUI: Updated Channel Revision
```

要求：

- 配置更新不需要重启 Gateway。
- 使用 Expected Revision 避免并发覆盖。
- 先完成配置校验，再持久化。
- 持久化成功后原子替换运行时 Snapshot。
- 数据库是配置权威来源。
- Snapshot 发布失败时标记 Registry 不可用并重新加载。
- 不允许数据库配置与运行时配置长期不一致。
- 已开始的请求继续使用原有合法 Snapshot。
- 紧急凭证撤销和安全停用可以阻止后续调用。

---

# Part XIII — Admin API

## 56. Channel API

| Method | Endpoint | Responsibility |
|---|---|---|
| GET | /api/admin/model-gateway/channels | List Channels |
| POST | /api/admin/model-gateway/channels | Create Channel |
| GET | /api/admin/model-gateway/channels/:id | Get Channel |
| PATCH | /api/admin/model-gateway/channels/:id | Update Channel |
| DELETE | /api/admin/model-gateway/channels/:id | Delete Channel |
| POST | /api/admin/model-gateway/channels/:id/test | Test Connection |
| POST | /api/admin/model-gateway/channels/:id/enable | Enable Channel |
| POST | /api/admin/model-gateway/channels/:id/disable | Disable Channel |
| POST | /api/admin/model-gateway/channels/:id/discover | Discover Models |
| GET | /api/admin/model-gateway/channels/:id/health | Channel Health |

---

## 57. Model API

| Method | Endpoint |
|---|---|
| GET | /api/admin/model-gateway/models |
| POST | /api/admin/model-gateway/models |
| GET | /api/admin/model-gateway/models/:id |
| PATCH | /api/admin/model-gateway/models/:id |
| DELETE | /api/admin/model-gateway/models/:id |
| GET | /api/admin/model-gateway/mappings |
| POST | /api/admin/model-gateway/mappings |
| PATCH | /api/admin/model-gateway/mappings/:id |
| DELETE | /api/admin/model-gateway/mappings/:id |

---

## 58. Protocol API

| Method | Endpoint |
|---|---|
| GET | /api/admin/model-gateway/protocols |
| GET | /api/admin/model-gateway/protocols/:id |
| GET | /api/admin/model-gateway/protocols/:id/schema |

用于 Web UI 动态生成渠道配置表单。

返回内容：

- Protocol ID。
- Protocol Version。
- Display Name。
- Default Base URL。
- Authentication Types。
- Configuration Schema。
- Supported Features。

不允许通过该 API 上传或执行任意 Adapter 代码。

---

## 59. Credential API

| Method | Endpoint |
|---|---|
| GET | /api/admin/model-gateway/credentials |
| POST | /api/admin/model-gateway/credentials |
| PATCH | /api/admin/model-gateway/credentials/:id |
| DELETE | /api/admin/model-gateway/credentials/:id |
| POST | /api/admin/model-gateway/credentials/:id/rotate |
| POST | /api/admin/model-gateway/credentials/:id/revoke |

GET 接口只能返回：

- Credential ID。
- Name。
- Authentication Type。
- Status。
- Created At。
- Updated At。
- Masked Identifier。

不能返回完整密钥。

---

## 60. Usage API

| Method | Endpoint |
|---|---|
| GET | /api/admin/model-gateway/usage |
| GET | /api/admin/model-gateway/usage/models |
| GET | /api/admin/model-gateway/usage/channels |
| GET | /api/admin/model-gateway/usage/bots |
| GET | /api/admin/model-gateway/invocations |
| GET | /api/admin/model-gateway/invocations/:id |

---

# Part XIV — Persistence

## 61. SQLite Tables

```text
SQLite
│
├── model_channels
├── model_channel_revisions
├── model_credentials
├── logical_models
├── channel_models
├── model_capabilities
├── model_routing_policies
├── model_channel_health
├── model_invocations
├── model_attempts
├── model_usage_records
├── model_provider_states
└── model_admin_audit
```

如果 Gateway 已存在对应的 Invocation、Usage、Credential 或 Audit 表，应扩展并复用现有模型。

不得维护第二套权威记录。

---

## 62. Persistence Principles

- Gateway Store 是唯一数据库写入入口。
- Model Gateway 不创建独立 SQLite 数据库。
- 不创建独立数据库服务。
- Channel Revision 保持不可变。
- Model Attempt 关联实际使用的 Channel Revision。
- 历史调用记录不依赖最新 Channel 配置。
- 渠道删除优先采用逻辑删除。
- Provider State 关联原始 Model Invocation。
- 管理操作写入审计日志。
- SQLite Schema 通过 Gateway Migration 管理。

---

# Part XV — Usage and Accounting

## 63. ModelUsage

```typescript
interface ModelUsage {
  inputTokens?: number;

  outputTokens?: number;

  totalTokens?: number;

  cachedInputTokens?: number;

  cacheWriteTokens?: number;

  reasoningTokens?: number;

  source: "provider" | "estimated";

  completeness:
    | "complete"
    | "partial"
    | "unknown";
}
```

注意：

- 不同供应商 Token 统计口径可能不同。
- Reasoning Tokens 可能已经包含于 Output Tokens。
- Cached Tokens 可能是 Input Tokens 的子集。
- Usage Delta 可能是增量值，也可能是累计值。
- 不能简单将全部字段相加。
- 缺失统计字段不等于零。
- 估算值不得冒充供应商真实统计。

---

## 64. Cost Accounting

费用记录需要包含：

- Channel ID。
- Channel Revision。
- Logical Model。
- Upstream Model。
- Invocation ID。
- Attempt ID。
- Input Tokens。
- Output Tokens。
- Cache Tokens。
- Pricing Revision。
- Currency。
- Estimated Cost。
- Accounting Status。

模型费用统计复用 Gateway Budget Ledger。

失败的 Attempt 如果可能产生费用，也必须保留记录。

---

# Part XVI — Security Architecture

## 65. Trust Boundary

```mermaid
flowchart TB
    subgraph Client["Untrusted Client"]
        Browser["Web Browser"]
        External["External Client"]
    end

    subgraph Trusted["Trusted Control Plane"]
        Admin["Admin API"]
        Auth["Authorization"]
        Registry["Channel Registry"]
        Router["Channel Router"]
        Invoker["Model Invoker"]
        Secret["Secret Broker"]
        Transport["Controlled HTTP Transport"]
        Store["Gateway Store"]
    end

    subgraph Remote["External Providers"]
        Provider["Upstream Model API"]
    end

    subgraph Restricted["Restricted Execution"]
        Engine["Rust Engine"]
        Sandbox["Sandbox"]
    end

    Browser --> Admin
    External --> Auth
    Admin --> Auth
    Auth --> Registry

    Registry --> Store
    Router --> Invoker

    Invoker --> Secret
    Invoker --> Transport

    Transport --> Provider
```

Engine 和 Sandbox 不拥有模型渠道 API Key。

Model Gateway 的出站网络属于受控 Control Plane 网络。

这不改变 v0.13 中工具执行环境默认 Network None 的约束。

---

## 66. Credential Security

- API Key 统一由 Secret Broker 管理。
- SQLite 仅保存加密凭证及必要元数据。
- 加密主密钥与数据库分离。
- Web UI 密钥输入采用 Write-only 语义。
- 不在日志记录认证请求头。
- 不向公共 API 返回供应商密钥。
- 不允许 Adapter 自行读取任意宿主文件。
- 不允许模型工具访问 Credential Store。
- 支持凭证轮换。
- 支持紧急凭证撤销。
- 渠道配置快照仅保存凭证引用。

---

## 67. Endpoint Security

自定义 Base URL 必须经过安全校验。

默认要求：

- HTTPS。
- 禁止 URL 中包含用户凭证。
- 禁止访问未授权的宿主管理面。
- 禁止未授权私有网络和链路本地地址。
- 防止 SSRF。
- 校验实际连接目标。
- 防止 DNS Rebinding。
- 默认不跟随任意重定向。
- 不向不同 Origin 转发认证凭证。
- 限制 HTTP Request 和 Response 大小。
- 对模型发现与渠道测试应用相同网络策略。

本地模型服务如需访问私有地址，必须通过显式受控的管理员配置授权。

---

## 68. Governance Integration

所有模型请求必须经过：

```text
Agent Runtime
    ↓
Model Governance
    ↓
Budget Admission
    ↓
Channel Router
    ↓
Model Invoker
    ↓
Protocol Adapter
    ↓
Controlled HTTP Transport
```

Model Gateway 不允许：

- 绕过 Budget。
- 绕过模型访问策略。
- 绕过渠道网络策略。
- 绕过 Bot 的模型权限配置。
- 因为某个供应商拒绝响应而自动规避其安全限制。
- 在权限不明确时静默放行。

---

# Part XVII — Cordis Integration

## 69. Service Definition

```typescript
interface ModelGatewayService {
  invoke(
    request: ModelRequest,
    options: InvocationOptions
  ): AsyncIterable<ModelEvent>;

  listModels(): Promise<LogicalModel[]>;

  getCapabilities(
    model: string
  ): Promise<CapabilityProfile>;
}

interface InvocationOptions {
  botId?: string;

  runId?: string;

  signal?: AbortSignal;
}
```

Channel Management 使用独立的内部管理接口。

运行时 ModelGatewayService 不暴露 API Key 读取能力。

---

## 70. Cordis Plugin Composition

```mermaid
flowchart TB
    Kernel["Cordis Kernel"]

    StorePlugin["Store Plugin"]
    CorePlugin["Core Plugin"]
    ModelPlugin["Model Gateway Plugin"]
    AccessPlugin["Access Plugin"]

    ModelService["Model Gateway Service"]
    ChannelService["Channel Management"]
    ProtocolRegistry["Protocol Registry"]

    Runtime["Agent Runtime"]
    AdminAPI["Model Admin API"]

    Kernel --> StorePlugin
    Kernel --> CorePlugin
    Kernel --> ModelPlugin
    Kernel --> AccessPlugin

    ModelPlugin --> ModelService
    ModelPlugin --> ChannelService
    ModelPlugin --> ProtocolRegistry

    ModelService --> StorePlugin
    ChannelService --> StorePlugin

    Runtime --> ModelService
    AdminAPI --> ChannelService
```

建议 P0 使用单一 Model Gateway Cordis Plugin。

四种协议 Adapter 作为内部模块注册。

暂时不为每种协议创建独立进程或独立 npm 包。

---

# Part XVIII — Repository Structure

## 71. Gateway 目录调整

Model Gateway 替代原有 modules/model 下分散的供应商实现。

```text
QorkBot/
├── apps/
│   ├── web/
│   │   └── src/
│   │       └── features/
│   │           └── model-gateway/
│   │               ├── overview/
│   │               ├── channels/
│   │               ├── models/
│   │               ├── routing/
│   │               ├── credentials/
│   │               └── usage/
│   │
│   └── gateway/
│       ├── src/
│       │   ├── contracts/
│       │   │   └── model.ts
│       │   │
│       │   ├── modules/
│       │   │   ├── api/
│       │   │   │   ├── admin/
│       │   │   │   │   └── model-gateway/
│       │   │   │   └── protocols/
│       │   │   │
│       │   │   ├── model/
│       │   │   │   ├── index.ts
│       │   │   │   ├── service.ts
│       │   │   │   │
│       │   │   │   ├── protocol/
│       │   │   │   │   ├── message.ts
│       │   │   │   │   ├── content.ts
│       │   │   │   │   ├── request.ts
│       │   │   │   │   ├── response.ts
│       │   │   │   │   ├── event.ts
│       │   │   │   │   ├── tool.ts
│       │   │   │   │   ├── usage.ts
│       │   │   │   │   ├── error.ts
│       │   │   │   │   └── schemas.ts
│       │   │   │   │
│       │   │   │   ├── adapters/
│       │   │   │   │   ├── adapter.ts
│       │   │   │   │   ├── registry.ts
│       │   │   │   │   │
│       │   │   │   │   ├── openai-chat/
│       │   │   │   │   │   ├── index.ts
│       │   │   │   │   │   ├── encoder.ts
│       │   │   │   │   │   ├── decoder.ts
│       │   │   │   │   │   ├── stream.ts
│       │   │   │   │   │   └── schema.ts
│       │   │   │   │   │
│       │   │   │   │   ├── openai-responses/
│       │   │   │   │   │   ├── index.ts
│       │   │   │   │   │   ├── encoder.ts
│       │   │   │   │   │   ├── decoder.ts
│       │   │   │   │   │   ├── stream.ts
│       │   │   │   │   │   └── schema.ts
│       │   │   │   │   │
│       │   │   │   │   ├── anthropic-messages/
│       │   │   │   │   │   ├── index.ts
│       │   │   │   │   │   ├── encoder.ts
│       │   │   │   │   │   ├── decoder.ts
│       │   │   │   │   │   ├── stream.ts
│       │   │   │   │   │   └── schema.ts
│       │   │   │   │   │
│       │   │   │   │   └── google-generate-content/
│       │   │   │   │       ├── index.ts
│       │   │   │   │       ├── encoder.ts
│       │   │   │   │       ├── decoder.ts
│       │   │   │   │       ├── stream.ts
│       │   │   │   │       └── schema.ts
│       │   │   │   │
│       │   │   │   ├── channels/
│       │   │   │   │   ├── service.ts
│       │   │   │   │   ├── registry.ts
│       │   │   │   │   ├── snapshot.ts
│       │   │   │   │   ├── discovery.ts
│       │   │   │   │   └── health.ts
│       │   │   │   │
│       │   │   │   ├── catalog/
│       │   │   │   │   ├── models.ts
│       │   │   │   │   ├── mappings.ts
│       │   │   │   │   └── capabilities.ts
│       │   │   │   │
│       │   │   │   ├── routing/
│       │   │   │   │   ├── router.ts
│       │   │   │   │   ├── policy.ts
│       │   │   │   │   └── affinity.ts
│       │   │   │   │
│       │   │   │   ├── invocation/
│       │   │   │   │   ├── invoker.ts
│       │   │   │   │   ├── attempt.ts
│       │   │   │   │   ├── retry.ts
│       │   │   │   │   └── accumulator.ts
│       │   │   │   │
│       │   │   │   ├── transport/
│       │   │   │   │   ├── http.ts
│       │   │   │   │   ├── sse.ts
│       │   │   │   │   ├── json-stream.ts
│       │   │   │   │   └── endpoint-policy.ts
│       │   │   │   │
│       │   │   │   ├── provider-state/
│       │   │   │   │   ├── state.ts
│       │   │   │   │   ├── compatibility.ts
│       │   │   │   │   └── service.ts
│       │   │   │   │
│       │   │   │   └── usage/
│       │   │   │       ├── normalize.ts
│       │   │   │       └── accounting.ts
│       │   │   │
│       │   │   ├── governance/
│       │   │   ├── runtime/
│       │   │   └── store/
│       │   │
│       │   └── plugins/
│       │       └── model-gateway.ts
│       │
│       ├── migrations/
│       │
│       └── tests/
│           └── model/
│               ├── protocol/
│               ├── adapters/
│               ├── streaming/
│               ├── channels/
│               ├── routing/
│               ├── security/
│               └── fixtures/
│
└── packages/
    ├── gateway-contracts/
    │   └── src/
    │       └── model-gateway/
    │           ├── channels.ts
    │           ├── models.ts
    │           ├── routing.ts
    │           ├── credentials.ts
    │           └── usage.ts
    │
    └── sdk/
        └── src/
            └── model-gateway.ts
```

目录原则：

- QMP 仅存在于 Gateway 内部。
- contracts/model.ts 定义 Model Service 边界。
- protocol/ 是 QMP 数据结构的唯一实现来源。
- 公共 gateway-contracts 仅暴露管理 API 契约。
- 不将 Provider State 暴露给 SDK。
- 不在原生 Rust Engine 中实现模型协议转换。
- 不为尚未使用的能力提前创建大量空文件。

---

# Part XIX — Testing

## 72. Adapter Test Matrix

| Test | OpenAI Chat | Responses | Claude | Gemini |
|---|---|---|---|---|
| Text Input | Required | Required | Required | Required |
| Multi-turn | Required | Required | Required | Required |
| Streaming | Required | Required | Required | Required |
| Tool Calling | Required | Required | Required | Required |
| Parallel Tools | Capability | Capability | Capability | Capability |
| Tool Results | Required | Required | Required | Required |
| Image Input | Capability | Capability | Capability | Capability |
| Structured Output | Capability | Capability | Capability | Capability |
| Reasoning | Capability | Capability | Capability | Capability |
| Usage | Required | Required | Required | Required |
| Cancellation | Required | Required | Required | Required |
| Error Mapping | Required | Required | Required | Required |
| Provider State | Capability | Required | Required | Required |

Capability 表示针对支持该功能的模型或渠道进行验证。

---

## 73. 必须验证的场景

- 普通请求与流式请求语义一致性。
- 多个工具调用交错输出。
- JSON 参数跨 Chunk 分割。
- UTF-8 字符跨网络 Chunk 分割。
- 上游响应提前断开。
- 非法 SSE Frame。
- 未知供应商事件。
- Token Usage 累计与增量差异。
- Provider State 完整续接。
- 模型能力不兼容。
- 跨供应商切换失败。
- 渠道配置运行时更新。
- 渠道 Revision 并发更新。
- 凭证轮换与撤销。
- 失败请求的预算结算。
- 已提交流式输出后禁止透明重试。
- Web UI 与 Admin API 权限检查。
- Base URL 网络安全约束。

---

# Part XX — Implementation Roadmap

## 74. 实施阶段

```mermaid
flowchart LR
    P0A["P0-A<br/>Canonical Protocol"]

    P0B["P0-B<br/>Four Protocol Adapters"]

    P0C["P0-C<br/>Channel Registry and Router"]

    P0D["P0-D<br/>Admin API and Web UI"]

    P0E["P0-E<br/>Reliability and Acceptance"]

    P1["P1<br/>Advanced Model Gateway"]

    P0A --> P0B
    P0B --> P0C
    P0C --> P0D
    P0D --> P0E
    P0E --> P1
```

---

## 75. P0-A — Canonical Protocol

- QMP v1。
- Message。
- ContentPart。
- ModelRequest。
- ModelResponse。
- ModelEvent。
- ToolCall。
- ToolResult。
- ModelUsage。
- ModelError。
- Zod Schema。
- Mock Protocol Adapter。

---

## 76. P0-B — Protocol Adapters

- OpenAI Chat Completions。
- OpenAI Responses。
- Claude Messages。
- Gemini GenerateContent。
- Request Encoder。
- Response Decoder。
- Stream Normalizer。
- Tool Calling。
- Provider State。
- HTTP Transport。
- AbortSignal。

---

## 77. P0-C — Channel Routing

- Channel Registry。
- Channel Revision。
- Secret Broker 集成。
- Logical Model。
- Model Mapping。
- Capability Profile。
- Priority Routing。
- Weighted Routing。
- Conditional Failover。
- Channel Health。
- SQLite 持久化。

---

## 78. P0-D — Web UI Management

- 渠道列表。
- 创建渠道。
- 编辑渠道。
- 删除渠道。
- 渠道启用与停用。
- 模型发现。
- 模型映射。
- 动态配置表单。
- 渠道连接测试。
- 凭证管理。
- 用量统计。
- 基础健康状态。

---

## 79. P0-E — Release Readiness

- Protocol Fixture Tests。
- Streaming Tests。
- Provider State Tests。
- Security Tests。
- Channel Reload Tests。
- Failover Tests。
- Budget Integration Tests。
- Admin API Tests。
- Web UI E2E Tests。
- 实际供应商兼容性验证。

---

## 80. P1 — Advanced Capabilities

- 外部多协议 Model Proxy API。
- Google Interactions Adapter。
- 模型能力自动检测。
- 高级路由策略。
- 成本感知路由。
- 延迟感知路由。
- 渠道级限流。
- 多认证方式。
- OAuth 凭证生命周期。
- 高级可观测性。
- 可扩展 Adapter SDK。
- 更多多模态输出类型。

---

# Part XXI — Architecture Manifest

## 81. 最终技术架构

| Category | Decision |
|---|---|
| Model Subsystem | Model Gateway |
| Internal Protocol | QMP v1 |
| Conversion Pattern | Canonical Protocol |
| Inbound Conversion | Protocol Adapter |
| Outbound Conversion | Protocol Adapter |
| Adapter Management | Registry |
| Channel Management | Dynamic Registry |
| Channel Configuration | Versioned Snapshot |
| Model Mapping | Logical Model |
| Provider Continuation | Provider State |
| Routing | Capability-aware |
| Stream Abstraction | AsyncIterable |
| Runtime Validation | Zod |
| HTTP Transport | Fetch / Undici |
| Configuration Storage | SQLite |
| Database Authority | Gateway Store |
| Credentials | Secret Broker |
| Plugin Integration | Cordis |
| Administration | Web UI + Admin API |
| Native Dependency | None |
| External Database | Not Required |
| Redis | Not Required |
| Message Queue | Not Required |
| Independent Process | Not Required |

---

## 82. 最终架构总览

```mermaid
flowchart TB
    subgraph Management["Management Plane"]
        Web["Web UI"]
        Admin["Admin API"]
        Channel["Channel Management"]
        Catalog["Model Catalog"]
        Registry["Channel Registry"]
    end

    subgraph Core["Gateway Core"]
        Bot["Bot"]
        Runtime["Agent Runtime"]
        Governance["Governance"]
    end

    subgraph ModelGateway["Model Gateway"]
        QMP["QorkBot Model Protocol"]
        Router["Channel Router"]
        Invoker["Model Invoker"]
        State["Provider State"]

        subgraph Protocols["Protocol Conversion Layer"]
            Chat["OpenAI Chat"]
            Responses["OpenAI Responses"]
            Claude["Claude Messages"]
            Gemini["Gemini GenerateContent"]
        end

        Transport["HTTP Transport"]
    end

    subgraph Providers["Model Providers"]
        OpenAI["OpenAI"]
        Anthropic["Anthropic"]
        Google["Google"]
        Other["Compatible Providers"]
    end

    Store["Gateway Store"]
    DB[("SQLite")]
    Secret["Secret Broker"]

    Web --> Admin
    Admin --> Channel
    Admin --> Catalog

    Channel --> Registry
    Catalog --> Registry

    Bot --> Runtime
    Runtime --> Governance
    Governance --> QMP

    QMP --> Router
    Registry --> Router

    Router --> Invoker
    Invoker --> State

    Invoker --> Chat
    Invoker --> Responses
    Invoker --> Claude
    Invoker --> Gemini

    Chat --> Transport
    Responses --> Transport
    Claude --> Transport
    Gemini --> Transport

    Transport --> OpenAI
    Transport --> Anthropic
    Transport --> Google
    Transport --> Other

    Invoker --> Secret

    Registry --> Store
    State --> Store
    Catalog --> Store
    Secret --> Store

    Store --> DB

    classDef management fill:#6366f115,stroke:#6366f1
    classDef core fill:#0d948815,stroke:#0d9488
    classDef protocol fill:#d9770615,stroke:#d97706
    classDef resource fill:#64748b15,stroke:#64748b

    class Web,Admin,Channel,Catalog,Registry management
    class Bot,Runtime,Governance,QMP,Router,Invoker,State core
    class Chat,Responses,Claude,Gemini,Transport protocol
    class Store,DB,Secret resource
```

---

## 83. 架构总结

Model Gateway 最终由以下八个核心组件组成：

```text
Model Gateway
│
├── Canonical Protocol
│   └── 统一模型协议
│
├── Protocol Adapters
│   ├── OpenAI Chat
│   ├── OpenAI Responses
│   ├── Claude Messages
│   └── Gemini GenerateContent
│
├── Channel Registry
│   └── 动态渠道配置
│
├── Model Catalog
│   └── 模型映射与能力管理
│
├── Channel Router
│   └── 路由与故障转移
│
├── Invocation Coordinator
│   └── 模型调用生命周期
│
├── Provider State
│   └── 供应商专有上下文续接
│
└── HTTP Transport
    └── 统一网络传输
```

Agent Runtime 只消费 QMP。

Protocol Adapter 只负责协议转换。

Channel Registry 只负责渠道配置及快照。

Model Catalog 只负责模型映射及能力描述。

Channel Router 只负责选择合适的渠道。

Invocation Coordinator 只负责模型调用生命周期。

Provider State 只负责供应商专有续接信息。

HTTP Transport 只负责受控网络通信。

Web UI 通过 Admin API 动态管理整个 Model Gateway。

---

## 84. 实施约束

本文为建议的 Model Gateway 子系统架构。

不替代 QorkBot Gateway v0.13 架构基线。

以下内容为本方案新增的建议性设计决策：

- QorkBot Model Protocol（QMP）。
- Model Gateway 子系统命名。
- Channel Revision。
- Logical Model。
- Capability-aware Routing。
- Provider State。
- 双向协议适配器。
- 独立的可选 Model Proxy API。
- Web UI 渠道管理。

本文中的 TypeScript 接口属于设计级契约，不是已经完成的可编译实现。

实际实现必须进一步定义：

- 完整 Zod Schema。
- ModelError 错误分类。
- AdapterConfig。
- AdapterContext。
- ProviderOptions。
- HTTP Transport 契约。
- 事务边界。
- Provider State 生命周期。
- 各供应商 API Version。
- 模型级兼容性矩阵。

不同供应商协议无法保证所有功能完全无损转换。

未经过实际供应商接口测试的能力，不得声明为正式支持。

---

> One Canonical Protocol.
>
> Multiple Protocol Adapters.
>
> Dynamic Channels.
>
> Capability-aware Routing.
>
> Lightweight by Default.