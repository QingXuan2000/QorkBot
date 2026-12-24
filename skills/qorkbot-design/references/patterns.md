# 页面与组件

文件名相对 `apps/web/src/components/`，样式相对 `apps/web/src/styles/`。先从 `App.tsx` 看哪些状态真正进入组件。以实际用到的选择器和最终层叠为准，例如 BotGate 当前只展示标志，样式表中遗留的标题和按钮规则不代表需要添加这些内容。

## 工作区与导航

- 固定侧栏和顶栏共享 sidebar 底色。app-shell 高 100dvh，桌面让出 284px，收起后恢复全宽。app-stage 纵向布置 TopBar 和 app-workspace，画布左右和底部留 16px，圆角 44px。main-pane 可收缩，Inspector 与它同级并浮在右上方，避免开关时正文重新换行。
- Sidebar 从品牌行、创建操作、可滚动 Bot 列表到底部连接与偏好。列表项至少 60px，内边距 8×10px，间距 12px，圆角 22px。头像旁展示名称和截断的最近消息。选中和悬停使用 background，保留 aria-selected、置顶标记及触屏可见的拖动柄。删除等动作收进上下文菜单。
- TopBar 最小高 56px。左侧切换导航，中间搜索最大宽 400px、最小高 32px，右侧开关会话信息。无 Bot 时禁用检查器。BotSearch 按精确名称、前缀、包含、ID 或模型依次匹配。Ctrl+Shift+K 聚焦，方向键循环，Enter 选择，Esc 关闭。保留 combobox、listbox 与活动项关联。
- Inspector 距上下右侧各 16px，宽 min(326px, 100% − 32px)，圆角 35px，固定标题与关闭，内容内部滚动。关闭时设置 inert 与 aria-hidden。上下文未知时显示“尚未统计”，进度和数值使用同一份 usage。

## 消息与输入

- 未选 Bot 用 BotGate。已选且确实无消息时使用低对比 BrandMark 水印。将加载中、错误重试和空历史分开。加载前一个 Bot 的历史时禁止闪现旧消息。
- ConversationView 内分 conversation-scroll-shell 与 composer-dock。滚动区内 conversation-column 和底部 composer-wrap 都居中，最大宽 760px，桌面左右内距 28px。flex 子级允许 min-height: 0 和 min-width: 0。消息间距 32px。
- 用户消息靠右，宽度上限 min(78%, 610px)，气泡内距 12×16px，左上起顺时针圆角 35/35/16/35px，保留换行。助手使用 34px 头像、12px 间隙和可收缩的正文列。工具调用说明与复制动作排在正文下方。生成中展示工作头像及可读状态。
- MarkdownMessage 用 inline-code、code-block-header、code-copy 和可滚动 pre。宽表放 table-scroll，图片交给 ImageLightboxScope 与 LightboxImage，支持标题、缩放平移和前后切换。Mermaid 复用 MermaidDiagram，保留源文和失败提示。不要为排版打开任意原始 HTML。
- 流式输出时只在已跟随底部的情况下自动追读。上滚、触摸或向上翻页时停止跟随，给出“回到底部”。验证长文追加、完成替换和恢复时无重复或跳滚。参考 `tests/streaming-regression.tsx` 和 `src/lib/chat-stream-state.test.ts`（相对 apps/web）。
- Composer 从上到下放排队提示、附件、textarea、工具栏。容器内距 12/12/10/16px，1px border-strong，圆角 35px。输入高度 28–200px，超出后内部滚动。左侧添加附件，右侧 34px 发送。输入法合成期间不提交，Enter 发送，Shift+Enter 换行。
- 文字去空白非空或有附件即可提交，读取中或禁用时除外。发送中且无可提交内容时显示停止，有新内容时允许继续排队。复用禁用原因、计数、附件移除与读取状态。ToolApprovals 放在 Composer 上方，显示实际影响、目标及参数，保留显式批准、拒绝或回答操作。

## 控件、设置和统计

