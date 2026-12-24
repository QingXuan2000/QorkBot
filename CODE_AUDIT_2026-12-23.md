# QorkBot 代码审计报告（2026-12-23）

## 范围与方法

静态审计当前工作区（`main`，HEAD `7d98542`，工作区含 130 修改 / 41 删除 / 68 未跟踪改动）：

- **Gateway 控制平面**：存储命令队列与写入处理器、SQLite Store 与迁移、Bot Runtime、Agent Loop、权限与审批、Recovery Gate、原生执行（Registry / Worker / Supervisor / Receipt）、插件（搜索、抓页、Shell、MCP、Skill、记忆、调度）、模型网关与预算、运维（备份/恢复/保留/容量）。
- **Rust 原生层**：`crates/sandbox`、`crates/engine`（openat2 路径约束、mutation 计划、协议校验）、Node 绑定。
- **Web 与 SDK**：Vite 管理桥接、SSE 流、Markdown 渲染、`packages/sdk` 重试与订阅。
- **复核 2026-12-21 审计的 4 个高危修复是否仍在位**（网络策略、管理桥接同源、插件通配越权、外部工具重放）。

方法：逐文件阅读关键路径（约 8k 行）、风险模式检索（`eval` / `@ts-ignore` / `TODO` / `child_process` / `dangerouslySetInnerHTML`）、数据流追踪（入站请求 → 权限判定 → 执行 → 回执 → 结算）。

**未执行**：类型检查、Gateway 测试、Rust 构建、Linux 隔离/配额验收。Windows 本机依赖目录无法解析 Cordis 链接，且原生链路要求 Linux + Rust nightly；本报告结论均为静态阅读得出，不代替目标主机验收。

## 结论

架构与不变量执行得比预期更严：写入统一经命令队列并带 `storage_commit_ledger` 幂等账本、每次事务后校验 Ownership 不变量、原生执行走「准备 → 一次性启动授权 → 关闭证据 → Ed25519 回执 → 采纳」闭环、引擎用 `openat2(RESOLVE_BENEATH|NO_SYMLINKS)` 拒绝绝对路径与符号链接。未发现可绕过权限或伪造回执的直接漏洞。

发现 3 个高危（1 个进程级 DoS、1 个跨本机用户越权、1 个可用性自锁）、7 个中危、若干低危与整洁性问题。

---

## 修复状态（2026-12-23 同日）

