# TodoList Design QA

## 每日任务台 · 2026-12-26 · v0.2.26 开发版

**结论**　收集箱、今日计划和 AI 更新通过内置浏览器视觉与交互验收。对照使用本轮[选稿 R2-1](docs/design/day-planning-2026-12-26/images/r2-1-quiet.png) 与 [React 页面实拍](docs/design/day-planning-2026-12-26/qa/today-reference.jpg)。11 月的工作台记录留作历史参考。

### 对照条件

- 主视图为今日计划，无搜索、详情和弹窗，已完成折叠。固定视口 1487 × 1058 CSS 像素，100% 缩放，原图和实拍都为 1487 × 1058。浏览器显式演示数据使用本机日期 12 月 26 日周六，项目、任务顺序、进度、到期文字、相对时间和未读数与图稿一致。没有把设计稿用作应用背景。
- [完整并排](docs/design/day-planning-2026-12-26/qa/side-final.jpg) 左原图、右实拍，等比例显示为两幅 638 × 454。[局部原尺寸](docs/design/day-planning-2026-12-26/qa/qa-detail.jpg) 按相同坐标截取两边的左上导航、标题与前三行、底部输入控件。三个区域的起点为 (0, 0)、(461, 103)、(436, 894)。
- 核对了 298 像素项目栏、60 像素顶栏、约 816 像素的任务列、底边留白 26 像素的 878 × 137 输入区。浅灰侧栏、白底、细分割线和红色当天截止提醒均保留。项目树显示最近任务，单列正文以标题为主，辅助行显示进度。没有需要提取的照片和插画。

### 发现与复查

- [首轮实现](docs/design/day-planning-2026-12-26/qa/first-pass.jpg) 和 [首轮对照](docs/design/day-planning-2026-12-26/qa/initial-side.jpg) 中，任务字距偏紧、输入区选择器靠左，项目树纵向有小幅偏移。调整文字大小、间距、底部留白和项目行位置后重拍了完整页和三个局部。最小窗口的最后一条最近任务也已可见。
- 推迟后在全部任务和看板难以找到计划日期，已在原有日期外单独显示计划标注。离开计划的今天到期任务仍在到期组。旧任务空白日期和并发修改导致的筛选排序问题先用测试复现，改正后同一组用例通过。
- 剩余差异属于细节。系统中文字体与原图字形、Phosphor 图标线条和截图抗锯齿有差异。禁用的前进后退按钮较浅，带进度的勾选圆圈按整行居中，比原图低约 7 像素。未发现阻碍使用或需要更换视觉方向的问题。

### 交互与回归证据

- 常用窗口 1360 × 860 的[今日计划](docs/design/day-planning-2026-12-26/qa/today.jpg)、[收集箱](docs/design/day-planning-2026-12-26/qa/inbox.jpg)、[AI 更新](docs/design/day-planning-2026-12-26/qa/updates.jpg)。最小窗口 960 × 640 的[完整清单](docs/design/day-planning-2026-12-26/qa/narrow.jpg)和[并排详情](docs/design/day-planning-2026-12-26/qa/narrow-detail.jpg)。小窗口打开详情收起项目栏，日期、任务控件和底部输入仍可操作。
- 在内置浏览器分别使用空白工作区、演示工作区及多窗口。验证首个项目保留输入草稿、同名提醒、快速保存和检查原项目。`Ctrl+K` 进入随手记，`Ctrl+F` 搜索全部任务，`/` 搜索当前视图。用 14 条收集箱任务、长标题和关键词测试选中一条加入今天，页面无横向溢出。
- 用鼠标把手和方向键移动跨项目任务，核对另一窗口和刷新后的顺序。验证继续、推迟到明天、移出计划、保留截止日、定位未通过的验收项、完成与重开。按项目读取 AI 更新、单项阅读和筛选后批量已读均保留其他未读项。复查设置、备份、连接和看板入口。最终六个预览页的控制台未发现警告或错误。
- `npm run typecheck`、`npm run test:app`（122 项）、`npm run test:sites`（4 项）、`cargo fmt --all -- --check` 和 Rust 工作区测试（182 项）通过。临时库完成备份导出、恢复、关闭再打开及损坏引用拦截。离线 Windows 开发构建成功，配套 MCP 与打包副本哈希一致。STDIO、增强功能与多进程测试覆盖 17 个工具、四种启动身份、重试、并发及重启。构建时 MSVC 报告生成导入库及导出对象文件。
- 范围限于内置浏览器、原生自动测试和独立 MCP 测试进程。未启动日用版、改动集成配置或访问真实任务库。未手动运行 Windows 原生窗口、真实中文输入法选字、系统休眠过夜或实际 AI 客户端联调。跨日与日期边界以固定日期测试。

final result: passed

## Warm workbench · v0.2.25

The active source is the [refined artwork](docs/design/workbench-layout-2026-11-30/images/02-refined.png). The [product comparison](docs/design/workbench-layout-2026-11-30/verify/index.html) pairs the archived interactive sample with the actual React entry at 1360 × 820 and 960 × 640 CSS pixels. Each PNG uses DPR 1 and the same five tasks, dates, pin, and selected task. The [focused crop](docs/design/workbench-layout-2026-11-30/verify/images/960-focused-comparison.png) shows the row controls, date track and task detail together.

