# CodeBridge Workbench

工作台当前源码的视觉与交互基线。参考视口为 1440 × 900，同时覆盖 320 px 窄屏、平板、桌面和超宽屏。安装版能力以[发布记录](../release-status.md)为准。

## 1. 产品目标

工作台从运行总览开始。先看服务与待办，再进入会话、任务或管理。只有会话常驻项目树，其他页面让出完整内容区。

- 工作空间组织项目，项目组织会话。Agent 表示会话由谁执行。移动归属只整理列表，实际运行目录显示在标题下。
- Agent 健康、队列暂停、任务启用、消息送达和用户审批各自读取对应状态。进度动画不能代替业务回执。
- 首页展示可采取行动的摘要。详情提供来源、编辑、校验、撤销或重试。未配置能力显示真实限制。
- 日夜模式共用布局、控件顺序和阅读位置。只在明确的提交动作后执行写入，保留原有渠道鉴权和审批。

### 1.1 视觉资产

桥仔的识别特征是双芽、竖眼和带小拱口的轮廓。顶栏和回复头像使用 32 px 简化标志，大图保留同色压纹和手势。新建、读取、待确认、已核验、异常和空状态按需使用挥手、工作、等待、完成、检查和休息姿态。只在收到对应结果后显示完成状态。

字标、标志和角色位于 `apps/web/public/brand/`。通用图标来自 `components/bridge-icons.svg`，通过 `icons.tsx` 引用。24 单位画布、圆角实心轮廓、镂空细节，常用尺寸为 16–20 px。文件夹在当前项目显示橙色页签，展开和空目录使用不同造型。保留可辨认的 Agent 和渠道品牌图形。

## 2. 视觉基调

| Theme | 主色 | 气质 | 使用环境 |
| --- | --- | --- | --- |
| `Paper Jade` | 雾白 + 墨黑 `#18181C` | 清晰、轻盈、精确 | 明亮环境、日间工作 |
| `Carbon Jade` | 石墨黑 + 月白 `#F5F5F6` | 沉稳、专注、技术感 | 暗光环境、长时间编码 |

### 2.1 色彩与层次

- 页面以中性色为主。`--cb-signal` 使用 `#FF4927` 标识活动、启用和主标题句点。该色不承担小字内容，说明文字在浅底用 `#BD351B`，深底用 `#FF856D`。
- 消息比例图用蓝、绿和粉红区分来源，图例同时给名称和条数。成功、提醒、失败、过期分别有对应文案。
- 顶栏导航使用平移的反色底片。输入框和新建入口允许局部低透明度光影。目录、正文和表格使用不透明表面。
- 页面图标继承文字颜色。品牌标识可保留原色，功能图标配有状态或可读的辅助名称。

## 3. Design Tokens

### 3.1 实现约束

- Token 名称使用 `agnet.{role}`，页面只消费语义角色。
- 颜色与阴影 Token 在 `src/index.css` 中以 CSS 自定义属性（`--agnet-{role}`）定义：`Paper Jade` 挂在 `:root`，`Carbon Jade` 挂在 `[data-theme="carbon"]`，通过 `@theme inline` 暴露为 Tailwind 语义 Utility（`bg-surface`、`text-ink`、`border-line`、`shadow-panel` 等）。主题由应用根节点的 `data-theme` 属性切换；`index.html` 内联脚本在首帧前从 localStorage/系统偏好恢复主题，避免启动闪屏。
- `src/index.css` 允许 Tailwind 框架入口、字体、语义 Token、跨组件 motion/accessibility 规则，以及 ProseMirror 等第三方编辑器所需的严格作用域样式；业务布局仍由 Tailwind Utility 与 shadcn 基础组件实现，不新增全局无作用域选择器、CSS Module 或 styled-components。
- 组件内部禁止直接写原始颜色或 TS Class Map；阴影透明度除外。组件之间不再传递 `theme` 属性来改变颜色（Mermaid 等需要 JS 感知主题的第三方渲染除外）。
- 数值尺寸必须来自本节的间距、圆角、字号或组件尺寸。

