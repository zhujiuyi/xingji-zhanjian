/** 只接收纯文本，去掉首尾空白，正文允许换行与制表。 */
export function communicationText(value: unknown, limit: number, multiline = false): string | null {
  if (typeof value !== 'string' || value.length > limit * 2 + 16) return null;
  const text = value.trim();
  if (!text || Array.from(text).length > limit) return null;
  const controls = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u : /[\u0000-\u001f\u007f]/u;
  return controls.test(text) ? null : text;
}

export function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