- Typography and controls use the same Chinese UI font stack, seven-pixel field corners, and visible ink-green keyboard focus. The editor keeps the full product form and fixed save actions.
- The paper palette, inset selection stripe, independent checkbox and progress ring, and solid split boundary follow the selected source. Detail uses neither a shadow nor a transformed surface. At desktop minimum size the list uses more compact vertical spacing.
- The visual source uses stock task controls and no illustration assets inside the workspace. The product uses its existing Phosphor icons and retains actual attachment metadata and image views.
- The product shows the required Today, All, In Progress, Projects, Archived and Workbench entries. Additional detail sections expose files, acceptance, dependencies and history.

The first live editor capture exposed a lost initial focus in React's development replay. The shared dialog frame now focuses the marked input explicitly and restores its opener. It also uses the workbench input palette. Later captures verified the corrected focus, Tab wrap and date-picker Escape at both sizes.

The [Edge evidence](docs/design/workbench-layout-2026-11-30/verify/browser-results.json) records the full-width queue, split column geometry, date and pin visibility, independent scrolling, progress and parent completion, sort directions, pointer drag, archive and restore, completion gate, and create/edit actions. The Browser route uses isolated browser storage. Native window behavior and installed-client connectivity require desktop acceptance.

final result: passed

## Historical editor QA

## Comparison target

- Product visual source: `qa/source-reference.png`
- User feedback source: `qa\feedback-task-editor-before.png` (626 × 839 px)
- Rendered implementation: `qa\implementation-task-editor-redesign.png` (1280 × 720 px)
- Combined comparison: `qa\task-editor-redesign-comparison.png`
- Interactive comparison document: `qa\task-editor-redesign-compare.html`
- Viewport: 1280 × 720 CSS px, devicePixelRatio 1
- Normalization: the implementation modal was cropped from x=320, y=19 to a 640 × 682 component view; the source remains at its native 626 × 839 size. The height difference comes from the shorter implementation viewport, so vertical content density was judged above the fold and through the independently scrolling body rather than by total visible field count.
- State: Today/list view, “运行发布前测试” selected, task editor open, title input focused.

## Full-view comparison evidence

The combined comparison was opened and inspected with both complete modal surfaces in the same visual input. The redesign retains the original editor's field order and two-column information architecture while bringing its frame, header, controls and action footer into the task board's existing light blue-gray design system.

The header and action footer are now fixed visual regions, while the long form scrolls independently. At the 720 px test height the primary and secondary actions remain visible instead of competing with the final text area.

## Focused-region comparison evidence

- Typography: control values no longer inherit the labels' semibold weight. Labels remain compact and legible, while task content uses the same regular optical weight as the main list and detail panel.
- Focus treatment: the former bright double outline is replaced by one blue border and a low-opacity 3 px focus halo. The title focus state remains visible without looking like a browser default.
- Borders and surfaces: controls use a 1 px neutral blue-gray border, an 8 px radius and a subtle off-white surface; hover and focus transitions preserve affordance without increasing visual noise.
- Layout rhythm: the modal uses a 70 px header, 22–26 px content padding, 18 px field rhythm and a 14 px two-column gutter. These values align with the nearby workspace and detail-panel density.
- Scrollbar: the form body's thin rounded blue-gray scrollbar matches the task detail scrollbar and stays visually separated from the fixed footer.
- Actions: the cancel and save buttons share the app's 8 px control radius, compact 13 px text and blue primary token.

## Findings

No actionable P0, P1 or P2 visual differences remain.

- P3: At the minimum supported desktop height, dependencies require a short scroll. The footer stays visible, so this does not block editing or saving.

## Comparison history

1. The user feedback capture showed P2 visual drift: semibold field values, harsh default borders, a bright double focus outline, and a continuous white body without clear header/footer structure.
2. The task-editor-specific styles were revised without changing task data or save behavior. Font weights, borders, focus state, modal regions, field spacing, buttons and scrollbar were aligned to the existing TodoList tokens.
3. The revised editor was captured in the same focused-title state and compared in `task-editor-redesign-comparison.png`. No P0/P1/P2 issue remained in the post-fix visual evidence.

## Interaction verification

- Existing task values populate every field: passed
- Title autofocus and visible focus state: passed
- Form body scroll is independent from header and footer: passed by rendered inspection
- Cancel and save actions remain persistently visible: passed by rendered inspection
- Clicking outside the modal closes it: passed
- Vite runtime output showed no compile or HMR errors during the interaction check

## Required fidelity surfaces

- Fonts and typography: passed; family remains the app system stack, labels use semibold hierarchy, controls use regular weight, and Chinese text no longer appears artificially heavy.
- Spacing and layout rhythm: passed; consistent modal padding, control height, grid gutter, radii and fixed-region boundaries.
- Colors and visual tokens: passed; neutral borders, off-white fields, muted labels and the existing `--blue` token are used consistently.
- Image quality and asset fidelity: not applicable; this form contains no raster or decorative image assets and continues to use the existing Phosphor close icon.
- Copy and content: passed; field names, values, placeholders and actions are unchanged.

## Build verification

- `npm.cmd run typecheck`: passed
- `npm.cmd run test:app`: 18 passed
- `npm.cmd run build`: passed
- `npm.cmd run test:sites`: 4 passed after the production build completed
- Tauri release build with one Cargo job: passed

final result: passed
