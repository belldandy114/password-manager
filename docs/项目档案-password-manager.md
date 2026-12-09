# 项目档案 · password-manager（测试中台）

> 本文件是《项目档案》的**最小可用形态**：只做一件事——记录各测试/交付产物**最后一次被哪一版预设门验收**，供 `stale` 门核对「这份产物现在还作数吗」。
> 建立于 2026-12-08（v1.41.2 收口时）。此前批次的产物（1.37 / 1.39 / 1.40 / 1.41 / 1.41.1）**没有版本戳**，按 A-1 口径属「需复验」，未列入下表以免制造假绿。

## 一、环境与基线

| 项 | 值 |
|---|---|
| 仓库 | `https://github.com/belldandy114/password-manager`（公开） |
| 分支 | `master` |
| 本批基线 | `447fbd7`（v1.41.1，工作区干净） |
| 预设版本（本批门） | `0.1.50` |
| 技术栈 | Electron 37.10.3 + Vite + React + TypeScript（渲染层）、Node（主进程） |
| 命令 | `npm run test:unit`（vitest）/ `npx tsc --noEmit` / `npm run check`（preflight）/ `npm run check:ipc` |

## 二、测试资产索引（本批）

| 类型 | 产物 | 说明 |
|---|---|---|
| 契约 | `docs/契约-元素库-1.41.2-补修.md` | 34 条决策（D1 12 / D2 6 / D3 8 / D4 8） |
| 台账 | `docs/修复台账-元素库-1.41.2.md` | 41 条评审的归口、换算、7 条裁定 |
| 验收口径 | `docs/验收口径-元素库-1.41.2.md` | 30 条判定行 AC-01…AC-30 + 门清单 G-1…G-9 |
| 交付说明 | `docs/交付-元素库-1.41.2.md` | 四段式 + 证据块 |
| 界面门豁免表 | `scripts/ui-geometry-waiver-el-steps.md` | settled 4 条 / paste-dialog 9 条，按面取表 |
| 证据目录 | `docs/证据-元素库-1.41.2/` | golden 1.40 对照 6 份 + probe 6 份 + 红绿证据（X2/X3/X4）+ 草稿（`_归档/`） |
| 修订台账（1.41.2 评审闭环） | `docs/修订台账-元素库-1.41.2-评审闭环.md` | 三角色评审 36 条（arch 12 不通过 / code 13 / security 11）逐条处置 + 4 条裁定 |

## 三、验收凭据（gate-evidence）

<!-- gate-evidence kind=revision-ledger preset=0.1.50 artifact=docs/修订台账-元素库-1.41.2-评审闭环.md red=0 yellow=0 at=2026-12-09T09:30:00+08:00 -->

<!-- gate-evidence kind=redgreen-evidence preset=0.1.50 artifact=docs/证据-元素库-1.41.2/红绿证据-X2-pomModel.md red=0 yellow=0 at=2026-12-09T09:50:00+08:00 -->

<!-- gate-evidence kind=delivery preset=0.1.50 artifact=docs/交付-元素库-1.41.2.md red=0 yellow=0 at=2026-12-08T18:30:00+08:00 -->

<!-- gate-evidence kind=contract preset=0.1.50 artifact=docs/契约-元素库-1.41.2-补修.md red=0 yellow=0 at=2026-12-08T15:10:00+08:00 -->

<!-- gate-evidence kind=ledger preset=0.1.50 artifact=docs/修复台账-元素库-1.41.2.md red=0 yellow=0 at=2026-12-08T18:05:00+08:00 -->

<!-- gate-evidence kind=acceptance preset=0.1.50 artifact=docs/验收口径-元素库-1.41.2.md red=0 yellow=0 at=2026-12-08T15:40:00+08:00 -->

<!-- gate-evidence kind=ui-waiver preset=0.1.50 artifact=scripts/ui-geometry-waiver-el-steps.md red=0 yellow=0 at=2026-12-08T18:20:00+08:00 -->

## 四、历史（无版本戳，需复验）

| 产物 | 批次 | 状态 |
|---|---|---|
| `docs/契约-元素库-1.37.md`、`docs/验收-元素库-1.37.md`、`docs/回归-元素库-1.37.md` | 1.37 | 未盖章（历史） |
| `docs/交付-元素库-1.40.md`、`docs/证据-元素库-1.40/` | 1.40 | 未盖章（历史） |
| `docs/交付-元素库-1.41.md`、`docs/交付-元素库-1.41.1.md` | 1.41 / 1.41.1 | 未盖章（历史） |

> 说明：这些产物的门结论散落在各自文档里，没有 `gate-evidence` 块。若要让 `stale` 对它们生效，需要回填盖章——属独立任务，本批不做（避免以「补章」制造已复验的假象）。
