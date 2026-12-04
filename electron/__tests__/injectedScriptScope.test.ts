/**
 * 注入脚本的作用域回归（1.40 · B-01 / B-02）
 *
 * 为什么必须有这一条：生成脚本是**纯文本**，既有的 2800+ 条单测只断言「文本里有没有这段
 * 字面量」，从来**不执行**它 —— 于是「闭包里引用了不在参数表/局部作用域内的标识符」这类
 * 缺陷可以一路穿过全部单测，到真机上才炸：
 *   · B-01：`VISIBLE_PREDICATE_SRC` 把变量名 `el` 写死在常量里，而注入点两处变量名是 `pw`
 *     → 子进程第一轮 login probe 就 `ReferenceError: el is not defined`（试跑恒 `no-result`）；
 *   · B-02：生成脚本里调了主进程纯函数 `loginUrlOf`（生成文件里没有它）
 *     → 体检恒 `verdict=unknown / detail=loginUrlOf is not defined`。
 *
 * 本文件的做法是**执行**，不是断言镜像实现：
 *   1. 从 `buildTrialScript` / `buildAuthCheckScript` 的产物里抽出每一处 `page.evaluate(...)`；
 *   2. 用 `new Function` 把它还原成真函数，喂 `document` / `location` / `getComputedStyle` 桩；
 *   3. 断言：**不抛**（含 ReferenceError / TypeError），且可见密码框 / 登录 URL / 内置特征
 *      三个布尔与桩一致。
 * 任何「引用了作用域外标识符」的写法在这一步都必然显形（B-01 修前就是 ReferenceError）。
 *
 * 另加一条静态门：脚本正文（**去掉注释行**）里不许出现主进程专用符号（L4f 的同款判据），
 * 免得同源约束（ADR-6）被下一次改动绕回去。
 */
import { describe, expect, it } from 'vitest';

const ea = require('../element-args');

/* ---------------------------------------------------------------- 文本抽取 */

/**
 * 去掉 `//` 与 `/* *\/` 注释（跳过字符串 / 模板串）。
 *
 * 为什么必须先去掉：生成脚本会把 `loginProbeOf` / `collectDom` 的**文档注释**一并带出去，
 * 而那段注释里写着 `page.evaluate(fn, arg) 只接受一个参数` —— 直接扫原文会把这句话当成
 * 一处真调用，抽出 `fn, arg` 两个“注入常量”，测试报「arg 不是已知的脚本常量」。
 * 这是抽取器的假阳性，不是被测代码的问题。
 */
