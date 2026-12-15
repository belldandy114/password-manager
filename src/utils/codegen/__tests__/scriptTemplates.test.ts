/**
 * 脚本模板数据（纯模块）单测：数量 / 唯一 id / 合法 target / 默认值包名合法 / 过滤函数。
 */
import { describe, expect, it } from 'vitest';
import {
  TEMPLATES,
  TEMPLATE_CATEGORIES,
  categoryLabelOf,
  filterTemplates,
  templatesForTarget,
} from '../scriptTemplates';
import { checkJavaPackageInput } from '../javaPackage';
import type { CodeTargetKey } from '../targets';

const VALID_TARGETS: CodeTargetKey[] = ['java-restassured', 'java-playwright-pom', 'java-pojo'];

describe('TEMPLATES · 数据完整性', () => {
  it('内置 3~5 个模板，id 唯一、字段齐全', () => {
    expect(TEMPLATES.length).toBeGreaterThanOrEqual(3);
    expect(TEMPLATES.length).toBeLessThanOrEqual(5);
    expect(new Set(TEMPLATES.map((t) => t.id)).size).toBe(TEMPLATES.length);
    for (const t of TEMPLATES) {
      expect(t.title).toBeTruthy();
      expect(t.desc).toBeTruthy();
      expect(t.code.length).toBeGreaterThan(20);
      expect(TEMPLATE_CATEGORIES.some((c) => c.key === t.category)).toBe(true);
    }
  });

  it('每个模板的 targetKey 合法，defaults 的包名也合法', () => {
    for (const t of TEMPLATES) {
      expect(VALID_TARGETS).toContain(t.targetKey);
      if (t.defaults.packageName) {
        expect(checkJavaPackageInput(t.defaults.packageName).ok).toBe(true);
      }
      if (t.defaults.className) {
        expect(t.defaults.className).toMatch(/^[A-Za-z_$][\w$]*$/);
      }
    }
  });

  it('四类骨架都在：CRUD / POM / POJO / 断言', () => {
    const texts = TEMPLATES.map((t) => t.code).join('\n');
    expect(texts).toContain('@Test');
    expect(texts).toContain('RestAssured');
    expect(texts).toContain('Page Object');
    expect(texts).toContain('@Data');
    expect(texts).toContain('statusCode');
  });
});

describe('模板过滤函数', () => {
  it('templatesForTarget 按目标过滤', () => {
    expect(templatesForTarget('java-restassured').map((t) => t.id)).toEqual([
      'restassured-crud',
      'restassured-assert',
    ]);
    expect(templatesForTarget('java-playwright-pom').map((t) => t.id)).toEqual(['playwright-pom']);
    expect(templatesForTarget('nope')).toEqual([]);
  });

  it('filterTemplates 支持目标 + 关键词（大小写不敏感）', () => {
    expect(filterTemplates(TEMPLATES, { query: 'CRUD' }).map((t) => t.id)).toEqual(['restassured-crud']);
    expect(filterTemplates(TEMPLATES, { query: 'pojo' }).map((t) => t.id)).toEqual(['lombok-pojo']);
    expect(filterTemplates(TEMPLATES, { targetKey: 'java-restassured', query: '片段' }).map((t) => t.id)).toEqual([
      'restassured-assert',
    ]);
    expect(filterTemplates(TEMPLATES, { query: '  ' }).length).toBe(TEMPLATES.length);
  });

  it('脏入参返回空数组；分类回退到 key', () => {
    expect(filterTemplates(null as never)).toEqual([]);
    expect(categoryLabelOf('api')).toBe('接口测试');
    expect(categoryLabelOf('unknown')).toBe('unknown');
  });
});
