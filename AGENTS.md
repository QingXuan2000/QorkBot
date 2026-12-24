# QorkBot 开发指引

## 项目结构

- `apps/gateway/`：TypeScript、Cordis、SQLite Gateway；入口在 `src/main.ts` 和 `src/kernel/gateway.ts`。
- `apps/web/`：浏览器 WebUI。按 Material 3 Expressive 实现自适应导航、对话画布、输入区和检查器，通过 `@qorkbot/sdk` 调用 Client API，聊天默认使用流式输出，关闭后发送 `stream: false` 并等待完整 JSON 回复。本机 Vite 桥接把浏览器请求转到 Admin Unix socket，用于 Bot、密钥、任务、记忆、运维、告警和模型用量。GorkBot 为闭源产品，仓库不包含其源码；交互按可观察的产品流程原创实现。
- `packages/gateway-contracts/`：公开 API 契约；`packages/sdk/`：客户端。
- `apps/gateway/native/`：Rust workspace、Engine、Sandbox、Node N-API 绑定及 Shell crate。
- `docs/architecture/`、`docs/plans/`：架构与计划；`docs/api/`、`docs/operations/`：接口与运维。
- `scripts/`、`deploy/`：开发、管理、发布与 Linux 部署资产。

## 修改约定

- 先读相关模块及其测试，保留工作区已有修改。不要提交密钥、运行数据库或本地配置中的凭据。
- Gateway 拥有业务状态写入权；通过存储命令队列和写入处理器提交，提交后再发布事件。
- Bot 的 Run Ownership、审批、预算和恢复事实必须持久化。对未知执行结果保持保守，依赖签名回执与关闭证据。
- 插件在 `src/plugins/` 装配，工具实现位于 `src/modules/plugins/`。保持 Bot 工具权限检查；宿主终端具有宿主权限，应明确限制授权。
- Native 工具遵循执行注册、一次性启动授权、Worker/Supervisor、签名回执和恢复流程。隔离、容量或配额验证失败时关闭对应能力。
- 公开协议变更同步契约、SDK、API 文档和相关测试。数据库变更追加迁移并更新表清单与恢复路径。
- 保持 Engine 每次执行独立；Bash 会话、宿主终端和原生文件工具各自遵守其权限边界。

## 开发与验证

- 使用 `.node-version` 和 `package.json` 固定的 Node、pnpm 版本；原生开发使用项目 Rust 工具链。
- Linux 或 WSL 中使用 `pnpm install --frozen-lockfile`、`pnpm doctor`、`pnpm check`、`pnpm build`。
- Gateway 测试：`pnpm --filter @qorkbot/gateway test`。测试前自动编译 Gateway、原生引擎及 Node 绑定，需要 Linux 和 Rust nightly。原生变更需构建原生产物，并在具备隔离条件的 Linux 环境设置 `QORKBOT_NATIVE_INTEGRATION=1` 运行集成测试。
- 原生发布、systemd、配额和恢复验收按 `docs/operations/release-checklist.md` 与相关操作文档执行；开发测试结果不能替代目标主机证据。
- 更新架构或能力时同步 `docs/architecture/overview.md`、`docs/architecture/gateway.md` 和 `docs/plans/action-plan.md` 的当前状态。保留历史验证记录的时间和适用范围。
