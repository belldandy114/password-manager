# 红绿证据 · X2（t5 / pomModel 片）· 2026-12-08

> 来源：成员 `前端` 在 t5 完成回执里贴的原始输出。**临时证据脚本跑完已删除**，故此处是转贴而非可复跑记录——这点必须诚实标注（评审 R2 批评的正是「证伪只在口述」）。
> 复跑方式：对应断言已落进 `src/components/codegen/__tests__/pomModel.test.ts` 与 `pomModel.test.ts`，用 `npx vitest run src/components/codegen/__tests__/pomModel.test.ts src/components/codegen/pomModel.test.ts` 可重演。

## 一、R2-04 假绿：`[data-testid=" "]` 现在被拦

```
EVIDENCE_1_INPUT   = "[data-testid=\" \"]"
EVIDENCE_1_NORM    = "" len= 0
EVIDENCE_1_VERDICT = "第 1 个元素：testid 属性值不能为空（如 captcha）"
```

修前：保存成功（假绿），试跑才返回 `emptyLocator`。

## 二、R2-04 假红：495 字符合法值不再被写端误拒

```
EVIDENCE_2_INPUT_LEN  = 511
EVIDENCE_2_NORM_LEN   = 495
EVIDENCE_2_VERDICT    = null
```

修前：写端按**原串** 511 计长 → 拒绝（假红），而生成器/试跑/体检/点验四通道都能过。

## 三、A-01 写端归一（D1-1 / D1-4）

```
EVIDENCE_3_WRITE_IN  = "  user_name  "   EVIDENCE_3_WRITE_OUT = "userName"
EVIDENCE_3_ILLEGAL   = {"id":"el-1","name":"用户名","locator":"#user","kind":"css"}   // #!# 不落键
```

修前：写端只 `trim()`，`#!#` 原样落库，生成时才被 `javaIdentifier` 静默变成 `value`。

## 四、D1-2 归一拒绝文案（非法值）

```
EVIDENCE_4_NORMALIZE = {"ok":false,"value":"","error":"方法名只能用英文标识符（字母开头，可含数字、_ 与 $）"}
```

## 五、D1-5 撞保留名文案（A-02 / A-10 的保存侧）

```
EVIDENCE_5_RESERVED  = ["page","open"]  → "第 1 个元素：方法名不能是 page / open（生成器的字段名与方法名）"
```

> 注：生成侧（`pageobject.ts`）把「撞保留名」与「显式重名」拆成两条不同文案，归 X3（t6）；本条只覆盖**保存侧**。

## 六、D1-5 同页重复文案

```
EVIDENCE_6_DUP       = "第 2 个元素：方法名与第 1 个元素重复（userName）"
```

## 七、A-04 导出→导入→再生成往返

```
EVIDENCE_7_EXPORT="userName" EVIDENCE_7_IMPORT="userName" EVIDENCE_7_WARN=[]
```

修前：`parsePomImport` 的元素白名单不重建 `methodName`，导出再导入即静默丢失。

## 八、该片的命令末行（成员自报）

```
npx tsc --noEmit                     → exit 0（无输出）
npx vitest run（3 文件）              → Test Files 3 passed / Tests 80 passed（32+33+15）
npm run test:unit（全量）             → 156 files / 3033 tests 全绿
界面质量门                            → ⚪ 不适用（零 tsx / 样式改动）
```

> 队长的权威复跑会在四片全落后统一做，届时以那一次的数字为准（本节数字仅供定位）。
