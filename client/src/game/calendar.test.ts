import { expect, it } from 'vitest';
import { displayDate } from './calendar';

it('shows the opening epoch and advances on each UTC day while displaying local time', () => {
  const opened = Date.UTC(2026, 11, 9, 20, 15);
  expect(displayDate(opened, opened, 'UTC')).toContain('万象历 200 年 1 月 1 日');
  const later = Date.UTC(2026, 11, 10, 1, 20);
  expect(displayDate(later, opened, 'Asia/Shanghai')).toBe('万象历 200 年 1 月 2 日 · 2026/12/10 09:20');
});
