import { loadConfigPack } from '@xj/shared/config/pack';
import {
  designKey,
  TIERS,
  QUALITIES,
  QUALITY_COLORS,
  QUALITY_NAMES,
  COLORS,
  specimen,
  type Quality,
} from '@xj/shared/tech/spec';
import { statLine, primaryValue } from '@xj/shared/tech/display';
import './tech.css';
const pack = loadConfigPack();

export function GradeControls({
  tier,
  quality,
  onChange,
  limit = 5,
  roll,
  hideTier = false,
}: {
  tier: number;
  quality: Quality;
  onChange: (tier: number, q: Quality, r: number) => void;
  limit?: number;
  roll?: number;
  hideTier?: boolean;
}) {
  return (
    <div className="tech-controls">
      {!hideTier && (
        <select value={tier} aria-label="科技等级" onChange={(e) => onChange(+e.target.value, quality, roll ?? 0)}>
          {TIERS.filter((n) => n <= limit).map((n) => (
            <option key={n} value={n}>
              T{n}
            </option>
          ))}
        </select>
      )}
      <div className="tech-colors">
        {QUALITIES.map((q) => (
          <button
            type="button"
            key={q}
            aria-label={COLORS[q] + '色' + QUALITY_NAMES[q]}
            title={COLORS[q] + '色 · ' + QUALITY_NAMES[q]}
            aria-pressed={q === quality}
            style={{ color: QUALITY_COLORS[q] }}
            onClick={() => onChange(tier, q, roll ?? 0)}
          >
            {COLORS[q]}
          </button>
        ))}
      </div>
      {roll !== undefined && (
        <label>
          数值{' '}
          <input
            type="range"
            aria-label="区间位置"
            min={0}
            max={10000}
            step={1}
            value={roll}
            onChange={(e) => onChange(tier, quality, +e.target.value)}
          />
          <output>{(roll / 100).toFixed(2)}%</output>
        </label>
      )}
    </div>
  );
}

export function TechPicker({
  item,
  onPick,
  simulate = false,
  summary = true,
}: {
  item: string;
  onPick: (key: string) => void;
  simulate?: boolean;
  summary?: boolean;
}) {
  const t = pack.items[item]?.tech;
  if (!t) return null;
  // 目录展示区间中位数，实物按自己的位置比较，预览不抬高默认买单下限。
  const r = !t.serial && !t.roll ? 5000 : t.roll;
  const sample = specimen(t.design, t.quality, r);
  const adjacent =
    t.quality === 4 && t.tier < 5
      ? ([t.tier + 1, 1] as const)
      : t.quality === 1 && t.tier > 1
        ? ([t.tier - 1, 4] as const)
        : null;
  const equivalent = adjacent && specimen(designKey(t.series, adjacent[0]), adjacent[1], r);
  const current = primaryValue(pack, sample);
  return (
    <div className="tech-pick">
      <GradeControls
        tier={t.tier}
        quality={t.quality}
        roll={simulate ? t.roll : undefined}
        onChange={(tier, q, r) => onPick(specimen(designKey(t.series, tier), q, r))}
      />
      {summary && (
        <div className="tech-readout" style={{ color: QUALITY_COLORS[t.quality] }}>
          {r !== t.roll ? '中位 · ' : ''}
          {statLine(pack, sample)}
        </div>
      )}
      {summary && equivalent && adjacent && (
        <div className="tech-readout">
          同位置对比　T{adjacent[0]} {COLORS[adjacent[1]]}色 · {current[0]} {primaryValue(pack, equivalent)[1]}
          {pack.modules[equivalent] && '　CPU ' + pack.modules[equivalent].cpu + ' / 能源 ' + pack.modules[equivalent].power}
          {adjacent[1] === 1 &&
            '　T' + adjacent[0] + ' 蓝色 ' + primaryValue(pack, specimen(designKey(t.series, adjacent[0]), 2, r))[1]}
        </div>
      )}
    </div>
  );
}
