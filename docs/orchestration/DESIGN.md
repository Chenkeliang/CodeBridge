# CodeBridge Workbench

- Version: `1.0.0`
- Status: `Implementation baseline`
- Updated: `2026-08-14`
- Product: Multi-agent conversation workbench
- Themes: `Paper Jade` / `Carbon Jade`
- Reference viewport: `1440 × 900`
- Design controls: `DESIGN_VARIANCE 3` / `MOTION_INTENSITY 4` / `VISUAL_DENSITY 6`

本文档是 CodeBridge Web 工作台的视觉与交互单一事实源。它覆盖 Agent 管理、多个 Session、Flow、对话、工具调用、审批、代码与 Diff、输入器以及双主题。

实现优先级为：

```text
DESIGN.md → Semantic Tokens → shadcn Base Components → Feature Components → Page Composition
```

任何实现与本文档冲突时，先修改 Token 或组件规范；禁止在页面层继续添加硬编码尺寸来“看起来差不多”。

## 1. 产品目标

工作台默认打开运行总览。桌面使用横向顶栏。会话列表按需居中打开，在列表顶部切换 Agent。手机底栏固定四个工作入口和「更多」。按 ⌘K 或 Ctrl+K 搜索会话、Agent、任务和配置分组。

拓扑按实际连接和 Agent 状态绘制。桥体由多层立体曲面投影构成，指针控制视角，悬停或聚焦点亮线路。流光是方向示意，不代表实时流量。观察到当前会话的新运行时，只强调对应 Agent。支持放大、暂停、页面不可见时停止以及系统减少动态效果。新增和活跃会话统计分别按未归档会话的创建和最近更新时间分桶，不代表请求总量。

用户可以在 Pi、Codex、Cursor、Claude Code、OpenCode 和后续注册的 Agent 之间切换，并为每个 Agent 管理多个独立 Session。

核心任务顺序：

1. 看清当前 Agent、运行状态和 Session 数量。
2. 快速切换 Agent，并保留每个 Agent 上次打开的 Session。
3. 在当前 Agent 下新建、搜索和切换多个 Session。
4. 阅读 Agent 输出、计划、工具调用、代码和 Diff。
5. 处理需要审批、失败、离线等阻塞状态。
6. 持续输入下一条指令，不因切换 Agent 或 Session 丢失上下文。

### 1.1 设计原则

#### 精炼，不空洞

简洁来自明确的信息优先级，而不是减少必要信息。Agent、Session、状态、时间和阻塞原因必须一次扫视可见。

#### 精致来自几何秩序

所有精致度由统一网格、固定列、字重、圆角关系、图标光学尺寸和交互反馈建立。禁止依赖大面积渐变、发光、全局玻璃拟态或装饰性背景制造高级感；Composer 与浮动交互层可使用克制、Token 驱动的局部磨砂表面。

#### 双主题同构

白色与黑色主题只替换颜色、阴影和局部对比度，不改变布局、尺寸、组件位置或信息层级。主题切换不能导致元素跳动。

#### Agent 与 Session 是两级对象

Agent 是一级切换对象；Session 是当前 Agent 下的二级对象。界面不能把 Agent 和 Session 混成同一列表，也不能让用户误以为切换 Agent 会删除当前 Session。

#### 状态不只靠颜色

Running、Needs approval、Offline、Failed 必须同时由文字以及圆点或图标表达。任何状态都不能只靠颜色区分。

#### 运行时决定能力

页面不写死业务、模型、命令、Skill、MCP 或 Flow。界面只渲染 Registry、Session API、Flow Catalog 和 Event Stream 返回的能力与状态。

## 2. 视觉基调

| Theme | 主色 | 气质 | 使用环境 |
| --- | --- | --- | --- |
| `Paper Jade` | 瓷白 + 松绿 `#155941` | 清晰、轻盈、精确 | 明亮环境、日间工作 |
| `Carbon Jade` | 石墨黑 + 玉绿 `#9BDBBC` | 沉稳、专注、技术感 | 暗光环境、长时间编码 |

### 2.1 明确禁止