### 3.2 Paper Jade

| Token | Value | Use |
| --- | --- | --- |
| `agnet.canvas` | `#F4F4F3` | 应用画布 |
| `agnet.sidebar` | `#F6F6F6` | 项目树 |
| `agnet.surface` | `#FFFFFF` | 对话区、浮层和面板 |
| `agnet.surfaceSoft` | `#F1F1F3` | 次级控件 |
| `agnet.surfaceTint` | `#F8F8F9` | 代码、Diff 和分组底色 |
| `agnet.overlay` | `#FFFFFF` | Composer 与浮动交互层；Paper 使用 94% 强度 |
| `agnet.ink` | `#151518` | 一级文字 |
| `agnet.inkSoft` | `#36363D` | 正文 |
| `agnet.muted` | `#67676E` | 次级文字 |
| `agnet.faint` | `#696972` | 辅助信息 |
| `agnet.line` | `#E9E9EB` | 普通边线 |
| `agnet.lineStrong` | `#DADADD` | 强调边线 |
| `agnet.accent` | `#18181C` | 主动作和活动标识 |
| `agnet.accentInk` | `#FFFFFF` | Accent 底色上的文字 |
| `agnet.accentSoft` | `#EAEAEC` | 次级强调 |
| `agnet.success` | `#18734F` | 成功 |
| `agnet.warning` | `#82520A` | 等待和审批 |
| `agnet.danger` | `#AC3122` | 失败和删除 |
| `agnet.dangerSoft` | `#FFF0EA` | 错误卡片与 Diff 删除行底色 |
| `agnet.successSoft` | `#E3F5EC` | Diff 新增行底色 |
| `agnet.controlAccent` | `#24242B` | 高亮不足场景下的控件强调（Slider 等） |

Agent 标识色（Paper / Carbon）：`codex #10A37F / #2FC79E`，`claude #D97757 / #E88A68`，`cursor #525761 / #9AA0AA`，`pi #7A6FF0 / #9A8FF7`，`opencode #E8863C / #F09A55`。仅用于 3px 身份条。

### 3.3 Carbon Jade

| Token | Value | Use |
| --- | --- | --- |
| `agnet.canvas` | `#0E0E0F` | 应用画布 |
| `agnet.sidebar` | `#141415` | 项目树 |
| `agnet.surface` | `#19191A` | 对话区、浮层和面板 |
| `agnet.surfaceSoft` | `#252526` | 次级控件 |
| `agnet.surfaceTint` | `#1E1E1F` | 代码、Diff 和分组底色 |
| `agnet.overlay` | `#1D1D1D` | Composer 与浮动交互层；Carbon 使用 84% 强度 |
| `agnet.ink` | `#F7F6F4` | 一级文字 |
| `agnet.inkSoft` | `#DADAE0` | 正文 |
| `agnet.muted` | `#ACACB4` | 次级文字 |
| `agnet.faint` | `#9A9BA3` | 辅助信息（满足 WCAG AA） |
| `agnet.line` | `#303031` | 普通边线 |
| `agnet.lineStrong` | `#414147` | 强调边线 |
| `agnet.accent` | `#F5F5F6` | 主动作和活动标识 |
| `agnet.accentInk` | `#141415` | Accent 底色上的文字 |
| `agnet.accentSoft` | `#2C2C30` | 次级强调 |
| `agnet.success` | `#75DFA9` | 成功 |
| `agnet.warning` | `#F9C17C` | 等待和审批 |
| `agnet.danger` | `#FF9989` | 失败和删除 |
| `agnet.dangerSoft` | `#48231E` | 错误卡片与 Diff 删除行底色 |
| `agnet.successSoft` | `#163C31` | Diff 新增行底色 |
| `agnet.controlAccent` | `#F2F2F5` | 高亮不足场景下的控件强调（Slider 等） |

