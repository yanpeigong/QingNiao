export interface Project {
  projectKey: string;
  name: string;
  cwd: string;
  kind?: 'local' | 'feishu-assistant';
  hostId?: string;
  hostDisplayName?: string;
  /** Listed by the desktop but not yet approved for history or execution. */
  pending?: boolean;
  /** Current Codex registration. A path can later name a different project. */
  registryToken?: string;
  chatId?: string;
  /** Root Feishu message used as the single project-group workbench. */
  homeMessageId?: string;
}

export interface SessionSummary {
  threadId: string;
  sessionId?: string;
  forkedFromId?: string;
  parentThreadId?: string;
  name?: string;
  preview: string;
  cwd: string;
  status: 'idle' | 'active' | 'archived';
  activeFlags?: string[];
  source?: string;
  gitBranch?: string;
  updatedAt: number;
}

export interface SessionPage {
  sessions: SessionSummary[];
  nextCursor?: string;
}

export interface SessionActivity {
  kind: '用户' | '助手' | '计划' | '工具' | '文件';
  text: string;
}

/** Complete visible dialogue, in chronological order, without tool internals. */
export interface HistoryTurn {
  id: string;
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
}

export interface HistoryPage {
  cwd: string;
  threadId: string;
  turns: HistoryTurn[];
  /** Opaque continuation towards older turns. Keep it on the bridge. */
  nextCursor?: string;
  status: SessionSummary['status'];
  updatedAt: number;
}

export interface SessionDetail extends SessionSummary {
  turnCount: number;
  recentActivity: SessionActivity[];
}

export interface TopicBinding {
  chatId: string;
  topicId: string;
  /** Feishu message ID for replying to an already connected topic. */
  rootMessageId?: string;
  projectKey: string;
  codexThreadId: string;
  createdBy: string;
  updatedAt: number;
}

export interface ProjectBindingStore {
  registerProjects?(projects: Project[]): void;
  bindProject(projectKey: string, chatId: string): Promise<void>;
  bindProjectHomeMessage(projectKey: string, messageId: string): Promise<void>;
  bindTopic(binding: TopicBinding): Promise<void>;
  updateTopicSession(chatId: string, topicId: string, codexThreadId: string): Promise<void>;
  findProjectByChat(chatId: string): Project | undefined;
  findTopic(chatId: string, topicId: string): TopicBinding | undefined;
  findTopicByThread(threadId: string, projectKey?: string): TopicBinding | undefined;
  projectFor(projectKey: string): Project | undefined;
  topicsForProject(projectKey: string): TopicBinding[];
  allTopics?(): TopicBinding[];
  clearTopic(chatId: string, topicId: string): Promise<void>;
  flush(): Promise<void>;
}
