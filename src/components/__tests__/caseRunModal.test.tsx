// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import type { CaseExecRecord, CaseProgress, ParsedCase } from '../../types';

import { CaseRunModal } from '../CaseRunModal';

const REL = '系统/登录模块.md';
const AT = '2026-12-28T01:00:00.000Z';

const CASES: ParsedCase[] = [
  {
    id: 'md-aaa-1',
    title: '登录成功',
    tags: ['高风险', '功能'],
    precondition: ['已注册账号', '已打开登录页'],
    steps: ['输入手机号', '点击登录'],
    expected: ['进入首页', '展示昵称'],
  },
  {
    id: 'md-bbb-1',
    title: '验证码过期提交',
    tags: ['中风险', '异常'],
    precondition: ['获取验证码后等待过期'],
    steps: ['输入过期验证码并提交'],
    expected: ['提示验证码已失效'],
  },
  {
    id: 'md-ccc-1',
    title: '空手机号提交',
    tags: ['低风险', '边界'],
    precondition: [],
    steps: ['不输入手机号直接提交'],
    expected: ['提示请输入手机号'],
  },
];

function computeProgress(statuses: Record<string, CaseExecRecord>): CaseProgress {
  let passed = 0;
  let failed = 0;
  let blocked = 0;
  for (const c of CASES) {
    const s = statuses[c.id]?.status;
    if (s === 'passed') passed += 1;
    else if (s === 'failed') failed += 1;
    else if (s === 'blocked') blocked += 1;
  }
  return { total: CASES.length, passed, failed, blocked, untested: CASES.length - passed - failed - blocked };
}

let statuses: Record<string, CaseExecRecord>;
let cases: ParsedCase[];
let failNextSet: boolean;
let api: Record<string, unknown>;
let onClose: () => void;

beforeEach(() => {
  statuses = {};
  cases = CASES;
  failNextSet = false;
  onClose = vi.fn();
  api = {
    casesExecGet: vi.fn(async () => ({
      success: true,
      data: { rel: REL, cases, statuses: { ...statuses }, progress: computeProgress(statuses) },
    })),
    casesExecSet: vi.fn(async (_rel: string, caseId: string, status: 'passed' | 'failed' | 'blocked' | 'untested') => {
      if (failNextSet) {
        failNextSet = false;
        return { success: false, error: '写盘失败' };
      }
      if (status === 'untested') delete statuses[caseId];
      else statuses[caseId] = { status, at: AT };
      return { success: true, data: { statuses: { ...statuses }, progress: computeProgress(statuses) } };
    }),
    casesExecReset: vi.fn(async () => {
      statuses = {};
      return { success: true, data: { statuses: {}, progress: computeProgress({}) } };
    }),
  };
  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = api;
});

afterEach(() => {
  cleanup();
});

/** 汇总里的某个状态徽章文字（如 is-passed → '通过 1'） */
function chip(kind: string): string {
  return (document.querySelector(`.case-run-pill.is-${kind}`)?.textContent || '').trim();
}
function summaryText(): string {
  return document.querySelector('.case-run-summary')?.textContent || '';
}

