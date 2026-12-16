# Model Gateway 架构符合性检查

检查基线：附件《QorkBot — Model Gateway Architecture v0.1》，已归档为 model-gateway-v0.1.md。检查对象为当前 Gateway 源码、迁移和管理接口；状态只反映仓库实现，不推断外部 API 的实时兼容性或供应商可用性。按 v0.1 明确实现 Google GenerateContent；Google 文档目前推荐 Interactions API，并将 GenerateContent 标为 legacy，需在设计版本升级时评审，而非暗中替换协议。

## 结论

当前实现已落地 QMP 核心路径、四种目标 Protocol Adapter 和 Model Gateway 本地控制面，但**尚不符合完整的新架构**。受路由策略约束的确定性 HTTP 错误重试已实现；传输结果未知、已输出内容后的重试仍被禁止。Web 管理界面、OpenAI Responses 以外 Adapter 的专有 Provider State 续接、自动价格同步和真实费用对账仍待完成。DeepSeek 文本成功路径已通过多轮真实请求，但这不替代账务稳定性、多模态及费用对账验收。继续复用 Gateway Store、Cordis、Invocation 预算与治理边界；不改变 Bot、Run、Ownership、SQLite 单写者及治理契约。

## 兼容性决策

本项目按新 Model Gateway 配置模型实现，不保留旧 Provider/Channel 命名别名或自动迁移旧配置。Bot 的 model 只能引用启用的 Logical Model。静态供应商配置来自根目录 config.yaml 并在启动时同步到 Channel Revision；运行期手工路由仍使用当前 Admin API 管理。

## 差异清单

| 区域 | 当前实现 | 新架构目标 | 状态 |
| --- | --- | --- | --- |
| QMP v1 | 完整核心类型、严格 Zod Schema；ModelInvocationService 持久化 QMP v1 请求并只消费经验证的 QMP 事件 | Runtime 经 QMP Model Service 发送版本化请求与事件 | 已实现核心路径 |
| 协议转换 | OpenAI Responses 由 QMP Adapter 直接编解码；纯请求/事件编解码与 HTTP SSE Transport 已拆分 | 外部协议纯编解码 Adapter 与 HTTP Transport 分层，统一转换至 QMP | 部分实现 |
| Protocol Adapter 接入 | Adapter Registry 已接入 Mock、OpenAI Responses、OpenAI Chat、Anthropic Messages、Google GenerateContent，均输出 QMP；2026-12-13 当前 YAML 默认 `deepseek/deepseek-flash` 的真实 Anthropic Messages 流式请求连续 3 次成功，文本流与持久化回复一致 | Chat、Responses、Anthropic Messages、Gemini GenerateContent Adapter Registry | 部分实现；已验证 DeepSeek 文本成功路径，完整多模态映射、其他 Provider 的成功路径及费用对账仍待验收 |
| Logical Model / Channel | Bot 的 `model` 字段校验为启用的 Logical Model ID；默认 `default` 通过 YAML 默认供应商映射；配置供应商以 `<provider>/<model>` ID 生成 Logical Model（不含 `yaml/`）；`default` 映射到默认供应商的 `default_model`，并可管理逻辑模型、Channel、不可变 Revision 和 Channel Model | 逻辑模型映射到带不可变 Revision 的 Channel Model，并由管理 API/UI 管理 | 部分实现；管理面缺失 |
| 路由与能力 | Router 按能力、Channel 冷却和并发容量筛选；支持优先级、加权和 Affinity | Capability-aware Router、Channel Health、策略化优先级/权重及 Affinity | 部分实现；策略显式授权的确定性 429/5xx 错误可按 Attempt 上限重试，跨供应商需独立授权；固定路由不回退，未知传输结果和已暴露输出不重试；成功 Run 的 Channel Revision Affinity 已持久化 |
| Invocation / Attempt | 一个 Invocation 写入独立 Attempt，记录 Channel Revision、上游模型 ID、请求摘要/快照、Token 和结果状态；策略显式允许的确定性 429/5xx 可在 Attempt 上限内重试或切换渠道 | 复用 Invocation，Attempt 快照及安全的多次请求策略 | 部分实现；未知传输结果及已暴露输出不重试 |
| Streaming | ModelInvocationService 只消费 ModelGatewayService 验证后的规范事件；Mock 和四种远端 Adapter 输出规范终态 | Runtime 全面消费经验证的规范 ModelEvent | 已实现核心路径 |
| Provider State | AES-256-GCM 加密存储绑定 Bot/Context/Invocation/Channel Revision/Protocol/Upstream Model，支持过期校验与 Reset/Delete 清理；Invocation 保留 QMP `providerStateRef` | 受保护且绑定 Bot、Context、Invocation、Channel Revision 的 Provider State | OpenAI Responses 已接加密续接、同路由/上下文/历史前缀验证与不匹配时的规范历史回退；其他 Adapter 的专有状态映射和续接尚未实现 |
| Usage | QMP Usage 保留来源/完整度；Anthropic Messages 另将 cache_read/cache_creation 输入归一至总输入并保留缓存子项；管理员可按 Channel Model 建立不可变 Pricing Revision；缺失价格时保留 tokens_only，命中费率时计算并标记 estimated，不伪装成已对账费用 | 规范用量，区分 provider/estimated、complete/partial/unknown，并与费用核算分离 | 部分实现；Anthropic 缓存 token 已落库并进入估算成本，自动价格刷新与真实费用对账 UI 缺失 |
| Credential | Channel Revision 保存按供应商和 key_env 命名的 credentialRef；YAML 同步受控环境变量引用，撤销状态不会被重启自动恢复 | Secret Broker、加密凭证、轮换和紧急撤销 | 部分实现；密文凭证与独立 Secret Broker 缺失 |
| Admin / Web | 本地 Admin Socket 提供 Logical Model、Channel、Channel Model、Routing Policy 和 Pricing Revision 管理，并在同一事务写审计 | Channel、Model、Protocol、Credential、Usage 管理 API 与 Web UI | Admin Socket 控制面部分实现；Web UI、价格自动刷新及真实费用对账缺失 |
| 集成边界 | Gateway Model Adapter Plugin 通过 Adapter Registry 选择原生 QMP Adapter；Runtime 只依赖 QMP ModelGatewayService | 单一 Model Gateway Plugin；Runtime 只依赖 QMP Model Service | 已实现核心路径 |

