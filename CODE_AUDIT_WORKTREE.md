# QorkBot 工作区代码审计

## 修复与复验结论

原审计列出的 3 项 P1、5 项 P2、2 项 P3 均已在工作区处理。安全验证和无用代码清理单独列出。下方保留原始发现供追溯，行号、失败数量和优先级对应修复前版本。

| 原发现 | 修复 | 验收证据 |
|---|---|---|
| P1 跨块 CRLF | SDK 聊天与事件订阅共用带状态的 SSE 解码器。 | 完成帧逐位置切分，订阅事件逐字符分块，最终响应和事件均可读取。 |
| P1 心跳重叠 | 同一任务的活跃 Run 进入合并逻辑，其他任务占用 Bot 时保持到期，避免并发。 | scheduler.test.ts 验证多周期、重启、取消、只补跑一次以及其他 Job 占用时延后。 |
| P1 产物依赖 | Gateway pretest 构建 TypeScript 入口并用锁定依赖构建与校验原生产物。CI 安装 Rust nightly。 | 无旧 dist 和 index.node 的 Linux 工作副本完成冻结安装与 pnpm test，复用 Cargo 编译缓存。 |
| P2 空流重连 | 收到有效事件或游标后重置退避，暂时性 HTTP 错误按配置限次重试。 | SDK 假时钟验证递增延迟、有效帧后重置、取消计时器、503 重试上限及 403 立即停止。 |
| P2 上下文 | 测试按实际角色模板核对内容与预算，保留历史裁剪和超限断言。 | context-builder.test.ts 全部 15 项通过，模型调用测试通过。 |
| P2 心跳契约 | 对齐内置提示、只读候选工具与独立告警策略。拆出 Admin 心跳用例，保留密钥撤销验证。 | 系统提示不受工作区文件影响。验证无授权、部分授权和需审批配置在准入与重启认领时的权限。 |
| P2 用量告警 | 以 Bot 聚合键验证告警，保留每次调用的核算事实。 | 覆盖同 Bot 合并、跨 Bot 隔离、核销、重开及旧键退出。 |
| P2 Web 旧命令 | dev:webui、build:webui 转发到当前 Web 脚本，CI 构建并检查入口文件。 | pnpm build:web 和兼容命令均产生产物，检查 dist/index.html 非空。默认端口被占用，改用 24691 验证 dev:webui 启动和首页响应。 |
| P3 冒烟版本 | deploy-smoke.sh 显式要求发布目录、Node、非特权账号、公钥和预期版本。启动前核对 Node 与暂存副本的签名版本。 | 脚本语法和缺参拒绝已验证。临时签名样本复制后验证通过，改动文件后被拒绝。真实主机部署未执行。 |
| P3 Web 包体积 | 延迟加载 Markdown 和用量图表，单独拆分 React 运行时，保留弹窗原有挂载方式。 | 入口 JS 从 1,441.05 降至 387.59 kB，最大单块为用量图表 457.28 kB。没有调高警告阈值。体积不等于首屏总下载量。 |

**安全与清理**

- Web 桥接增加真实回环 HTTP 到临时 Unix socket 的成功路径，并测试 Origin 不符、非本机、错误类型在读取请求体前拒绝。无 Origin 的本机 JSON 请求维持原策略。权限、审批、密钥撤销、回执及恢复用例通过。
- Node 绑定测试按 Rust 与 TypeScript 已有契约检查网络配置组合、摘要和后端状态。默认仍为独立命名空间且无网络，未修改运行时权限。
- 清理 9 处未使用导入或类型、6 处参数或属性诊断、2 处无用变量绑定。保留回执校验和数据库状态检查。为兼容已有位置参数，AdminSocket、AgentLoop、ModelInvocationService 各保留一个下划线前缀参数。
- 移除未接入的 SettingsBotAvatarEditor 和对应样式，现有 CreateBotDialog 继续负责头像编辑。移除仅测试使用的 AdmissionWriteQueue，实际异步写队列补充 FIFO、失败后继续和非法容量回归。

