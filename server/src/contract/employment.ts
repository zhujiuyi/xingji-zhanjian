import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { lockWallets } from '../db/repos/walletRepo';
import { moveMoney } from '../economy/escrow';
import { charWallet, contractWallet, DAY_MS, type Ctx } from './common';
import { updateContract, type ContractRow } from './contractRepo';

export async function managedCorp(q: Queryable, charId: number): Promise<{ id: number; name: string } | undefined> {
  const [corp] = await q.query<{ id: number; name: string }>(`select id,name from corp where leader_id=$1 and disband_at is null order by id limit 1`, [charId]);
  return corp;
}

export async function acceptEmployment(ctx: Ctx, contract: ContractRow, charId: number): Promise<void> {
  const rule = contract.details.employment;
  if (!rule) return bail('INVALID_INPUT', { reason: 'employmentTerms' });
  const corp = rule.worker === 'corp' ? await managedCorp(ctx.q, charId) : undefined;
  if (rule.worker === 'corp' && (!corp || (rule.namedCorpId != null && corp.id !== rule.namedCorpId))) {
    return bail('NO_PERMISSION', { reason: 'employmentCorpLeader' });
  }
  if (corp && (await managedCorp(ctx.q, contract.issuer_id))?.id === corp.id) return bail('INVALID_INPUT', { reason: 'ownContract' });
  await updateContract(ctx.q, contract.id, { status: 'accepted', accepted_at: ctx.now, due_at: ctx.now + rule.durationDays * DAY_MS,
    acceptor_id: charId, details: { ...contract.details, employment: { ...rule, ...(corp ? { workerCorpId: corp.id } : {}) } } });
  ctx.fx.push(charId, 'contracts');
  ctx.fx.push(contract.issuer_id, 'contracts');
  ctx.fx.note(contract.issuer_id, 'normal', `雇佣合同 #${contract.id} 已生效`);
}

/** 到期全付，雇主提前解约按已经服务的时间比例付，余款退回。 */
export async function finishEmployment(ctx: Ctx, contract: ContractRow): Promise<void> {
  const { q } = ctx;
  if (contract.accepted_at == null || contract.due_at == null || contract.acceptor_id == null) {
    throw new Error(`雇佣合同 ${contract.id} 缺少期限或接受人`);
  }
  const elapsed = Math.max(0, Math.min(ctx.now, contract.due_at) - contract.accepted_at);
  const total = contract.reward ?? 0;
  const earned = Number(BigInt(total) * BigInt(elapsed) / BigInt(contract.due_at - contract.accepted_at));
  const corp = contract.details.employment?.workerCorpId;
  const hireling = corp != null ? { ownerType: 'corp' as const, ownerId: corp } : charWallet(contract.acceptor_id);
  const issuer = charWallet(contract.issuer_id);
  const escrow = contractWallet(contract.id);
  await lockWallets(q, [hireling, issuer, escrow]);
  const ref = { type: 'contract', id: contract.id };
  if (!await moveMoney(q, escrow, hireling, earned, ref, ctx.now) || !await moveMoney(q, escrow, issuer, total - earned, ref, ctx.now)) {
    throw new Error(`雇佣合同 ${contract.id} 的托管金额不一致`);
  }
  const completed = ctx.now >= contract.due_at;
  await updateContract(q, contract.id, { status: completed ? 'completed' : 'cancelled', finished_at: ctx.now });
  ctx.fx.push(contract.issuer_id, 'contracts', 'wallet');
  ctx.fx.push(contract.acceptor_id, 'contracts', 'wallet', 'corp');
  ctx.fx.note(contract.acceptor_id, 'normal', `雇佣合同 #${contract.id} 已${completed ? '履约' : '解约'}，结算 ${earned.toLocaleString('zh-CN')} 币`);
}

export async function employmentDue(q: Queryable, now: number): Promise<number[]> {
  const due = await q.query<{ id: number }>(`select id from contract where type='employment' and status='accepted' and due_at<=$1 order by due_at,id`, [now]);
  return due.map((entry) => Number(entry.id));
}

/** 取有效期内雇主；个人签约查受雇人，军团签约查军团现成员。 */
export async function employmentParties(q: Queryable, ids: number[], now: number): Promise<{ worker_id: number; employer_id: number }[]> {
  if (!ids.length) return [];
  return q.query(`select x.id as worker_id,c.issuer_id as employer_id from contract c join unnest($1::bigint[]) as x(id)
    on (c.details->'employment'->>'workerCorpId' is null and c.acceptor_id=x.id)
      or exists(select 1 from corp_member m where m.character_id=x.id and m.corp_id=(c.details->'employment'->>'workerCorpId')::bigint)
    where c.type='employment' and c.status='accepted' and c.accepted_at <= $2 and c.due_at > $2`, [ids, now]);
}
