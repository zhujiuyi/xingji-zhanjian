import { loadConfigPack } from '@xj/shared/config/pack';
import type { ContractListView, ContractType, ContractView } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import type { Reply } from '../../net/connection';
import { useUi } from '../../state/store';
import { contractErrorText } from './contractLogic';

/** 合同窗口共用：配置、星图、请求和提示。 */
export const pack = loadConfigPack();
export const starMap = loadStarMap();
export const econ = pack.economy;

export const nameOf = (typeKey: string): string => pack.names[typeKey] ?? typeKey;

/** 发请求：失败不自动弹提示（合同有自己的中文原因，见 run）。 */
export const request = (type: MsgType, payload?: unknown): Promise<Reply> => act.conn.request(type, payload);

export const toast = (text: string, kind: 'error' | 'info' = 'info') => useUi.getState().toast(text, kind);

/** 执行一个操作：失败时提示合同的中文原因，成功时提示 okText。返回回应。 */
export async function run(type: MsgType, payload: unknown, okText?: string): Promise<Reply> {
  const r = await request(type, payload);
  if (!r.ok) toast(contractErrorText(r.code, r.params, nameOf), 'error');
  else if (okText) toast(okText, 'info');
  return r;
}

/** 查询合同列表。 */
export async function queryContracts(scope: 'mine' | 'available', type: ContractType | null): Promise<ContractView[] | string> {
  const r = await request(MsgType.ContractQuery, type ? { scope, type } : { scope });
  if (!r.ok) return contractErrorText(r.code, r.params, nameOf);
  return (r.payload as ContractListView).contracts ?? [];
}
