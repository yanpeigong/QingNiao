import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { privatePath } from '../private-files';
import { remoteProjects, routeToken } from './routes';
import { Offline, queryInput, syncTitles } from './remote-sync';

it('uses a parameterized read-only query and sends only eligible names',()=>{
  const home=join(homedir(),'mock-remote');
  mkdirSync(home);
  const file=join(home,'state_5.sqlite');
  const db=new DatabaseSync(file);
  db.exec('CREATE TABLE threads (id INTEGER PRIMARY KEY, cwd TEXT, name TEXT, updated_at INT, creator_user_id TEXT, creator_account_id TEXT, archived INT, source TEXT, attached_thread_parent_id TEXT, title TEXT)');
  const add=db.prepare('INSERT INTO threads VALUES (NULL,?,?,?,?,?,?,?,?,?)');
  const root="/work/special ' $() ; dir";
  add.run(root,'old',1,'user','account',0,'cli',null,'private prompt');
  add.run(root,'new',2,'user','account',0,'appServer',null,'private prompt');
  add.run(root,null,3,'user','account',0,'vscode',null,'private prompt');
  add.run(root,'other user',4,'other','account',0,'cli',null,'private prompt');
  add.run(root,'other account',4,'user','other',0,'cli',null,'private prompt');
  add.run(root,'private',4,'user','account',1,'cli',null,'private prompt');
  add.run(root,'subagent',4,'user','account',0,'cli','child','private prompt');
  add.run(root,'automated',4,'user','account',0,'automation',null,'private prompt');
  add.run(root+'/extra','different',4,'user','account',0,'cli',null,'private prompt');
  db.close();
  const before=statSync(file).mtimeMs;
  const result=execFileSync('python3',['-I','-B','-'],{
    env:{...process.env,CODEX_HOME:home},input:queryInput(root,'user|account'),encoding:'utf8',
  });
  expect(result.trim()).toEqual('bridge-titles=["", "new", "old"]');
  expect(statSync(file).mtimeMs).toBe(before);
});

it('coalesces concurrent reads, separates hosts, caches only offline and replaces deleted titles',async()=>{
  const [first,second]=remoteProjects();
  const a=first!.cwd, b=second!.cwd;
  const fetch=vi.fn(async()=>({items:['one'],more:false}));
  const [one,two]=await Promise.all([syncTitles(a,fetch),syncTitles(a,fetch)]);
  expect(one).toBe(two);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(one.status).toBe('live');
  const file=privatePath('remote-cache-'+routeToken(a)+'.json');
  expect(statSync(file).mode&0o777).toBe(0o600);
  const offline=async()=>{throw new Offline()};
  expect(await syncTitles(a,offline)).toEqual({...one,status:'offline'});
  expect((await syncTitles(b,offline)).titles).toBeUndefined();
  expect(await syncTitles(a,async()=>{throw new Error('identity error')})).toEqual({status:'unavailable'});
  expect(await syncTitles('ssh://unknown/path',fetch)).toEqual({status:'unavailable'});
  expect(fetch).toHaveBeenCalledTimes(1);
  await syncTitles(a,async()=>({items:[],more:false}));
  expect((await syncTitles(a,offline)).titles?.items).toEqual([]);
});
