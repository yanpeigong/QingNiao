import { readFile } from 'node:fs/promises';
import { paths } from '../config/paths';
import { log } from '../core/logger';
import { writeAtomicFile } from '../config/atomic-file';
import type { Project, ProjectBindingStore, TopicBinding } from './types';

interface ProjectBindingData {
  version: 1;
  projects: Record<string, Project>;
  topics: Record<string, TopicBinding>;
  /** Previous desktop identities stay on disk, outside all live lookups. */
  retired?: Array<{ project: Project; topics: TopicBinding[] }>;
}

const emptyData = (): ProjectBindingData => ({ version: 1, projects: {}, topics: {} });

export class JsonProjectBindingStore implements ProjectBindingStore {
  private data = emptyData();
  private saving: Promise<void> = Promise.resolve();
  private readonly path: string;

  constructor(path: string = paths.projectBindingsFile) {
    this.path = path;
  }

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as Partial<ProjectBindingData>;
      this.data = {
        version: 1,
        projects: parsed.projects ?? {},
        topics: parsed.topics ?? {},
        retired: parsed.retired,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }

  async bindProject(projectKey: string, chatId: string): Promise<void> {
    const current = this.data.projects[projectKey];
    if (!current) throw new Error(`project not found: ${projectKey}`);
    if (this.data.retired?.some(entry => entry.project.chatId === chatId))
      throw new Error('该群对应的项目登记已失效，请创建新群。');
    const existing = Object.values(this.data.projects).find((project) => project.chatId === chatId && project.projectKey !== projectKey);
    if (existing) throw new Error(`chat already belongs to project: ${existing.projectKey}`);
    this.data.projects[projectKey] = { ...current, chatId };
    this.schedulePersist();
  }

  registerProjects(projects: Project[]): void {
    if (this.mergeProjects(projects)) this.schedulePersist();
  }

  /** Call only with a complete, successfully verified desktop snapshot. */
  syncDesktopProjects(projects: Project[], trustedLegacyKeys: ReadonlySet<string> = new Set()): void {
    const current = projects.filter(p => !p.pending && p.registryToken);
    const keys = new Set(current.map(p => p.projectKey));
    let removed = false;
    for (const old of Object.values(this.data.projects)) {
      if (keys.has(old.projectKey)) continue;
      this.retire(old);
      removed = true;
    }
    if (this.mergeProjects(current, trustedLegacyKeys) || removed) this.schedulePersist();
  }

  private retire(project: Project) {
    const topics = this.topicsForProject(project.projectKey);
    if (project.chatId || project.homeMessageId || topics.length) {
      (this.data.retired ??= []).push({ project, topics });
      for (const t of topics) delete this.data.topics[topicKey(t.chatId, t.topicId)];
    }
    delete this.data.projects[project.projectKey];
  }

  private mergeProjects(projects: Project[], trustedLegacyKeys?: ReadonlySet<string>) {
    let changed = false;
    for (const project of projects) {
      const key = project.projectKey;
      let old = this.data.projects[key];
      const migrate = !old?.registryToken && project.registryToken && trustedLegacyKeys?.has(key);
      if (old && (old.cwd !== project.cwd || (old.hostId ?? 'local') !== (project.hostId ?? 'local') ||
          (old.registryToken !== project.registryToken && !migrate))) {
        this.retire(old);
        old = undefined;
      }
      const next = { ...project, chatId: old?.chatId, homeMessageId: old?.homeMessageId };
      if (JSON.stringify(next) === JSON.stringify(old)) continue;
      this.data.projects[key] = next;
      changed = true;
    }
    return changed;
  }

  async bindProjectHomeMessage(projectKey: string, messageId: string): Promise<void> {
    const current = this.data.projects[projectKey];
    if (!current) throw new Error(`project not found: ${projectKey}`);
    this.data.projects[projectKey] = { ...current, homeMessageId: messageId };
    this.schedulePersist();
  }

  async bindTopic(binding: TopicBinding): Promise<void> {
    const project = this.data.projects[binding.projectKey];
    if ((project?.registryToken && project.chatId !== binding.chatId) ||
        this.data.retired?.some(entry => entry.project.chatId === binding.chatId))
      throw new Error('该话题不属于当前项目群。');
    const key = topicKey(binding.chatId, binding.topicId);
    const current = this.data.topics[key];
    if (current && (current.codexThreadId !== binding.codexThreadId ||
        current.projectKey !== binding.projectKey || current.createdBy !== binding.createdBy)) {
      throw new Error(`topic already belongs to session: ${current.codexThreadId}`);
    }
    // Cloned histories can carry the same thread ID on different hosts.
    const other = Object.values(this.data.topics).find((topic) => topic.projectKey === binding.projectKey &&
      topic.codexThreadId === binding.codexThreadId && topicKey(topic.chatId, topic.topicId) !== key);
    if (other) throw new Error(`session already belongs to topic: ${topicKey(other.chatId, other.topicId)}`);
    this.data.topics[key] = binding;
    this.schedulePersist();
  }

  async updateTopicSession(chatId: string, topicId: string, codexThreadId: string): Promise<void> {
    const key = topicKey(chatId, topicId);
    const current = this.data.topics[key];
    if (!current) throw new Error(`topic not found: ${key}`);
    const other = Object.values(this.data.topics).find((topic) => topic.projectKey === current.projectKey &&
      topic.codexThreadId === codexThreadId && topicKey(topic.chatId, topic.topicId) !== key);
    if (other) throw new Error(`session already belongs to topic: ${topicKey(other.chatId, other.topicId)}`);
    this.data.topics[key] = { ...current, codexThreadId, updatedAt: Date.now() };
    this.schedulePersist();
  }

  findProjectByChat(chatId: string): Project | undefined {
    return Object.values(this.data.projects).find((project) => project.chatId === chatId);
  }

  findTopic(chatId: string, topicId: string): TopicBinding | undefined {
    return this.data.topics[topicKey(chatId, topicId)];
  }

  findTopicByThread(threadId: string, projectKey?: string): TopicBinding | undefined {
    return Object.values(this.data.topics).find((topic) => topic.codexThreadId === threadId &&
      (projectKey === undefined || topic.projectKey === projectKey));
  }

  projectFor(projectKey: string): Project | undefined {
    return this.data.projects[projectKey];
  }

  topicsForProject(projectKey: string): TopicBinding[] {
    return Object.values(this.data.topics).filter((topic) => topic.projectKey === projectKey);
  }

  allTopics(): TopicBinding[] {
    return Object.values(this.data.topics);
  }

  async clearTopic(chatId: string, topicId: string): Promise<void> {
    delete this.data.topics[topicKey(chatId, topicId)];
    this.schedulePersist();
  }

  async flush(): Promise<void> {
    await this.saving;
  }

  private schedulePersist(): void {
    this.saving = this.saving.then(async () => {
      await writeAtomicFile(this.path, `${JSON.stringify(this.data, null, 2)}\n`);
    }).catch((err) => log.fail('project', err, { step: 'persist' }));
  }
}

function topicKey(chatId: string, topicId: string): string {
  return `${chatId}:${topicId}`;
}