Agent 标识色 Carbon 取值见 §3.2 末。

状态底色约束：`successSoft` 仅用于 Diff 新增行，不作为普通“已安装 / 已配置 / 运行正常”状态或大面积面板底色。被动成功状态使用中性 `surface` 底色，并以文字和图标表达；只有错误、警告等需要用户处理的状态可以使用对应的轻量语义底色。

### 3.4 几何 Token

| 部位 | 几何与定位 |
| --- | --- |
| 顶栏 | 桌面高度 84 px。导航、搜索、主题和待办按钮的外框同高 40 px。窄屏采用 36 或 34 px |
| 常规页面 | 宽度上限 1192 px。标题、筛选器、列表和顶栏左右共线。手机侧距 16 px |
| 会话画布 | 宽度上限 1480 px，桌面占视口 94%。左栏 285–330 px，折叠轨 68 px |
| 内容列 | 以主窗剩余空间居中，宽度上限 808 px。标题、分隔线、消息、错误栏、队列与输入框共用 `--thread-width` |
| 项目管理 | 项目树和正文独立滚动。批量管理弹窗上限 590 px，手机目录抽屉上限 315 px |
| 阅读 | 界面正文 14 px，对话正文 15 px，时间与路径使用 Commit Mono 和等宽数字 |
| 圆角 | 大面板 22–26 px，输入框 20 px，小控件 8–14 px。选项切换使用短圆角轨道 |

常用间距为 4、8、12、16、20、24、32 px。中文长标题允许省略，保留完整可访问名称。

### 3.5 字体与文字层级

品牌与标题使用 Avenir Next、Helvetica Neue 和系统无衬线回退。中文优先苹方或微软雅黑，正文随平台使用原生界面字体，命令、路径与技术数值使用随包分发的 Commit Mono。

| Role | Typography | Tailwind baseline | Use |
| --- | --- | --- | --- |
| Page title | `16px / 24px`, `600`, `-0.01em` | `text-base font-semibold tracking-tight` | 当前 Agent、主要页面标题 |
| Section title | `13px / 20px`, `600` | `text-[13px] font-semibold` | Plan、Approval、设置分组 |
| Session title | `12px / 18px`, `500` | `text-xs font-medium` | Session 列表与对话标题 |
| Conversation | `14px / 28px`, `400` | `text-sm font-normal leading-7` | 用户消息与 Agent 最终回答 |
| UI body | `14px / 22px`, `400` | `text-sm font-normal leading-5` | 菜单描述、普通界面文本 |
| Metadata | `12px / 16px`, `500` | `text-xs font-medium` | 状态、时间、数量 |
| Eyebrow | `12px / 16px`, `400` display sans | `font-brand text-xs font-normal uppercase tracking-[0.1em]` | 分组/区块小标题(PROVIDERS、AGENT PROFILE、会话);拉丁与中文均使用品牌无衬线字体栈 |
| Card title | `12px / 16px`, `600` | `text-xs font-semibold` | Plan/审批/工具等卡片头 |
| Machine label | `11–12px / 18px`, `400` mono | `font-mono text-[11px]` | `/command`、工具名、模型 ID |
| Path and code | `12px / 20px`, `400` mono | `font-mono text-xs leading-5` | 文件路径、命令、代码和 Diff |
| Brand wordmark | `14–24px / 1`, `400` display sans | `font-brand` | CodeBridge 品牌字标和少量产品识别位 |
| Empty-state display | `24px / 1`, `400` display sans | `font-brand text-2xl leading-none` | 空 Session 中的拉丁字符 Agent 或产品名称 |

约束：

