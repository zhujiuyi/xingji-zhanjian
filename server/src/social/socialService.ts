import { playerFactionIdOf } from '@xj/shared/nation/types';
import { CONTACT_MAX, type ContactEditPayload, type ContactOwnerType, type ContactsView, type ContactSearchResult, type ContactTargetType, type ContactView, type StandingTag } from '@xj/shared/social/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { warOf } from '../war/index';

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
const TARGETS: ContactTargetType[] = ['character', 'corp', 'alliance', 'playerFaction'];
type ContactRef = { type: ContactTargetType; id: number };

/**
 * 通讯录与声望标记（M4 任务 13；《宇宙结构与社交设计》10.4）：个人标记和军团标记（需要 diplo.standing），屏蔽名单；
 * 授权前提（第 11 章）：同军团，或双方互相标为友好（个人标记优先，其次所在军团的标记）。取消友好时两人之间的托管授权撤销。
 */
export class SocialService {
  alliance?: {
    scope(q: Queryable, charId: number, lock?: boolean): Promise<{ id: number; name: string; leaderId: number | null } | null>;
    name(q: Queryable, allianceId: number): Promise<string | null>;
    search(q: Queryable, term: string): Promise<{ id: number; name: string }[]>;
    members(q: Queryable, allianceId: number): Promise<number[]>;
  };

  constructor(
    private readonly game: GameServer,
    private readonly hooks: {
      corpOf: (q: Queryable, charId: number) => Promise<number | null>;
      canCorpTag: (q: Queryable, charId: number) => Promise<boolean>;
      onUnfriend: (a: number, b: number) => Promise<void>;
    },
  ) {}

  private async rows(q: Queryable, ownerType: string, ownerId: number): Promise<ContactRow[]> {
    return q.query<ContactRow>(`select * from contact where owner_type = $1 and owner_id = $2 order by target_type, target_id`, [ownerType, ownerId]);
  }

  private async nameOf(q: Queryable, type: ContactTargetType, id: number): Promise<string | null> {
    if (type === 'alliance') return (await this.alliance?.name(q, id)) ?? null;
    const table = type === 'corp' ? 'corp' : type === 'playerFaction' ? 'player_faction' : 'character';
    const [r] = await q.query<{ name: string }>(`select name from ${table} where id = $1`, [id]);
    return r?.name ?? null;
  }

  private async view(q: Queryable, r: ContactRow, visibleOnline: ReadonlySet<number>): Promise<ContactView> {
    const targetId = Number(r.target_id);
    const session = this.game.sessions.get(targetId);
    return {
      targetType: r.target_type,
      targetId,
      name: (await this.nameOf(q, r.target_type, Number(r.target_id))) ?? `#${r.target_id}`,
      tag: r.tag,
      note: r.note,
      group: r.group_name,
      online: r.target_type === 'character' && visibleOnline.has(targetId) ? !!session?.helloDone && !session.closed : null,
    };
  }

  async query(charId: number): Promise<ContactsView> {
    const q = this.game.db;
    const corp = await this.hooks.corpOf(q, charId);
    const alliance = await this.alliance?.scope(q, charId);
    const visibleOnline = new Set((await q.query<{ owner_id: number }>(
      `select c.owner_id from contact c
        where c.owner_type = 'character' and c.target_type = 'character' and c.target_id = $1 and c.tag = 'friendly'
          and not exists (select 1 from contact_block b
            where (b.character_id = c.owner_id and b.target_id = $1) or (b.character_id = $1 and b.target_id = c.owner_id))`, [charId],
    )).map((r) => Number(r.owner_id)));
    const blocked = await q.query<{ target_id: number; name: string }>(
      `select b.target_id, c.name from contact_block b join character c on c.id = b.target_id where b.character_id = $1 order by b.target_id`,
      [charId],
    );
    return {
      contacts: await Promise.all((await this.rows(q, 'character', charId)).map((r) => this.view(q, r, visibleOnline))),
      corpTags: corp != null ? await Promise.all((await this.rows(q, 'corp', corp)).map((r) => this.view(q, r, visibleOnline))) : [],
      ...(alliance ? { alliance: { name: alliance.name, canEdit: alliance.leaderId === charId,
        tags: await Promise.all((await this.rows(q, 'alliance', alliance.id)).map((r) => this.view(q, r, visibleOnline))) } } : {}),
      blocked: blocked.map((b) => ({ charId: Number(b.target_id), name: b.name })),
      max: CONTACT_MAX,
    };
  }