| 编号 | 结论 | 处理 |
| --- | --- | --- |
| H1 | MCP 解析递归 | 已修：改为单次扫描跳过空行 + 保留前导换行裁剪，并把流回调包进 `try/catch` 使畸形帧只让该客户端失败。回归测试用每帧填充 20 000 个空行的 MCP fixture。 |
| H2 | 桥接跨用户越权 | 已修：每次启动生成随机令牌，经 Vite `define` 注入前端，浏览器用 `x-qorkbot-bridge-token` 回传，桥接恒定时间比较后转发；`QORKBOT_ADMIN_BRIDGE_TOKEN` 可覆盖。测试覆盖缺 token、空 token、错 token 三种拒绝。 |
| H3 | owned Run 无 loop | 已修：`AgentLoop.sweepOwnedRuns()` 每 30 秒随存储巡检执行，跳过启动中/已驱动/有队列的 Run，其余交 Recovery Gate 判定；`#startingRuns` 同步标记消除与异步预留之间的竞态。测试覆盖「清扫完成」与「不重复驱动」。 |
| M1 | 迟到工具结果覆盖取消 | 已修：写入前检查终态，取消后到达的结果只记 `tool.result_late` 审计，SQL 也加了 `NOT IN ('cancelled','abandoned','not_started')` 守卫。有回归测试。 |
| M2 | 证据引用校验写反 | 已修：删掉恒不成立的判断，保留长度比对。 |
| M3 | list/stat 不进路径策略 | 已修：`filePathPolicy` 覆盖全部带 `path` 的工具。 |
| M4 | 外部文件挂载父目录 | 已修（只读）：只读外部访问改为 `--dir /workspace/bot` + 单文件 `--ro-bind`，身份校验改为比对目标文件 inode。外部**写入**仍保留父目录挂载，因为引擎需要在同目录建临时文件再 rename（跨文件系统 rename 会 EXDEV）。 |
| M5 | status/capabilities 未验角色 | 已修：要求 `client` 角色。 |
| M6 | SDK 审批轮询无上限 | 已修：新增 `approvalWaitMs`（默认 30 分钟，1 秒至 1 天），超时抛 `GatewayRequestError('approval_wait_timeout')`，Run 继续等待可再取结果。有测试。 |
| M7 | 审批唯一性 | 撤回，见该节说明。 |
| L1 | canonicalJson 非有限数 | 已修：非有限数直接抛错，避免不同载荷共享同一签名摘要。 |
| L2 | lease 释放掩盖错误 | 已修：`finally` 中的释放失败被吞掉，保留真实执行结果。 |
| L3 | MCP 丢帧无日志 | 保留现状（服务端可能写日志行，静默丢弃更宽容），记入待办。 |
| L4 | 每工具 250ms 轮询 | 保留现状，串行执行下开销可接受，记入待办。 |
| L5 | API 文件 CRLF | 未处理：`.gitattributes` 让 git 在提交时归一化，不额外制造 diff 噪音。 |
| L6 | 根目录垃圾文件 | 已删除两个 0 字节残留（真实文件名含私有区引号字符）。 |
| L7 | 未跟踪文件 | 未处理：`AGENTS.md` 等属于作者决定，未经要求不纳入版本控制。 |
| L8 | 文档漂移 | 部分撤回：`gateway.md`/`overview.md` 的流式描述是一致的，真正过时的只有 `docs/plans/action-plan.md` 一行，已修。 |

验证（2026-12-23 在 WSL 内执行）：

- `tsc` 四处全部通过：Gateway src、Gateway tests、`apps/web`、`packages/sdk`。
- Gateway 全量套件 `QORKBOT_NATIVE_INTEGRATION=1`：**57 个测试文件、709 项全部通过**，含 `tests/native-read-executor.test.ts` 7 项真实沙箱集成（外部文件单文件挂载、敏感文件读取、单文件原子写、Supervisor 关闭证据）。
- `apps/web` admin-bridge 11 项、`packages/sdk` 20 项通过。
- 运行态复核：Gateway `/health/ready` 为 `ready`、`sandboxed_mutation`、`capabilityStatus: available`；Vite 桥接对无令牌请求返回 `403 Bridge token required`。

## 高危

### H1. MCP stdio 解析递归导致 Gateway 崩溃（进程级 DoS）

`apps/gateway/src/modules/plugins/mcp-client.ts:113`

```ts
const line = this.#buffer.subarray(0, newline).toString('utf8').trim();
this.#buffer = this.#buffer.subarray(newline + 1);
if (!line) return this.#nextMessage();
```

每个空行递归一次。缓冲区上限 2 MiB（`:69`），因此一个只输出换行的 MCP Server 可在一帧内触发数百万层递归 → `RangeError: Maximum call stack size exceeded`。该异常抛在 `stdout.on('data')` 回调内，而 `apps/gateway/src/main.ts` 未注册 `uncaughtException`，进程直接退出；systemd 拉起后 MCP 重连再崩，形成重启循环。

MCP Server 由管理员配置但属于外部进程（第三方 npm 包、被投毒的依赖），因此这条路径把「外部工具的健壮性问题」升级为「控制平面可用性问题」。

修复：把跳过空行改成 `while` 循环（或连续空行计数上限 64），并在服务入口补 `uncaughtException`/`unhandledRejection` 的 fail-closed 处理（记录 + 进入 paused 模式，而不是静默 exit）。

### H2. Vite 管理桥接绕过 Admin Socket 的属主边界（跨本机用户越权）

`apps/web/vite-admin-bridge.ts:79` `requestIsLocal()`

