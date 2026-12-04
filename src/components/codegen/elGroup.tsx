/**
 * 折叠组 `ElGroup`（1.39.0 / 契约 §2.4、§2.5）—— 元素库与 OpenAPI 两页共用**同一个**组件。
 *
 * 为什么另建、而不给 `ui.tsx` 的 `Panel` 加两个 prop（契约 ②-09 / Q5 判决）：
 * 1. `Panel` 有 29 处调用点跨全站，折叠语义（**不卸载** + 逐组持久化）只有 codegen 两页需要；
 * 2. `Panel` 的折叠是 `{showed && <div className="pnl-body">}`（`ui.tsx:137`）—— **条件渲染**，
 *    会卸载子树。本组件必须常挂：`scripts/ui-glass-opaque-scan.js` 只扫已在 DOM 里的元素
 *    （锚点登记了 `.pg .pnl`），卸载等于让门禁对折叠区永久失效；而且 `AuthCheckPanel` 的
 *    `result/buckets/channel`、`HitTestPanel` 的点验会话都在组件内部 state，卸载即丢 ——
 *    折一下再展开，体检结论凭空消失，等于假绿（契约 ②-08 的三条理由）。
 *
 * 视觉与键盘语义**复用既有件**（契约 ②-09a / ②-11，MUST NOT 新造一套）：
 * - 容器 `.pnl`、头 `.pnl-head.is-clickable`、caret `.pnl-caret.is-open`、收起态 `.pnl.is-collapsed`
 *   （样式在 `pages.css:1919-1945`，本组件一行 CSS 都不重写）；
 * - 头是**单个原生 `<button>`**：Enter / Space / Tab 天然可用，`aria-expanded` + `aria-controls`
 *   同步。**头里不放业务按钮** —— 放了就变成「role=button 里嵌 button」（ARIA 不允许，
 *   `ElementLibTab.tsx:884-888` 已为同一件事改过一次代码），也让「组头内 button 计数 = 1」
 *   （AC-POM-10）站不住。业务按钮留在组内正文。
 * - 新增的 `.el-grp` 是**作用域修饰类**，不是替换类名体系：它的唯一职责是让新样式能
 *   `& > .pnl-head` 这样精确落点，不去改 `pages.css` 里被其它 20+ 页面共用的声明。
 *
 * 唯一的例外是 `el-table`（主体组）：它**不可折叠**，头里需要「保存页面 / 生成 POM」，于是
 * `collapsible={false}` 时头是普通 `<div>`（没有 role=button，也就不存在嵌套交互），
 * `tools` 作为头的兄弟节点渲染。
 */

import { useState } from 'react';

import { Icons } from '../ui';
import { panelKey, readPanelOpen, writePanelOpen, type PanelId } from './panelState';

export interface ElGroupProps {
  /** groupId 全集见 `panelState.ts`；同时决定持久化键 `pm.codeTool.panel.<groupId>` */
  groupId: PanelId;
  title: string;
  /** 组头摘要（收起后仍可见的那一行）。内容模板由调用方定，本组件不拼文案 */
  meta?: React.ReactNode;
  /**
   * 1.40（设计门 `ui-detect` `[cramped-padding]` 的修法）：摘要胶囊的 `title`。
   *
   * **为什么需要这个 prop，而不是在 `meta` 里套一层 `<span title>`**：
   * `.pnl-meta` 是带 `padding: 1px 8px` + 底色 + 边框的胶囊（`pages.css`）。`ui-detect` 有一条
   * 「胶囊里有元素子节点且贴边 ⇒ children flush against border+bg (no inset)」的判据 ——
   * 1.40 的 `el-hit` 摘要一度就是「胶囊里再套一层 `<span title>`」，布局没变、单测全绿，门里直接红。
   *
   * 所以本组件对外约定：**`meta` 只传字符串**；需要在胶囊上挂 tooltip 就传 `metaTitle`，
   * 由这里挂到 `.pnl-meta` 自身。两条渲染分支（可折叠 / 不可折叠）都必须生效 ——
   * 只改一处会出现「主组 `el-table` 没 title」的静默差异。
   */
  metaTitle?: string;
  /**
   * 摘要行的数据钩子取值。缺省 = `groupId`。
   * 体检组要 `'auth'`（AC-POM-12 按 `[data-pg-summary="auth"]` 定位）。
   */
  summaryKey?: string;
  /** 仅 `collapsible=false` 时使用（可折叠组的头里不放业务按钮，见文件头） */
  tools?: React.ReactNode;
  /** 默认 true。`false` = 主体组：没有折叠控件、body 常在 */
  collapsible?: boolean;
  /** 类型外调用时的兜底；正常路径走 `PANEL_DEFAULTS`（契约 ②-10） */
  defaultOpen?: boolean;
  children: React.ReactNode;
}

