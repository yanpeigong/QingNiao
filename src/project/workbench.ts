import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import { projectWelcomeCard } from '../card/templates';
import type { Project, ProjectBindingStore } from './types';
import { log } from '../core/logger';
import { checkRecipient } from '../private-channel';

/**
 * Normally update the existing workbench. Pass null when the owner explicitly
 * opens a thread group: edits to earlier topics can remain out of view.
 */
export async function showProjectWorkbench(
  channel: LarkChannel,
  bindings: ProjectBindingStore,
  project: Project,
  targetMessageId?: string | null,
): Promise<void> {
  const messageId = targetMessageId === undefined ? project.homeMessageId : targetMessageId;
  if (messageId) {
    if (project.chatId) await checkRecipient(channel, project.chatId);
    try {
      await channel.updateCard(messageId, projectWelcomeCard(project));
      if (!project.homeMessageId) await bindings.bindProjectHomeMessage(project.projectKey, messageId);
      return;
    } catch (err) {
      log.warn('project', 'workbench-update-failed', { messageId, err: String(err) });
    }
  }

  const sent = await channel.send(project.chatId ?? '', { card: projectWelcomeCard(project) });
  if (!sent?.messageId) throw new Error('飞书没有返回工作台消息编号');
  await bindings.bindProjectHomeMessage(project.projectKey, sent.messageId);
}
