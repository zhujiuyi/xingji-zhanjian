import { MsgType } from '@xj/shared/protocol/messages';
import { validLayout, type InterfacePrefs, type Layout, type Scene } from '@xj/shared/settings/interface';
import { conn, req } from './actions';
import { applyLayout, layoutSnapshot, resetDesktop, useDesktop } from '../state/desktop';
import { useUi } from '../state/store';

let owner: number | null = null;
let ready = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let queued: Promise<unknown> = Promise.resolve();
let previousDraft = '';
const cacheKey = (id: number) => 'xj:desktop:v1:' + id;

function remember(id: number, layout: Layout): void {
  try {
    localStorage.setItem(cacheKey(id), JSON.stringify(layout));
  } catch {}
}
export function saveInterface(action: Record<string, unknown>): Promise<InterfacePrefs | null> {
  const charId = owner;
  const send = async () => {
    if (!charId || owner !== charId || useUi.getState().characterId !== charId) return null;
    const r = await req(MsgType.SaveInterface, action);
    if (!r.ok || owner !== charId) return null;
    const prefs = r.payload as InterfacePrefs;
    useDesktop.setState({ prefs });
    return prefs;
  };
  const call = queued.then(send, send);
  queued = call.catch(() => null);
  return call;
}
function scheduleDraft(): void {
  if (!ready || !owner) return;
  clearTimeout(timer);
  const charId = owner;
  const layout = layoutSnapshot(),
    key = JSON.stringify(layout);
  remember(charId, layout);
  if (key === previousDraft) return;
  timer = setTimeout(() => {
    if (owner !== charId) return;
    previousDraft = key;
    void saveInterface({ action: 'draft', layout }).then((saved) => {
      if (!saved && owner === charId) previousDraft = '';
    });
  }, 350);
}
export async function selectPreset(id: string, auto = false): Promise<void> {
  clearTimeout(timer);
  const prefs = await saveInterface({ action: 'apply', id });
  if (prefs?.current) {
    ready = false;
    applyLayout(prefs.current, auto);
    previousDraft = JSON.stringify(layoutSnapshot());
    remember(owner!, layoutSnapshot());
    ready = true;
    useDesktop.setState({ layoutMenu: false });
  }
}
export function startInterfaceSettings(charId: number): () => void {
  owner = charId;
  ready = false;
  previousDraft = '';
  try {
    const stored = JSON.parse(localStorage.getItem(cacheKey(charId)) ?? 'null');
    if (validLayout(stored)) applyLayout(stored);
  } catch {}
  void conn.request(MsgType.InterfaceQuery).then((r) => {
    if (owner !== charId || !r.ok) return;
    const prefs = r.payload as InterfacePrefs;
    useDesktop.setState({ prefs, ready: true });
    if (prefs.current) applyLayout(prefs.current);
    previousDraft = JSON.stringify(layoutSnapshot());
    ready = true;
  });
  const stopDesk = useDesktop.subscribe((s, old) => {
    if (s.frames !== old.frames || s.selected !== old.selected) scheduleDraft();
  });
  const stopUi = useUi.subscribe((s, old) => {
    if (!ready) return;
    const scene = (v: typeof s): Scene =>
      v.windows.map ? 'map' : v.location?.stationId != null ? 'station' : v.view === 'command' ? 'command' : 'space';
    if (scene(s) !== scene(old)) {
      const prefs = useDesktop.getState().prefs,
        id = prefs.auto[scene(s)];
      if (id && id !== prefs.active) {
        void selectPreset(id, true);
        return;
      }
    }
    if (s.windows !== old.windows) scheduleDraft();
  });
  return () => {
    clearTimeout(timer);
    stopDesk();
    stopUi();
    ready = false;
    owner = null;
    resetDesktop();
  };
}
