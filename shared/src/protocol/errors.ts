/** 错误码（《数据与协议规格》2.5）。 */
export type ErrorCode =
  | 'OUT_OF_RANGE'
  | 'NOT_ENOUGH_ENERGY'
  | 'NOT_ENOUGH_CPU'
  | 'NOT_ENOUGH_POWER'
  | 'ON_COOLDOWN'
  | 'NOT_ENOUGH_MONEY'
  | 'NOT_ENOUGH_CONTRIBUTION'
  | 'CARGO_FULL'
  | 'NO_PERMISSION'
  | 'SKILL_REQUIRED'
  | 'RANK_REQUIRED'
  | 'ILLEGAL_TARGET'
  | 'WARP_SCRAMBLED'
  | 'COMBAT_TIMER'
  | 'NOT_DOCKED'
  | 'MUST_BE_IN_SPACE'
  | 'ALREADY_TAKEN'
  | 'RATE_LIMITED'
  | 'VERSION_MISMATCH'
  | 'INVALID_INPUT'
  | 'INTERNAL';

/** 模拟层返回的失败结果：错误码 + 参数。 */
export interface Fail {
  code: ErrorCode;
  params?: Record<string, unknown>;
}

export const fail = (code: ErrorCode, params?: Record<string, unknown>): Fail => ({ code, params });

/** 错误码的中文提示（客户端显示在屏幕中上方）。 */
export const ERROR_TEXT: Record<ErrorCode, string> = {
  OUT_OF_RANGE: '距离不够',
  NOT_ENOUGH_ENERGY: '能量不足',
  NOT_ENOUGH_CPU: 'CPU 不足',
  NOT_ENOUGH_POWER: '能源不足',
  ON_COOLDOWN: '冷却中',
  NOT_ENOUGH_MONEY: '余额不足',
  NOT_ENOUGH_CONTRIBUTION: '可用贡献不足',
  CARGO_FULL: '舱位不够',
  NO_PERMISSION: '没有权限',
  SKILL_REQUIRED: '技能不够',
  RANK_REQUIRED: '爵位不够',
  ILLEGAL_TARGET: '目标不合法',
  WARP_SCRAMBLED: '跃迁被阻止',
  COMBAT_TIMER: '交战计时中',
  NOT_DOCKED: '需要停靠',
  MUST_BE_IN_SPACE: '需要在太空中',
  ALREADY_TAKEN: '已被别人处理',
  RATE_LIMITED: '指令太快',
  VERSION_MISMATCH: '客户端版本过旧，请刷新页面',
  INVALID_INPUT: '输入不合法',
  INTERNAL: '服务器内部错误',
};