- 中文正文、标题和 Session 名称使用系统无衬线字体栈，不使用全大写或人为增加字间距。
- `font-brand` 用于标题、产品字标和空状态，中文直接回退到系统黑体。
- `font-brand` 不用于长篇正文。
- 对话正文默认正常字重；粗体只来自 Markdown 语义，不将整段 Agent 输出加粗。
- 等宽字体只用于机器生成或需要字符对齐的信息，不能用于长篇自然语言正文。
- 同一信息层级在 Paper Jade 与 Carbon Jade 中保持完全一致的字号、行高和字重。
- 字体层级必须通过基础组件落地，页面层不得临时引入新的字号或字体族。
- 折叠链路图形统一用于导航、浏览器图标和分发字标。各 Agent 使用各自的几何图标。
- 品牌资产仍位于 `apps/web/public/brand/` 并保留旧文件名。

## 4. 信息架构

### 4.1 顶部导航与页面入口

品牌返回总览。主导航依次为总览、会话、任务、待处理、协作、管理。管理菜单包含个人工作助手、Agent 与模型、消息渠道、Skills、配置中心。手机通过「更多」访问次级功能。搜索和主题始终可达。

| 页面 | 正常路径 | 保护与返回 |
| --- | --- | --- |
| 运行总览 | 点阵双手、在线 Agent 和待办摘要。近 24 小时、7 天、30 天的会话分布与渠道消息数。点状态卡展开 3D 拓扑 | 连接异常指向检查入口。缺消息统计时显示已连接渠道。暂停按钮和系统弱动效偏好控制手势、图表和拓扑 |
| 会话 | 工作空间 → 项目 → 会话。按标题、目录、来源或运行状态筛选，标题可打开全量会话管理 | 运行中或暂停的队列先处理。移动不改变历史和磁盘路径。回收站可恢复，永久删除需再次确认 |
| 自动化任务 | 定时任务、本地计划、推送、告警分区。定时任务可按下次触发查看、预检、编辑和批量整理 | 普通计划切换先确认。等待核对、已结束和限时跟进走专用详情。暂停仅影响未来触发 |
| 待处理 | 按类型筛选，进入对应会话或运行，返回时保留筛选和位置 | Agent 权限请求、运行步骤审批和流程审核分开处理。无法确认目标时不代选其他审批 |
| [个人工作助手](../zh-CN/personal-assistant.md) | 顶部切换现在、待审核、跟进、稍后和已处理。宽屏左侧筛选，右侧核对操作进度、上次回复和下次复查时间。窄屏点击事项进入详情。查询、联系人和操作按需展开 | 单笔操作只在本人私聊确认，工作台只提供预览、停止和结果查证。本人回复、机器人答复分别授权。已接管的群事项保留原跟进人。回复进度后保留后续事项 |
| 协作管理 | 群组授权、能力目录、临时授权、操作记录。先显示名称与适用环境，再展开有效权限和例外 | 沿用所有者确认、群成员复核和版本检查。未识别的对象保留核对入口 |
| Agent 与模型 | 列表卡片展示安装、配置和运行状态。按需展开安装与配置。另有供应商、运行环境与阅读偏好 | 只显示运行时可用选项。诊断结果区分未测试和已验证 |
| 消息渠道 | 先选择飞书、Telegram 或本机 Web。飞书详情含连接、成员、回复规则和协作权限 | Web 跳转到主机信息。飞书第四页签保留旧项目授权与问答模型，新策略统一进入协作管理 |
| Skills | 技能目录、Agent 分发、软链对账和活动记录。列表显示说明、全局状态和可见范围 | 变更先预览。覆盖冲突、指纹变化与失效需要重新核对 |
| 配置中心 | 八张场景卡进入设置。支持搜索、还原、分组预览、版本冲突核对和差异确认 | 主机与安全只读。目录与详情都能看到保存结果和重启提示 |

### 4.2 工作空间与会话

空间名打开纵向切换和管理。目录可单独或全部折叠，折叠后保留活跃提示。新建按钮打开空白编辑区，首次发送才创建会话。项目旁的加号支持先选 Agent 和标题，再选择「仅创建」或「创建并进入」。目录选择器只回填表单，Runner 在登记和创建时重新核验路径。