- 不使用纯黑 `#000000`。
- 不使用紫蓝色 AI 渐变。
- 例外：Agent 品牌标识色（`agnet.agent-*`）仅允许用于 3px 身份条（会话身份标识），不得用于背景、文字或其他组件。
- 不使用外发光、霓虹阴影或彩色光晕。
- 不使用大面积渐变文字。
- 不使用全局玻璃拟态。
- 局部磨砂仅允许用于 Composer、Popover、Select、命令/上下文浮层和 Command Palette；主导航、Session Panel、Header、对话画布、Timeline 内容和普通卡片保持不透明。
- 不使用圆角过大的玩具感胶囊容器。
- 不使用 Emoji 代替图标。
- 不用字母方块伪造 Agent Logo；已知 Agent 使用对应品牌图形，未知 Agent 使用统一通用图标。
- 不使用默认 shadcn/ui 外观；基础组件必须应用本规范语义 Token。
- 不用单独卡片包裹每一条普通信息；优先使用留白与分割线分组。
- 不在空状态展示虚构 Session、Flow、工具或业务示例。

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
| `agnet.canvas` | `#F5F8F7` | 应用画布 |
| `agnet.sidebar` | `#FBFDFC` | 顶部导航 |
| `agnet.surface` | `#FFFFFF` | 对话区、浮层和面板 |
| `agnet.surfaceSoft` | `#EBF1EE` | 次级控件 |
| `agnet.surfaceTint` | `#F1F5F3` | 代码、Diff 和分组底色 |
| `agnet.overlay` | `#FFFFFF` | Composer 与浮动交互层；Paper 使用 94% 强度 |
| `agnet.ink` | `#182721` | 一级文字 |
| `agnet.inkSoft` | `#2C4038` | 正文 |
| `agnet.muted` | `#52635D` | 次级文字 |
| `agnet.faint` | `#5A6C64` | 辅助信息 |
| `agnet.line` | `#DCE5E0` | 普通边线 |
| `agnet.lineStrong` | `#C8D5CF` | 强调边线 |
| `agnet.accent` | `#155941` | 主动作和活动标识 |
| `agnet.accentInk` | `#FFFFFF` | Accent 底色上的文字 |
| `agnet.accentSoft` | `#DDEEE6` | 用户消息和轻强调 |
| `agnet.success` | `#226D54` | 成功 |
| `agnet.warning` | `#93600F` | 等待和审批 |
| `agnet.danger` | `#AF452B` | 失败和删除 |
| `agnet.dangerSoft` | `#FCEBE6` | 错误卡片与 Diff 删除行底色 |
| `agnet.successSoft` | `#E2EEE7` | Diff 新增行底色 |
| `agnet.controlAccent` | `#166047` | 高亮不足场景下的控件强调（Slider 等） |

Agent 标识色（Paper / Carbon）：`codex #10A37F / #2FC79E`，`claude #D97757 / #E88A68`，`cursor #525761 / #9AA0AA`，`pi #7A6FF0 / #9A8FF7`，`opencode #E8863C / #F09A55`。仅用于 3px 身份条。

### 3.3 Carbon Jade

| Token | Value | Use |
| --- | --- | --- |
| `agnet.canvas` | `#101111` | 应用画布 |
| `agnet.sidebar` | `#141515` | 顶部导航 |
| `agnet.surface` | `#1A1B1B` | 对话区、浮层和面板 |
| `agnet.surfaceSoft` | `#242525` | 次级控件 |
| `agnet.surfaceTint` | `#1F2020` | 代码、Diff 和分组底色 |
| `agnet.overlay` | `#1D1D1D` | Composer 与浮动交互层；Carbon 使用 84% 强度 |
| `agnet.ink` | `#F0F5F3` | 一级文字 |
| `agnet.inkSoft` | `#D5DEDA` | 正文 |
| `agnet.muted` | `#A5B1AC` | 次级文字 |
| `agnet.faint` | `#96A49F` | 辅助信息（满足 WCAG AA） |
| `agnet.line` | `#303131` | 普通边线 |
| `agnet.lineStrong` | `#3A4240` | 强调边线 |
| `agnet.accent` | `#9BDBBC` | 主动作和活动标识 |
| `agnet.accentInk` | `#0C2B21` | Accent 底色上的文字 |
| `agnet.accentSoft` | `#1E342F` | 用户消息和轻强调 |
| `agnet.success` | `#62C7AB` | 成功 |
| `agnet.warning` | `#EBC17F` | 等待和审批 |
| `agnet.danger` | `#F78B84` | 失败和删除 |
| `agnet.dangerSoft` | `#41231D` | 错误卡片与 Diff 删除行底色 |
| `agnet.successSoft` | `#1C342E` | Diff 新增行底色 |
| `agnet.controlAccent` | `#8DD3B5` | 高亮不足场景下的控件强调（Slider 等） |

Agent 标识色 Carbon 取值见 §3.2 末。

状态底色约束：`successSoft` 仅用于 Diff 新增行，不作为普通“已安装 / 已配置 / 运行正常”状态或大面积面板底色。被动成功状态使用中性 `surface` 底色，并以文字和图标表达；只有错误、警告等需要用户处理的状态可以使用对应的轻量语义底色。

### 3.4 几何 Token

| Role | Value |
| --- | --- |
| 主导航 | 桌面高度 `68px`，手机顶栏 `55px` 和底部五项导航 |
| Session Panel | 居中弹窗，最大宽度 `590px` |
| Header | 主导航下方为各页面标题和操作 |
| Conversation max width | `880px` |
| Agent target | `42px` |
| Agent brand icon | `18px` |
| Compact icon target | `36px` |
| Input radius | `12px` |
| Panel radius | `8px` |
| Control radius | `6px` |
| Body font | `14px` |
| Conversation font | `14px / 28px` |
| Metadata font | `11–12px`(控件 12px) |

间距使用 `4px` 基础网格。常用间距为 `4 / 8 / 12 / 16 / 20 / 24 / 32`，禁止为单个页面引入没有语义的近似值。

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

### 4.1 主导航和路径

