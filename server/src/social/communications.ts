import { fail, type Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { REPORT_LIMIT, type ChatQueryRequest, type ChatSendRequest, type CommunicationReportRequest } from '@xj/shared/social/chat';
import type { MailMarkRequest, MailQueryRequest, MailReadRequest, MailSendRequest } from '@xj/shared/social/mail';
import type { GameServer, Reply } from '../game';
import { notifyOf } from '../notify/index';
import { ChatService } from './chat';
import { communicationText, positiveId } from './communicationText';
import { MailService } from './mail';
import { attachNpcVoices } from './npcVoices';
import { pruneMail } from './mailRepo';

const reply = <T extends object>(value: T | Fail): Reply => 'code' in value ? { err: value as Fail } : { err: null, payload: value };
const chatServices = new WeakMap<GameServer, ChatService>();

export const chatOf = (game: GameServer): ChatService | undefined => chatServices.get(game);
const mailServices=new WeakMap<GameServer,MailService>();
export const systemMailOf=(game:GameServer)=>mailServices.get(game)!;

export function registerCommunications(game: GameServer): void {
  const mail = new MailService(game, (id, payload) => game.sendTo(id, MsgType.MailArrived, payload));
  mailServices.set(game,mail);
  const chat = new ChatService(game, mail,
    (session, payload) => session.send(MsgType.ChatMessage, payload),
    (session, systemId) => session.send(MsgType.ChatRosterChanged, { systemId }));
  chatServices.set(game, chat);
  game.events.on('chatLocationChanged', ({ session, from, to }) => chat.locationChanged(session, from, to));
  attachNpcVoices(game, chat);
  game.registerHandler(MsgType.ChatQuery, async (s, p) => reply(await chat.query(s, p as ChatQueryRequest)), { readOnly: true });
  game.registerHandler(MsgType.ChatJoin, async (s, p) => reply(await chat.join(s, p?.channel)));
  game.registerHandler(MsgType.ChatLeave, async (s, p) => reply(await chat.leave(s, p?.channel)));
  game.registerHandler(MsgType.ChatSend, async (s, p) => reply(await chat.send(s, p as unknown as ChatSendRequest)));
  game.registerHandler(MsgType.ChatReport, async (s, p) => {
    const req = p as unknown as CommunicationReportRequest;
    const reason = communicationText(req?.reason, REPORT_LIMIT);
    if (!reason || !positiveId(req?.id) || (req.source !== 'chat' && req.source !== 'mail')) return { err: fail('INVALID_INPUT') };
    return reply(await (req.source === 'chat' ? chat.report(s, req.id, reason) : mail.report(s.characterId, req.id, reason)));
  });
  game.registerHandler(MsgType.MailQuery, async (s, p) => reply(await mail.query(s.characterId, p as MailQueryRequest)), { readOnly: true });
  game.registerHandler(MsgType.MailRead, async (s, p) => reply(await mail.read(s.characterId, p as unknown as MailReadRequest)));
  game.registerHandler(MsgType.MailMark, async (s, p) => reply(await mail.mark(s.characterId, p as unknown as MailMarkRequest)));
  game.registerHandler(MsgType.MailSend, async (s, p) => reply(await mail.send(s.characterId, p as unknown as MailSendRequest)));

  game.onBoot('游戏内通讯', async () => {
    notifyOf(game).unreadMailOf = (charId) => mail.unread(charId);
  });
  game.events.on('daily', async () => {
    const now = game.now();
    await chat.purge(now);
    await pruneMail(game.db, now);
  });
}
