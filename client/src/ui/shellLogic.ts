import type { FlightState, MoveCmd } from '@xj/shared/protocol/messages';
import type { SecurityBand } from '@xj/shared/world/starMap';

/** 安全区颜色（M1 工程决定 20）：高安绿、低安黄、无安红、中立港金、裂隙紫。 */
export const BAND_COLOR: Record<SecurityBand | 'neutralPort' | 'rift', string> = {
  high: '#30A46C',
  low: '#F5A524',
  null: '#E5484D',
  neutralPort: '#D4A64A',
  rift: '#8E4EC6',
};

export const BAND_NAME: Record<SecurityBand, string> = { high: '高安', low: '低安', null: '无安' };

/** 星系的显示颜色：万象星域按中立港金色，其余按安全区。 */
export function systemColor(band: SecurityBand, wanxiang = false, rift = false): string {
  return rift ? BAND_COLOR.rift : wanxiang ? BAND_COLOR.neutralPort : BAND_COLOR[band];
}

/** 安全值显示一位小数（0.0～1.0）。 */
export const securityText = (sec: number): string => (Math.round(sec * 10) / 10).toFixed(1);

/**
 * 飞行状态文字（《操作与界面设计》1.7）。targetName 是当前指令目标的名字；自动驾驶时加前缀。
 */
export function flightStateText(state: FlightState, cmd: MoveCmd | null, targetName: string | null, autopilot: boolean): string {
  const t = targetName ?? '';
  let s: string;
  switch (state) {
    case 'idle':
      s = '静止';
      break;
    case 'direction':
      s = '直航';
      break;
    case 'approach':
      s = `接近 ${t}`;
      break;
    case 'orbit':
      s = cmd?.kind === 'orbit' ? `环绕 ${t} ${fmtKm(cmd.radius)}` : `环绕 ${t}`;
      break;
    case 'keepRange':
      s = cmd?.kind === 'keepRange' ? `保持 ${t} ${fmtKm(cmd.range)}` : `保持 ${t}`;
      break;
    case 'align':
      s = `对准 ${t}`;
      break;
    case 'warpPrep':
      s = `跃迁准备 ${t}`;
      break;
    case 'warping':
      s = `跃迁中 ${t}`;
      break;
    case 'gateApproach':
      s = `前往跳跃 ${t}`;
      break;
    case 'jumping':
      s = '跳跃中';
      break;
    case 'dockApproach':
      s = `前往停靠 ${t}`;
      break;
    case 'docking':
      s = '停靠中';
      break;
    default:
      s = state;
  }
  return (autopilot ? '自动驾驶 · ' : '') + s.trim();
}

const fmtKm = (m: number) => (m >= 1000 ? `${Math.round(m / 100) / 10} km` : `${m} m`);
