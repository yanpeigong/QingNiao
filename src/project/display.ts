import type { Project } from './types';

export type ProjectLocation = Partial<Pick<Project, 'projectKey' | 'hostId' | 'hostDisplayName' | 'kind'>>;

/** UI labels only. Routing, permissions, folder names and /use keep the original values. */
export function projectLocation(project: ProjectLocation): string {
  const keyHost = project.projectKey?.match(/^(.+?)::/)?.[1];
  const id = project.hostId?.trim() || keyHost;
  if (project.kind === 'feishu-assistant' || id === 'local' || id === '本机' ||
      (!id && !project.hostDisplayName && project.kind === 'local')) return '【本地 Mac】';
  const raw = project.hostDisplayName?.trim() || id || '';
  if (!raw) return '【位置未知】';
  // Prefer the friendly host name. Never use a workspace path, SSH user, or URI in a badge.
  const name = raw.replace(/^remote-ssh(?:-discovered)?:/i, '').replace(/^ssh:\/\//i, '')
    .split(/[/?#]/, 1)[0]!.split('@').pop()!.replace(/[^\p{L}\p{N}._: -]/gu, '').trim();
  return name ? '【服务器 · ' + name + '】' : '【服务器】';
}

export function projectDisplayName(project: ProjectLocation & { name: string }): string {
  return project.name + ' ' + projectLocation(project);
}
