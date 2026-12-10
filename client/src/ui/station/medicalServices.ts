import { ERROR_TEXT } from '@xj/shared/protocol/errors';
import type { Reply } from '../../net/connection';

export const localTime = (time: number): string => new Date(time).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

export const CLONE_BLOCKS: Record<string, string> = {
  station: '空间站已不可用',
  factionImplant: '躯体装有当前效忠势力之外的专属植入体',
  visitingRequired: '需要先回到储存躯体的空间站',
  dockAccess: '没有目标空间站的停靠权限',
  standingStationService: '势力声望低于 −2，空间站暂停医疗服务',
};

const REASONS: Record<string, string> = {
  ...CLONE_BLOCKS,
  noInsuranceService: '本站没有保险服务',
  insuranceActive: '这艘舰船已有有效保单',
  uninsurableShip: '这艘舰船不可投保',
  noCloneService: '本站没有克隆服务',
  cloneStation: '需要在本势力或万象港有克隆服务的空间站办理',
  jumpCloneAtStation: '本站已有一具跳跃克隆',
  jumpCloneAtOrigin: '本躯体所在空间站已有一具跳跃克隆',
  jumpCloneLimit: '已达到跳跃克隆数量上限',
  boundImplantSlot: '目标躯体的植入体与当前绑定植入体占用了同一槽位',
};

export function medicalError(reply: Reply): string {
  const { reason, until } = reply.params ?? {};
  if (reply.code === 'ON_COOLDOWN' && typeof until === 'number') return `冷却至 ${localTime(until)}`;
  return REASONS[String(reason)] ?? (reply.code ? ERROR_TEXT[reply.code] : '操作失败');
}
