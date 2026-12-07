import type { ConfigPack } from './types';
import packJson from '../../generated/configPack.json';

/** 配置数据包（由 `npm run build:config` 从 config/ 生成）。客户端和服务器共用同一份。 */
export function loadConfigPack(): ConfigPack {
  return packJson as unknown as ConfigPack;
}
