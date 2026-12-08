# MANIFEST · golden 1.40 对照快照

> 用途：`docs/证据-元素库-1.41.2/compare-golden-140.mjs` 的**对照组**。
> 代码工具的 POM golden 在 1.41.0/1.41.1 被 `UPDATE_GOLDEN=1` **就地重生成**过 3+1 次，
> 此后 golden 自己已经**不再是「相对 1.40 的稳定基线」**（`docs/交付-元素库-1.41.md` 表行 16/18）。
> 要能继续自证「除方法名 / role 注释 `name=` 之外没有别的输出漂移」，必须另留一份 1.40 快照 —— 就是本目录。
>
> **本目录只由下面的 git 命令生成，任何 `UPDATE_GOLDEN` / 手改 / 格式化都会让它失去对照资格。**

## 一、来源

| 项 | 值 |
|---|---|
| 来源提交（全 SHA） | `63eed6be15a7c985f489453af35cf125b884ec5c` |
| 提交主题 | `feat(1.40): 元素库识别与界面收敛（含 1.39 代码工具批次）` |
| 提交日期 | 2026-12-04 |
| 祖先关系 | 是 `HEAD`（`447fbd7` + 1.41.2 工作区）的祖先：`git merge-base --is-ancestor 63eed6b HEAD` → exit 0 |
| 原路径 | `src/utils/__tests__/__golden__/pom/*.java` |
| 生成人 / 时间 | 测试（t7 / Q2），2026-12-08 |

## 二、文件与校验和（SHA256）

| 文件 | 字节 | SHA256（本目录快照） | 与当前工作区 golden 是否相同 |
|---|---|---|---|
| `pom-admin-table.java` | 1446 | `b83499a86206a5c1d36e93910bb8123bcf2812454c49a34f26249eef0925ab2e` | 否（仅 role 注释 `name=` 段差异） |
| `pom-escape-backslash.java` | 1185 | `ddbe017c4e473fecb06d04808442c513e08e48e46f00e1f86dfc8121ece914dc` | 否（注释反斜杠转义 + 方法名对调） |
| `pom-label.java` | 1061 | `1257a6a7ecc0e8fbca68908da99b8f34e9afade41c03d4635e5e17d5e1dc3edd` | **是**（逐字节相同） |
| `pom-login-page.java` | 1584 | `cc151f0fa8c42276cc047a32ef40d0d8c0b2fbac197c84fe30b5f2f03e564b55` | 否（仅 role 注释 `name=` 段差异） |
| `pom-role-name.java` | 1165 | `2d8554718587f3de2eccf5045b6675aec10e14851eef3323563422b469bf29d0` | 否（仅 role 注释 `name=` 段差异） |
| `pom-testid.java` | 1053 | `138489a21dd540f35e08eb52c7ecb0b12df364ffc3709cb340233e7df6299127` | **是**（逐字节相同） |

## 三、生成命令（可重复执行，只读 git）

```powershell
# 仓库根目录执行；逐份生成，不做任何格式化
$files = 'pom-admin-table','pom-escape-backslash','pom-label','pom-login-page','pom-role-name','pom-testid'
foreach ($f in $files) {
  $rel = "src/utils/__tests__/__golden__/pom/$f.java"
  $lines = git show "63eed6be15a7c985f489453af35cf125b884ec5c:$rel"
  $txt = ($lines -join "`n") + "`n"                       # 保持 LF、末尾恰好一个换行
  [IO.File]::WriteAllText((Resolve-Path 'docs/证据-元素库-1.41.2/golden-1.40').Path + "/$f.java",
                          $txt, (New-Object Text.UTF8Encoding($false)))
}
```

## 四、校验命令（证明快照没被改过）

```powershell
Get-FileHash docs/证据-元素库-1.41.2/golden-1.40/*.java -Algorithm SHA256 |
  Select-Object @{n='file';e={Split-Path $_.Path -Leaf}}, Hash
# 逐行与 §二 的表比对；不一致即快照已被改过 → 该对照作废
```

## 五、比较命令（判据入口）

```powershell
node docs/证据-元素库-1.41.2/compare-golden-140.mjs
# 期望：6 份 / 差异 0 行 / 异常 0 份，exit 0
# 反证：加 --no-mask=m1a,m1b / --no-mask=m2 / --no-mask=m3 各组，差异条数见 golden-1.40-compare.log
```

原始输出见同目录 `golden-1.40-compare.log`（含 6 组：默认全脱敏 + 5 组反证）。

## 六、脱敏规则与「为什么是这几条」

| 规则 | 作用 | 为什么需要 |
|---|---|---|
| `m1a` | `public Locator <name>()` → `public Locator <NAME>()` | 1.41.2 的**预期变化**就是方法名对调（`pathHint` ↔ `pathHint2`），不脱敏则预期变化与意外漂移分不开 |
| `m1b` | javadoc 用法行 `page.<name>()`（**不含** `page.open()`）→ `page.<NAME>()` | 同一份预期变化也会改到文件头 `<pre>` 的用法示例（` * page.pathHint().click();`）。`open()` 是生成器固定方法，被改名属真回归，故意不遮 |
| `m2` | 元素注释行里的 ` name=…）` → `）` | 1.41.0 给 role 注释追加了 ` name=<可访问名>`（3 份 golden 各 1 行），属**已批准的历史变化**，不该在 1.41.2 的对照里重复报警 |
| `m3` | 元素注释行里的 `\\` → `\` | 1.41.1 顺带修了「注释体里的反斜杠也转义」（`pom-escape-backslash` 1 行），同为已冻结差异 |

> 规则标定：把 4 条规则全开，对「1.40 ↔ 1.41.1」与「1.40 ↔ 当前工作区」两次比对都是 **6/6 零差异**；
> 关掉任一条都会精确落回它负责的那几行（数字见 `golden-1.40-compare.log` 的 A~F 六组）。
> 这一步是规则可信的前提 —— 没有它，规则可能把真漂移一起吃掉。