判定条件为：连接来自回环地址 + `Host` 是 `127.0.0.1/localhost/[::1]` + 有 `Origin` 时必须同源 + `Content-Type: application/json`。这挡住了浏览器跨源攻击（12-21 的修复仍有效），但**没有验证调用方身份**：Linux 上回环 TCP 不对用户隔离，本机任意用户进程都能 `POST http://127.0.0.1:5173/__qorkbot/admin`（不带 `Origin`），由开发者的 Vite 进程代为访问 `0600` 的 Admin Unix Socket。等价于把管理员能力开放给本机所有用户，而 Admin Socket 的 0600 属主保护被完全旁路。

影响面限于 `pnpm dev` / `vite preview` 运行期间，但开发者机器上通常同时存在低权限进程（浏览器扩展宿主、容器内进程、其他用户的会话）。

修复：桥接启动时生成随机 token（`crypto.randomUUID()`），通过 `define` 注入前端并同时写入 `0600` 临时文件；`handleBridgeRequest` 校验 `x-qorkbot-bridge-token`（恒定时间比较）后再转发。这比继续加固 Origin 判定更可靠。

### H3. 结算失败导致 Bot 永久忙碌（可用性自锁）

`apps/gateway/src/modules/runtime/agent-loop.ts:137-148`

`#run` 的 catch 分支里，`#settleRun(...)` 抛错（写入进程暂时不可用、`RuntimeConflictError`、`UnsettledExecutionError` 等）时异常继续向上抛：`#drainBotQueue` → `enqueueBot` reject → `dispatchQueuedRuns` 只记录日志。此时 Run 仍是 `running`，`bots.active_run_id` 仍指向它，而内存中的 controller 已删除。

后果：该 Bot 后续所有 `queued` Run 都无法 Claim（`claimNextInTransaction` 在 `active_run_id !== null` 时直接返回 `undefined`），`dispatchQueuedRuns` 每 30 秒的空转也不会重试，因为没有任何巡检对「owned 但无活动 loop 的 Run」重新执行 `recoverOwnedRuns()`。必须重启 Gateway 才能恢复。

修复：在 30 秒巡检（`kernel/gateway.ts:310` 那一段）里增加一次数据库扫描——`runs.status IN ('running','recovering','cancelling') AND bots.active_run_id = runs.id AND 该 runId 不在 #controllers`——对命中的 Run 走 `recoverOwnedRuns()` 的同一路径（Recovery Gate 会给出 safe_failure / safe_abort / manual_review / resume）。这样也顺带覆盖「进程内 loop 意外消失」的所有情形。

---

## 中危

### M1. 工具结果写入缺少状态守卫，迟到结果会覆盖「已取消」

`apps/gateway/src/modules/runtime/agent-loop-storage.ts:130`

```ts
database.prepare('UPDATE tool_calls SET status=?,logical_result=?,updated_at=? WHERE id=?')
```

`cancelPendingToolsInTransaction` 会把 `executing` 的插件工具（如 `web.fetch`）置为 `cancelled`，但插件 Promise 仍在飞；随后 `recordToolResultInTransaction` 无条件下写，把 `cancelled` 改回 `succeeded`。Run 本身按 `aborted` 结算，所以模型不会看到结果，但审计与 `tool_calls` 终态自相矛盾，且 Recovery Gate 的 `#checkpointMatchesToolFacts` 依赖这些终态。

修复：`WHERE id=? AND status NOT IN ('cancelled','abandoned')`，并对 0 行更新做显式处理（记录 `tool.result_after_cancel` 事件而非覆盖）。

### M2. `importExecutionReceipt` 的证据引用校验表达式写反

`apps/gateway/src/modules/execution/receipts.ts:422`

```ts
if (evidenceRows.some((row) => referenced.has(row.id)) === false) throw ...
```

只在「一条都没被引用」时才抛，语义与注释（“引用的证据必须全部存在”）不符。当前不构成漏洞，因为紧接着的 `referencedRows.length !== referenced.size` 已经覆盖了缺失引用；但这个恒不成立的守卫会误导后续维护者，一旦有人删掉后面的长度校验就会变成真实缺口。建议改为 `if (referencedRows.length !== referenced.size) throw ...` 并删掉重复判断。

