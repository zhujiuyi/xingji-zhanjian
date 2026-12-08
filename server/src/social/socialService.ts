import { CONTACT_MAX, type ContactEditPayload, type ContactsView, type ContactSearchResult, type ContactTargetType, type ContactView, type StandingTag } from '@xj/shared/social/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';

interface ContactRow {
  owner_type: string;
  owner_id: number;
  target_type: ContactTargetType;
  target_id: number;
  tag: StandingTag;
  note: string;
  group_name: string;
}

const TAGS: StandingTag[] = ['friendly', 'neutral', 'hostile'];

/**
 * 通讯录与声望标记（M4 任务 13；《宇宙结构与社交设计》10.4）：个人标记和军团标记（需要 diplo.standing），屏蔽名单；
 * 授权前提（第 11 章）：同军团，或双方互相标为友好（个人标记优先，其次所在军团的标记）。取消友好时两人之间的托管授权撤销。
 */
export class SocialService {
  constructor(
    private readonly game: GameServer,
    private readonly hooks: {
      corpOf: (q: Queryable, charId: number) => Promise<number | null>;
      canCorpTag: (charId: number) => Promise<boolean>;
      onUnfriend: (a: number, b: number) => Promise<void>;
    },
  ) {}

  private async rows(q: Queryable, ownerType: string, ownerId: number): Promise<ContactRow[]> {
    return q.query<ContactRow>(`select * from contact where owner_type = $1 and owner_id = $2 order by target_type, target_id`, [ownerType, ownerId]);
  }

  private async nameOf(q: Queryable, type: ContactTargetType, id: number): Promise<string | null> {
    const table = type === 'corp' ? 'corp' : 'character';
    const [r] = await q.query<{ name: string }>(`select name from ${table} where id = $1`, [id]);
    return r?.name ?? null;
  }

  private async view(q: Queryable, r: ContactRow): Promise<ContactView> {
    return {
      targetType: r.target_type,
      targetId: Number(r.target_id),
      name: (await this.nameOf(q, r.target_type, Number(r.target_id))) ?? `#${r.target_id}`,
      tag: r.tag,
      note: r.note,
      group: r.group_name,
      online: r.target_type === 'character' ? this.game.sessions.has(Number(r.target_id)) : null,
    };
  }

  async query(charId: number): Promise<ContactsView> {
    const q = this.game.db;
    const corp = await this.hooks.corpOf(q, charId);
    const blocked = await q.query<{ target_id: number; name: string }>(
      `select b.target_id, c.name from contact_block b join character c on c.id = b.target_id where b.character_id = $1 order by b.target_id`,
      [charId],
    );
    return {
      contacts: await Promise.all((await this.rows(q, 'character', charId)).map((r) => this.view(q, r))),
      corpTags: corp != null ? await Promise.all((await this.rows(q, 'corp', corp)).map((r) => this.view(q, r))) : [],
      blocked: blocked.map((b) => ({ charId: Number(b.target_id), name: b.name })),
      max: CONTACT_MAX,
    };
  }