**验证范围**

WSL2 Ubuntu 26.04 下 pnpm check、Gateway 和 Web 构建、四个包的 TypeScript 未使用声明检查均通过。各轮测试有重叠，不相加。

| 轮次 | 实测结果 |
|---|---|
| 干净副本 pnpm test | Gateway 686 通过、18 跳过、0 失败。SDK 17 通过，Web 38 通过。 |
| 开启 QORKBOT_NATIVE_INTEGRATION=1 | 逐一核对常规运行有跳过项的 6 个文件，重跑全部 80 项通过，无跳过。 |
| 后续增补及复跑 | 完整 SDK 19 项、Web 39 项、调度文件 14 项均通过。增补后未重跑其他未变更的 Gateway 测试文件。 |
| 原生 | Rust 工作区 31 项通过。Node 绑定和 Engine 进程冒烟均通过。 |

以上为本地开发验证。尚未执行目标主机 systemd、AppArmor、真实项目配额、异机恢复或真实模型验收，未实测浏览器首屏时间。GitHub Actions 配置已更新，未触发远端运行。

---

## 原始审计记录（修复前）

建议暂缓发布。SDK 可在接收完整有效回复时报告失败。Heartbeat 的重叠处理与持久化策略存在分歧，Gateway 回归测试还未全绿。优先修复流式解析、明确调度语义，再统一测试基线。以下优先级按用户影响和发布验证成本排序。

基线为 HEAD `7d98542` 加当前工作区。审计开始时 Git 短状态有 122 项修改、39 项删除、59 项未跟踪记录，目录可能折叠。原报告 `CODE_AUDIT_REPORT.md` 独立保留。本文仅记录本次检查，没有修改业务实现。

## 四类审计结论

| 维度 | 主要结论 | 优先动作 |
|---|---|---|
| 安全 | 本轮复跑的 12 项防护测试通过。管理桥接的请求来源、Heartbeat 实际授权范围仍需更直接的测试证据。 | 补齐边界测试，保留回执验证和启动权限复核。 |
| 功能 | SDK 流式聊天分块失败可复现。Web 旧构建命令可能成功退出却无产物。 | 用同一完整回复覆盖所有切分位置，在干净目录检查产物。 |
| 无用代码 | 找到 1 个无引用组件、1 个仅测试使用的队列和 17 处编译器未使用诊断。 | 先清无副作用的导入，单独评估旧实现和构造参数。 |
| 逻辑 | Heartbeat 忙时提前返回与合并策略冲突。SDK 空流重连重置退避。用量告警的测试仍依赖旧聚合粒度。 | 先确定持久化状态与重启后的预期，再调整实现及断言。 |

### 安全审计与防护验证

复核当前工作区与 WSL 副本，四个包的 src、Gateway tests、原生 crates 与 Node 绑定源码、Web 桥接、脚本及部署目录比较一致。排除依赖和编译后的 index.node。下表的覆盖缺口仅说明尚缺验证证据，不计为已证实漏洞。

