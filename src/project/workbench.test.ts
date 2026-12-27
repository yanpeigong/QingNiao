import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { JsonProjectBindingStore } from './store';
import { showProjectWorkbench } from './workbench';
import type { Project } from './types';

const project: Project = {
  projectKey: 'local::/tmp/demo', name: 'demo', cwd: '/tmp/demo', hostId: 'local', chatId: 'chat-1',
};

describe('project workbench', () => {
  it.each(['send', 'update'])('discards a late %s receipt after the group was replaced', async method => {
    const store = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-workbench-')), 'bindings.json'));
    const first = { ...project, registryToken: 'one' };
    store.syncDesktopProjects([first]);
    await store.bindProject(first.projectKey, first.chatId!);
    const replace = async () => {
      store.syncDesktopProjects([{ ...first, registryToken: 'two' }]);
      await store.bindProject(first.projectKey, 'chat-2');
      return { messageId: 'old-home' };
    };
    const send = vi.fn(replace);
    const updateCard = vi.fn(replace);
    const id = method === 'update' ? 'old-home' : undefined;
    await expect(showProjectWorkbench({ send, updateCard } as never, store, first, id)).rejects.toThrow('绑定已变化');
    expect(updateCard).toHaveBeenCalledTimes(method === 'update' ? 1 : 0);
    expect(send).toHaveBeenCalledTimes(method === 'send' ? 1 : 0);
    expect(store.findProjectByChat('chat-2')?.homeMessageId).toBeUndefined();
    await store.flush();
  });

  it('creates one home card and updates it on later requests', async () => {
    const store = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-workbench-')), 'bindings.json'));
    store.registerProjects([project]);
    await store.bindProject(project.projectKey, project.chatId!);
    const send = vi.fn().mockResolvedValue({ messageId: 'home-1' });
    const updateCard = vi.fn().mockResolvedValue(undefined);
    const channel = { send, updateCard } as never;

    await showProjectWorkbench(channel, store, project);
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.findProjectByChat('chat-1')?.homeMessageId).toBe('home-1');

    await showProjectWorkbench(channel, store, store.findProjectByChat('chat-1')!);
    expect(updateCard).toHaveBeenCalledWith('home-1', expect.objectContaining({ header: expect.any(Object) }));
    expect(send).toHaveBeenCalledTimes(1);
  });
});
