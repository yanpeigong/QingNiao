import type { LarkChannel } from '@larksuiteoapi/node-sdk';

export interface CreateBoundChatOptions {
  channel: LarkChannel;
  name: string;
  inviteOpenId: string;
  description?: string;
  threadMode?: boolean;
  ownerOnly?: boolean;
}

export interface CreatedChat {
  chatId: string;
  name: string;
}

/**
 * Create a private group chat with the bot (as creator) and one user. Returns
 * the new chat_id. Requires `im:chat` scope on the bot.
 */
export async function createBoundChat(opts: CreateBoundChatOptions): Promise<CreatedChat> {
  const { channel, name, inviteOpenId, description } = opts;
  const result = await channel.rawClient.im.v1.chat.create({
    data: {
      name,
      description,
      chat_mode: 'group',
      chat_type: 'private',
      ...(opts.threadMode ? { group_message_type: 'thread' } : {}),
      user_id_list: [inviteOpenId],
      ...(opts.ownerOnly ? {
        owner_id: inviteOpenId,
        external: false,
        edit_permission: 'only_owner' as const,
      } : {}),
    },
    params: {
      user_id_type: 'open_id',
      ...(opts.ownerOnly ? { set_bot_manager: true } : {}),
    },
  });
  const chatId = (result as { data?: { chat_id?: string } }).data?.chat_id;
  if (!chatId) {
    throw new Error(`chat.create returned no chat_id: ${JSON.stringify(result).slice(0, 200)}`);
  }
  if (opts.ownerOnly) {
    // These two settings must be changed together after creation. No project
    // cards or messages may be sent until the caller verifies membership.
    const changed = await channel.rawClient.im.v1.chat.update({
      path: { chat_id: chatId },
      data: { add_member_permission: 'only_owner', share_card_permission: 'not_allowed' },
    });
    if (changed.code !== 0) throw new Error('无法限制项目群的邀请和分享权限');
  }
  return { chatId, name };
}

export function defaultChatName(): string {
  const d = new Date();
  const pad = (n: number): string => `${n}`.padStart(2, '0');
  return `OMP · ${d.getMonth() + 1}-${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