| 控制 | 实现和测试证据 | 仍需验证 |
|---|---|---|
| Web 管理桥接 | `apps/web/vite-admin-bridge.ts` 79–99、187–205、216–233 行检查回环地址、Host、存在时的 Origin、JSON 类型以及方法与路由。admin-bridge.test.ts 两项通过，直接调用 validateBridgeRequest。 | 补中间件级测试，分别验证本地正常请求、来源不一致、缺少 Origin 的既定策略和非 JSON 请求。拒绝分支应在连接 Admin socket 前结束。 |
| 密钥作用域和审批 | `apps/gateway/tests/api.test.ts` 的作用域、SSE 重新授权、审批持久化与消费两项通过。agent-loop.test.ts 的默认拒绝及审批到期两项通过。 | Admin Socket 的密钥生命周期用例在默认工具集断言失败，未证明后续撤销步骤执行。拆开无关断言后独立验证撤销。 |
| 心跳权限 | `apps/gateway/src/modules/runtime/bot-runtime.ts` 149–153、789、995 行将候选只读工具按 Bot 权限筛选。439、449 行的 defaultToolset 是候选列表。 | 用无授权、部分只读授权、需审批三种配置，对比首次调度和恢复后的实际权限快照。默认列表不能证明运行时已授权。 |
| 执行回执 | `apps/gateway/src/modules/execution/receipts.ts` 206–214、286、416 行进行校验。receipt-spool 和 supervisor-mutation-receipt 中按名称选中的 3 项通过。 | 单测未覆盖目标主机隔离，仍需按发布清单验收真实 Worker、Supervisor 和崩溃恢复。 |

复跑使用 Web 的 admin-bridge、permission-profile 两个测试文件，共 5 项通过。Gateway 选取 api、agent-loop、receipt-spool、supervisor-mutation-receipt、scheduler 五个文件，按测试名筛选后 7 项防护测试通过，1 项 Heartbeat 合并测试失败，其余 65 项未选中。复跑与首轮存在重叠，不能相加。

### 无用代码审计

对四个包分别运行 `tsc -p tsconfig.json --noEmit --noUnusedLocals --noUnusedParameters`。Gateway 14 处、Web 3 处，SDK 和契约均为 0。另对 256 个非测试 TS/TSX 文件提取相对导入，再用全仓文本引用核对候选。该方法不证明外部消费者、动态加载或原生符号不可达。

| 处理建议 | 定位与依据 |
|---|---|
| 确认产品意图后删除或接入 | `apps/web/src/components/settings/SettingsBotAvatarEditor.tsx` 18 行导出组件，全仓仅自身命中。SettingsBots.tsx 211–213、251–253 行另有头像保存和显示逻辑。删除候选组件前验证创建、编辑及清空颜色。 |
| 确认旧队列用途 | `apps/gateway/src/modules/api/admission-write-queue.ts` 16 行的 AdmissionWriteQueue 仅有同名测试引用。该测试无法证明线上写入链路具备相同的容量控制。先将所需场景覆盖到实际写入队列，再决定是否移除。 |
| 9 处导入或类型 | Gateway src 下 kernel/gateway.ts:5 的 join、modules/model/model-invocation-storage.ts:3 的 contentPartsFromStored、modules/model/model-invocation.ts:13 的 ModelPricing、modules/model/openai-responses.ts:1 的 JsonValue、modules/ops/backup-manifest.ts:3 的 readdir、plugins/model-adapter.ts:3 的 CanonicalModelAdapter。Web src 下 App.tsx:46 的 createMessageId、components/settings/SettingsBots.tsx:32 的 valueText、SettingsUsage.tsx:30 的 UsageItem。 |
| 6 处参数或属性 | Gateway src/modules 下 api/admin-socket.ts:99 的 modelRouting、core/instance-lock.ts:50 的 lockPath、model/model-invocation.ts:36 的 adapter、ops/restore-installer.ts:339 的 backupRoot、recovery/recovery-gate.ts:54 的 store、runtime/agent-loop.ts:45 的 runtime。先核对依赖注入和调用签名，避免改变位置参数含义。 |
| 2 处仅移除变量绑定 | Gateway src/modules 下 execution/receipts.ts:286 的 payload 与 store/sqlite-store.ts:364 的 database。必须保留 verifiedReceiptPayload 和 #requireDatabase 调用，两者都可能抛错并阻止后续操作。 |

已排除的误报包括由 plugins/store.ts 17–18 行按文件路径启动的 storage-writer-host.ts、由 store.test.ts 12 行使用的 table-inventory.ts，以及 CLI、Worker、Supervisor、包入口和类型声明。原生 spikes 目录未列为可删除代码。清理后应重跑上述严格检查和对应功能测试。