- 工作区依次提供运行总览、会话、待处理、自动化任务。管理区包含 Agent 与模型、消息渠道、Skills 和配置中心。页面切换时保持入口位置，细线标记当前页面。
- 手机将管理入口和外观切换放在「更多」面板。窄屏总览在有待办时优先显示待办，主动筛选会话后优先显示筛选结果。
- 自动化任务分为定时任务、本地计划、推送和告警。仅标注已读取的数量。搜索「告警群」「群告警」进入群管理，搜索「全局告警」进入配置中心。
- 已连接渠道先显示连接概况，主动选择更新凭据才展开表单。配置中心按组展示摘要，编辑时在字段、分组和核对条上标记未保存的改动。
- 点击总览的事项直接进入核对详情。仅支持原有的 Agent 权限申请就地处置，运行步骤审批回到原会话并匹配对应运行和审批。找不到时不代选其他卡片。通过「返回待处理」恢复筛选、分页和列表位置。
- 页面跳转、Agent 切换、任务标签和表单显示均不代表授予权限或执行写入。

### 4.2 Session Panel

- 顶部显示当前 Agent 名称、健康状态和 Session 数量。
- 当前 Agent 由会话列表上方的切换器选择，支持键盘操作。
- 支持搜索、按 PIN 和最近活动排序、归档入口。
- Session 行只显示标题；PIN、运行状态和时间属于必要元数据，不重复显示 Agent 名称。
- 重命名、PIN、归档、删除属于 Session 操作，不占用常驻卡片区域。

### 4.3 Conversation Workspace

- 点击会话标题与下拉箭头打开会话切换器。标题下显示 Agent 和工作目录简称，悬停查看完整路径。工具栏的左右操作与 880px 消息列对齐，底部分隔线保持全宽。
- 模型、权限、目录和 Flow 是可选上下文，不是创建会话的必填表单。
- 主区以对话为骨架，Plan、Tool、Diff、Approval、Artifact 是时间线中的结构化块。
- 有历史时输入器固定在视口底部；无 Session 或空 Session 时输入器位于视觉中心。
- 不展示原始事件瀑布。未知事件保留在 Event Store，但默认 UI 只渲染可理解的投影。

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

- 用户消息靠右并使用 `accentSoft`，最大宽度 `72%`。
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
- 操作行左侧只放 `+` 与权限；右侧放模型/Reasoning/Speed 分组、活动 Run 的 Stop 与 Send。不存在 Markdown toolbar、Preview tab、模式标签、语音按钮或常驻 Enter 提示。
- `+` 菜单承载文件、Workspace 上下文、添加 Workspace 与 Flow；`/` 和 `@` 继续作为编辑器内的直接键盘触发。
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

- 导航在桌面端保持横向排列，宽度不足时先缩短标签，手机端收为底部四个工作入口和「更多」。
- 会话和技能详情以居中弹窗展示。手机端待办详情从底部进入，桌面端在视口中央展示。
- 交互目标最小 `36px`，手机工作入口高度为 `50px`。
- 所有按钮具备可读 `aria-label`，纯装饰 SVG 使用 `aria-hidden`。
- 键盘可完成 Agent/Session 切换、新建、发送、审批和关闭菜单。
- 焦点状态必须可见；颜色对比满足 WCAG AA。
- 动效优先使用 `opacity` 和 `transform`，并尊重 `prefers-reduced-motion`。例外仅限待审批边框的 `stroke-dashoffset`、流式 caret 的 opacity blink，以及 Composer 活动边线；它们都必须有 reduced-motion 关闭路径。

## 9. 工程约束

- 技术栈固定为 React + Vite + TypeScript + Tailwind CSS + shadcn/ui。
- Hono 只提供 API、SSE 和可选静态资源托管。
- 不引入第二套全局状态机；服务端 Session、Run 和 Event 是事实来源。
- 不新增页面级业务 CSS；Tailwind Utility 和 shadcn 组件源码负责布局与组件外观。仅允许在 `index.css` 中维护语义 Token、共享动效/accessibility 规则和 `.markdown-composer` 等第三方控件作用域。
- 功能组件不得访问虚构数据；Demo 数据只允许存在于显式 Preview 入口。
- 页面不枚举厂商模型、Skill、MCP 或命令；全部由 Agent Adapter 和 Registry 动态报告。
- 视觉调整先更新本文档和语义 Token，再更新基础组件，最后组合页面。

## 10. 验收清单

### 导航

- Agent 与 Session 层级清晰，Flow 与 Agent 平级。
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

### 整体工作台补充约束

导航交互目标统一44px；页面标题使用20px的既有品牌字体层级，章节标题为14px半粗体。设置项优先分组行，状态只显示一次。手机会话列表使用原生 dialog 弹窗，提供关闭与Esc、遮罩退出；选中会话后回到对话，桌面按需居中打开会话选择器。浅色主题的成功/警告/错误文字使用更深的语义颜色，普通文字达到4.5:1；warningSoft补齐为Paper #F7EDD9、Carbon #382C1D。焦点、文本选择、光标及原生复选框均使用已有语义色。