### M3. `list` / `stat` 不进入路径策略

`apps/gateway/src/modules/execution/path-policy.ts:24` 只对 `['read','write','edit','grep']` 计算 `outsideWorkspace/protectedPath`，因此 `list /etc`、`stat ~/.ssh` 在权限判定里保持「工作区内读工具」的 `allow`，不会触发审批。

实际未越界：执行器把参数原样交给引擎，引擎 `openat2` + `RESOLVE_BENEATH` 拒绝绝对路径与 `..`，沙箱也只挂了 workspace。但这是唯一一条「策略层以为在工作区内，实际靠执行层兜底」的路径，与项目“权限判定与执行各自独立校验”的约定不一致。

修复：把 `filePathPolicy` 的工具集合改为「所有带 `path` 参数的文件工具」（含 `list`、`stat`），让越界请求在策略层就显示为 `outside`/`sensitive`。

### M4. 外部文件审批把父目录挂进沙箱

`apps/gateway/src/modules/execution/native-read-executor.ts:190`

审批通过的工作区外读取会把 `dirname(targetPath)` 作为 `workspacePath` 传给 Supervisor，即挂载整个父目录（例如批准读 `/etc/hostname` 会 `--ro-bind /etc /workspace/bot`），再把参数改写成 `basename`。工具 API 层只允许访问那一个文件（`list/glob/grep` 走 `external_target_invalid`），所以功能上安全，但隔离面比「单文件挂载」大一整个目录；引擎若出现内存破坏类缺陷，暴露面是父目录而非单文件。

修复：Supervisor 侧对 `externalFile` 使用 `--ro-bind /etc/hostname /workspace/bot/<basename>`（单文件 bind），或保留目录挂载但把 profile 的 `readable_roots` 收敛到该文件。

### M5. `/api/status` 与 `/api/capabilities` 只验认证不验角色

`apps/gateway/src/modules/api/http-access.ts:148,152`

任何有效 API Key（包括没有 `client` 角色的 key）都能读到运行时指标（run/tool/invocation 计数与耗时）、执行档位与工具清单。信息量不大，但与 `/api/bots` 等处的 `requireRole('client')` 不一致。

修复：至少要求 `client` 角色，或把 `runtimeMetrics` 只保留给 `admin`/本机 Admin Socket。

### M6. SDK `chat()` 在 `awaiting_approval` 时重置轮询计数

`packages/sdk/src/index.ts:334` `if (result.status === 'awaiting_approval') attempt = 0;`

审批长时间无人处理时 `chat()` 会无限轮询（每 ~4 秒一次），没有总时长上限；调用方未传 `signal` 时只能靠进程退出。作为「等待人工审批」的语义可以理解，但应显式化。

修复：加 `maxApprovalWaitMs`（默认如 30 分钟）并抛出可识别的错误码；文档写明默认行为。

### M7. ~~审批创建缺少「同一 tool_call 仅一个 pending 审批」守卫~~（复核后撤回）

初次审计只看了插入语句，漏了迁移 018 的 `UNIQUE (tool_call_id)` 约束。每个 tool_call 最多只能有一条 approval 记录，幽灵 pending 审批在 schema 层就不可能产生：重复插入会直接触发约束错误，而不是写入第二行。当前代码路径（过期后置 denied、复用授权为从未审批过的调用新建记录）也不需要第二个 approval。

结论：不是缺陷，不补迁移。唯一残留的是「重复提交会以原始 SQLite 约束错误暴露」，属于可观测性问题，暂不处理。

---

## 低危 / 整洁性