切换保留当前页面内的草稿、附件和阅读位置。只在浏览器持久保存非敏感的界面偏好。结果不明时显示待核实提示，原样重试沿用请求编号。修改正文、附件、模型、权限或推理参数后按新请求处理。

### 4.3 对话窗口

标题和 Agent 头像靠内容列左沿，收藏与更多靠右，用户气泡和输入框的右沿一致。主标题下显示实际 Agent 和目录简称。长路径可通过提示查看。活动状态用波形、动作、耗时和已知的工具调用次数表达，展开查看步骤。历史记录不播放实时动画。

## 5. 组件规范

### 5.1 AgentBrandIcon

- 已知 Agent 使用本地品牌 SVG，继承当前文字颜色，不依赖 CDN。
- 顶部图标尺寸 `17px`；Header 尺寸 `14px`。
- SVG 为装饰元素时设置 `aria-hidden`，按钮提供完整 Agent 名称。
- 未知 Agent 使用通用 `Bot` 图形，不回退到任意其他品牌。

### 5.2 SessionRow

- 默认无卡片边框，使用留白分组。
- 选中态才出现 Surface、边线和轻阴影。
- 标题单行截断；完整标题通过 `title` 或操作菜单访问。
- PIN 排在状态和时间之前；危险操作不出现在行内。

### 5.3 ConversationMessage

- 用户消息靠右并使用 `accent` 和 `accentInk`，最大宽度 `72%`。
- Agent 消息靠左，不加普通聊天气泡；Markdown 正文使用舒展行高。
- 思考/进度与最终回答由事件 phase 区分，但不显示模型内部推理原文。
- Markdown 支持标题、列表、表格、链接、引用、行内代码和代码块。

### 5.4 ToolCall

- 默认折叠，摘要展示工具名、可理解的目标、状态和耗时。
- 展开后展示结构化输入与输出；长内容可滚动。
- Running、Completed、Failed 同时使用文字和图标。
- 连续的底层事件合并为一次 Tool Call，不按事件逐行铺满页面。

### 5.5 Plan / Diff / Approval

- Plan 显示步骤完成度，不复制 Runtime 状态机。
- Diff 使用文件级入口和行级增删语义，避免全屏原始 JSON。
- Approval 必须说明动作、目标、影响范围和授权时效。
- Allow 与 Deny 都给出明确完成状态；生产或共享环境写入不得默认授权。

### 5.6 Composer

