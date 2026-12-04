/**
 * @vitest-environment jsdom
 *
 * `panelState` 单测（1.39.0 / 契约 §2.3、AC-POM-17）。
 *
 * 覆盖四类，每类都是**契约条款的机械判据**（不是「跑通就行」）：
 * 1. `PANEL_DEFAULTS` 9 项逐项全等 —— ②-06 的默认表；其中 `el-auth === 'open'` 是 Q4 判决，
 *    改成 `'closed'` 就是「靠偷偷收起换密度」，②-03a 明文禁止；
 * 2. 脏值回默认 / 缺键回默认 / localStorage 抛错回默认 —— ②-05；
 * 3. 写失败静默降级、不抛 —— ②-05（隐私模式、配额）；
 * 4. **键必须逐组一条**、且与 `pm.api.collapsedGroups` 的数组口径互不干扰 —— ②-04a / ②-04b。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PANEL_DEFAULTS, PANEL_KEY_PREFIX,
  clampPanel, defaultPanelOpen, panelKey, readPanelOpen, writePanelOpen,
  type PanelId,
} from '../panelState';

const ALL: PanelId[] = [
  'el-table', 'el-hit', 'el-auth', 'el-trial', 'el-recordings',
  'openapi-input', 'openapi-parsed', 'openapi-params', 'openapi-files',
];

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('PANEL_DEFAULTS：9 项默认表（契约 ②-06 / ②-07 / AC-POM-17）', () => {
  it('逐项全等（改表即改行为，组件里不许硬编码）', () => {
    expect(PANEL_DEFAULTS).toEqual({
      'el-table': 'open',
      'el-hit': 'open',
      'el-auth': 'open',
      'el-trial': 'open',
      'el-recordings': 'closed',
      'openapi-input': 'open',
      'openapi-parsed': 'open',
      'openapi-params': 'closed',
      'openapi-files': 'open',
    });
  });

  it('表里恰好 9 个 id，且与 PanelId 全集一一对应（无遗漏、无多余）', () => {
    expect(Object.keys(PANEL_DEFAULTS).sort()).toEqual([...ALL].sort());
    expect(Object.keys(PANEL_DEFAULTS)).toHaveLength(9);
  });

  it('el-auth 默认 open（Q4 判决：体检入口不许默认藏起来）', () => {
    expect(PANEL_DEFAULTS['el-auth']).toBe('open');
    expect(defaultPanelOpen('el-auth')).toBe(true);
  });

  it('只有 el-recordings / openapi-params 默认收起', () => {
    expect(ALL.filter((id) => PANEL_DEFAULTS[id] === 'closed')).toEqual(['el-recordings', 'openapi-params']);
  });
});

describe('panelKey / 前缀唯一（契约 ②-04 / ②-04a）', () => {
  it('键 = 前缀 + groupId，且 9 个组 9 条互不相同的键（逐组一条，不是数组）', () => {
    const keys = ALL.map(panelKey);
    expect(new Set(keys).size).toBe(9);
    keys.forEach((k, i) => expect(k).toBe(PANEL_KEY_PREFIX + ALL[i]));
    // 反向判据：任何一条都不许是 JSON 数组形态（数组口径已在 ②-04a 否决）
    keys.forEach((k) => expect(k.startsWith('[')).toBe(false));
  });

  it('前缀常量本身是唯一真源：值就是 pm.codeTool.panel.', () => {
    expect(PANEL_KEY_PREFIX).toBe('pm.codeTool.panel.');
  });

  it('不与接口调试页的折叠键（pm.api.collapsedGroups）互相读写', () => {
    // 只写 pm.api.collapsedGroups：本模块的读取必须完全不看它
    localStorage.setItem('pm.api.collapsedGroups', JSON.stringify(['el-auth']));
    expect(readPanelOpen('el-auth')).toBe(true); // 默认 open，不受数组影响
    // 本模块写入后，那个数组键保持不变（没有第二套键被顺带改掉）
    writePanelOpen('el-auth', false);
    expect(localStorage.getItem('pm.api.collapsedGroups')).toBe(JSON.stringify(['el-auth']));
  });
});

describe('readPanelOpen：缺键 / 脏值 / 异常一律回默认（契约 ②-05）', () => {
  it('缺键 → 默认值（closed 组仍是 false，open 组仍是 true）', () => {
    expect(readPanelOpen('el-auth')).toBe(true);
    expect(readPanelOpen('el-recordings')).toBe(false);
  });

  it('合法值按值生效', () => {
    localStorage.setItem(panelKey('el-auth'), 'closed');
    expect(readPanelOpen('el-auth')).toBe(false);
    localStorage.setItem(panelKey('el-auth'), 'open');
    expect(readPanelOpen('el-auth')).toBe(true);
    // 默认 false 的组被用户手动展开后必须记住（否则「展开」点不动）
    localStorage.setItem(panelKey('el-recordings'), 'open');
    expect(readPanelOpen('el-recordings')).toBe(true);
  });

  it.each(['1', '0', 'true', 'false', 'OPEN', 'Closed', '', ' open '])(
    '脏值 %j 回默认值（不做布尔兼容、不做大小写归一）',
    (dirty) => {
      localStorage.setItem(panelKey('el-auth'), dirty);
      expect(readPanelOpen('el-auth')).toBe(true); // el-auth 默认 open
      localStorage.setItem(panelKey('el-recordings'), dirty);
      expect(readPanelOpen('el-recordings')).toBe(false); // el-recordings 默认 closed
    },
  );

  it('显式 fallback 只在「默认表外」时生效路径可用（类型外调用兜底）', () => {
    expect(readPanelOpen('el-trial', false)).toBe(false);
    expect(readPanelOpen('el-trial')).toBe(true); // 默认表仍然优先
  });

  it('localStorage.getItem 抛错 → 回默认值，不向上抛（隐私模式）', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    expect(() => readPanelOpen('el-auth')).not.toThrow();
    expect(readPanelOpen('el-auth')).toBe(true);
    expect(readPanelOpen('el-recordings')).toBe(false);
  });
});

describe('writePanelOpen：只写 open / closed，失败静默（契约 ②-05 / ②-10）', () => {
  it('写入的字面量是封闭值域', () => {
    writePanelOpen('el-auth', false);
    expect(localStorage.getItem(panelKey('el-auth'))).toBe('closed');
    writePanelOpen('el-auth', true);
    expect(localStorage.getItem(panelKey('el-auth'))).toBe('open');
  });

  it('setItem 抛错（配额 / 隐私模式）不抛出去 —— 本次会话按内存态继续', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    expect(() => writePanelOpen('el-auth', false)).not.toThrow();
    expect(() => writePanelOpen('openapi-params', true)).not.toThrow();
  });

  it('写读闭环：逐组独立，互不覆盖（不是「收起的组名数组」那种整键覆盖）', () => {
    writePanelOpen('el-hit', false);
    writePanelOpen('el-auth', false);
    writePanelOpen('openapi-params', true);
    expect(readPanelOpen('el-hit')).toBe(false);
    expect(readPanelOpen('el-auth')).toBe(false);
    expect(readPanelOpen('openapi-params')).toBe(true);
    expect(readPanelOpen('el-trial')).toBe(true); // 没写过的组仍是默认
    // 每条键都独立存在（4 组 → 4 条）
    const written = ALL.map(panelKey).filter((k) => localStorage.getItem(k) !== null);
    expect(written).toHaveLength(3);
  });
});

describe('clampPanel：组消失时复位到默认值（契约 ②-18）', () => {
  it('把「上次 open」清回默认（el-trial 默认 open / el-recordings 默认 closed）', () => {
    writePanelOpen('el-recordings', true);
    clampPanel('el-recordings');
    expect(readPanelOpen('el-recordings')).toBe(false);

    writePanelOpen('el-trial', false);
    clampPanel('el-trial');
    expect(readPanelOpen('el-trial')).toBe(true);
  });
});
