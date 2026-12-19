import { describe, expect, it } from 'vitest';
import { projectDisplayName, projectLocation } from './display';
import { projectsCard, projectWelcomeCard, topicWelcomeCard } from '../card/templates';

describe('Feishu project location labels', () => {
  it('marks local projects without changing the topic title or selecting another route', () => {
    const p = { name: 'Demo', projectKey:'local::/tmp/Demo', cwd:'/tmp/Demo' };
    expect(projectDisplayName(p)).toBe('Demo 【本地 Mac】');
    expect(JSON.stringify(projectWelcomeCard(p))).toContain('Demo 【本地 Mac】');
    const topic = topicWelcomeCard(p.name,'Job',p.cwd,projectLocation(p)) as any;
    expect(topic.header.title.content).not.toContain('【本地 Mac】');
    expect(JSON.stringify(topic.elements)).toContain('【本地 Mac】');
    expect(p.name).toBe('Demo');
  });
  it('uses a host alias for distinct servers with identically named projects', () => {
    const projects=[
      {name:'Demo',cwd:'/tmp/Demo',projectKey:'local::/tmp/Demo',hostId:'local'},
      {name:'Demo',cwd:'/srv/Demo',projectKey:'gpu-a::/srv/Demo',hostId:'remote-ssh-discovered:gpu-a'},
      {name:'Demo',cwd:'/srv/Demo',projectKey:'gpu-b::/srv/Demo',hostId:'remote-ssh-discovered:gpu-b',hostDisplayName:'训练机 B'},
    ];
    const card = projectsCard(projects) as any;
    const labels=card.elements.filter((e:any)=>e.tag==='div').slice(1).map((e:any)=>e.text.content.split('\n')[0]);
    expect(labels).toEqual(['**Demo** 【本地 Mac】','**Demo** 【服务器 · gpu-a】','**Demo** 【服务器 · 训练机 B】']);
    const ids=card.elements.filter((e:any)=>e.tag==='action').map((e:any)=>e.actions[0].value.arg);
    expect(ids).toEqual(projects.map(p=>p.projectKey));
  });
  it('strips SSH user info and paths and avoids guessing a host for missing data',()=>{
    expect(projectLocation({hostId:'ssh://someone@compute-1/home/user'})).toBe('【服务器 · compute-1】');
    expect(projectLocation({})).toBe('【位置未知】');
  });
});
