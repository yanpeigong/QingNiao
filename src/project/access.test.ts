import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { RemoteEndpoint } from '../agent/codex/remote-endpoint';
import { paths } from '../config/paths';
import type { AppConfig } from '../config/schema';
import { personalPreferences, PROJECT_ROOTS, requireTestRoot } from '../private-test';
import { WorkspaceStore } from '../workspace/store';
import { ProjectAccess, grantProject, startProjectAccess } from './access';
import * as accessModule from './access';
import { LocalProjectCatalog } from './catalog';
import type { Candidate } from './desktop-snapshot';
import { syncTitles } from './remote-sync';
import { routeForToken, routeToken, requireRoute } from './routes';

if (!process.env.BRIDGE_TEST_ROOT || !homedir().startsWith(realpathSync(process.env.BRIDGE_TEST_ROOT) + sep)) {
  throw new Error('Expected isolated test home');
}
const owner = 'ou_only';
const at = (name:string) => join(paths.appDir,name);
const one = (key: string, cwd: string, name: string): Candidate => ({
  identity: createHash('sha256').update(key).digest('hex'),
  projectId: key, cwd, root: cwd, name, host: 'local', hostId: 'local', git: false,
});

describe('one-click project access', () => {
  it('migrates only verified saved DMs and never reuses a selection for a replaced or re-added project', async () => {
    const file = at('auto-selections.json');
    const a = one('a', '/first', 'One'), b = one('b', '/other', 'Two');
    let projects = [a,b];
    const open = () => new ProjectAccess(owner,'app',[a.cwd],file,()=>({projects,hosts:[]}),{autoAuthorize:true});
    const wsFile = at('dm-selection.json');
    const ws = new WorkspaceStore(wsFile);
    ws.setCwd('old',a.cwd);
    ws.setCwd('unknown',b.cwd);
    const live = vi.spyOn(accessModule,'liveAccess');
    try {
      const access = open();
      live.mockReturnValue(access);
      expect(access.refresh()).toBe(true);
      expect(ws.syncDesktopSelections(access)).toEqual(['unknown']);
      expect(ws.cwdFor('old')).toBe(a.cwd);
      expect(ws.cwdFor('unknown')).toBeUndefined();
      ws.setCwd('new',b.cwd);
      await ws.flush();
      const reboot = open();
      live.mockReturnValue(reboot);
      const next = new WorkspaceStore(wsFile);
      await next.load();
      expect(reboot.refresh()).toBe(true);
      expect(next.cwdFor('new')).toBe(b.cwd);
      projects = [one('changed',a.cwd,a.name)];
      expect(reboot.refresh()).toBe(true);
      projects.push(b);
      expect(reboot.refresh()).toBe(true);
      expect(next.cwdFor('old')).toBeUndefined();
      expect(next.cwdFor('new')).toBeUndefined();
      expect(next.syncDesktopSelections(reboot)).toEqual(['old','new']);
      await next.flush();
    } finally { live.mockRestore(); }
  });

  it('follows verified entries without making automatic grants permanent in manual mode', () => {
    const file = at('auto.json');
    const a = one('seed','/first','One'), b = one('other','/other','Two');
    let projects = [a, b];
    let online = true;
    const open = (autoAuthorize: boolean) => new ProjectAccess(owner,'app',[a.cwd],file,()=>{
      if (!online) throw new Error('unavailable');
      return { projects, hosts: [] };
    }, { autoAuthorize });
    const auto = open(true);
    expect(auto.approvedLocalRoots()).toEqual([a.cwd,b.cwd]);
    expect(auto.manuallyGranted(a.cwd)).toBe(true);
    expect(auto.manuallyGranted(b.cwd)).toBe(false);
    const token = auto.token(b.cwd);
    online = false;
    expect(auto.approvedLocalRoots()).toEqual([]);
    expect(() => auto.require(b.cwd,token)).toThrow();
    online = true;
    const reboot = open(true);
    expect(reboot.require(b.cwd,token)).toEqual(b);
    projects = [a,one('replacement', b.cwd, b.name)];
    expect(() => reboot.require(b.cwd,token)).toThrow();
    const replacement = reboot.token(b.cwd);
    expect(open(true).require(b.cwd,replacement).identity).toBe(projects[1]!.identity);
    expect(open(false).approvedLocalRoots()).toEqual([a.cwd]);
    expect(() => open(false).require(b.cwd)).toThrow();
    expect(readFileSync(file,'utf8')).not.toMatch(/ou_only|first|other/);
  });

  it('denies automatic grants if persistence fails or the saved registration is malformed', () => {
    const file = at('broken-auto.json');
    let projects = [one('one','/first','One')];
    const open = () => new ProjectAccess(owner,'app',[],file,()=>({projects,hosts:[]}),{autoAuthorize:true});
    const auto = open();
    expect(auto.refresh()).toBe(true);
    const original = readFileSync(file,'utf8');
    renameSync(file, file+'.saved');
    mkdirSync(file);
    projects = [one('two','/second','Two')];
    expect(auto.refresh()).toBe(false);
    expect(() => auto.require('/second')).toThrow();
    expect(() => auto.require('/first')).toThrow();
    rmdirSync(file);
    writeFileSync(file, JSON.stringify({...JSON.parse(original), registrations:{bad:'token'}}), {mode:0o600});
    expect(open).toThrow();
  });

  it('migrates only present seeds once, handles outages and invalidates changed identities', () => {
    const file = at('first.json');
    const a = one('a','/first','A'), b = one('b','/second','B');
    let projects: Candidate[] = [a];
    let offline = true;
    const open = () => new ProjectAccess(owner,'app',[a.cwd,b.cwd],file,()=>{
      if (offline) throw new Error('unavailable');
      return {hosts:[],projects};
    });
    let access = open();
    expect(access.refresh()).toBe(false);
    expect(existsSync(file)).toBe(false);
    offline = false;
    expect(access.approvedLocalRoots()).toEqual([a.cwd]);
    projects = [b, a];
    expect(access.refresh()).toBe(true);
    expect(access.list()[0]?.pending).toBe(true);
    const token = access.token(b.cwd);
    expect(() => access.grant(b.cwd,token,'ou_wrong')).toThrow();
    expect(() => access.grant(b.cwd,access.token(a.cwd),owner)).toThrow();
    expect(() => access.require(b.cwd)).toThrow();
    access.grant(b.cwd,token,owner);
    expect(() => access.grant(b.cwd,token,owner)).toThrow();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file,'utf8')).not.toMatch(/ou_only|first|second/);
    access = open();
    projects = [a,{...b,name:'Rename'}];
    expect(access.require(b.cwd,token).name).toBe('Rename');
    offline = true;
    expect(() => access.require(a.cwd)).toThrow();
    expect(access.approvedLocalRoots()).toEqual([]);
    offline = false;
    expect(access.require(a.cwd)).toEqual(a);
    projects = [one('replacement',b.cwd,'B')];
    expect(() => access.require(b.cwd,token)).toThrow();
    expect(() => access.grant(b.cwd,token,owner)).toThrow();
    projects = [a,b];
    expect(open().approvedLocalRoots()).toEqual([]);
  });

  it('binds the private store to one owner and app and never recovers via legacy grants on malformed input', () => {
    const file = at('protected.json');
    const seed = one('a','/seed','Test');
    const open = (user:string,app:string) => new ProjectAccess(user,app,[seed.cwd],file,()=>({projects:[seed],hosts:[]}));
    expect(open(owner,'app').refresh()).toBe(true);
    expect(() => open('ou_other','app')).toThrow();
    expect(() => open(owner,'other')).toThrow();
    chmodSync(file,0o644);
    expect(() => open(owner,'app')).toThrow();
    chmodSync(file,0o600);
    writeFileSync(file,'{');
    expect(() => open(owner,'app')).toThrow();
  });

  it('supports a cold start without any approved folders and refuses unpersisted grants', () => {
    const a = one('new','/work','A');
    const file = at('empty.json');
    const access = new ProjectAccess(owner,'app',[],file,()=>({projects:[a],hosts:[]}));
    expect(access.approvedLocalRoots()).toEqual([]);
    // Force the atomic rename to fail without changing directory permissions.
    renameSync(file, file + '.old');
    mkdirSync(file);
    try {
      expect(()=>access.grant(a.cwd,access.token(a.cwd),owner)).toThrow();
      expect(()=>access.require(a.cwd)).toThrow();
    } finally {
      rmdirSync(file);
      renameSync(file + '.old', file);
    }
    access.grant(a.cwd,access.token(a.cwd),owner);
    expect(access.approvedLocalRoots()).toEqual([a.cwd]);
  });

  it('discovers and gates both local and SSH paths, preserves a grant on rename and removes access without a restart', async () => {
    const cfg = {preferences:personalPreferences(owner)} as AppConfig;
    const dir = join(homedir(),'.codex');
    mkdirSync(dir,{recursive:true});
    const db = new DatabaseSync(join(dir,'.codex-global-state.sqlite'));
    db.exec('PRAGMA user_version=1; CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key))');
    const set = (key:string,value:unknown) => db.prepare("INSERT OR REPLACE INTO settings VALUES('global',?,?)").run(key,JSON.stringify(value));
    const first = PROJECT_ROOTS[0]!;
    const legacy = {id:randomUUID(),rootPaths:[first],name:'Seed'};
    const other = join(homedir(),'extra');
    mkdirSync(other);
    const local = {id:randomUUID(),rootPaths:[other],name:'Test'};
    const ssh = {hostId:'remote-demo-a',displayName:'demo-a',alias:'demo-a'};
    const remote = {id:randomUUID(),hostId:ssh.hostId,remotePath:'/work/new',label:'Test'};
    const route='ssh://demo-a/work/new';
    const catalog = new LocalProjectCatalog(cfg);
    const fetch = vi.fn(async()=>({items:['private'],more:false}));
    try {
      set('local-projects',{[legacy.id]:legacy});
      set('codex-managed-remote-connections',[ssh]);
      set('remote-projects',[]);
      const boot = () => startProjectAccess(owner,'app',PROJECT_ROOTS);
      boot();
      expect((await catalog.list()).map(p=>p.cwd)).toEqual([first]);
      expect(requireTestRoot(first)).toBe(first);
      set('local-projects',{[legacy.id]:legacy,[local.id]:local});
      set('remote-projects',[remote]);
      expect((await catalog.list()).filter(p=>p.pending)).toHaveLength(2);
      const a=routeToken(other), b=routeToken(route);
      expect(a).toMatch(/^l[a-f0-9]{32}$/);
      expect(b).toMatch(/^r[a-f0-9]{32}$/);
      expect(routeForToken('1')).toBeUndefined();
      expect(()=>requireTestRoot(other)).toThrow();
      expect(()=>requireRoute(route)).toThrow();
      expect(()=>new RemoteEndpoint(route)).toThrow();
      expect(await catalog.get('local::'+other)).toBeUndefined();
      expect(await syncTitles(route,fetch)).toEqual({status:'unavailable'});
      expect(fetch).not.toHaveBeenCalled();
      grantProject(other,a,owner);
      grantProject(route,b,owner);
      boot();
      expect(requireTestRoot(other)).toBe(other);
      expect(requireRoute(route)).toBe(route);
      const endpoint = new RemoteEndpoint(route);
      expect(await syncTitles(route,fetch)).toMatchObject({status:'live'});
      set('remote-projects',[{...remote,label:'Renamed'}]);
      expect((await catalog.get('demo-a::/work/new'))?.name).toBe('Renamed');
      endpoint.verify();
      const pending = syncTitles(route,async()=>{
        set('remote-projects',[]);
        return {items:['hidden'],more:false};
      });
      expect(await pending).toEqual({status:'unavailable'});
      expect(()=>endpoint.verify()).toThrow();
      set('local-projects',{});
      expect(()=>requireTestRoot(other)).toThrow();
      set('remote-projects',[remote]);
      expect((await catalog.list())[0]?.pending).toBe(true);
      expect(()=>endpoint.verify()).toThrow();
      expect(await syncTitles(route,fetch)).toEqual({status:'unavailable'});
      expect(fetch).toHaveBeenCalledOnce();
    } finally { db.close(); }
  });
});
