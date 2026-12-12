import type { ReactNode } from 'react';

export type UiIconName =
  | 'menu'
  | 'inventory'
  | 'assets'
  | 'fitting'
  | 'market'
  | 'industry'
  | 'skills'
  | 'faction'
  | 'territory'
  | 'corp'
  | 'military'
  | 'group'
  | 'missions'
  | 'exploration'
  | 'pve'
  | 'contracts'
  | 'contacts'
  | 'bookmarks'
  | 'chat'
  | 'mail'
  | 'battleReports'
  | 'wallet'
  | 'map'
  | 'strategic'
  | 'settings'
  | 'help'
  | 'repair'
  | 'clone'
  | 'insurance'
  | 'appearance'
  | 'arena'
  | 'command'
  | 'undock'
  | 'approach'
  | 'orbit'
  | 'keepRange'
  | 'align'
  | 'warp'
  | 'dock'
  | 'lock'
  | 'info'
  | 'mine'
  | 'stop';

const PATHS: Record<UiIconName, ReactNode> = {
  menu: (
    <>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" />
      <rect x="9" y="2.5" width="4.5" height="4.5" />
      <rect x="2.5" y="9" width="4.5" height="4.5" />
      <rect x="9" y="9" width="4.5" height="4.5" />
    </>
  ),
  inventory: (
    <>
      <path d="M2.5 5.2L8 2.5l5.5 2.7v5.6L8 13.5l-5.5-2.7V5.2Z" />
      <path d="M2.5 5.2L8 8l5.5-2.8M8 8v5.5" />
    </>
  ),
  assets: (
    <>
      <rect x="2.5" y="3" width="11" height="3.2" />
      <rect x="2.5" y="6.2" width="11" height="3.4" />
      <rect x="2.5" y="9.6" width="11" height="3.4" />
      <path d="M6.5 7.9h3M6.5 11.3h3" />
    </>
  ),
  fitting: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <circle cx="8" cy="8" r="2" />
      <path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2" />
    </>
  ),
  market: (
    <>
      <path d="M2.5 12.5h11" />
      <path d="M3.5 10l3-3.2 2.5 2 3.8-4.5" />
      <path d="M10.3 4.3h2.5v2.5" />
    </>
  ),
  industry: (
    <>
      <circle cx="8" cy="8" r="2.3" />
      <path d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9L11 5M5 11l-1.1 1.1" />
    </>
  ),
  skills: (
    <>
      <path d="M8 2.5l5.5 2.8L8 8.1 2.5 5.3 8 2.5Z" />
      <path d="M4.2 7.2v3.6c0 1.1 1.7 2 3.8 2s3.8-.9 3.8-2V7.2" />
    </>
  ),
  faction: (
    <>
      <path d="M8 2.2l5 2.2v3.7c0 3-2.1 5-5 5.9-2.9-.9-5-2.9-5-5.9V4.4l5-2.2Z" />
      <path d="M8 5v5.5M5.5 7.5h5" />
    </>
  ),
  territory: (
    <>
      <polygon points="8,2 13.2,5 13.2,11 8,14 2.8,11 2.8,5" />
      <circle cx="8" cy="8" r="1.6" />
    </>
  ),
  corp: (
    <>
      <circle cx="8" cy="4.8" r="2" />
      <path d="M4.5 12.5c0-2 1.6-3.2 3.5-3.2s3.5 1.2 3.5 3.2" />
      <circle cx="3.2" cy="6.8" r="1.3" />
      <circle cx="12.8" cy="6.8" r="1.3" />
    </>
  ),
  military: (
    <>
      <path d="M8 2.2L12.5 12 8 9.8 3.5 12 8 2.2Z" />
    </>
  ),
  group: (
    <>
      <polygon points="8,2.5 10,6.5 6,6.5" />
      <polygon points="4,9 6,13 2,13" />
      <polygon points="12,9 14,13 10,13" />
    </>
  ),
  missions: (
    <>
      <rect x="3" y="2.5" width="10" height="11" />
      <path d="M5.5 6h5M5.5 8.5h5M5.5 11h3" />
    </>
  ),
  exploration: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <circle cx="8" cy="8" r="2.6" strokeDasharray="2 1.5" />
      <path d="M8 8l3.5-3.5" />
    </>
  ),
  pve: (
    <>
      <path d="M8 2l1.8 4.2L14 8l-4.2 1.8L8 14l-1.8-4.2L2 8l4.2-1.8L8 2Z" />
    </>
  ),
  contracts: (
    <>
      <path d="M3.5 2.5h6.5l2.5 2.5v8.5h-9v-11Z" />
      <path d="M5.8 7.5h4.4M5.8 10h3" />
    </>
  ),
  contacts: (
    <>
      <rect x="2.5" y="3" width="11" height="10" />
      <circle cx="6.2" cy="6.8" r="1.4" />
      <path d="M4.2 10.8c.4-1.2 1.2-1.7 2-1.7s1.6.5 2 1.7M9.6 6.5h2.2M9.6 9h2.2" />
    </>
  ),
  bookmarks: (
    <>
      <path d="M4.2 2.5h7.6v11L8 10.8 4.2 13.5v-11Z" />
    </>
  ),
  chat: (
    <>
      <path d="M2.5 3.2h11v7.5H7.2L4.2 13v-2.3H2.5V3.2Z" />
    </>
  ),
  mail: (
    <>
      <rect x="2.2" y="3.5" width="11.6" height="9" />
      <path d="M2.5 4.2L8 8.6l5.5-4.4" />
    </>
  ),
  battleReports: (
    <>
      <path d="M3 13L12.5 3.5M9.5 3.5h3v3M3.5 3.5l9 9" />
    </>
  ),
  wallet: (
    <>
      <rect x="2.2" y="3.8" width="11.6" height="8.4" />
      <path d="M10.2 6.8h3.6v2.4h-3.6a1.2 1.2 0 0 1 0-2.4Z" />
    </>
  ),
  map: (
    <>
      <circle cx="4" cy="4.5" r="1.4" />
      <circle cx="12" cy="5.5" r="1.4" />
      <circle cx="7.5" cy="11.8" r="1.4" />
      <path d="M5.3 4.8l5.3.6M4.7 5.8l2.2 4.7M11.1 6.7l-2.7 3.9" />
    </>
  ),
  strategic: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M2.5 8h11M8 2.5v11" />
      <circle cx="8" cy="8" r="2.2" />
    </>
  ),
  settings: (
    <>
      <path d="M3 4.5h10M3 8h10M3 11.5h10" />
      <circle cx="6" cy="4.5" r="1.3" fill="currentColor" />
      <circle cx="10.5" cy="8" r="1.3" fill="currentColor" />
      <circle cx="5.5" cy="11.5" r="1.3" fill="currentColor" />
    </>
  ),
  help: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M6.4 6.2a1.7 1.7 0 1 1 2.7 1.3c-.7.5-1.1.9-1.1 1.7" />
      <circle cx="8" cy="11.4" r="0.6" fill="currentColor" />
    </>
  ),
  repair: (
    <>
      <path d="M10.8 3.2a2.8 2.8 0 0 0-3.4 3.5l-4 4a1.2 1.2 0 1 0 1.7 1.7l4-4a2.8 2.8 0 0 0 3.5-3.4l-1.5 1.5-1.8-.3-.3-1.8 1.8-1.2Z" />
    </>
  ),
  clone: (
    <>
      <circle cx="8" cy="5" r="2.2" />
      <path d="M4 13c0-2.2 1.8-3.6 4-3.6s4 1.4 4 3.6" />
      <path d="M2.5 5.5h2M11.5 5.5h2" />
    </>
  ),
  insurance: (
    <>
      <path d="M8 2.2l5 2.1v3.8c0 2.9-2 4.8-5 5.8-3-1-5-2.9-5-5.8V4.3l5-2.1Z" />
      <path d="M5.7 8.1l1.6 1.6 3.1-3.3" />
    </>
  ),
  appearance: (
    <>
      <path d="M8 2.5L13 6v4l-5 3.5L3 10V6l5-3.5Z" />
      <path d="M8 2.5v11M3 6l10 4" />
    </>
  ),
  arena: (
    <>
      <circle cx="8" cy="8" r="5" />
      <path d="M8 1.8v2.5M8 11.7v2.5M1.8 8h2.5M11.7 8h2.5" />
      <circle cx="8" cy="8" r="1.4" />
    </>
  ),
  command: (
    <>
      <rect x="2.2" y="3" width="11.6" height="8" />
      <path d="M5.5 13h5M8 11v2M4.5 8.5l2.2-2.2 2 1.5 2.8-2.8" />
    </>
  ),
  undock: (
    <>
      <path d="M3 8h9M8.5 4.2L12.5 8l-4 3.8" />
      <path d="M3 3.5v9" />
    </>
  ),
  approach: (
    <>
      <path d="M2.5 8h8.5M8 4.8L11.5 8 8 11.2" />
      <circle cx="13.2" cy="8" r="1.2" fill="currentColor" />
    </>
  ),
  orbit: (
    <>
      <ellipse cx="8" cy="8" rx="5.5" ry="3.2" transform="rotate(-24 8 8)" />
      <circle cx="8" cy="8" r="1.5" fill="currentColor" />
      <circle cx="12.5" cy="5.8" r="1.1" fill="currentColor" />
    </>
  ),
  keepRange: (
    <>
      <path d="M2.5 8h11M5 5.5L2.5 8 5 10.5M11 5.5L13.5 8 11 10.5" />
    </>
  ),
  align: (
    <>
      <path d="M3 11.5L12.5 4.5M8.5 4.2h4.2v4.2" />
      <path d="M2.8 6.8l3 1.4" />
    </>
  ),
  warp: (
    <>
      <path d="M2 5h6M3.5 8h10M2 11h7" />
      <path d="M10.5 5.2L13.8 8l-3.3 2.8" />
    </>
  ),
  dock: (
    <>
      <path d="M2.5 8h7M6.8 5.2L9.8 8l-3 2.8" />
      <path d="M10.5 3.5h3v9h-3" />
    </>
  ),
  lock: (
    <>
      <circle cx="8" cy="8" r="4.5" />
      <path d="M8 1.5v2.2M8 12.3v2.2M1.5 8h2.2M12.3 8h2.2" />
      <circle cx="8" cy="8" r="1" fill="currentColor" />
    </>
  ),
  info: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 7.2v4" />
      <circle cx="8" cy="4.8" r="0.7" fill="currentColor" />
    </>
  ),
  mine: (
    <>
      <path d="M3 13L9.5 6.5" />
      <path d="M6.5 3.5L12.5 9.5M8.2 3.2l4.6 4.6" />
    </>
  ),
  stop: (
    <>
      <rect x="4" y="4" width="8" height="8" fill="currentColor" />
    </>
  ),
};

export function UiIcon({ name, size = 16 }: { name: UiIconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}