export function ElGroup({
  groupId, title, meta, metaTitle, summaryKey, tools, collapsible = true, defaultOpen, children,
}: ElGroupProps) {
  /**
   * 初始态同步读 localStorage（`useState` 初始化函数）：异步读会让首帧先画默认态再跳，
   * 用户看到「闪一下才收」。读取本身带脏值回落，不会抛。
   */
  const [open, setOpen] = useState<boolean>(() => (collapsible ? readPanelOpen(groupId, defaultOpen) : true));

  const toggle = () => {
    setOpen((prev) => {
      const next = !prev;
      // 契约 ②-10 / ②-04：立刻同步回写，不等 blur；写失败静默（panelState 内部吞掉）
      writePanelOpen(groupId, next);
      return next;
    });
  };

  const headId = `pg-head-${groupId}`;
  const bodyId = `pg-body-${groupId}`;
  const shown = !collapsible || open;

  return (
    <section
      className={`pnl el-grp${collapsible && !open ? ' is-collapsed' : ''}`}
      data-pg-group={groupId}
      data-pg-storage-key={panelKey(groupId)}
      /* 供几何断言用（不看 class）：'1' = 已收起 */
      data-pg-collapsed={collapsible && !open ? '1' : '0'}
    >
      {collapsible ? (
        <div className="el-grp-head">
          <button
            type="button"
            className="pnl-head is-clickable"
            id={headId}
            role="button"
            tabIndex={0}
            aria-expanded={open}
            aria-controls={bodyId}
            title={open ? `收起「${title}」` : `展开「${title}」`}
            onClick={toggle}
            /* 显式处理 Enter/Space：原生 button 的 Space 走的是 keyup 后的合成 click，
               jsdom 与 CDP 的 keydown 探针都测不到；这里 preventDefault 掉默认行为，
               保证「一次按键 = 一次切换」（契约 ②-13、AC-POM-11）。 */
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
              e.preventDefault();
              toggle();
            }}
          >
            <span className={`pnl-caret${open ? ' is-open' : ''}`} aria-hidden="true">
              <Icons.chevron size={13} />
            </span>
            <span className="pnl-title">{title}</span>
            {meta !== undefined && meta !== null && meta !== '' && (
              <span className="pnl-meta" data-pg-summary={summaryKey || groupId} title={metaTitle}>{meta}</span>
            )}
          </button>
          {/*
            `tools` 是折叠按钮的**兄弟节点**（不是子节点）：这样「点业务按钮不会折叠」（②-14）
            不需要靠 stopPropagation 兜，也就不会出现「role=button 里嵌 button」。
            ⚠️ 元素库的折叠组**刻意不传 tools** —— AC-POM-10 要求「组头内 button 计数 = 1」。
          */}
          {tools && <div className="pnl-tools">{tools}</div>}
        </div>
      ) : (
        <div className="pnl-head el-grp-head">
          <span className="pnl-title">{title}</span>
          {meta !== undefined && meta !== null && meta !== '' && (
            <span className="pnl-meta" data-pg-summary={summaryKey || groupId} title={metaTitle}>{meta}</span>
          )}
          {tools && <div className="pnl-tools">{tools}</div>}
        </div>
      )}

      {/*
        常挂：折叠只做视觉隐藏（`hidden`）。**MUST NOT** 改成 `{shown && …}`（契约 ②-08）。
        `role=region` + `aria-labelledby` 让读屏把「组头 ↔ 内容」关联起来（AC-POM-11）。
      */}
      <div
        className="pnl-body"
        id={bodyId}
        data-pg-body={groupId}
        role="region"
        aria-labelledby={collapsible ? headId : undefined}
        hidden={!shown}
      >
        {children}
      </div>
    </section>
  );
}

/**
 * 「口径说明」小字块（1.39 新增，供 ②⑤ 两页把**同一条事实的长解释**收进可展开的一行）。
 *
 * 为什么需要：1.37/1.38 在面板里留下了 4 段「无归属」的说明文字（每条 2-3 行、常驻可见），
 * 它们和紧随其后的横幅/字段没有归属关系，读起来像连续 4 条免责声明 —— 这是「密集」的第 3 条成因。
 * 收进这里之后：一行入口（默认收起）+ 展开后仍是原文（一字不改，不删事实）。
 *
 * 与 `ElGroup` 的区别（别合并）：本组件**不持久化**（口径看一次就够，不为它新增 localStorage 键，
 * 契约 ②-16 断言 C 要求「新增键全部以 pm.codeTool.panel. 开头」），也**不常挂理由**不同
 * （它没有要保留的内部 state）。
 */
export function PanelNote({ label = '口径说明', children }: { label?: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="el-note">
      <button
        type="button"
        className="el-note-toggle"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={`pnl-caret${open ? ' is-open' : ''}`} aria-hidden="true">
          <Icons.chevron size={11} />
        </span>
        {label}
      </button>
      <div className="el-note-body" hidden={!open}>{children}</div>
    </div>
  );
}
