# QorkBot Web

`apps/web` 是以 Bot 为中心的 React 客户端。界面采用黑白灰单色主题与阅读优先排版，并保留对话页的消息几何：用户消息右对齐成气泡，助手回复无气泡、保持舒适行长与留白。

## 交互约定

- 当前标签页没有选择或创建 Bot 时，主区域显示 Bot 门槛，不进入对话。
- 左侧栏持续作为 Bot 选择器；“创建 Bot”固定在侧栏顶部。
- 选择 Bot 后读取 Gateway 中的权威消息和上下文用量。
- 消息通过 `@qorkbot/sdk` 的 `chat()` 提交；设置中的“流式输出”默认开启，通过 `reply.delta` 逐步显示回复并在 `reply.completed` 时采用完整回复，关闭后等待完整 JSON 回复。
- 等待回复时停止按钮只中止浏览器等待，不代表已取消 Gateway Run。连接中断或主动停止后，界面要求重新载入权威历史，不自动重发消息。
- 侧栏底部提供 Gateway 设置入口，以模态框集中管理连接、外观、流式输出与网页搜索、模型网关、Bot、记忆与自动化、访问与凭据、运维、用量统计及高级 Admin API。

## 本地运行

先启动 Gateway，再在仓库根目录执行：

```bash
pnpm dev:web
```

Vite 默认监听 `127.0.0.1:4319`，并把 `/api` 代理到 `QORKBOT_GATEWAY_URL`（默认 `http://127.0.0.1:4317`）。因为 Client API 不发送 CORS 头，推荐在连接对话框中保留当前页面地址，让 Vite 完成代理。

可用环境变量：

| 变量 | 用途 |
| --- | --- |
| `QORKBOT_GATEWAY_URL` | Vite `/api` 代理目标，默认 `http://127.0.0.1:4317` |
| `QORKBOT_WEB_PORT` | 开发服务器端口，默认 `4319` |
| `QORKBOT_WEB_PREVIEW_PORT` | 构建预览端口，默认 `4320` |
| `QORKBOT_ADMIN_SOCKET` | 本地 Bot 创建桥接使用的显式 Admin Socket 路径 |
| `QORKBOT_DATA_DIR` | 未显式设置 Socket 时，桥接使用 `<dataDir>/admin/control.sock` |
| `QORKBOT_ADMIN_BRIDGE` | 仅在构建预览时设为 `1`，才启用本地 Admin 桥接 |

这些服务端变量可放在 `apps/web/.env.local`。Client API Key 默认由连接对话框输入，只保存在当前标签页的 `sessionStorage`；不要提交到仓库。`VITE_QORKBOT_API_KEY` 仅适合临时本地调试，因为 Vite 会把它打入浏览器产物，不能作为生产密钥方案。

## 界面预览

开发服务器提供不含后端的内存预览：

```text
http://127.0.0.1:4319/?preview=1
```

预览模式只接受开发构建，带示例 Bot、消息和创建流程。所有操作仅存在当前页面内存中，不会调用 Gateway 或写入种子数据。

## Admin 桥接边界

Gateway 管理能力通过 Admin Unix Socket 提供。浏览器不能直接访问 Unix Socket，因此开发服务器提供仅限回环地址的 `/__qorkbot/admin` 包装，并检查来源、方法与路径白名单、请求大小和超时。

回环 TCP 对本机所有用户可见，因此桥接还要求每次启动生成的随机令牌：Vite 通过 `define` 把 `__QORKBOT_ADMIN_BRIDGE_TOKEN__` 注入前端，浏览器以 `x-qorkbot-bridge-token` 请求头回传，桥接用恒定时间比较校验后才转发到 Admin Socket。可用 `QORKBOT_ADMIN_BRIDGE_TOKEN` 覆盖该值（例如在 WSL 内复现问题时固定令牌），未携带或不匹配的请求一律返回 `403`。

桥接白名单覆盖客户端设置页使用的 Bot、模型网关、Memory、Interval Job、API Key、Secret 引用、告警、运维、用量对账与 `web-search` 插件设置（`/api/plugins/web-search/settings`）路由，支持相应的 `GET`、`POST`、`PUT`、`PATCH` 和 `DELETE` 方法。高级 Admin API 面板只能调用白名单中的现有管理路由，不能访问任意 Gateway 路径。

桥接必须与 Gateway 运行在同一 Linux/WSL 用户环境中。Windows 上的 Vite 进程不能直接连接 WSL 的 Unix Socket；需要在 WSL 内启动 Web 开发服务器，或提供同一 Linux 用户可访问的 Socket 路径。创建成功后，客户端会重新通过 Client API 读取 Bot 列表，因为 Admin 创建响应不包含 Client API 的 `availability` 字段。

生产构建默认不暴露 Admin 桥接。生产部署应只发布 `dist/` 静态文件，并由受控反向代理提供同源 `/api` 到 Gateway；不要通过公网开放 Admin Socket。

## 检查与构建

```bash
pnpm --filter @qorkbot/web check
pnpm --filter @qorkbot/web test
pnpm --filter @qorkbot/web build
```

根目录也提供 `pnpm check:web` 与 `pnpm build:web`。

## 资源

页面 Logo 由 `BrandMark` 内置 SVG 绘制并跟随主题前景色，favicon 位于 `public/favicon.svg`。字体使用本地 `@fontsource` 包，不依赖运行时在线字体请求。