## 实施顺序

1. P0-A：在 apps/gateway/src/modules/model/protocol/ 固化 QMP v1 类型和 Zod Schema；加入 Mock Protocol Adapter 与协议测试。
2. P0-B：拆分 Protocol Adapter Registry、协议编解码与受控 HTTP Transport；四种目标协议均已加入 QMP Adapter，后续补 capability 精确标注、供应商网络验收和多模态映射。
3. P0-C：Channel / Revision、Logical Model、Capability、Routing Policy、Health、Attempt、Admin Socket 控制面及按 Revision 凭据引用的 Adapter 装配已接入；Web UI、安全 failover 和跨协议真实供应商验收仍待完成；成功 Run 内的 Channel Revision Affinity 已通过配置变更场景验证。
4. P0-D/E：新增加密 Provider State 存储基础和不可变 Pricing Revision；待补其他 Protocol Adapter 的 Provider State 映射、Usage 对账 UI 与真实供应商费用对账；只读 Usage 查询 API 和 OpenAI Responses 续接已接入。

## 安全边界

自定义 API Base URL 仅由本地 YAML 配置提供，配置校验要求 HTTPS 或私网/回环 HTTP，HTTP 请求拒绝重定向；Admin API 不接受 Base URL。受策略授权的重试只覆盖已明确收到、且契约标为可重试的上游错误响应；网络断开、超时等结果未知时不重发，跨供应商切换需单独授权。任何文本或工具结果已暴露后均不得透明切换。原生 Sandbox 网络隔离与 Model Gateway 的受控出站网络保持分离。

## 本轮落地

