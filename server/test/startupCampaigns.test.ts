import { FACTIONS } from '@xj/shared/config/types';
import { expect, it, vi } from 'vitest';
import { strategyAiOf } from '../src/strategyAi';
import { startGame, stopGame } from './gameHelpers';
import { pack } from './helpers';

it('opens both rival frontiers on day three and shares cooldown across the border', async () => {
  const g = await startGame({tickMs:0});
  try {
    const day = 86_400_000;
    const ai = strategyAiOf(g.game).service;
    const [opened] = await g.db.query<{value:number}>("select value from server_state where key='server_opened_at'");
    const at = Number(opened.value) + 2 * day;
    const pairs = async (now:number) => {
      const options = await Promise.all(FACTIONS.map(async (f) => (await ai.candidates(g.db,f,now))
        .filter(c=>c.action==='borderCampaign'&&c.rival).map(c=>[f,c.rival].sort().join(':'))));
      return [...new Set(options.flat())].sort();
    };
    expect(await pairs(at-1)).toEqual([]);
    const rivalPairs = pack.strategyAi.rivalry.rivals.map(pair=>[...pair].sort().join(':')).sort();
    expect(await pairs(at)).toEqual(rivalPairs);
    const clock = vi.spyOn(g.game,'now').mockReturnValue(at);
    try { await ai.runCampaign('xuanqiong','yaoguang',at); }
    finally { clock.mockRestore(); }
    const border = 'xuanqiong:yaoguang';
    expect(await pairs(at+1)).toEqual(rivalPairs.filter(pair=>pair!==border));
    const calmAt = at + pack.strategyAi.rivalry.calmDays * day;
    expect(await pairs(calmAt)).not.toContain(border);
    const slowInterval = pack.strategyAi.borderCampaign.intervalDays.max / pack.strategyAi.rivalry.otherMult;
    expect(await pairs(calmAt + Math.ceil(slowInterval * day))).toContain(border);
  } finally {await stopGame(g);}
});