  async edit(charId: number, p: ContactEditPayload): Promise<Fail | null> {
    const q = this.game.db;
    if (!['character', 'corp'].includes(p?.targetType) || !Number.isSafeInteger(p?.targetId)) return { code: 'INVALID_INPUT', params: { field: 'target' } };
    if (p.tag != null && !TAGS.includes(p.tag)) return { code: 'INVALID_INPUT', params: { field: 'tag' } };
    let ownerType: 'character' | 'corp' = 'character';
    let ownerId = charId;
    if (p.owner === 'corp') {
      const corp = await this.hooks.corpOf(q, charId);
      if (corp == null || !(await this.hooks.canCorpTag(charId))) return { code: 'NO_PERMISSION', params: { permission: 'diplo.standing' } };
      ownerType = 'corp';
      ownerId = corp;
    }
    if (p.targetType === 'character' && p.targetId === charId) return { code: 'INVALID_INPUT', params: { field: 'targetId' } };
    if ((await this.nameOf(q, p.targetType, p.targetId)) == null) return { code: 'INVALID_INPUT', params: { field: 'targetId' } };
    const now = this.game.now();
    const [old] = await q.query<ContactRow>(`select * from contact where owner_type = $1 and owner_id = $2 and target_type = $3 and target_id = $4`, [
      ownerType,
      ownerId,
      p.targetType,
      p.targetId,
    ]);
    if (p.remove) {
      await q.query(`delete from contact where owner_type = $1 and owner_id = $2 and target_type = $3 and target_id = $4`, [ownerType, ownerId, p.targetType, p.targetId]);
    } else {
      if (!old && (await this.rows(q, ownerType, ownerId)).length >= CONTACT_MAX) return { code: 'INVALID_INPUT', params: { reason: 'full', max: CONTACT_MAX } };
      await q.query(
        `insert into contact (owner_type, owner_id, target_type, target_id, tag, note, group_name, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $8)
         on conflict (owner_type, owner_id, target_type, target_id) do update set tag = excluded.tag, note = excluded.note, group_name = excluded.group_name, updated_at = excluded.updated_at`,
        [ownerType, ownerId, p.targetType, p.targetId, p.tag ?? old?.tag ?? 'neutral', String(p.note ?? old?.note ?? '').slice(0, 200), String(p.group ?? old?.group_name ?? '').slice(0, 20), now],
      );
    }
    const newTag = p.remove ? null : (p.tag ?? old?.tag ?? 'neutral');
    // 个人对某角色取消友好：两人之间的托管授权撤销（同军团的不受影响）
    if (ownerType === 'character' && p.targetType === 'character' && old?.tag === 'friendly' && newTag !== 'friendly' && !(await this.sameCorp(q, charId, p.targetId))) {
      await this.hooks.onUnfriend(charId, p.targetId);
    }
    this.game.push(charId, ['contacts']);
    void this.game.events.emit('contactChanged', { ownerType, ownerId, targetType: p.targetType, targetId: p.targetId, tag: newTag });
    return null;
  }

  async block(charId: number, target: number, blocked: boolean): Promise<Fail | null> {
    if (!Number.isSafeInteger(target) || target === charId) return { code: 'INVALID_INPUT', params: { field: 'charId' } };
    const q = this.game.db;
    if (blocked) await q.query(`insert into contact_block (character_id, target_id, created_at) values ($1, $2, $3) on conflict do nothing`, [charId, target, this.game.now()]);
    else await q.query(`delete from contact_block where character_id = $1 and target_id = $2`, [charId, target]);
    this.game.push(charId, ['contacts']);
    return null;
  }

  async search(name: string): Promise<ContactSearchResult> {
    const t = String(name ?? '').trim();
    if (!t) return { results: [] };
    const q = this.game.db;
    const chars = await q.query<{ id: number; name: string }>(`select id, name from character where name like $1 order by id limit 10`, [`%${t}%`]);
    const corps = await q.query<{ id: number; name: string }>(`select id, name from corp where disbanded_at is null and (name like $1 or ticker = $2) order by id limit 10`, [
      `%${t}%`,
      t.toUpperCase(),
    ]);
    return {
      results: [
        ...chars.map((c) => ({ targetType: 'character' as const, targetId: Number(c.id), name: c.name })),
        ...corps.map((c) => ({ targetType: 'corp' as const, targetId: Number(c.id), name: c.name })),
      ],
    };
  }

  private async sameCorp(q: Queryable, a: number, b: number): Promise<boolean> {
    const ca = await this.hooks.corpOf(q, a);
    return ca != null && ca === (await this.hooks.corpOf(q, b));
  }

  /** a 眼中 b 的标记：个人对 b、个人对 b 的军团、a 的军团对 b、a 的军团对 b 的军团，按顺序取第一个 */
  async tagOf(q: Queryable, a: number, b: number): Promise<StandingTag> {
    const ca = await this.hooks.corpOf(q, a);
    const cb = await this.hooks.corpOf(q, b);
    const look: [string, number | null, string, number | null][] = [
      ['character', a, 'character', b],
      ['character', a, 'corp', cb],
      ['corp', ca, 'character', b],
      ['corp', ca, 'corp', cb],
    ];
    for (const [ot, oi, tt, ti] of look) {
      if (oi == null || ti == null) continue;
      const [r] = await q.query<{ tag: StandingTag }>(`select tag from contact where owner_type = $1 and owner_id = $2 and target_type = $3 and target_id = $4`, [ot, oi, tt, ti]);
      if (r) return r.tag;
    }
    return 'neutral';
  }

  /** 授权前提：同军团，或双方互标友好 */
  async relationOk(a: number, b: number): Promise<boolean> {
    const q = this.game.db;
    if (await this.sameCorp(q, a, b)) return true;
    return (await this.tagOf(q, a, b)) === 'friendly' && (await this.tagOf(q, b, a)) === 'friendly';
  }
}