- 将附件原文复制到仓库架构目录，作为可版本管理的设计基线。
- 加入 QMP v1 Schema 与类型、规范 ModelEvent、Mock Adapter 和 ModelGatewayService 验证层。
- 新增协议测试覆盖严格校验、Mock 多片段输出、能力拒绝、序列/终态约束和取消。
- ModelInvocationService 已只接受 CanonicalModelAdapter，构建并持久化 QMP v1 请求，只消费经 ModelGatewayService 校验的事件。
- OpenAI Responses、OpenAI Chat、Anthropic Messages、Google GenerateContent 均以原生 QMP Adapter 接入共享 HTTP SSE Transport；移除了旧 ModelProvider/ProviderEvent 类型和转换桥。
- 配置改为根目录 config.yaml 的 providers 映射；多个供应商根据 api_mode 装配 Adapter，启动时同步 Logical Model、Channel Revision、模型映射和按 key_env 命名的环境变量引用。供应商的静态模型清单按配置同步，不会主动轮询远端 /models API。自定义 API URL 只允许来自本地 YAML；明文 HTTP 仅限私网/回环地址，HTTP 重定向会被拒绝。QMP Usage 保留 Token 明细/来源/完整度，费率命中时记录 estimated 成本，未配置价格时预算记录为 unknown。
- Provider HTTP 错误映射保留状态码且不保存上游正文；401/403 分类为 authentication，402 为 billing，429 为 rate_limit，其他 4xx 为 invalid_request，5xx 为 provider_unavailable。明确 4xx 拒绝按已知失败持久化，传输状态记 succeeded、Invocation 记 failed；恢复 Gate 对匹配的 `provider_rejected` Checkpoint 安全失败，禁止重放。用量及预算预留仍为 unknown，且不把未报告费用按零处理。未知网络/流式结果继续按 unknown 处置。DeepSeek 曾出现 402 账务拒绝；2026-12-13 当前默认配置又连续 3 次返回完整 29 字符文本，Run 均完成，流与持久化回复一致。该样本验证当前文本流路径，不覆盖供应商账务稳定性、真实费用对账或多模态能力。

## 下一步

下一步实现 Admin Web UI、补齐其他 Protocol Adapter 的 Provider State 适配与真实费用对账，并增加多轮供应商成功/费用验收。Usage 查询 API 已提供分页和状态/路由过滤，并按 usage/cost provenance 分组返回，不合并估算费用与已对账费用。策略允许的确定性错误可安全重试；未知分发结果继续失败关闭，不自动重放。


## 真实供应商复验（2026-12-12 至 2026-12-13）

2026-12-12 当前 WSL 默认 `deepseek` Channel 请求收到 HTTP 402，分类为 `billing`；诊断为 `provider_rejected`、transport succeeded、usage unknown，且未返回文本，证明明确计费拒绝路径能失败关闭。2026-12-13 后续以当前配置连续运行 3 次 `provider-smoke`，均由 `deepseek/deepseek-flash` 经 `anthropic-messages` 单次派发并完成，客户端文本与持久化回复一致（29 字符）；首字 697/754/1,624 ms。成功文本路径已验收，但前次 402 说明供应商账务可用性仍需监控，且本次不构成用量/真实费用对账验收。未知用量不得记为零。

后续同进程 smoke 对默认 DeepSeek 的 3 次首字/完整流中位数为 417/451 ms。新增的安全计时分解不保存 Provider 帧或正文：单次调用中，原始 Anthropic 文本增量 739 ms 到达、`message_stop` 741 ms、规范 QMP 增量 742 ms、客户端首字 744 ms，当前适配器/网关额外延迟约数毫秒。另测 `a6-api/deepseek-v4.1-flash-1017` 收到 HTTP 403 authentication，Run 失败关闭；该供应商凭据当前不可用于性能比较。模型中位延迟尚未证明因连接复用而降低。

可重复 smoke 现可在同一 Gateway 内执行 1–10 次顺序调用，每轮使用唯一提示引用并报告 P50/P95。三轮默认 DeepSeek 的 Provider 首文本、规范化增量、客户端首字和完整流 P50/P95 分别为 421/529、438/536、440/546、470/570 ms；单轮规范化与客户端增量分别晚于 Provider 文本 7–17 ms 和 1–10 ms。重复完全相同提示的结果更快，但可能受 Provider 前缀缓存影响；唯一提示测量更适合作为无重复缓存的参考样本。

Smoke 现可通过 `QORKBOT_PROVIDER_SMOKE_PROMPT` 设定不超过 4,000 字符的临时提示，并区分 Provider 首字前等待、首字到终态、终态到 Gateway 文本事件的延迟。约 120 字中文回复的两样本客户端首字 P50/P95 为 2,280/2,771 ms，Provider 首文本到终态还需 175/193 ms，终态到 Gateway 文本事件为 0/1 ms；等待主要在 Provider 首字前。Anthropic 适配器会等 `message_stop` 后才发出文本，保留了 midstream refusal 时丢弃此前文本的语义。三组同模型直连样本中 OpenAI-compatible 协议首字没有稳定快于 Anthropic，故未切换用户配置或放宽拒绝处理。

