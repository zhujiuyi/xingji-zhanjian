/**
 * M4 通讯录与声望标记的共享类型（《宇宙结构与社交设计》10.4；《数据与协议规格》1.2 contact、2.3“社交” ContactEdit、BlockEdit）。
 * “声望标记”是玩家自己打的标签，只影响显示和 M3 授权前提（互标友好）；和势力声望（faction/types 的 standings）不是一回事。
 * 消息负载两端共用，字段只追加不改名。
 */

/** 标记值三档；未标记视为中立 */
export type StandingTag = 'friendly' | 'neutral' | 'hostile';
export const STANDING_TAG_NAME: Record<StandingTag, string> = { friendly: '友好', neutral: '中立', hostile: '敌对' };
/** 标记对象 */
export type ContactTargetType = 'character' | 'corp' | 'alliance' | 'playerFaction';
/** 标记层级（个人 > 军团 > 联盟） */
export type ContactOwnerType = 'character' | 'corp' | 'alliance';
/** 每人最多 1,000 个联系人 */
export const CONTACT_MAX = 1000;

/** 一个联系人（contact 表） */
export interface ContactView {
  targetType: ContactTargetType;
  targetId: number;
  name: string;
  tag: StandingTag;
  note: string;
  group: string;
  /** 对方也把我标为友好时才能看到在线状态，否则为 null */
  online: boolean | null;
}

/** ContactsQuery 的回应 */
export interface ContactsView {
  contacts: ContactView[];
  /** 我所在军团的军团标记（有 diplo.standing 的人可改） */
  corpTags: ContactView[];
  alliance?: { name: string; canEdit: boolean; tags: ContactView[] };
  blocked: { charId: number; name: string }[];
  max: number;
}
/** ContactEdit：添加 / 修改 / 删除联系人或声望标记；owner = corp 时改军团标记（需要 diplo.standing） */
export interface ContactEditPayload {
  owner: 'self' | 'corp' | 'alliance';
  targetType: ContactTargetType;
  targetId: number;
  tag?: StandingTag;
  note?: string;
  group?: string;
  remove?: boolean;
}
/** ContactBlock：屏蔽 / 取消屏蔽（不能私聊、发邮件、邀请组队） */
export interface ContactBlockPayload {
  charId: number;
  blocked: boolean;
}
/** ContactSearch：按名字找角色、军团 */
export interface ContactSearchPayload {
  name: string;
}
export interface ContactSearchResult {
  results: { targetType: ContactTargetType; targetId: number; name: string }[];
}
