/**
 * Vitest 5.1.0 + Windows 非 ASCII 路径（本仓库路径含中文）测试基建适配。
 *
 * 现象：vitest worker 在 collectTests 前通过原生 ESM 注册全局 API（describe/it/...），
 * 而测试文件里的 `import { describe } from 'vitest'` 被 Vite module runner 以另一个
 * 模块实例加载，该实例的 runner 上下文未初始化，调用 describe 时抛
 * `Cannot read properties of undefined (reading 'config')`，导致 0 用例收集。
 *
 * 解决：仅测试作用域把裸导入 'vitest' 指向本 shim，直接复用 worker 已注册的同名全局 API。
 * 不改任何生产代码，也不需要改动 148 个测试文件的 import 语句。
 */

const g = globalThis as Record<string, any>;

export const describe = g.describe;
export const suite = g.suite;
export const it = g.it;
export const test = g.test;
export const expect = g.expect;
export const vi = g.vi;
export const beforeAll = g.beforeAll;
export const afterAll = g.afterAll;
export const beforeEach = g.beforeEach;
export const afterEach = g.afterEach;
export const onTestFinished = g.onTestFinished;
export const onTestFailed = g.onTestFailed;
export const expectTypeOf = g.expectTypeOf;