| # | 位置 | 问题 |
| --- | --- | --- |
| L1 | `supervisor/evidence.ts` `canonicalJson` | `NaN`/`Infinity` 经 `JSON.stringify` 变成 `null`，不同原值产生相同签名摘要；建议显式拒绝非有限数。 |
| L2 | `modules/execution/native-read-executor.ts` finally | `lease.release()` 在 Worker 掉线时抛 `worker_not_ready`，会覆盖 `finally` 里原本要抛的真实错误。 |
| L3 | `modules/plugins/mcp-client.ts:100` | 单帧 JSON 解析失败后静默丢弃（无日志、无计数），排障困难。 |
| L4 | `modules/runtime/agent-loop.ts:404` | 每个工具调用一个 250ms SQLite 轮询定时器；串行执行下开销可接受，但每次都是独立读事务，建议复用 profile 版本的轻量缓存。 |
| L5 | `apps/gateway/src/modules/api/*.ts` 多个文件 | CRLF 换行，与仓库其余 LF 不一致（`.gitattributes` 未强制）。 |
| L6 | 仓库根 | 两个 0 字节垃圾文件 `"${COPROC[1]}"`、`Q, struct.pack(`（未跟踪，某次 heredoc 事故残留）。 |
| L7 | 仓库根 | `AGENTS.md`、`CODE_AUDIT_REPORT.md`、`CODE_AUDIT_WORKTREE.md` 均未纳入版本控制。 |
| L8 | `docs/architecture/overview.md` | 仍保留「等待完整 JSON 回复」的旧描述，与 Web 默认 `stream: true` 矛盾（文档漂移）。 |

---

## 复核：2026-12-21 审计的修复仍在位

| 修复 | 现状 |
| --- | --- |
| DNS 重绑定 / 跳转 SSRF | `modules/plugins/network-policy.ts` 每次跳转重新解析并用自定义 `lookup` 固定连接 IP，保留 TLS 主机名校验；IPv4/IPv6 私网、映射地址、合成 DNS（198.18/15、2001:2::/48）均拒绝。 |
| Vite 桥接跨源 | `requestIsLocal` 校验 `Host`、`Origin`、JSON Content-Type（仍缺身份校验，见 H2）。 |
| 插件通配越权宿主终端 | `permitted-tools.ts` `plugins: true` 不再覆盖 `read/glob/grep/write/edit/shell/terminal.*/memory_*`；`tool-registry.ts` 拒绝注册非白名单工具。 |
| 外部工具重放 | `agent-loop.ts` 对 `shell`/`terminal.*`/`bash.*`/`mcp.*` 的 `executing` 状态直接抛错保留未知事实；`settlement-safety.ts` 拒绝在未闭合时结算。 |

其他值得记录的正面结论：

- `GatewayStore.transaction` 强制同步、禁止嵌套、每次提交后校验 Ownership 不变量，`COMMIT` 失败标记 `StoreCommitUncertainError` 并 fail-closed。
- 写入协议有大小上限、SHA-256 载荷校验、`storage_commit_ledger` 幂等重放，结果在提交前完成序列化校验（超限即回滚）。
- 原生执行链路：一次性启动授权（`latestStartAt`/`executionDeadlineAt` 双重时间界）、`launch` 只能消费一次、关闭证据与回执经 Ed25519 验签并逐条核对 `evidenceReferences`。
- Rust 引擎全部文件操作用 `openat2` + `RESOLVE_BENEATH | NO_MAGICLINKS | NO_SYMLINKS`，写操作先落 `mutation_planned` 计划再 ack，`split_target` 拒绝绝对路径与 `..`。
- Skill 加载校验 inode/size/mtime + SHA-256，读取时二次校验；Web 前端无 `dangerouslySetInnerHTML`/`rehype-raw`，Markdown 渲染不存在 HTML 注入面。
- 运行存储预留在迁移 026 的触发器上随终态释放，`manual_review` 由 Recovery Gate 显式释放，未见预留泄漏。

## 建议修复顺序

1. **H1**（MCP 递归 + 进程级错误处理）—— 唯一能直接打死控制平面的缺陷，改动小。
2. **H3**（owned-run 巡检）—— 触发条件罕见但后果是「Bot 永久静默」，且补上后能兜住所有 loop 丢失场景。
3. **H2**（桥接 token）—— 开发服务器期间的真实跨用户越权。
4. **M1、M3** 属于状态机与策略一致性修正，改动局部、回归成本低。
5. **M4、M5、M6、M7** 按版本节奏安排；**M2** 与 L 系列可随手清理。
