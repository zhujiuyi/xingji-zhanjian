import type { NotifyEventType } from '@xj/shared/notify/types';

/**
 * 站内通知的纯规则（《宇宙结构与社交设计》12.3 第 4 步；M6 计划工程决定 14）：合并键模板。
 * 2026-12-09 用户拍板去掉邮件和浏览器推送，原来的渠道计算、免打扰、限速、外推正文过滤都已删除。没有副作用，测试可直接调用。
 */

/**
 * 合并键（12.3 第 4 步：事件类型 + 星球或舰队编号）：显式给的键前面补事件类型；否则按配置模板 `<前缀>:{字段}` 用负载 data 替换。
 * 模板里有字段缺失 = 不合并（返回 null）。
 */
export function mergeKeyOf(type: NotifyEventType, template: string | undefined, data: Record<string, unknown> | undefined, explicit?: string): string | null {
  if (explicit) return explicit.startsWith(`${type}:`) ? explicit : `${type}:${explicit}`;
  if (!template) return null;
  let missing = false;
  const filled = template.replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = data?.[k];
    if (v == null || v === '') {
      missing = true;
      return '';
    }
    return String(v);
  });
  return missing ? null : `${type}:${filled}`;
}