|控件|应用方式|
|---|---|
|button-primary|当前主要动作，最小高 38px，左右 14px，图文间距 8px，字号 12.5px，圆角 22px|
|button-secondary / button-quiet|次级动作用 elevated 加边线，低强调动作透明。sm 高至少 32px，lg 至少 46px|
|icon-button|36px 方形热区，默认 muted，悬停增强。提供中文 aria-label，切换项同步 pressed 或 expanded|
|settings-switch|使用带标签的 checkbox 和 role=switch，轨道 36×20px，16px 圆形滑块移动 16px，焦点映射到轨道|
|settings-inline-select|原生选择器，13px 字号、16px 圆角。保留键盘行为与原生回退|

- GatewaySettingsDialog 桌面宽 min(960px, 100vw − 48px)，左栏 172px。一级导航为常规、模型、Bot、自动化、插件、Gateway。模型与用量以及 Gateway 下的管理页使用二级页签，顶栏和导航同色，内容区独立圆角和滚动。
- settings/SettingsSection 提供标题、说明、元数据和尾部动作。组间距 20px，标题与内容间隔 8px。组内用 surface-quiet、28px 圆角、12×16px 内距。SettingsRow 左侧说明，右侧控件。高级选项用 disclosure，避免每一行再套卡片。Bot 设置先选对象，再分组展示模型、权限等配置。切换对象时同步清除过期反馈。
- SettingsUsage 用三列常用筛选，额外条件折叠。指标两列，最小高 100px，标签 12px，主数值 28px，成本 19px。趋势、占比及明细共享筛选范围，标出单位，未知值与零分开。请求摘要保留名称、数字和展开入口，详细字段按需展开。参考 usage.css、bot-settings.css 和 settings.css。

## 弹层与反馈

- 普通 Modal 宽 590px，小型 480px，受可用宽度限制，高度上限 min(780px, 100dvh − 44px)。保留标题及关闭按钮，长内容在 body 滚动。使用 Portal、可访问名称、最上层 Esc、Tab 循环和关闭后恢复焦点。粗指针优先聚焦容器，避免意外唤起键盘。
- FeedbackProvider 的提示位于右上安全区，最大宽 360px，图标、短文案和关闭操作一行起排。成功和信息用 status，错误用 alert。需要用户明确决定时使用 alertdialog，描述影响对象，取消在前。等待请求完成再提示成功。

## 窄屏变化

|最大宽度|变化|
|---|---|
|900px|侧栏改为遮罩抽屉，宽 min(304px, 88vw)，选中后收起。主画布不再让出侧栏宽度|
|800px|顶栏两侧按内容分配，中间搜索允许收缩，取消横向平移|
|760px|设置改上下布局，一级导航使用五列网格并允许换行，二级页签横向滚动，正文单独滚动|
|640px|正文左右 16px，消息间距 24px，用户宽上限 86%，14px 字、10×12px 内距、28/28/9/28px 圆角。回复行高 1.7，头像列 32px，间距 10px。消息操作常显，输入区左右 10px。普通弹窗靠底|
|600px|普通弹窗贴底、上角 44px、下角为零，设置占满 100dvh。应用安全区，弹窗输入字号 16px，多列表单堆叠，创建提交按钮吸底，权限表逐行堆叠，用量筛选两列|

## 接入示例

将 [GatewayPatterns.tsx](../assets/GatewayPatterns.tsx) 按需放到 `apps/web/src/components/`。沿用 main.tsx 的 CSS、字体、MotionConfig、G2 和 FeedbackProvider，以及 GatewaySettingsDialog 引入的 settings.css。只在已有真实 client 和所选 bot 时挂载。

- **GatewayConversation** 接收 App 中现有 ConversationView 的消息、加载、错误和重载属性作为 view，Composer 的受控值、附件、队列、禁用原因和回调作为 input。它已包含 ToolApprovals，替换原组合时避免重复订阅。沿用 useChatSend 与 SDK，默认流式，关闭时发送 `stream: false` 并等待完整回复。
- **GatewayStatusSection** 嵌入 settings-content，从 client.getBot 和 client.getContextUsage 读取并刷新。它使用 Bot ID、client 和请求版本隔离结果，卸载时取消请求。
- **GatewayStatusDialog** 在需要弹层时承载同一个状态分组，另传 open 与 onClose。已有 Inspector 能满足需求时直接复用。示例仅供集成，未注册新路由或增加 Gateway 接口。
