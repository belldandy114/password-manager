/**
 * 脚本模板 → 页签的「一次性填入」交接对象（不落盘、不进 store）。
 *
 * nonce 让同一模板被重复点击时也能触发接收方的 useEffect（react 依赖按值比较）。
 * 接收方消费完必须调 onHandoffConsumed() 清空，避免切页签后又被旧值覆盖。
 */
import type { CodeTargetKey } from '../../utils/codegen/targets';
import type { TemplateDefaults } from '../../utils/codegen/scriptTemplates';

export interface TemplateHandoff {
  templateId: string;
  targetKey: CodeTargetKey;
  defaults: TemplateDefaults;
  nonce: number;
}
