import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { ReactionConfig, ReactionJobView, ReactionListView, ReactionQuoteView, ReactionStartRequest } from '@xj/shared/resource/reactions';
import { conn } from '../../game/actions';
import { useUi } from '../../state/store';
import { industryErrorText } from './industryState';
import { ReactionPanel } from './ReactionPanel';

const pack = loadConfigPack();

async function request<T>(message: MsgType, payload?: ReactionStartRequest | { jobId: number }): Promise<T | Fail> {
  const result = await conn.request(message, payload);
  return result.ok ? result.payload as T : { code: result.code ?? 'INTERNAL', params: result.params };
}

const quote = (payload: ReactionStartRequest) => request<ReactionQuoteView>(MsgType.ReactionQuote, payload);
const start = (payload: ReactionStartRequest) => request<ReactionJobView>(MsgType.ReactionStart, payload);
const cancel = async (jobId: number): Promise<Fail | void> => {
  const result = await request<null>(MsgType.ReactionCancel, { jobId });
  if (result) return result;
};

export function ReactionTab({ config, product }: { config: ReactionConfig; product?: string }) {
  const position = useUi((s) => s.location);
  const version = useUi((s) => s.dataVersion.industry + s.dataVersion.skills + s.dataVersion.structure);
  const [data, setData] = useState<ReactionListView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [requestId, setRequestId] = useState(0);
  const reload = () => setRequestId((id) => id + 1);
  useEffect(() => {
    let active = true;
    void request<ReactionListView>(MsgType.ReactionQuery).then((result) => {
      if (!active) return;
      if ('code' in result) setError(industryErrorText(pack, result.code, result.params));
      else {
        setData(result);
        setError(null);
      }
    }, () => { if (active) setError('读取失败'); });
    return () => { active = false; };
  }, [position?.systemId, position?.stationId, version, requestId]);
  return <ReactionPanel key={product} initialProduct={product} config={config} data={data} error={error} quote={quote} start={start} cancel={cancel} onChanged={reload} />;
}
