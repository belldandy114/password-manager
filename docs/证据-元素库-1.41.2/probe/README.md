# 证据 · 1.41.2 真机重跑（元素库 probe 面）

> **为什么单独拷一份**：`docs/证据-元素库-probe/` 是 **1.41.1 的基线证据**（`docs/交付-元素库-1.41.md`
> 与评审 SEC-05 的脱敏结论都引用它）。1.41.2 期间 t6 重跑了三个 probe 脚本，直接写回了那个目录 ——
> 等于**用新证据覆盖旧基线**，以后无法对照「1.41.1 当时长什么样」。所以新产出收进本目录，
> 旧目录用 `git checkout -- docs/证据-元素库-probe/` 还原到 1.41.1 状态。

## 一、来源与运行时间

| 项 | 值 |
|---|---|
| 产出方 | t6（取证脚本健壮性分片）真机重跑 |
| 运行时间 | **2026-12-08 17:57–17:59**（文件 mtime 区间；`10-pom-generated.png` / `04-paste-modal-over-sticky.png` 在前，`layout.*` 与 02/03 在 17:59） |
| 生成命令 | `node scripts/probe-el-layout.js`（→ `01~03-*.png` + `layout.json` + `layout.txt`）<br>`node scripts/probe-paste-modal.js`（→ `04-paste-modal-over-sticky.png`）<br>`node scripts/probe-el-pom.js`（→ `10-pom-generated.png` + `pom-output.md`） |
| 运行前置 | `npm run build:renderer` 后起真机 Electron；数据目录由 `PM_DATA_DIR` 指向临时目录（t6 改造后由 `scripts/lib/probe-app.js` 统一下发） |
| 原写入位置 | `docs/证据-元素库-probe/`（t6 跑脚本时的默认 `OUT`） |

## 二、本目录内容（**只拷了被刷新过的 6 份**）

| 文件 | 字节 | SHA256 | 说明 |
|---|---|---|---|
| `02-elementlib-viewport.png` | 101918 | `210c75f4bc9d9b19f93976b73165a284e0f0b40acf1c9b26dd33e8735de14922` | 元素库首屏（视口内） |
| `03-elementlib-groups.png` | 111797 | `e0c07793bc91f66c80ca2a283af37b17cbd26c397dc2c5977ba052cdabd2c716` | 元素库分组区 |
| `04-paste-modal-over-sticky.png` | 138909 | `b800818e4e887f32ff27a3eac13899f637b8e16353791d483067e853d2aab539` | 粘贴导入弹层压住 sticky 左栏（`W-16` 的真机反证图） |
| `10-pom-generated.png` | 101890 | `e284fad15c9209adde1abd33a893c14f906bb372f0c96c9142e91740d215b710` | 生成 POM 的画面 |
| `layout.json` | 10842 | `726bbb748ef48d0ef8f85e4db1ff80baad71bcfe9240290727523c5cf6ab6c3d` | 元素表/面板几何实测（行高、列宽、`scrollWidth`/`clientWidth` 等） |
| `layout.txt` | 2891 | `08b2563dddda4878b06f00e659ff3e5400c102b3492b64639dd24f1ee6cffac5` | 上面那份的文本摘要 |

> 校验命令：`Get-FileHash docs/证据-元素库-1.41.2/probe/* -Algorithm SHA256`，逐行与上表比对。
> 拷贝时的核对方式：拷前拷后各算一次 SHA256，6 份全部相同（证明不是空文件 / 半截文件）。

未拷的两份（`01-elementlib-full.png`、`pom-output.md`）在本次重跑里**内容未变**（`git status` 未列出），
1.41.1 基线里的那两份可直接沿用。

## 三、与 1.41.1 基线的差别（**目录已还原，基线不再被覆盖**）

```powershell
# 还原旧目录（把 1.41.1 的基线证据换回来）
git checkout -- docs/证据-元素库-probe/

# 还原后的状态（必须为空）
git status --porcelain -- docs/证据-元素库-probe/
# （无输出）
```

> 证据（t7 实跑，2026-12-08）：
> ```
> $ git status --porcelain -- docs/证据-元素库-probe/
> （无输出）
>
> $ git status --porcelain -- docs/证据-元素库-1.41.2/
> ?? docs/证据-元素库-1.41.2/
> ```

## 四、这批证据能证什么 / 不能证什么

- **能证**：1.41.2 期间元素库右栏与粘贴弹层在真机上的几何事实（行高、列宽、`W-16` 的层叠关系），
  以及 `docs/交付-元素库-1.41.2.md` 里「列宽 996 未变」「sticky 不遮挡」这类结论的图证。
- **不能证**：几何门的三数（`原始 → 扣除 → 剩余`）。本目录是**取样**结果，门的三数要跑
  `node scripts/ui-gate-el-steps.js` 才会打印；本次未跑，交付说明 §五 已记「未验证」。
- 与 `golden-1.40/` 无关：那是代码生成物的文本对照，本目录是界面几何取证。
