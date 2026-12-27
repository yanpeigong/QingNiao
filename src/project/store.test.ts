import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JsonProjectBindingStore } from './store';
import type { Project } from './types';

const project: Project = {
  projectKey: 'local::/tmp/demo',
  name: 'demo',
  cwd: '/tmp/demo',
  hostId: 'local',
};

describe('JsonProjectBindingStore', () => {
  async function boundGroup(input: Project) {
    const path = join(await mkdtemp(join(tmpdir(), 'feishu-project-store-')), 'bindings.json');
    const store = new JsonProjectBindingStore(path);
    const topic = {
      chatId: 'chat-1', topicId: 'topic-1', projectKey: input.projectKey,
      codexThreadId: 'thread-1', createdBy: 'user-1', updatedAt: 1,
    };
    store.registerProjects([input]);
    await store.bindProject(input.projectKey, topic.chatId);
    await store.bindProjectHomeMessage(input.projectKey, 'home');
    await store.bindTopic(topic);
    return { path, store, topic };
  }

  it('migrates only trusted legacy groups and keeps their topics on rename', async () => {
    const { store, path, topic } = await boundGroup(project);
    const tokenized = { ...project, registryToken: 'first' };
    store.syncDesktopProjects([tokenized], new Set([project.projectKey]));
    store.syncDesktopProjects([{ ...tokenized, name: 'renamed' }]);
    await store.flush();
    const loaded = new JsonProjectBindingStore(path);
    await loaded.load();
    expect(loaded.findProjectByChat(topic.chatId)).toMatchObject({
      registryToken: 'first', name: 'renamed', homeMessageId: 'home',
    });
    expect(loaded.findTopicByThread(topic.codexThreadId)).toEqual(topic);
    const unconfirmed = await boundGroup(project);
    unconfirmed.store.syncDesktopProjects([tokenized]);
    expect(unconfirmed.store.findProjectByChat(topic.chatId)).toBeUndefined();
    expect(unconfirmed.store.allTopics()).toEqual([]);
    await unconfirmed.store.flush();
  });

  it.each(['replacement', 'incremental', 'removal'])('never reuses a retired group after %s', async mode => {
    const original = { ...project, registryToken: 'first' };
    const { path, store, topic } = await boundGroup(original);
    const next = { ...project, registryToken: mode === 'removal' ? 'first' : 'second' };
    if (mode === 'removal') store.syncDesktopProjects([]);
    if (mode === 'incremental') store.registerProjects([next]);
    else store.syncDesktopProjects([next], new Set([project.projectKey]));
    expect(store.projectFor(project.projectKey)).toEqual(next);
    expect(store.findProjectByChat(topic.chatId)).toBeUndefined();
    expect(store.findTopic(topic.chatId, topic.topicId)).toBeUndefined();
    expect(store.findTopicByThread(topic.codexThreadId)).toBeUndefined();
    expect(store.topicsForProject(project.projectKey)).toEqual([]);
    await expect(store.bindTopic(topic)).rejects.toThrow();
    await store.flush();

    const loaded = new JsonProjectBindingStore(path);
    await loaded.load();
    await expect(loaded.bindProject(project.projectKey, topic.chatId)).rejects.toThrow();
    await loaded.bindProject(project.projectKey, 'chat-2');
    await loaded.bindTopic({ ...topic, chatId: 'chat-2' });
    await loaded.flush();
    expect(loaded.findTopicByThread(topic.codexThreadId)?.chatId).toBe('chat-2');
    expect(JSON.parse(await readFile(path, 'utf8')).retired).toEqual([{
      project: { ...original, chatId: topic.chatId, homeMessageId: 'home' }, topics: [topic],
    }]);
  });

  it('persists project and topic bindings and reloads them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'feishu-project-store-'));
    const path = join(dir, 'bindings.json');
    const store = new JsonProjectBindingStore(path);
    await store.load();
    store.registerProjects?.([project]);
    await store.bindProject(project.projectKey, 'chat-1');
    await store.bindProjectHomeMessage(project.projectKey, 'message-home');
    await store.bindTopic({
      chatId: 'chat-1',
      topicId: 'topic-1',
      projectKey: project.projectKey,
      codexThreadId: 'thread-1',
      createdBy: 'user-1',
      updatedAt: 1,
    });
    await store.flush();

    const reloaded = new JsonProjectBindingStore(path);
    await reloaded.load();
    expect(reloaded.findProjectByChat('chat-1')?.projectKey).toBe(project.projectKey);
    expect(reloaded.findProjectByChat('chat-1')?.homeMessageId).toBe('message-home');
    expect(reloaded.findTopic('chat-1', 'topic-1')?.codexThreadId).toBe('thread-1');
    expect(reloaded.findTopicByThread('thread-1')?.topicId).toBe('topic-1');
    expect(JSON.parse(await readFile(path, 'utf8')).version).toBe(1);
  });

  it('rejects binding a session to two topics', async () => {
    const store = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-project-store-')), 'bindings.json'));
    store.registerProjects?.([project]);
    await store.bindProject(project.projectKey, 'chat-1');
    await store.bindTopic({ chatId: 'chat-1', topicId: 'topic-1', projectKey: project.projectKey, codexThreadId: 'thread-1', createdBy: 'user-1', updatedAt: 1 });
    await expect(store.bindTopic({ chatId: 'chat-1', topicId: 'topic-2', projectKey: project.projectKey, codexThreadId: 'thread-1', createdBy: 'user-1', updatedAt: 2 })).rejects.toThrow('session already belongs');
  });

  it('updates a topic binding when app-server replaces an empty session', async () => {
    const store = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-project-store-')), 'bindings.json'));
    store.registerProjects([project]);
    await store.bindTopic({ chatId: 'chat-1', topicId: 'topic-1', projectKey: project.projectKey, codexThreadId: 'thread-old', createdBy: 'user-1', updatedAt: 1 });
    await store.updateTopicSession('chat-1', 'topic-1', 'thread-new');
    expect(store.findTopic('chat-1', 'topic-1')?.codexThreadId).toBe('thread-new');
  });
});
