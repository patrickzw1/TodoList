# TodoList Design QA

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