  async edit(charId: number, p: ContactEditPayload): Promise<Fail | null> {
    if (!TARGETS.includes(p?.targetType) || !Number.isSafeInteger(p?.targetId) || p.targetId <= 0) return { code: 'INVALID_INPUT', params: { field: 'target' } };
    if (p.tag != null && !TAGS.includes(p.tag)) return { code: 'INVALID_INPUT', params: { field: 'tag' } };
    if (!['self', 'corp', 'alliance'].includes(p.owner)) return { code: 'INVALID_INPUT', params: { field: 'owner' } };
    const result = await this.game.db.tx((q) => this.editTx(q, charId, p));
    if ('code' in result) return result;
    if (result.ownerType === 'character' && p.targetType === 'character' && result.oldTag === 'friendly' && result.tag !== 'friendly'
      && !(await this.relationOk(charId, p.targetId))) await this.hooks.onUnfriend(charId, p.targetId);
    for (const id of result.members) this.game.push(id, ['contacts']);
    void this.game.events.emit('contactChanged', { ownerType: result.ownerType, ownerId: result.ownerId, targetType: p.targetType, targetId: p.targetId, tag: result.tag });
    return null;
  }

  private async editTx(q: Queryable, charId: number, p: ContactEditPayload): Promise<Fail | {
    ownerType: ContactOwnerType; ownerId: number; oldTag: StandingTag | null; tag: StandingTag | null; members: number[];
  }> {
    let ownerType: ContactOwnerType = 'character';
    let ownerId = charId;
    if (p.owner === 'corp') {
      const corp = await this.hooks.corpOf(q, charId);
      if (corp == null || !(await this.hooks.canCorpTag(q, charId))) return { code: 'NO_PERMISSION', params: { permission: 'diplo.standing' } };
      ownerType = 'corp';
      ownerId = corp;
    } else if (p.owner === 'alliance') {
      const alliance = await this.alliance?.scope(q, charId, true);
      if (!alliance || alliance.leaderId !== charId) return { code: 'NO_PERMISSION', params: { reason: 'allianceLeaderOnly' } };
      ownerType = 'alliance';
      ownerId = alliance.id;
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
    const members = ownerType === 'alliance' ? await this.alliance?.members(q, ownerId) : null;
    return { ownerType, ownerId, oldTag: old?.tag ?? null, tag: p.remove ? null : (p.tag ?? old?.tag ?? 'neutral'), members: members ?? [charId] };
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
    const alliances = await this.alliance?.search(q, t) ?? [];
    const factions = await q.query<{ id: number; name: string }>("select id, name from player_faction where status = 'active' and name like $1 order by id limit 10", [`%${t}%`]);
    return {
      results: [
        ...chars.map((c) => ({ targetType: 'character' as const, targetId: Number(c.id), name: c.name })),
        ...corps.map((c) => ({ targetType: 'corp' as const, targetId: Number(c.id), name: c.name })),
        ...alliances.map((a) => ({ targetType: 'alliance' as const, targetId: a.id, name: a.name })),
        ...factions.map((f) => ({ targetType: 'playerFaction' as const, targetId: f.id, name: f.name })),
      ],
    };
  }

  /** 标记优先级：个人、军团、联盟；同一层取最具体的目标。 */
  async tagOf(q: Queryable, a: number, b: number): Promise<StandingTag> {
    const ca = await this.hooks.corpOf(q, a);
    const cb = await this.hooks.corpOf(q, b);
    const aa = await this.alliance?.scope(q, a);
    const ab = await this.alliance?.scope(q, b);
    const [character] = await q.query<{ loyalty: string | null }>('select loyalty from character where id = $1', [b]);
    const faction = playerFactionIdOf(character?.loyalty);
    const owners: ContactRef[] = [{ type: 'character', id: a }];
    const targets: ContactRef[] = [{ type: 'character', id: b }];
    if (ca != null) owners.push({ type: 'corp', id: ca });
    if (aa) owners.push({ type: 'alliance', id: aa.id });
    if (cb != null) targets.push({ type: 'corp', id: cb });
    if (ab) targets.push({ type: 'alliance', id: ab.id });
    if (faction != null) targets.push({ type: 'playerFaction', id: faction });
    const [r] = await q.query<{ tag: StandingTag }>(`select c.tag from contact c
      join unnest($1::text[], $2::bigint[]) with ordinality as o(type, id, precedence) on o.type = c.owner_type and o.id = c.owner_id
      join unnest($3::text[], $4::bigint[]) with ordinality as t(type, id, precedence) on t.type = c.target_type and t.id = c.target_id
      order by o.precedence, t.precedence limit 1`, [owners.map((v) => v.type), owners.map((v) => v.id), targets.map((v) => v.type), targets.map((v) => v.id)]);
    return r?.tag ?? 'neutral';
  }

  /** 授权前提：同军团，或双方互标友好 */
  async relationOk(a: number, b: number, q: Queryable = this.game.db): Promise<boolean> {
    const war = warOf(this.game).state;
    if (q === this.game.db) await war.ensureLoaded();
    const parties = await war.partiesOfCharacters(q, [a, b]);
    const own = parties.get(a) ?? [];
    const theirs = parties.get(b) ?? [];
    if (war.isHostileParties(own, theirs)) return false;
    if (own.some((party) => (party.startsWith('corp:') || party.startsWith('alliance:') || party.startsWith('pf:')) && theirs.includes(party))) return true;
    return (await this.tagOf(q, a, b)) === 'friendly' && (await this.tagOf(q, b, a)) === 'friendly';
  }
}
