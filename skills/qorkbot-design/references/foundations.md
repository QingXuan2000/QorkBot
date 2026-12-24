# 视觉基础

以下路径相对 `apps/web/src/`。完整变量见 [tokens.css](../assets/tokens.css)。灰度色阶的数字并非严格的亮度顺序，组件用语义名选色。

## 表面和对比

|用途|变量|浅色|深色|
|---|---|---|---|
|外壳、顶栏、侧栏|--sidebar|#f0f0f0|#0a0a0a|
|工作区|--background|#f7f7f7|#111111|
|低强调分组|--surface-quiet|#f4f4f4|#151515|
|控件悬停|--surface|#f1f1f1|#1b1b1b|
|浮动面板|--elevated|#ffffff|#1e1e1e|
|输入框|--composer|#ffffff|#1d1d1d|
|用户消息|--user-bubble|#e8e8e8|#292929|
|正文、强文字|--foreground / --foreground-strong|#3a3a3a / #171717|#eeeeee / #ffffff|
|说明|--muted-foreground|#696969|#b3b3b3|
|边线、强调边线|--border / --border-strong|#dddddd / #c4c4c4|#333333 / #505050|
|主动作、其文字|--primary / --primary-foreground|#171717 / #ffffff|#f2f2f2 / #111111|
|代码、代码标题|--code-bg / --code-header|#ededed / #e3e3e3|#090909 / #1e1e1e|
|遮罩|--backdrop|黑 36%|黑 64%|

- 用 `hooks/useTheme.ts` 解析 light、dark、system。根节点的 data-theme 写入解析结果，color-scheme 同步原生控件。只有跟随系统时监听媒体变化，避免保存解析结果覆盖用户偏好。
- 状态用动词、图标和文本共同区分。success、danger、warn 主要是中性色。保留既有头像色、置顶星标、错误提示图标和语法高亮的例外。图表用 chart-1 至 chart-5，辅以标签、数值、图例。
- 外壳与工作区用底色区分。普通行不加投影。主按钮、输入框、检查器和对话框依次用 shadow-xs、sm、md、lg。输入框聚焦后改为主色描边。

## 排版

从本地 @fontsource-variable 加载 Hanken Grotesk wght、Newsreader standard 与 standard-italic、JetBrains Mono wght。保留系统中文回退，尤其是 PingFang SC、Microsoft YaHei 和 Noto Sans CJK SC。

|角色|字体变量|字号 / 行高|
|---|---|---|
|界面正文|--font-ui|14px / 1.55|
|用户消息|--font-user-message|14.5px / 1.65|
|助手 Markdown|--font-response|16px / 1.75，段后 16px|
|回复 h1 至 h3|--font-response|1.32、1.18、1.04em / 1.35，字距 -0.018em|
|代码块|--font-mono|12px / 1.65|
|输入区|--font-sans|15px / 1.62|
|设置小节、说明|--font-ui|15px / 20px、12px / 1.5|

字重 regular、medium、semibold、bold 在浅色为 430、550、580、600，深色为 400、500、560、600。标题强调用 bold，控件用 semibold。中英文混排检查基线、长 URL 换行和实际字形。

## 尺寸与形状

- 4px 为单位，半步用于微调。inset 和 gap 的 xs 到 xl 为 4、8、12、16、24px，gap-2xl 为 32px。layout 的 sm 至 xl 为 16、24、32、48px。新增 CSS 优先使用对应的 `--space-inset-*`、`--space-gap-*`、`--space-layout-*`。
- radius 的 xs、sm、md、lg、xl、2xl 分别是 9、16、22、28、35、44px。常用顺序为局部小角、小按钮、标准控件、分组、浮层、画布。full 是长轨道，circle 是真圆。
- 保留 `styles/g2-corners.css` 中原生 corner-shape: squircle 和例外选择器。品牌 SVG、bot-avatars、圆点、开关滑块保持原形。Lucide 图标通常 14–20px，直接用 currentColor。BotAvatar 的 xs 至 xl 为 22、34、46、58、168px，平面着色，工作、暂停和不可用状态沿用现有逻辑。
- 不支持原生形状时，入口在首次渲染前执行 installG2Fallback，挂载 G2ShadowFilters。曲线路径用每角两段三次贝塞尔。外层绘制阴影与焦点，内层裁切。保留 composer-wrap、g2-modal-frame、g2-inspector-frame、g2-search-frame 和 g2-feedback-frame，检查滚动和缩放时的外轮廓。实现见 `lib/g2-*.ts` 与仓库 `docs/architecture/g2-corners.md`。仅复制变量不会实现连续圆角。

## 动效与输入状态

- `styles/motion.css` 定义 140ms 快速反馈、220ms 展开，曲线 cubic-bezier(.2,.8,.2,1)。按钮按下缩放至 .97，禁用时无位移。Bot 设置面板入场可用既有 320ms 动画，选中指示与局部 spotlight 仅用于已有场景。
- Modal 遮罩淡入 160ms，面板由 y=12px、scale=.98 进入，弹簧 stiffness 420、damping 34、mass .8。保留 MotionConfig reducedMotion="user" 和 CSS 减少动效分支，关闭非必要缩放、聚光及过渡。
- 键盘焦点默认 2px 主色线、偏移 2px、外加 4px focus-ring。输入框改由父容器体现焦点时必须保留可见标记。滚动条使用透明轨道和灰阶滑块，强制颜色模式尊重系统。
