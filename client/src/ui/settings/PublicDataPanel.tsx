import { useEffect, useState } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadConfigPack } from '@xj/shared/config/pack';
import { req } from '../../game/actions';

interface DataSettings {
  createdAt: number | null;
  losses: { id: number; type: string; at: number; published: boolean }[];
}
export function PublicDataPanel() {
  const [view, setView] = useState<DataSettings | null>(null),
    [key, setKey] = useState(''),
    [busy, setBusy] = useState(false);
  const refresh = async () => {
    const r = await req(MsgType.PublicDataSettings);
    if (r.ok) setView(r.payload as DataSettings);
  };
  useEffect(() => {
    void refresh();
  }, []);
  const run = async (action: Record<string, unknown>) => {
    setBusy(true);
    try {
      const r = await req(MsgType.PublicDataAction, action);
      if (!r.ok) return;
      if (action.action === 'issue') setKey((r.payload as { key: string }).key);
      if (action.action === 'revoke') setKey('');
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="interface-options">
      <h4>第三方工具访问密钥</h4>
      <p>
        地图、装配配置、区域市场日线、已公开击毁报告和角色公开名片可在 <code>/api/public/v1/</code> 读取。每个密钥每分钟可请求 60 次。
      </p>
      {view && (
        <div className="row">
          <button
            disabled={busy}
            onClick={() => {
              if (!view.createdAt || window.confirm('重新生成会使旧密钥立即失效。继续？')) void run({ action: 'issue' });
            }}
          >
            {view.createdAt ? '重新生成' : '生成密钥'}
          </button>
          {view.createdAt != null && (
            <button
              disabled={busy}
              onClick={() => {
                if (window.confirm('吊销后，使用此密钥的工具将停止读取。继续？')) void run({ action: 'revoke' });
              }}
            >
              吊销密钥
            </button>
          )}
        </div>
      )}
      {key && (
        <label>
          此密钥只在生成后显示一次
          <input aria-label="新生成的访问密钥" readOnly value={key} onFocus={(e) => e.currentTarget.select()} />
        </label>
      )}
      <h4>公开舰船损失</h4>
      <p>勾选后，该报告在击毁满一小时后可供工具读取。取消勾选会撤下报告。</p>
      {view?.losses.length === 0 && <p>尚无舰船损失。</p>}
      {view?.losses.map((l) => (
        <label className="row" key={l.id}>
          <input
            type="checkbox"
            checked={l.published}
            disabled={busy}
            onChange={(e) => void run({ action: 'share', ship: l.id, enabled: e.target.checked })}
          />
          {loadConfigPack().names[l.type] ?? l.type} · {new Date(l.at).toLocaleString()}
        </label>
      ))}
    </div>
  );
}