## 功能与逻辑审计详解

### P1　SDK 会将跨块 CRLF 误判为帧结束（已复现）

`packages/sdk/src/index.ts` 249–254、260–263、402–407 行在读完每块后立即替换回车。如果事件名行末的 CR 和 LF 分属两块，SDK 会得到两个换行，在数据到达前就开始处理事件。聊天可能显示失败，事件订阅也有相同的分帧逻辑。Gateway 自身的聊天输出使用 LF，因此风险集中在使用 CRLF 的兼容端或中间层。

在 WSL 用真实 GatewayClient 和内存 Response 发送同一条 reply.completed，完整 CRLF 帧返回 ok，只将事件名后的 CR 与 LF 分开就得到 `invalid chat completion frame`。建议两条路径共享增量解析器，参考 `apps/gateway/src/modules/model/http-sse-transport.ts` 49–61 行的跨块状态处理。对同一帧逐字节枚举切分位置，验证终态只交付一次，事件游标不丢失。客户端遇到不确定结果时应先读取历史再决定是否重发。

### P1　Heartbeat 重叠时绕过合并逻辑（已复现）

`apps/gateway/src/modules/runtime/bot-runtime.ts` 475–478 行保存 coalesce 和最大待处理数 1。725–728 行在同一 Bot 有活动 Run 时直接返回 bot_busy，包含这个 Heartbeat 自己的上一轮。745–749 行写入合并时间的逻辑因此无法处理这种重叠。`apps/gateway/tests/scheduler.test.ts` 141 行期望 32000，实际为 null。该证据说明持久化状态不符合测试约定，尚不能断言任务永久丢失。

应明确区分普通对话占用与同一任务重叠。若保留合并约定，应在事务中记录最近一次到期时间，同时保持不并发执行。若采用忙时延后，应同步策略字段及断言。验收需覆盖跨多个周期、重启和取消后只补跑一次。

### P1　干净检出与已有产物环境的测试结果不同（已复验）

`apps/gateway/package.json` 19–20 行只预构建契约，`tests/supervisor-client.test.ts` 12 行直接引用 dist，`tests/execution-registry.test.ts` 612、711 行涉及 N-API 绑定。隔离副本缺少这些产物时，4 项 Supervisor 测试失败或超时，2 项恢复测试找不到 index.node。补建 Gateway 和本地 Rust debug 绑定后，这 6 项定向复跑全部通过。不能据此认定回执恢复实现有缺陷。

建议测试入口显式构建匹配版本的产物，将需要原生产物的用例单列并在 CI 中强制执行。以无 dist、无 index.node 的干净副本验收，避免旧产物掩盖源码变化。

## 其他发现

