/** Small instrument symbols share a 36-unit optical grid. Hulls, launches,
 * structures and drones keep their actual three-dimensional thumbnails. */
const traces = {
  drive:
    'M9 6L19 2L29 7 33 15 29 22 19 28 9 25 4 19 4 12Z M12 10L19 6 26 10 28 16 22 22 15 22 9 16Z M7 27L3 32M14 29L11 34M21 30L20 34',
  armor: 'M3 14L16 6 33 12 20 21Z M3 19L20 26 33 17 M3 24L20 31 33 22 M10 14L17 10 26 13 19 17Z',
  shield: 'M18 3L31 8 30 18Q28 27 18 33Q8 27 6 18L5 8Z M18 8L26 11 25 18Q24 23 18 27L18 8 M10 11L10 17 14 23',
  cannon:
    'M4 24L12 14 21 16 23 25 15 32 7 30Z M13 14L24 3 28 7 22 13 M22 17L29 10 33 14 23 24 M8 24L13 20 18 22 16 27 11 27Z',
  array:
    'M3 13L16 5 32 12 32 25 19 32 3 25Z M3 13L19 20 32 12 M19 20V32 M8 17V23L13 25V19 M23 21V25L28 22V18 M12 12L17 9 23 12 18 15Z',
  sensor: 'M4 14Q17 31 30 14 M9 10Q17 21 25 10 M14 6Q17 10 20 6 M17 15V28 M11 32L17 24 24 32Z M6 32H30',
  capacitor: 'M10 4H25L30 10V26L25 32H10L5 26V10Z M21 7L10 21H16L14 29 25 15H19Z',
  repair: 'M4 13L13 4H23L32 13V23L23 32H13L4 23Z M15 10H21V15H26V21H21V26H15V21H10V15H15Z',
  field: 'M18 2L32 10V26L18 34 4 26V10Z M18 8L27 13V23L18 28 9 23V13Z M18 13L22 16V20L18 23 14 20V16Z',
  optics: 'M3 14V7H11 M25 7H33V14 M33 22V29H25 M11 29H3V22 M18 10A8 8 0 1 1 17.99 10 M18 5V13 M18 23V31 M5 18H13 M23 18H31',
  miner: 'M3 15L10 5 19 4 31 13 29 24 20 32 8 28Z M10 5L13 15 22 18 31 13 M3 15L13 15 8 28 M22 18L20 32 M19 4L22 18',
  circuit:
    'M10 10H26V26H10Z M15 15H21V21H15Z M13 4V9 M18 4V9 M23 4V9 M13 27V32 M18 27V32 M23 27V32 M4 13H9 M4 18H9 M4 23H9 M27 13H32 M27 18H32 M27 23H32',
};
const families: [RegExp, keyof typeof traces, string][] = [
  [/turret|superweapon/, 'cannon', '#f9be79'],
  [/missile/, 'array', '#f2ac77'],
  [/afterburner|microwarp|jumpDrive|inertial/, 'drive', '#7dd6fc'],
  [/repair|remote|shieldBooster/, 'repair', '#80d8b9'],
  [/shield|Hardener|resist/, 'shield', '#70caff'],
  [/armor|hull|damageControl|Brace/, 'armor', '#bccae0'],
  [/tracking|Painter|Scanner/, 'optics', '#71d6ea'],
  [/sensor|Pulse|command|Launcher/, 'sensor', '#74baf6'],
  [/energy|capBooster|Amp/, 'capacitor', '#ffce80'],
  [/miner|mining|salvager/, 'miner', '#95dece'],
  [/warp|Cloak|cloak|interdiction|phase|ecm|webifier/, 'field', '#b2a8ff'],
  [/rig|intrusion|hacking|relic/, 'circuit', '#99b9d3'],
];
export function symbolFor(family: string) {
  return families.find(([re]) => re.test(family));
}
export function ModuleGlyph({ symbol }: { symbol: NonNullable<ReturnType<typeof symbolFor>> }) {
  const [, key, tint] = symbol;
  return (
    <svg
      viewBox="0 0 36 36"
      className="module-glyph"
      aria-hidden="true"
      fill="none"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <path d={traces[key]} transform="translate(0 1.1)" stroke="#020b14" strokeWidth="3" />
      <path d={traces[key]} fill={tint} fillOpacity=".1" stroke={tint} strokeWidth="1.7" />
      <path d={traces[key]} stroke="#fff" strokeOpacity=".4" strokeWidth=".58" />
    </svg>
  );
}