describe('CaseRunModal：执行用例弹窗', () => {
  it('加载后渲染用例清单、首条详情与汇总进度', async () => {
    render(<CaseRunModal rel={REL} name="登录模块.md" onClose={onClose} />);
    expect(screen.getByText('读取用例…')).toBeTruthy();
    await screen.findByRole('option', { name: /登录成功/ });
    expect((api.casesExecGet as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(REL);
    // 清单三条 + 详情与标签
    expect(screen.getByRole('option', { name: /登录成功/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('验证码过期提交')).toBeTruthy();
    expect(screen.getByText('空手机号提交')).toBeTruthy();
    // 详情
    expect(screen.getByText('已注册账号')).toBeTruthy();
    expect(screen.getByText('点击登录')).toBeTruthy();
    expect(screen.getByText('展示昵称')).toBeTruthy();
    expect(screen.getByText('第 1 / 3 条')).toBeTruthy();
    // 汇总
    expect(chip('passed')).toBe('通过 0');
    expect(chip('failed')).toBe('不通过 0');
    expect(chip('blocked')).toBe('受阻 0');
    expect(chip('untested')).toBe('未执行 3');
    expect(summaryText()).toContain('共 3 条用例');
    expect(screen.getByText('通过率 0%')).toBeTruthy();
    expect(screen.getByText('尚未执行')).toBeTruthy();
  });

  it('点击通过 / 不通过 / 受阻后联动进度并自动跳到下一条；重置不跳', async () => {
    render(<CaseRunModal rel={REL} name="登录模块.md" onClose={onClose} />);
    await screen.findByRole('option', { name: /登录成功/ });

    // 第 1 条：通过 → 自动跳到第 2 条
    fireEvent.click(screen.getByRole('button', { name: '通过' }));
    await waitFor(() => expect(chip('passed')).toBe('通过 1'));
    expect(api.casesExecSet).toHaveBeenLastCalledWith(REL, 'md-aaa-1', 'passed');
    expect(screen.getByRole('option', { name: /验证码过期提交/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('第 2 / 3 条')).toBeTruthy();

    // 第 2 条：不通过 → 自动跳到第 3 条
    fireEvent.click(screen.getByRole('button', { name: '不通过' }));
    await waitFor(() => expect(chip('failed')).toBe('不通过 1'));
    expect(api.casesExecSet).toHaveBeenLastCalledWith(REL, 'md-bbb-1', 'failed');
    expect(screen.getByRole('option', { name: /空手机号提交/ }).getAttribute('aria-selected')).toBe('true');

    // 第 3 条：受阻 → 已是最后一条，不再自动跳
    fireEvent.click(screen.getByRole('button', { name: '受阻' }));
    await waitFor(() => expect(chip('blocked')).toBe('受阻 1'));
    expect(api.casesExecSet).toHaveBeenLastCalledWith(REL, 'md-ccc-1', 'blocked');
    expect(chip('untested')).toBe('未执行 0');
    expect(screen.getByText('全部已执行')).toBeTruthy();
    expect(screen.getByRole('button', { name: '受阻' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('option', { name: /空手机号提交/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('第 3 / 3 条')).toBeTruthy();

    // 重置当前这条为未执行 → 不自动跳，仍停留在第 3 条
    fireEvent.click(screen.getByRole('button', { name: '重置为未执行' }));
    await waitFor(() => expect(chip('untested')).toBe('未执行 1'));
    expect(api.casesExecSet).toHaveBeenLastCalledWith(REL, 'md-ccc-1', 'untested');
    expect(screen.getByText('尚未执行')).toBeTruthy();
    expect(screen.getByText('第 3 / 3 条')).toBeTruthy();
  });

  it('上一条 / 下一条按钮可手动切换；首尾按钮禁用', async () => {
    render(<CaseRunModal rel={REL} name="登录模块.md" onClose={onClose} />);
    await screen.findByRole('option', { name: /登录成功/ });
    expect((screen.getByRole('button', { name: '上一条' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '下一条' }));
    expect(screen.getByRole('option', { name: /验证码过期提交/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('第 2 / 3 条')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '上一条' }));
    expect(screen.getByText('第 1 / 3 条')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下一条' }));
    fireEvent.click(screen.getByRole('button', { name: '下一条' }));
    expect(screen.getByText('第 3 / 3 条')).toBeTruthy();
    expect((screen.getByRole('button', { name: '下一条' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('切换到另一条用例后标记只作用于当前用例', async () => {
    render(<CaseRunModal rel={REL} name="登录模块.md" onClose={onClose} />);
    await screen.findByRole('option', { name: /登录成功/ });
    fireEvent.click(screen.getByRole('option', { name: /验证码过期提交/ }));
    expect(screen.getByText('输入过期验证码并提交')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '通过' }));
    await waitFor(() => expect(chip('passed')).toBe('通过 1'));
    expect(api.casesExecSet).toHaveBeenLastCalledWith(REL, 'md-bbb-1', 'passed');
    // 自动跳到下一条（空手机号提交）
    expect(screen.getByRole('option', { name: /空手机号提交/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('保存失败时进度不变、不自动跳转，不抛异常', async () => {
    render(<CaseRunModal rel={REL} name="登录模块.md" onClose={onClose} />);
    await screen.findByRole('option', { name: /登录成功/ });
    failNextSet = true;
    fireEvent.click(screen.getByRole('button', { name: '通过' }));
    await waitFor(() => expect(api.casesExecSet).toHaveBeenCalledTimes(1));
    expect(chip('passed')).toBe('通过 0');
    expect(screen.getByText('第 1 / 3 条')).toBeTruthy();
    expect(screen.getByRole('option', { name: /登录成功/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('解析不出用例时给出格式提示，且不渲染状态按钮', async () => {
    cases = [];
    render(<CaseRunModal rel={REL} name="空文件.md" onClose={onClose} />);
    await screen.findByText('这个文件里没有识别到可执行的用例');
    expect(screen.getByText(/前置条件 \/ 操作步骤 \/ 预期结果/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '通过' })).toBeNull();
    expect(screen.getByText('通过率 0%')).toBeTruthy();
  });

  it('重置本文件需二次确认，确认后调用 casesExecReset 并清空进度', async () => {
    statuses = { 'md-aaa-1': { status: 'passed', at: AT } };
    render(<CaseRunModal rel={REL} name="登录模块.md" onClose={onClose} />);
    await screen.findByRole('option', { name: /登录成功/ });
    expect(chip('passed')).toBe('通过 1');
    expect(chip('untested')).toBe('未执行 2');
    fireEvent.click(screen.getByRole('button', { name: '重置本文件' }));
    expect(api.casesExecReset).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '重置' }));
    await waitFor(() => expect(api.casesExecReset).toHaveBeenCalledWith(REL));
    await waitFor(() => expect(chip('passed')).toBe('通过 0'));
    expect(chip('untested')).toBe('未执行 3');
  });

  it('读取失败显示错误与重试按钮，重试成功恢复界面', async () => {
    let fail = true;
    api.casesExecGet = vi.fn(async () => {
      if (fail) { fail = false; return { success: false, error: '文件不存在' }; }
      return { success: true, data: { rel: REL, cases: CASES, statuses: {}, progress: computeProgress({}) } };
    });
    render(<CaseRunModal rel={REL} name="登录模块.md" onClose={onClose} />);
    await screen.findByText('文件不存在');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByRole('option', { name: /登录成功/ });
  });
});
