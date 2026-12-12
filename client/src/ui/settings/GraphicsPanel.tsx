import './graphics.css';
import { useState } from 'react';
import { cacheStats, clearCache } from '../../scene/assetCache';
import { TIER_NAMES, TIER_SETTINGS, useGraphics, type QualityTier } from '../../scene/graphicsQuality';
import { useUi } from '../../state/store';

const DEVICES = [
  ['default', '系统默认'],
  ['low-power', '节能 · 优先核显'],
  ['high-performance', '高性能 · 优先独显'],
] as const;

function browserName(ua: string) {
  if (ua.includes('Edg/')) return 'Microsoft Edge';
  if (ua.includes('Firefox/')) return 'Firefox';
  if (ua.includes('Chrome/')) return 'Chrome';
  return '当前浏览器';
}

const TIER_DESC: Record<QualityTier, string> = {
  low: '75% 渲染分辨率、关闭抗锯齿和恒星光晕、不显示命中闪光，远处更早换低模 / 只显示图标，特效数量最少',
  medium: '原始分辨率、抗锯齿，LOD 和特效数量适中',
  high: '高分屏按设备像素比渲染（最高 2 倍）、全部特效、最远的模型绘制距离',
};

/**
 * 设置 → 画质（《技术方案》2 章“画质分级”）：自动 / 低 / 中 / 高。
 * 存在本机（不同电脑的显卡不同，不随账号同步）。抗锯齿下次进入游戏生效，其余立即生效。
 */
export function GraphicsPanel() {
  const { mode, tier, gpu, backend, choose, preference, selectDevice } = useGraphics();
  const browser = browserName(navigator.userAgent);
  const windows = /Windows/i.test(navigator.userAgent);
  const device = gpu
    .replace(/^ANGLE \([^,]+, /, '')
    .replace(/\s*\(0x[0-9a-f]+\).*$/i, '')
    .replace(/\s*Direct3D.*$/i, '');
  const [clearing, setClearing] = useState(false);
  const value = mode === 'auto' ? 'auto' : tier;
  return (
    <div className="interface-options graphics-options">
      <section className="gpu-panel">
        <div className="gpu-heading">
          <strong>显卡偏好</strong>
          <span>{backend ?? '切换中'}</span>
        </div>
        <div role="group" aria-label="显卡偏好" className="gpu-choices">
          {DEVICES.map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={value === preference}
              disabled={!backend}
              onClick={() => selectDevice(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="gpu-current" title={gpu}>
          <span>实际使用</span>
          <b>{backend ? device || '浏览器未提供型号' : '正在重新连接渲染设备…'}</b>
        </div>
        <p>选择后立即重建游戏画面，偏好仅保存在本浏览器。系统可能仍分配同一张显卡。</p>
        {windows && (
          <div className="gpu-windows">
            <a href="ms-settings:display-advancedgraphics">打开 Windows 图形设置 ↗</a>
            <p>
              若设备未切换，在“系统 → 屏幕 → 显卡”中为 {browser} 选择
              {preference === 'default' ? '“让 Windows 决定”' : preference === 'low-power' ? '“节能”' : '“高性能”'}
              ，保存并重启浏览器。此操作影响该浏览器的所有网页。
            </p>
          </div>
        )}
      </section>
      <label>
        画质{' '}
        <select aria-label="画质" value={value} onChange={(e) => choose(e.target.value as QualityTier | 'auto')}>
          <option value="auto">自动（当前：{TIER_NAMES[tier]}）</option>
          {(Object.keys(TIER_NAMES) as QualityTier[]).map((t) => (
            <option key={t} value={t}>
              {TIER_NAMES[t]}
            </option>
          ))}
        </select>
      </label>
      <p className="sub">{TIER_DESC[tier]}</p>
      <p className="sub">
        自动模式按显卡选档，进入太空后实测帧率，低于 30 帧自动降一档。抗锯齿（当前
        {TIER_SETTINGS[tier].antialias ? '开' : '关'}
        ）在下次进入游戏时生效。
      </p>
      <h4>本地资源缓存</h4>
      <p className="sub">
        模型和贴图下载后存在浏览器本地（IndexedDB），素材更新后自动失效。本次读取：本地 {cacheStats.hits} 个（
        {(cacheStats.bytesFromCache / 1048576).toFixed(1)} MB），网络 {cacheStats.misses} 个（
        {(cacheStats.bytesFromNetwork / 1048576).toFixed(1)} MB）。
      </p>
      <button
        disabled={clearing}
        onClick={() => {
          setClearing(true);
          void clearCache().then(() => {
            setClearing(false);
            useUi.getState().toast('本地资源缓存已清除');
          });
        }}
      >
        清除本地资源缓存
      </button>
    </div>
  );
}
