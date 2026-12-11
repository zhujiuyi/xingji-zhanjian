import { describe, expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';

describe('M7a PvE 骨架', () => {
  it('reserves a distinct protocol range for each feature', () => {
    expect([MsgType.ThreatQuery, MsgType.AnomalyQuery, MsgType.WorldEventQuery, MsgType.RaidQuery]).toEqual([560, 570, 580, 590]);
    const assigned = Object.values(MsgType).filter((value) => typeof value === 'number');
    expect(new Set(assigned).size).toBe(assigned.length);
  });

  it('serves registered PvE queries through the game socket and reads persisted activity', async () => {
    const g = await startGame({ tickMs: 0 });
    let client: TestClient | undefined;
    try {
      const actor = await makePlayer(g.game, '巡天记录员');
      const peer = await makePlayer(g.game, '远航队员');
      client = await TestClient.connect(g.port, actor.username, actor.password);
      await client.waitFor((f) => f.type === MsgType.Welcome);
      const sysId = g.game.sessions.get(actor.characterId)!.systemId;
      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      const sys = g.game.universe.systems.get(sysId)!;
      const now = g.game.now();
      const [event] = await g.db.query<{ id: number }>(
        `insert into world_event (kind,stage,system_ids,starts_at,stage_ends_at) values ('awakening','signal',$1,$2,$3) returning id`,
        [JSON.stringify([sysId]), now - 1000, now + 60000],
      );
      const [raid] = await g.db.query<{ id: number }>(
        `insert into raid_instance (template_key,system_id,participants,started_at,lockout_until) values
         ('silent_foundry',$1,$2,$3,$4), ('silent_foundry',$1,$5,$3,$4) returning id`,
        [sysId, JSON.stringify([actor.characterId]), now, now + 86400000, JSON.stringify([peer.characterId])],
      );
      await g.db.query(`insert into story_progress (character_id,faction_key,chapter,updated_at) values ($1,'xuanqiong',3,$2)`, [actor.characterId, now]);
      await g.db.query(`insert into story_branch_choice (character_id,faction_key,chapter,task_index,choice,chosen_at) values ($1,'xuanqiong',3,4,'report',$2)`, [actor.characterId, now]);
      expect(await g.db.query(`select choice from story_branch_choice where character_id=$1`, [actor.characterId])).toEqual([{ choice: 'report' }]);

      const request = async (msg: MsgType) => {
        const frame = await client!.request(msg);
        expect(frame.type).toBe(MsgType.Ok);
        return frame.payload;
      };
      expect(await request(MsgType.ThreatQuery)).toMatchObject({ units: expect.arrayContaining([expect.objectContaining({ key: 'npc_raider' })]) });
      const { sites } = await request(MsgType.AnomalyQuery) as { sites: { beaconId: number; systemId: number; tier: number }[] };
      expect(sites).toEqual(expect.arrayContaining([expect.objectContaining({ systemId: sysId, tier: 1, beaconId: expect.any(Number) })]));
      for (const site of sites) expect(sys.get(site.beaconId)?.kind).toBe('beacon');
      expect(await request(MsgType.WorldEventQuery)).toMatchObject({ events: expect.arrayContaining([{ id: event.id, kind: 'awakening', stage: 'signal', systemIds: [sysId], stageEndsAt: now + 60000 }]) });
      expect(await request(MsgType.RaidQuery)).toMatchObject({ instances: [{ id: raid.id, templateKey: 'silent_foundry', systemId: sysId, stage: 1, status: 'active' }] });
    } finally {
      client?.close();
      await stopGame(g);
    }
  });
});