DeepSeek 官方 Anthropic 兼容文档显示 Flash 默认高强度思考，且支持关闭思考。同提示交替顺序三组真实直连比较中，默认模式首文本/完整流为 948–1,065/1,296–1,401 ms；`thinking: {type: disabled}` 为 186–214/640–784 ms。配置当前 `deepseek-flash` 使用非思考模式后，Gateway 约 120 字回答 3 样本首字 P50/P95 为 851/991 ms，完整流为 878/1,034 ms；与前一轮默认模式 2 样本首字 P50 2,280 ms 相比约低 63%。短固定回复的 Gateway 首字 P50 为 403 ms，与此前默认模式 3 样本的 366 ms 接近，因此收益主要出现在较复杂提示。此性能配置牺牲复杂推理能力；如需提升推理深度，将 YAML `thinking.type` 改为 `enabled`。Anthropic Messages 和 OpenAI Chat adapter 都限制该 provider option 仅允许设置该 `thinking.type`。样本规模尚小，持续性能验收仍未完成。

## OpenAI-compatible Client API error framing

The Gateway applies the OpenAI error envelope to every /v1/ route, including unsupported paths and failures raised before route dispatch by backup maintenance or Restore Quarantine. HTTP status remains authoritative; 401/403/429/5xx map to authentication/permission/rate-limit/server error types, and other 4xx responses map to invalid-request errors. After SSE headers are committed, failures remain SSE error frames followed by [DONE]. Integration coverage verifies maintenance and quarantine 503 responses plus the authentication error for an unsupported route after quarantine is lifted.


## 延迟与上下文缓存复验（2026-12-13）

默认 DeepSeek Flash 仍使用 `thinking.type=disabled`，该模型配置是目前有同模型直连对照支持的首字优化；关闭思考会降低复杂推理能力。Anthropic 用量现统计缓存读/写 token，Provider smoke 可加入临时 Bot Memory。3,000 字符可信记忆的真实 Gateway 连续 4 次运行成功，缓存读 token 为 0/512/640/768，缓存输入比例 P50/P95 71.0%/85.0%，客户端首字 P50/P95 331/408 ms。由于没有旧 Memory 顺序的同期对照，此结果只证明缓存状态可观测，不能证明上下文重排已造成提速。稳定 Bot/global Memory 已排在历史之前，目标是保留跨轮固定前缀。


### 2026-12-13 稳定前缀缓存冷热观测

在默认 DeepSeek Flash 的 3,000 字符可信 Bot Memory 上，以每个样本独立 Bot 保持单轮上下文。5 组精确相同 Memory 前缀冷/热样本中，冷缓存读均为 0，热样本均为 384 tokens；热请求首字 4/5 更快，逐对差值中位数 -70 ms，完整流差值中位数 -81 ms。缓存顺序无法在相同前缀上随机化（冷请求必先建立缓存），样本量也有限；交替顺序的不同 nonce 对照仍有较大波动。现可确认稳定前缀能产生缓存命中，并有初步首字收益信号；因果幅度与长期效果仍未验收。Provider 终态后的 Gateway 附加等待维持约 0–1 ms，剩余长尾主要来自上游。


### 2026-12-13 同进程缓存与流式协议性能复核

更严格的缓存配对在单一 Gateway 进程中运行，每组冷/热提示使用相同唯一 Memory 前缀并复用进程连接。尽管热请求 5/5 命中 384 tokens，热首字仅 2/5 更快，配对中位差为 +127 ms（热更慢）；此前不同进程的配对不再作为延迟证据。自动缓存目前证明了用量命中，不证明当前短提示的响应速度改善。

同模型的临时协议对照显示 OpenAI Chat 在约 80 词回答上的客户端首字 P50/P95 为 182/509 ms，Anthropic Messages 为 639/883 ms；Provider 首文本 P50 仅相差 19 ms，差异主要来自 Chat 即时转发与 Anthropic 等待终态。完整流 P50/P95 则为 Chat 635/1,074 ms、Anthropic 669/913 ms，未证明整体完成时间更快。DeepSeek 安全复核可以在完整生成后拒绝，且已流出的文本无法撤回；当前 Anthropic 缓冲让 late refusal 能丢弃正文。故默认协议保持 Anthropic，Chat 模式 TTFT 收益记录为可选性能方向，不直接启用，除非对客户端撤回/隐藏和 refusal 完整路径完成验证。