| 优先级 | 证据与影响 | 建议与验收 |
|---|---|---|
| P2 | SDK 396、460、493 行在收到成功响应头时重置退避。模拟连续四个空的 200 流后返回 503，基础延迟 30 ms，观测间隔约 49、30、31、30 ms，最后 503 终止订阅。短连接反复断开时无法逐渐降低重连频率。 | 收到有效事件或达到稳定连接时长后再重置计数。用假时钟覆盖空流、有效游标、取消和暂时性错误。 |
| P2 | Gateway 的 model/context-builder.ts 201、213、259 行将角色模板计入预算。model.test.ts 250 行和 context-builder.test.ts 仍比较裸指令，另两个紧预算用例在进入目标场景前抛出 ContextLimitError。 | 单测分别验证模板和 Bot 指令，按模板实际开销设置边界，保留当前轮超限与历史裁剪两类断言。 |
| P2 | runtime/heartbeat-instructions.ts 1–7 行改用系统指令及四个只读工具。heartbeat-instructions.test.ts、admin-socket.test.ts 1131 行及 scheduler.test.ts 72、157 行仍依赖文件读取或空工具集。bot-runtime.ts 1199–1201 行将告警独立处理，scheduler.test.ts 203 行仍期望告警改变 noop。 | 按现行产品约定同步测试，单独验证工具权限、告警保持打开以及忙时调度。不要通过删除断言消除差异。 |
| P2 | ops/alerts.ts 222–231 行按 Bot 聚合未知用量，ops-alerts.test.ts 93 行按调用 ID 查旧记录，期望 open/3，实际 resolved/2。 | 增加同 Bot 多调用聚合、跨 Bot 隔离、全部核销、再次出现及旧键退出的测试。 |
| P2 | 根 package.json 中 dev:webui 和 build:webui 仍指向不存在的 @qorkbot/webui。实际运行过滤构建提示无匹配项目且退出码为 0。根 build 仅编译 Gateway。 | 将旧命令转发到 web 或移除，同步 AGENTS.md，并在 CI 校验 apps/web/dist/index.html 来自本次构建。 |
| P3 | scripts/deploy-smoke.sh 4–6、33–34 行默认复制固定日期的临时发布目录和个人目录下的 Node。验收可能指向旧版本。 | 显式指定本次发布目录、运行用户和 Node，记录构建版本并在不匹配时停止。 |
| P3 | Web 生产构建的入口 JS 为 1,441.05 kB，gzip 449.48 kB，触发体积警告。 | 先分析依赖占比，再评估延迟加载 Markdown 高亮等非首屏组件，以冷启动传输量及首屏耗时验收。 |

## 验证记录与审计边界

在 WSL Ubuntu 使用 Node 26.13.0、pnpm 12.25.1。原工作区运行检查时 pnpm 检测到虚拟存储配置不同，自动重建了 node_modules。为减少 Windows 挂载目录的耗时，停止了原目录重复测试，以 Linux 临时副本的完整运行结果为准。副本使用当前源码、脚本、部署和锁文件，排除本地凭据、依赖及旧构建输出。离线安装缺少元数据，联网冻结锁文件安装成功。

| 检查 | 结果 |
|---|---|
| pnpm check | 通过，含 doctor、lint、契约构建、类型检查和存储写入清单。清单报告 Writer 核心外 0 个命中。 |
| pnpm build 与 pnpm build:web | 均通过，Web 有体积警告。 |
| pnpm test | 整体失败。SDK 15 项、Web 33 项通过。Gateway 共 58 个测试文件，666 项通过、19 项失败、18 项跳过。store.test.ts 的 216 项包含迁移、所有权、崩溃恢复和备份检查。 |
| 失败分类 | 首轮 Supervisor 4、执行注册 2、上下文 3、模型 1、调度 4、Heartbeat 指令 3、Admin 1、告警 1。首轮从无产物启动，期间另行构建。前两组共 6 项已定向复验通过，其余 13 项未取得通过证据。没有在产物齐备后重跑整套。 |
| cargo test --workspace --locked --offline | 在 apps/gateway/native 运行，31 项通过。未执行生产隔离集成验收。 |
| 文件检查 | 盘点 Gateway 源目录 198 个文件、测试目录 78 个文件及 Web、SDK、契约、Rust、原型、脚本与部署配置。副本含 301 个 TS、36 个 TSX、20 个 Rust 文件。22 个 Shell 脚本通过 bash -n，55 个 JS/MJS 通过 node --check，4 个 Python 文件通过语法解析。124 个 JSON、50 个 JSONL、7 个 TOML 解析成功。编号迁移文件名均能在迁移索引中找到。 |

全仓范围采用文件盘点、自动检查、测试和关键路径人工复核，未逐行人工审阅每个文件。原型与夹具的语法检查不代表运行验证。未连接真实模型，未在目标主机验证 systemd、AppArmor、配额、原生隔离和灾难恢复，也未做第三方依赖漏洞库比对。18 项跳过包含整个 native-read-executor 测试文件。发布前应在具备隔离条件的 Linux 主机按项目发布清单补齐原生产物和集成证据。
