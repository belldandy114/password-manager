// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import type { PasswordEntry } from '../../types';
import { EntryForm } from '../EntryForm';

const baseEntry = (over: Partial<PasswordEntry> = {}): PasswordEntry => ({
  id: 'e1', name: '测试系统', envType: 'testing', url: 'https://example.com',
  username: 'admin', password: 'secret', notes: '',
  tags: [], createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z',
  ...over,
});

beforeEach(() => {
  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
    // 这两个调用只验证「是否自动展开」，用 pending promise 避免异步 setState 的 act 警告
    totpCode: vi.fn(() => new Promise(() => {})),
    historyGet: vi.fn(() => new Promise(() => {})),
    attachmentPick: vi.fn(async () => ({ success: false })),
    attachmentDelete: vi.fn(async () => ({ success: true })),
  };
});

afterEach(() => cleanup());

describe('网址新增/编辑弹窗：附加区块可收起展开', () => {
  it('新建时四个附加区块默认收起；点标题展开，再点收起', () => {
    render(<EntryForm open entry={null} tags={[]} onSave={() => {}} onClose={() => {}} />);

    expect(screen.queryByLabelText('Base32 密钥')).toBeNull();
    expect(screen.queryByLabelText('字段名')).toBeNull();
    expect(screen.queryByLabelText('第 1 个账号的角色')).toBeNull();

    const totpToggle = screen.getByRole('button', { name: /两步验证（TOTP）/ });
    expect(totpToggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(totpToggle);
    expect(totpToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByLabelText('Base32 密钥')).toBeTruthy();

    fireEvent.click(totpToggle);
    expect(screen.queryByLabelText('Base32 密钥')).toBeNull();
  });

  it('编辑已有条目时，已配置的区块自动展开，未配置的保持收起', () => {
    const entry = baseEntry({
      totpSecret: 'JBSWY3DPEHPK3PXP',
      accounts: [{ id: 'acc-1', role: '只读', username: 'viewer', password: 'v' }],
    });
    render(<EntryForm open entry={entry} tags={[]} onSave={() => {}} onClose={() => {}} />);
    expect(screen.getByLabelText('Base32 密钥')).toBeTruthy();
    expect(screen.getByLabelText('第 1 个账号的角色')).toBeTruthy();
    expect(screen.queryByLabelText('字段名')).toBeNull();
    expect(screen.getByRole('button', { name: /自定义字段/ }).getAttribute('aria-expanded')).toBe('false');
  });

  it('点「添加」动作会展开对应区块并新增一行', () => {
    render(<EntryForm open entry={null} tags={[]} onSave={() => {}} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /^\+?\s*添加$/ }));
    expect(screen.getByLabelText('第 1 个账号的角色')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /添加字段/ }));
    expect(screen.getByLabelText('字段名')).toBeTruthy();
    expect(screen.getByRole('button', { name: /自定义字段/ }).getAttribute('aria-expanded')).toBe('true');
  });
});
