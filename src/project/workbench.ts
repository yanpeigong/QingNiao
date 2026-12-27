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
  // Feishu can finish a send after a desktop sync replaced this path.
  const checkBinding = () => {
    if (!project.registryToken) return;
    const current = bindings.projectFor(project.projectKey);
    if (!project.chatId || current?.registryToken !== project.registryToken || current.chatId !== project.chatId)
      throw new Error('项目群绑定已变化，请重新打开项目。');
  };
  const messageId = targetMessageId === undefined ? project.homeMessageId : targetMessageId;
  if (messageId) {
    if (project.chatId) await checkRecipient(channel, project.chatId);
    checkBinding();
    try {
      await channel.updateCard(messageId, projectWelcomeCard(project));
      checkBinding();
      if (!project.homeMessageId) await bindings.bindProjectHomeMessage(project.projectKey, messageId);
      return;
    } catch (err) {
      log.warn('project', 'workbench-update-failed', { messageId, err: String(err) });
    }
  }

  checkBinding();
  const sent = await channel.send(project.chatId ?? '', { card: projectWelcomeCard(project) });
  checkBinding();
  if (!sent?.messageId) throw new Error('飞书没有返回工作台消息编号');
  await bindings.bindProjectHomeMessage(project.projectKey, sent.messageId);
}