- Composer 是一个圆角输入表面，垂直顺序固定为：可选附件区、Rich Markdown 编辑区、最小操作行。Paper Jade 与 Carbon Jade 的几何、间距、字体和控件位置完全一致。
- 操作行左侧是附件、可用目录、权限与模型，右侧是字数、浏览器支持的语音输入、停止与发送。语音需先确认浏览器可能使用外部识别服务，只回填草稿。
- 回形针菜单提供添加文件、插入目录上下文和添加工作目录。输入 `/` 或 `@` 可直接筛选候选。
- 图片与其他文件都显示在编辑器上方：图片为可移除缩略图，其他文件为可移除文件卡。
- 模型与权限选项来自当前 Agent 的 Session Config Options；禁止在 Web 枚举 Codex、Claude Code、Cursor 或其他厂商的固定值。
- `model` 使用 Select，`thought_level` 使用离散 Slider，`mode` 使用 Select；`model_config` 中具备 fast/speed 语义的选项使用 Speed Select。控件形态由配置类别与语义决定，具体值与说明始终由 Agent Adapter 提供。
- Reasoning Slider 只展示 Adapter 上报的真实等级；Session 未显式覆盖时，滑块定位到 Adapter 的 `currentValue`，标签追加 `· Default`。用户设置后保存为当前 Session 覆盖，并可通过 `Use default` 清除覆盖。
- Agent 自定义配置以 Session `config_overrides` 持久化，并在运行时通过 ACP `session/set_config_option` 应用；Web 不为 Codex、Claude Code 或其他 Agent 建立专属配置页面。
- 模型、Reasoning、Speed 等输入器状态变化不得卸载历史 Markdown、公式或 Mermaid；历史内容只有在内容或主题变化时才允许重新渲染。
- 权限选择是当前 Session 的显式覆盖；未选择时显示 `Agent default` 并服从 Agent、本机或企业策略，不把探测 Session 的临时默认值写入业务 Session。
- Agent 未报告模型、权限、命令或上下文能力时，不显示对应的空控件。
- Pi SDK Adapter 应上报模型和原生 Thinking Level；OpenCode 通过 Backend 配置进入 Agent Registry，并沿用相同 Session Config Options，不建立厂商专属页面。
- Rich Markdown 直接呈现段落、标题、有序/无序列表、任务列表、引用、链接、粗体、斜体、删除线和行内代码。
- fenced code、Mermaid、表格、块级数学与不支持的扩展保持为可编辑 source block；解析失败必须保留原文，不能静默删除内容。
- 编辑器在前端序列化为 canonical Markdown 后，仍通过现有 `message` 字符串提交。要求语义等价，不要求字节级语法等同。
- 不支持的能力不显示空按钮；运行时无命令时 `/` 不展示。
- `Enter` 发送、`Shift+Enter` 换行；IME 合成期间不得误发送。
- command/context picker 处理 Enter 时优先选择候选；Escape 关闭，方向键移动，Tab 选择。
- 序列化失败必须阻止发送、显示就地错误，并保留草稿与附件；解析失败回退为 source block 后仍可发送。
- Run 活动时 Stop 由权威 Runtime 状态显示；Send 仍可提交下一条并进入现有队列。Queue 继续位于 Composer 上方。
- Markdown/附件仍通过现有 atomic Session message command 提交；Composer 不拥有 Session、Queue、Run、网络或幂等状态。
- 附件和目录必须使用系统选择器或浏览器授权能力，不能要求用户手写本地绝对路径。

### 5.7 浮动表面与 Assistant 动效

- `PopoverContent` 与 `SelectContent` 默认保持 solid；只有显式 `surface="frosted"` 才使用 `agnet.overlay` 与 backdrop blur。
- 新追加且未 sealed 的 Assistant Segment 可按段落执行 `240ms`、上移 `6–8px` 的轻量 stagger reveal。
- 初始 snapshot hydration、加载更早 Timeline、加载更多 Segment 与 Session 切换不得重放 reveal。
- 仅最后一个未 sealed Assistant Segment 显示 accent caret；Thought、Work、Tool、Approval 和 Error 不显示该 caret。
- `prefers-reduced-motion: reduce` 关闭 reveal、caret、Composer sweep；Composer breathe 与附件 chip pop 仅通过 `motion-safe` 启用。
- 动效不改变布局测量、滚动锚点、事件处理或完成 Segment 的 memoization。

### 5.8 桥仔

使用一个轮廓，分别驱动眼睛、手臂、小芽和阴影。欢迎区宽 112 px，窄屏缩小。标题栏的状态标记宽 25 px，保留状态色和文字。动作只响应已发生的界面事件。

| 界面状态 | 动作 | 解除条件 |
| --- | --- | --- |
| 空白会话 | hello 挥手，品牌悬停时眨眼 | 开始输入或选择项目 |
| 有草稿 | focus 低头读字 | 清空草稿或提交 |
| 有附件 | file 接住纸页 | 移除附件或提交 |
| 加载、核验、执行 | work 交替敲击，左右括号错开移动 | 回应、停止或进入等待 |
| 选择目录、待确认 | wait 托手，看向依次跳动的三个点 | 操作已确认、取消或过期 |
| 请求失败、队列暂停 | hmm 歪头，提示核实原因 | 恢复或关闭 |
| 明确成功的反馈 | joy 跃起一次，阴影随离地缩小 | 提示消失 |
| 待办为空 | sleep 闭眼呼吸 | 列表有新事项 |

