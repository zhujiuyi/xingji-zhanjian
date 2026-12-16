import { useState } from 'react';
import { PORTRAIT_NUMBERS, PORTRAIT_STYLES, portraitAssetName, type PortraitKey } from '@xj/shared/appearance/types';
import type { FactionKey } from '@xj/shared/config/types';
import './appearance.css';

export const portraitUrl = (faction: FactionKey, key: PortraitKey): string => `/assets/portraits/${encodeURIComponent(portraitAssetName(faction, key))}.webp`;

export function PortraitPicker({ faction, value, onChange, disabled }: {
  faction: FactionKey; value: PortraitKey; onChange: (portrait: PortraitKey) => void; disabled?: boolean;
}) {
  const [selected, setSelected] = useState<typeof PORTRAIT_STYLES[number]>(() => value.startsWith('female') ? 'female' : 'male');
  return <div className="portrait-picker">
    <img className="portrait-preview" src={portraitUrl(faction, value)} alt="已选头像预览" />
    <div className="portrait-options">
      <div className="tabs" aria-label="头像组">
        {PORTRAIT_STYLES.map((style) => <button type="button" key={style} disabled={disabled}
          className={selected === style ? 'active' : ''} aria-pressed={selected === style} onClick={() => setSelected(style)}>
          {style === 'male' ? '男性头像' : '女性头像'}
        </button>)}
      </div>
      <div className="portrait-grid">
        {PORTRAIT_NUMBERS.map((index) => {
          const key: PortraitKey = `${selected}-${index}`;
          const name = `${selected === 'male' ? '男性' : '女性'}头像 ${index}`;
          return <button key={key} type="button" aria-label={name} aria-pressed={key === value} disabled={disabled}
            className={key === value ? 'active' : ''} onClick={() => onChange(key)}>
            <img src={portraitUrl(faction, key)} alt="" />
          </button>;
        })}
      </div>
    </div>
  </div>;
}
