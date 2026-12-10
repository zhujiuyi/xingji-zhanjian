import type { CombatEvent } from '@xj/shared/protocol/messages';

export function combatText(event: CombatEvent, name: (id: number) => string): string | null {
  switch (event.kind) {
    case 'fire':
      return event.hit
        ? `${name(event.src)} 命中 ${name(event.dst)}，造成 ${Math.round(event.dmg)} 点伤害`
        : `${name(event.src)} 未命中 ${name(event.dst)}`;
    case 'missileVolley':
      return `${name(event.src)} 向 ${name(event.dst)} 发射 ${event.count} 枚导弹`;
    case 'missileHit':
      return `${name(event.src)} 的导弹命中 ${name(event.dst)}，造成 ${Math.round(event.dmg)} 点伤害`;
    case 'explode':
      return `${name(event.id)} 已被摧毁`;
    case 'bounty':
      return `赏金到账 +${event.amount.toLocaleString('zh-CN')}`;
    case 'siteCleared':
      return `${name(event.siteId)} 已清剿，累计赏金 ${event.bountyTotal.toLocaleString('zh-CN')}`;
    case 'hp':
      return null;
  }
}