会话标题只跟随当前执行轮次。历史审批、已过期请求与普通通知不会触发等待或庆祝。动画隐藏于辅助技术，状态文本独立可读。系统减少动态效果时保留静态姿态。

## 6. 状态与空态

每个数据组件至少处理：

- `loading`：使用结构稳定的 Skeleton，不让列宽跳动。
- `empty`：说明当前对象为空，并提供唯一的下一步动作；不展示示例业务内容。
- `error`：靠近失败区域，提供错误原因和重试入口。
- `offline`：保留历史可读性，禁用需要 Agent 的动作。
- `needs approval`：在时间线和 Session 状态中同时可发现。

全局空态只表达产品能力：选择 Agent、创建 Session、输入目标。禁止写死日志、订单、发布或特定项目字段。

## 7. 交互规则

- 切换 Agent 时恢复该 Agent 上次选择的 Session；无历史时进入空 Session 状态。
- 切换 Session 立即取消旧 SSE，并以新 Session 的 History → Commands → Config Options → Live Events 顺序恢复。
- 模型选择按 Session 持久化，加载期间不能用空值覆盖服务端当前值。
- Flow 只绑定下一次 Run；切换 Flow 不修改历史 Run。
- PIN、重命名、归档和删除通过紧凑菜单管理；删除必须二次确认。
- Theme 在本地持久化；系统主题只作为首次默认值。
- 所有异步动作必须有就地反馈，不能使用 `console`、浏览器 `prompt` 或 `confirm` 作为产品交互。

## 8. 响应式与可访问性

- 1041 px 以上展示完整工作空间，761–1040 px 默认显示图标轨，760 px 及以下使用原生模态抽屉。点遮罩、按 Esc 或选中会话后可收起。
- 手机优先保留输入、发送和停止操作。空间不足时先隐藏计数等补充信息，保留文件和目录入口。
- 搜索面板支持上下键、Enter、Esc，中文组字不触发发送或快捷键。图标按钮带可读名称，焦点可见。
- 浅深两套主题分别检查正文、反色消息、图表和表单。动效遵循系统偏好。切后台或滚出视野后停绘点阵。

## 9. 工程约束

- 技术栈固定为 React + Vite + TypeScript + Tailwind CSS + shadcn/ui。
- Hono 只提供 API、SSE 和可选静态资源托管。
- 不引入第二套全局状态机；服务端 Session、Run 和 Event 是事实来源。
- 语义变量放在 `index.css`，共享几何与交互放在工作台样式中，页面专属布局用局部选择器限定。所有浮层继承当前主题。
- 功能组件不得访问虚构数据；Demo 数据只允许存在于显式 Preview 入口。
- 页面不枚举厂商模型、Skill、MCP 或命令；全部由 Agent Adapter 和 Registry 动态报告。
- 视觉调整先更新本文档和语义 Token，再更新基础组件，最后组合页面。

## 10. 验收清单

### 导航

- Agent 与 Session 层级清晰，工作空间与执行身份分开。
- Agent 品牌图标尺寸一致，选中态与健康状态均可辨识。
- 每个 Agent 保留最近打开的 Session。

### 会话

- 新建、搜索、切换、PIN、重命名、归档和删除可用。
- 切换 Session 不串历史、不重置模型、不阻塞导航。
- Provider 历史和实时事件合并后无重复。

### 对话

- Markdown、Tool Call、状态、错误和审批清晰可读。
- 不展示原始事件洪流或内部推理原文。
- Rich Markdown、输入、换行、命令、附件、模型、Reasoning、Speed、权限、Flow 和 Workspace 能力按运行时状态工作。
- 活动 Run 保留 Stop，同时允许发送下一条进入队列；历史加载与 Session 切换不重放 Assistant reveal。

### 主题与质量

- Paper Jade 和 Carbon Jade 布局完全同构。
- 磨砂表面只出现在 Composer 与获准浮层，其他结构表面保持不透明。
- `1440 × 900` 无溢出，主要动作不落出视口。
- `pnpm lint`、Web 测试和生产构建通过。