### 2026-12-13 多供应商性能可用性复核

A6 deepseek-v4.1-flash-1017 当前 Gateway 请求再次 403 authentication，不能作为可用性能候选。CLI Proxy NVIDIA Nemotron 3.5 Lightning smoke 3/3 完成但短提示输出 272–350 tokens，首字 P50/P95 3.87/4.16 s、完整流 3.94/4.22 s；输出长度偏离任务目标，不与默认 DeepSeek 作严格同任务对比。当前 YAML 默认 DeepSeek Flash 仍是可用、已禁用 thinking 的默认通道。


固定短输出的同进程缓存配对（4,000 字符 Bot Memory、每次输出 6 tokens）中，缓存读取 640 tokens 的热请求首字仅 1/5 更快，配对中位差 +164 ms；Provider 首文本热侧 5/5 更慢。长回答同上下文实验同样受到输出长度和上游负载波动影响。因此当前只能认定稳定前缀被缓存，不能将其作为首字或完整响应提速手段。


### 2026-12-13 交错协议与原生 Responses 复测

Smoke 基准现在可在一个临时 Gateway 内交错测量 Anthropic Messages 与 Chat 或 Responses，固定模型与提示模板、每请求使用独立 Bot/唯一引用，并给出逐协议 P50/P95 和逐对差值。约 100 字中文回复、同一 DeepSeek Flash：5 组 Anthropic/Chat 配对首字差中位数为 −482 ms（Chat 更早），完整流差为 +61 ms（Chat 略慢）；5 组 Anthropic/Responses 配对首字差为 −550 ms，完整流差为 +5 ms。两种增量协议的首字收益来自终态前显示正文，Provider 首文本 P50 接近；没有证明模型生成或完整流明显变快。

Responses adapter 新增严格模型级 `openai-responses.reasoning.effort` 映射，允许 `none/low/high/max`，拒绝其他参数和协议命名空间；这使 DeepSeek Responses 可用 `none` 与默认 DeepSeek 的非思考配置对齐。模型协议测试 23/23、根目录 `pnpm check` 通过；实际 Gateway 交错的 10 个 Run 全部完成且持久化文本一致。DeepSeek 官方当前支持 Responses streaming 与 `reasoning.effort: none`，见[Responses API](https://api-docs.deepseek.com/guides/responses_api/)及[Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/)。因 Chat/Responses 提前展示正文可能使终态拒绝无法撤回，生产配置及 Anthropic 拒绝原子性保持不变，等待明确的产品策略决定。


### 2026-12-13 同协议模型速度候选

同一 DeepSeek Anthropic Messages 配置下，Flash 与 V4 Pro 使用 thinking disabled 交替跑 5 对 Gateway 长提示。Pro 相对 Flash 的逐对首字差中位数 +757 ms、完整流 +746 ms，5 对均更慢；输出 tokens 数接近。V4 Pro 峰时输出成本约为 Flash 的 3.3 倍，故不作为低延迟候选。Smoke 的临时 V4 Pro 模型条目不写入生产 YAML。官方价格见[Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/)。


### 2026-12-13 默认 DeepSeek Responses 短提示真实延迟复测

按当前 deepseek/deepseek-flash、openai-responses 默认配置，在真实 Gateway 上以 5 个独立临时 Bot 发送约 60-token 短提示；5/5 Run 完成且流式结果和持久化结果一致。Provider 首个正文增量 P50/P95 为 325/600 ms，客户端首字 325/601 ms，完整流 362/774 ms；正文首增量从 Provider 到 Gateway 的额外等待为 0/1 ms，首字后 Provider 继续生成时间为 60/129 ms。输入为 58–65 tokens，样本少且上游波动明显；与既往短提示数据没有同轮随机交错对照，不能声称本轮已测得模型提速。该测量说明当前适配器几乎即时转发首正文，短提示 TTFT 主要受 Provider 首字时间约束。模型上下文截断优化更可能改善长历史输入；仍需固定长上下文 A/B 来量化效果。