function stripComments(src: string): string {
  let out = '';
  let quote = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      out += ch;
      if (ch === '\\') { out += src[i + 1] || ''; i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 1;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

/** 从生成脚本文本里抽出每一处 `page.evaluate( … )` 的「括号内全文」（括号配平，跳过字符串） */
function extractPageEvaluateCalls(raw: string): string[] {
  const src = stripComments(raw);
  const needle = 'page.evaluate(';
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const idx = src.indexOf(needle, from);
    if (idx < 0) return out;
    const start = idx + needle.length;
    let depth = 1;
    let quote = '';
    let j = start;
    while (j < src.length) {
      const ch = src[j];
      if (quote) {
        if (ch === '\\') { j += 2; continue; }
        if (ch === quote) quote = '';
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; j += 1; continue; }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
      j += 1;
    }
    out.push(src.slice(start, j));
    from = j;
  }
}

/** 把 `闭包, 参数1, 参数2` 按**顶层**逗号拆开（括号 / 字符串内的逗号不算） */
function splitTopLevelArgs(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let cur = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\') { cur += text[i + 1] || ''; i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; cur += ch; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; cur += ch; continue; }
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** 生成脚本里的参数表达式 → 运行值（只允许这几个注入常量；出现别的名字就让测试红） */
const INJECTED: Record<string, unknown> = {
  LOGIN_RE: ea.AUTH_LOGIN_RE_SOURCE,
  SIGNED_IN_MARKER_SELECTOR: ea.SIGNED_IN_MARKER_SELECTOR,
};

type StubOpts = { hasPasswordInput: boolean; pwVisible: boolean; markers: boolean };

function makePageStubs(opts: StubOpts) {
  const pwEl = {
    id: 'pw',
    getClientRects: () => (opts.pwVisible ? [{ width: 120, height: 32 }] : []),
    ownerDocument: null as unknown,
  };
  const markerEl = {
    id: 'marker',
    getClientRects: () => [{ width: 40, height: 20 }],
    ownerDocument: null as unknown,
  };
  const documentStub = {
    readyState: 'complete',
    querySelector: (sel: string) => (opts.hasPasswordInput && String(sel).indexOf('password') >= 0 ? pwEl : null),
    querySelectorAll: (sel: string) => (opts.markers && String(sel) ? [markerEl] : []),
  };
  const locationStub = {
    href: 'http://127.0.0.1:45999/sso?redirect=/home',
    pathname: '/sso',
    origin: 'http://127.0.0.1:45999',
    search: '?redirect=/home',
    hash: '',
  };
  const getComputedStyleStub = () => ({ visibility: 'visible', display: 'block', opacity: '1' });
  return { documentStub, locationStub, getComputedStyleStub };
}

/**
 * 注入参数表达式的标识符清单。
 *
 * 1.40 的 `page.evaluate` 只能带**一个**参数，所以实现把两个注入常量打包成对象字面量：
 * `({ reSource: LOGIN_RE, signedInSel: SIGNED_IN_MARKER_SELECTOR })`。
 * 抽取器必须能认这种形态（否则「参数不是已知常量」会把正确实现判红），
 * 但**不能因此放宽约束**：表达式里只要出现非注入常量、非字面量的标识符，仍然报红。
 */
function identifiersOf(expr: string): string[] {
  const out: string[] = [];
  const re = /[A-Za-z_$][\w$]*/g;
  const LITERALS = ['true', 'false', 'null', 'undefined'];
  let m: RegExpExecArray | null;
  while ((m = re.exec(expr))) {
    const name = m[0];
    if (LITERALS.indexOf(name) >= 0) continue;
    const before = expr.slice(0, m.index).replace(/\s+$/, '');
    const after = expr.slice(m.index + name.length).replace(/^\s+/, '');
    if (before.endsWith('.')) continue; // 属性名：a.b
    if (after.startsWith(':') && /[({,[]$/.test(before)) continue; // 对象字面量的键
    out.push(name);
  }
  return out;
}

/** 把一处 `page.evaluate(闭包, 参数…)` 还原成可执行函数并跑一次 */
function runEvaluate(callText: string, opts: StubOpts) {
  const args = splitTopLevelArgs(callText);
  expect(args.length, 'page.evaluate 至少要有闭包 + 注入参数').toBeGreaterThan(1);
  const fnSrc = args[0];
  const argExprs = args.slice(1).map((s) => s.trim());
  for (const expr of argExprs) {
    for (const name of identifiersOf(expr)) {
      expect(Object.keys(INJECTED), `注入参数表达式 ${expr} 里的 ${name} 不是已知的脚本常量`).toContain(name);
    }
  }
  const { documentStub, locationStub, getComputedStyleStub } = makePageStubs(opts);
  // 参数表达式在「只暴露注入常量」的作用域里求值（裸名与对象字面量两种形态都走这里）
  const values = argExprs.map((expr) => {
    // eslint-disable-next-line no-new-func
    const one = new Function(...Object.keys(INJECTED), `return (${expr});`);
    return one(...Object.values(INJECTED));
  });
  // eslint-disable-next-line no-new-func
  const factory = new Function(
    'document',
    'location',
    'getComputedStyle',
    'window',
    `return (${fnSrc});`,
  ) as (...a: any[]) => (...b: any[]) => any;
  const fn = factory(documentStub, locationStub, getComputedStyleStub, globalThis);
  return fn(...values);
}

const scripts = () => ({
  trial: String(ea.buildTrialScript({ url: 'http://127.0.0.1:45999/sso', items: [{ kind: 'css', locator: 'h1', name: 't' }] })),
  auth: String(ea.buildAuthCheckScript({ url: 'http://127.0.0.1:45999/sso', criterion: null, logoutCriterion: null })),
});

/* ------------------------------------------------------------------ 执行门 */

describe('B-01 / B-02 · 生成脚本的页内闭包必须能在页面作用域里跑通（执行，不是断言文本）', () => {
  const cases: Array<{ label: string; opts: StubOpts; expectPw: boolean; expectMarker: boolean }> = [
    { label: '有可见密码框 + 有内置特征', opts: { hasPasswordInput: true, pwVisible: true, markers: true }, expectPw: true, expectMarker: true },
    { label: '有密码框但 display:none（零尺寸）+ 有内置特征', opts: { hasPasswordInput: true, pwVisible: false, markers: true }, expectPw: false, expectMarker: true },
    { label: '完全没有密码框 + 没有内置特征', opts: { hasPasswordInput: false, pwVisible: false, markers: false }, expectPw: false, expectMarker: false },
  ];

  for (const [name, src] of Object.entries(scripts())) {
    for (const c of cases) {
      it(`${name} · ${c.label}：evaluate 闭包不抛 ReferenceError，且三个布尔与桩一致`, () => {
        const calls = extractPageEvaluateCalls(src);
        expect(calls.length, `${name} 脚本里应当至少有一处 page.evaluate`).toBeGreaterThan(0);
        let checked = 0;
        for (const call of calls) {
          let result: any;
          expect(() => { result = runEvaluate(call, c.opts); }, `闭包源码执行失败：${calls[0].slice(0, 200)}`).not.toThrow();
          if (result && typeof result === 'object' && 'hasVisiblePasswordInput' in result) {
            checked += 1;
            expect(result.hasVisiblePasswordInput, `${name} · hasVisiblePasswordInput`).toBe(c.expectPw);
            expect(result.signedInMarker, `${name} · signedInMarker`).toBe(c.expectMarker);
            // 登录 URL：pathname `/sso` 命中注入的正则（**只看 pathname**，query 里的 /home 不算）
            expect(result.loginUrl, `${name} · loginUrl`).toBe(true);
          }
        }
        expect(checked, `${name} 脚本里没有一处采集「可见密码框」的 evaluate 闭包`).toBeGreaterThan(0);
      });
    }
  }
});

/* ------------------------------------------------------------------ 静态门 */

/** 去掉注释行（生成脚本里的注释会合法地提到主进程符号名） */
function codeLinesBeyondComments(src: string): string[] {
  return src
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('//') && !l.startsWith('*') && !l.startsWith('/*'));
}

describe('ADR-6 同源约束 · 生成脚本正文里不许出现主进程专用符号', () => {
  const FORBIDDEN = [
    'loginUrlOf',            // B-02 的病根：主进程纯函数，生成文件里没有
    'loginSignalOf',
    'parseAuthCheckOutput',
    'redactUrlInText',
    'buildAuthCheckScript',
    'buildTrialScript',
    'validateAuthCheckArgs',
    'computeAuthBudget',
    'visiblePredicateSrc',   // 生成期求值，落地文本里只应是展开后的判据本体
    'VISIBLE_PREDICATE_SRC',
  ];

  for (const [name, src] of Object.entries(scripts())) {
    it(`${name} 脚本正文（去注释）不含主进程符号`, () => {
      const hits: string[] = [];
      for (const line of codeLinesBeyondComments(src)) {
        for (const sym of FORBIDDEN) {
          if (line.indexOf(sym) >= 0) hits.push(`${sym} → ${line}`);
        }
      }
      expect(hits, `命中：\n${hits.join('\n')}`).toEqual([]);
    });
  }

  it('体检脚本里不再有 loginUrlOf( 调用（L4f 的同款判据）', () => {
    const bad = codeLinesBeyondComments(scripts().auth).filter((l) => l.indexOf('loginUrlOf(') >= 0);
    expect(bad).toEqual([]);
  });
});

describe('B-01 · 判据源码按**变量名**生成，不再是写死 el 的一句话', () => {
  it('visiblePredicateSrc(name) 是唯一生成器；el 版沿用原值（既有单测/点验脚本继续可用）', () => {
    expect(typeof ea.visiblePredicateSrc).toBe('function');
    expect(ea.visiblePredicateSrc('el')).toBe("el.getClientRects().length > 0 && vis !== 'hidden'");
    expect(ea.visiblePredicateSrc('pw')).toBe("pw.getClientRects().length > 0 && vis !== 'hidden'");
    // 单一真源：常量就是 el 版，一字不差（src/utils/__tests__ 里两条既有测试逐字锁着它）
    expect(ea.VISIBLE_PREDICATE_SRC).toBe(ea.visiblePredicateSrc('el'));
    expect(ea.VISIBLE_PREDICATE_SRC).not.toContain('opacity');
  });

  it('「可见密码框」赋值那一行用的是 pw（B-01 的形态）；循环里的可见性判断仍用 el', () => {
    const { trial, auth } = scripts();
    for (const [name, src] of [['trial', trial], ['auth', auth]] as const) {
      expect(src, `${name} · 密码框分支`).toContain('hasVisiblePasswordInput = pw.getClientRects()');
      expect(src, `${name} 不许再出现越界引用`).not.toContain('hasVisiblePasswordInput = el.');
      expect(src, `${name} · 特征循环`).toContain('if (el.getClientRects().length > 0 && vis !==');
    }
  });
});
