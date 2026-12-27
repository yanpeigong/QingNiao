import { it, vi, expect } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startChannel, channelCache, type StartChannelDeps } from './channel';
import { MobileError } from '../mobile/server';
import { log } from '../core/logger';
import { fetchQuotedContext } from './quote';
import { personalPreferences, PROJECT_ROOTS } from '../private-test';
import { JsonProjectBindingStore } from '../project/store';
import { LocalProjectCatalog } from '../project/catalog';
import { JsonTaskStore } from '../task/store';
import { WorkspaceStore } from '../workspace/store';
import { SessionStore } from '../session/store';
import { paths } from '../config/paths';
import { HOSTS, ROUTES, hostForRoute, routeForToken, remoteProjects, routeToken } from '../project/routes';
import type { AgentRunOptions } from '../agent/types';

const { routeAgent, refresh } = vi.hoisted(() => ({
  routeAgent: vi.fn(), refresh: vi.fn(() => true),
}));
vi.mock('../agent/codex/for-route', () => ({ agentForRoute: routeAgent }));

const {io}=vi.hoisted(()=>({io:{on:vi.fn(),connect:vi.fn(),disconnect:vi.fn(),send:vi.fn(),updateCard:vi.fn(),getChatMode:vi.fn(),rawClient:{} as any}}));
vi.mock('@larksuiteoapi/node-sdk',async original=>({...await original<object>(),createLarkChannel:()=>io}));
vi.mock('../project/routes',async original=>({...await original<object>(),refreshRemoteProjects:refresh}));
vi.mock('../project/remote-sync',()=>({syncTitles:vi.fn(async()=>({
  status:'live',titles:{asOf:new Date().toISOString(),items:['first','b','c','d','e','last'],more:false}
}))}));
vi.mock('./keepalive',()=>({startKeepalive:()=>({stop:vi.fn()})}));
vi.mock('../core/logger',async original=>({...await original<object>(),log:{warn:vi.fn(),info:vi.fn(),fail:vi.fn(),debug:vi.fn()}}));

function cardElements(card: any): any[] {
  const walk = (node: any): any[] => [node, ...(node.elements ?? []).flatMap(walk), ...(node.columns ?? []).flatMap(walk)];
  return walk(card.body);
}

function panelChoice(card: any, kind: string, id: string) {
  const elements = cardElements(card);
  const button = elements.find((e:any) => e.tag === 'button' && e.behaviors[0].value.cmd === 'panel.' + kind &&
    e.behaviors[0].value.arg.endsWith(':' + id));
  if (button) return { tag: 'button', value: button.behaviors[0].value };
  const box = elements.find((e:any) => e.name === 'panel_' + kind);
  const option = box.options.find((o:any) => o.value.endsWith(':' + id)).value;
  return { tag: 'select_static', name: box.name, value: box.behaviors[0].value, option };
}

it('checks owner, card selection, DM resume, read-only archive, private topic and group membership change',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'private-flow-'));
 const saved=paths.appDir; paths.appDir=dir;
 const owner='ou_demo', cwd=PROJECT_ROOTS[0]!;
 const cfg:any={accounts:{app:{id:'demo',secret:'fake',tenant:'feishu'}},preferences:personalPreferences(owner)};
 const sessions=new SessionStore(join(dir,'session.json'));
 const workspaces=new WorkspaceStore(join(dir,'ws.json'));
 const projectCatalog=new LocalProjectCatalog(cfg);
 const projectBindings=new JsonProjectBindingStore(join(dir,'project.json'));
 projectBindings.registerProjects(await projectCatalog.list());
 const taskStore=new JsonTaskStore(join(dir,'task.json'));
 const thread={threadId:'t-old',name:'sample',cwd,updatedAt:100,preview:'',status:'idle'};
 const archive={...thread,status:'archived',threadId:'t-archive',turnCount:1,recentActivity:[]};
 const run=vi.fn(()=>({events:(async function*(){yield {type:'system',sessionId:'t-old',cwd};yield {type:'text',delta:'OK'};yield {type:'done'}})(),stop:vi.fn(),waitForExit:async()=>true}));
 const agent:any={id:'codex',displayName:'Codex',run,listRecentSessions:async()=>[thread],listSessions:async()=>[thread],
   listArchivedSessions:async()=>[archive],readArchivedSession:async()=>archive,readSession:async()=>({...thread,turnCount:2,recentActivity:[]})};
 const controls:any={cfg,processId:'dummy'};
 const chat={chat_type:'private',chat_mode:'group',external:false,user_count:'1',bot_count:'1',owner_id:owner,add_member_permission:'only_owner',share_card_permission:'not_allowed'};
 io.rawClient={im:{v1:{chat:{get:async()=>({code:0,data:chat}),create:async()=>({code:0,data:{chat_id:'oc_g'}}),update:async()=>({code:0})},message:{patch:async (p:any)=>{await io.updateCard(p.path.message_id,JSON.parse(p.data.content));return {code:0}},get:async()=>({data:{items:[{thread_id:'omt_topic'}]}})}}}};
 io.getChatMode.mockImplementation(async (id:string)=>id==='oc_dm'?'p2p':'group');
 let seq=0;
 io.send.mockImplementation(async()=>({messageId:'om_'+(++seq)}));
 const bridge=await startChannel({agent,cfg,controls,sessions,workspaces,projectCatalog,projectBindings,taskStore});
 const handlers=io.on.mock.calls[0]![0];
 const msg=(content:string,chatId='oc_dm',senderId=owner)=>handlers.message({content,messageId:'om_in'+(++seq),chatId,senderId,chatType:chatId==='oc_dm'?'p2p':'group',threadId:chatId==='oc_dm'?undefined:'omt_topic',mentions:[],resources:[],createTime:Date.now(),rawContentType:'text'});
 const click=(cmd:string,arg='',chatId='oc_dm',openId=owner)=>handlers.cardAction({chatId,messageId:'om_clicked_'+chatId,operator:{openId},action:{value:{cmd,arg}}});
 try {
  await msg('项目','oc_dm','ou_anon'); expect(io.send).not.toHaveBeenCalled();
  await msg('项目');
  // Use the callback fields generated by the card itself, including the SDK's
  // string-valued zero on the back button from page two to page one.
  const lastCard=()=>io.send.mock.calls.at(-1)?.[1]?.card;
  const button=(label:string)=>lastCard().elements.flatMap((e:any)=>e.actions??[]).find((b:any)=>b.text.content===label);
  const press=async(b:any)=>handlers.cardAction({chatId:'oc_dm',messageId:'om_'+seq,operator:{openId:owner},action:{value:b.value,tag:'button'}});
  const home='om_'+seq;
  const panel=()=>io.updateCard.mock.calls.at(-1)?.[1]??lastCard();
  const select=(name:string)=>panel().body.elements.find((e:any)=>e.name==='panel_'+name);
  const choose=(s:any,n:number,who=owner)=>handlers.cardAction({chatId:'oc_dm',messageId:home,operator:{openId:who},
    action:{value:s.behaviors[0].value,option:s.options[n].value,name:s.name,tag:'select_static'}});
  expect(HOSTS).toHaveLength(5);
  expect(panel().schema).toBe('2.0');
  expect(panel().header.title.content).toContain('项目面板');
  const original=select('host');
  expect(original.options.map((o:any)=>o.value.split(':')[1])).toEqual(HOSTS);
  expect(select('project').options).toHaveLength(21);
  await choose(original,1,'ou_anon');
  expect(io.updateCard).not.toHaveBeenCalled();
  await choose(original,1);
  expect(workspaces.selectedHost('oc_dm')).toBe(HOSTS[1]);
  const projects=panel().body.elements.filter((e:any)=>e.tag==='button'&&e.behaviors[0].value.cmd==='panel.project');
  expect(projects).toHaveLength(ROUTES.filter(r=>hostForRoute(r)===HOSTS[1]).length);
  const selection=projects[0].behaviors[0].value;
  const remotePath=routeForToken(selection.arg.split(':')[1])!;
  routeAgent.mockReturnValueOnce({...agent, listSessions:async()=>[{...thread,cwd:remotePath}]});
  await handlers.cardAction({chatId:'oc_dm',messageId:home,operator:{openId:owner},action:{tag:'button',value:selection}});
  const picked=JSON.stringify(panel());
  expect(picked).not.toMatch(/创建项目群|私聊使用|只读预览/);
  expect(picked).toContain('panel.chat');
  expect(picked).toContain('sample');
  expect(workspaces.cwdFor('oc_dm')).toBe(remotePath);
  expect(workspaces.isBrowsing('oc_dm')).toBe(true);
  expect(workspaces.remoteEnabled('oc_dm', remotePath)).toBe(false);
  await choose(original,0);
  expect(workspaces.selectedHost('oc_dm')).toBe(HOSTS[1]);
  expect(JSON.stringify(panel())).toContain('最新选择');
  await choose(select('host'),0);
  expect(select('project').options).toHaveLength(21);
  expect(io.updateCard.mock.calls.every(([id])=>id===home)).toBe(true);
  expect(run).not.toHaveBeenCalled();
  io.updateCard.mockClear();
  await msg('项目 本地');
  expect(lastCard().header.title.content).toContain('本地项目 · 21');
  const checkPage=(num:number)=>{
    expect(lastCard().header.title.content).toContain('第 '+num+'/5 页');
    const rows=lastCard().elements.filter((e:any)=>e.tag==='div').slice(1);
    expect(rows).toHaveLength(num===5 ? 1 : 5);
    const useButtons=lastCard().elements.flatMap((e:any)=>e.actions??[]).filter((b:any)=>b.text.content==='私聊使用');
    expect(useButtons).toHaveLength(rows.length);
    rows.forEach((row:any,i:number)=>{
      expect(row.text.content).toContain('**'+((num-1)*5+i+1)+'. ');
      expect(row.text.content).toContain('【本地 Mac】');
      expect(useButtons[i].value.cmd).toBe('project.use');
      expect(useButtons[i].value).toEqual(useButtons[i].behaviors[0].value);
    });
    expect(button('切换主机').value.cmd).toBe('projects');
    expect(button('刷新本页').value.arg).toBe('local '+(num-1));
    if(num<5) expect(button('下一页').value.arg).toBe('local '+num);
    if(num>1) expect(button('上一页').value.arg).toBe('local '+(num-2));
    expect(Boolean(button('上一页'))).toBe(num>1);
    expect(Boolean(button('下一页'))).toBe(num<5);
  };
  const navigate=async (label:string,num:number)=>{
    const b=button(label);
    expect(b.value).toEqual(b.behaviors[0].value);
    const sent=io.send.mock.calls.length;
    await handlers.cardAction({chatId:'oc_dm',messageId:'om_'+seq,operator:{openId:owner},action:{value:b.value,tag:'button'}});
    expect(io.send).toHaveBeenCalledTimes(sent+1);
    expect(io.send.mock.calls.at(-1)?.[0]).toBe('oc_dm');
    checkPage(num);
  };
  checkPage(1);
  const first=button('下一页').value;
  await navigate('下一页',2);
  await navigate('刷新本页',2);
  await navigate('上一页',1);
  expect(button('下一页').value).not.toEqual(first);
  for(const n of [2,3,4,5]) await navigate('下一页',n);
  await navigate('上一页',4);
  await press(button('切换主机'));
  for(const host of HOSTS.slice(1)){
    await msg('项目 '+host);
    expect(lastCard().header.title.content).toContain(host);
    expect(button('私聊使用').value.cmd).toBe('project.work');
    expect(button('创建项目群').value.cmd).toBe('project.open');
    const remoteChoice=button('查看项目');
    const route=routeForToken(remoteChoice.value.arg)!;
    expect(hostForRoute(route)).toBe(host);
    await press(remoteChoice);
    expect(workspaces.cwdFor('oc_dm')).toBe(route);
    expect(JSON.stringify(lastCard()).includes('服务器 · **'+host+'**')).toBe(true);
    const titles=lastCard().elements.flatMap((e:any)=>e.actions??[]).find((b:any)=>b.value.cmd==='remote.page');
    expect(titles).toBeDefined();
    await press(titles);
    expect(JSON.stringify(lastCard())).toContain('会话标题 · 第 1/2');
    await press(button('下一页'));
    expect(JSON.stringify(lastCard())).toContain('6. last');
    await press(button('上一页'));
    expect(JSON.stringify(lastCard())).toContain('1. first');
    await msg('/sync auto');
    expect(JSON.stringify(lastCard())).toContain('/sync stop');
    await msg('/sync stop');
    expect(io.send.mock.calls.at(-1)?.[1]?.markdown).toContain('停止');
    await msg('/sync');
    await press(button('返回项目列表'));
    expect(lastCard().header.title.content).toContain(host);
    await press(button('查看项目'));
    await msg('continue');
    expect(io.send.mock.calls.at(-1)?.[1]?.markdown).toContain('当前仅浏览服务器项目');
    expect(run).not.toHaveBeenCalled();
    await msg('项目');
  }
  await msg('项目 本地');
  await msg('项目 2'); checkPage(2);
  await msg('项目第５页'); checkPage(5);
  await msg('/projects 1'); checkPage(1);
  const useFirst={chatId:'oc_dm',messageId:'om_'+seq,action:{value:button('私聊使用').value,tag:'button'}};
  await msg('项目 6');expect(JSON.stringify(io.send.mock.calls.at(-1))).toContain('共 5 页');
  expect(io.updateCard).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(workspaces.cwdFor('oc_dm')).toBeUndefined();
  await handlers.cardAction({...useFirst,operator:{openId:'ou_anon'}});
  expect(workspaces.cwdFor('oc_dm')).toBeUndefined();
  await handlers.cardAction({...useFirst,operator:{openId:owner}});
  expect(workspaces.cwdFor('oc_dm')).toBe(cwd);
  const sessionCard=io.updateCard.mock.calls.at(-1)?.[1];
  expect(JSON.stringify(sessionCard)).toContain('【本地 Mac】');
  expect(JSON.stringify(sessionCard)).toContain('sample');
  await msg('/status');expect(JSON.stringify(lastCard())).toContain('【本地 Mac】');
  await click('session.open','t-old');expect(sessions.resumeFor('oc_dm',cwd)).toBe('t-old');
  await msg('/sync');await msg('/archived');await click('archived.detail','t-archive');
  const last=JSON.stringify(io.updateCard.mock.calls.at(-1));
  expect(last).toContain('归档只读'); expect(last).not.toContain('session.open');
  expect(sessions.resumeFor('oc_dm',cwd)).toBe('t-old');
  await msg('continue');
  await vi.waitFor(()=>expect(run).toHaveBeenCalledWith(expect.objectContaining({sessionId:'t-old',cwd})),{timeout:2300});
  expect(run).toHaveBeenCalledWith(expect.objectContaining({desktopContinuation:{current:expect.any(Function)}}));
  await click('project.open','1');expect(projectBindings.findProjectByChat('oc_g')?.cwd).toBe(cwd);
  const workbench=io.send.mock.calls.find(([chatId])=>chatId==='oc_g')?.[1]?.card;
  expect(JSON.stringify(workbench)).toContain('项目工作台');
  expect(JSON.stringify(workbench)).toContain('【本地 Mac】');
  await click('session.open','t-old','oc_g');
  expect(projectBindings.findTopic('oc_g','omt_topic')?.codexThreadId).toBe('t-old');
  await msg('resume','oc_g');await vi.waitFor(()=>expect(run).toHaveBeenCalledTimes(2),{timeout:2300});
  chat.user_count='2';
  await msg('block','oc_g');await click('session.open','t-old','oc_g');
  await new Promise(res=>setTimeout(res,680));
  expect(run).toHaveBeenCalledTimes(2);
 }finally{await bridge.disconnect(); paths.appDir=saved}
},10000);

it('requires a new explicit grant after switching projects, revisiting a host or restarting', async () => {
  const dir=await mkdtemp(join(tmpdir(),'remote-grant-'));
  const file=join(dir,'ws.json');
  const ws=new WorkspaceStore(file);
  const first=remoteProjects()[0]!;
  const other=remoteProjects().find(p=>p.hostId!==first.hostId)!;
  const dm='oc_owner';
  expect(()=>ws.enableRemote(dm,first.cwd)).toThrow();
  ws.selectHost(dm,first.hostId!);
  ws.setCwd(dm,first.cwd);
  expect(ws.remoteEnabled(dm,first.cwd)).toBe(false);
  expect(()=>ws.enableRemote(dm,other.cwd)).toThrow();
  expect(()=>ws.enableRemote(dm,PROJECT_ROOTS[0]!)).toThrow();
  ws.enableRemote(dm,first.cwd);
  const grant=ws.remoteGrant(dm,first.cwd);
  expect(grant).toBeDefined();
  expect(ws.remoteEnabled('oc_other',first.cwd)).toBe(false);
  expect(ws.remoteEnabled(dm,other.cwd)).toBe(false);
  await ws.flush();
  const restored=new WorkspaceStore(file);
  await restored.load();
  expect(restored.cwdFor(dm)).toBe(first.cwd);
  expect(restored.remoteEnabled(dm,first.cwd)).toBe(false);
  ws.setCwd(dm,first.cwd);
  expect(ws.remoteEnabled(dm,first.cwd)).toBe(false);
  ws.enableRemote(dm,first.cwd);
  expect(ws.remoteGrant(dm,first.cwd)).not.toBe(grant);
  ws.selectHost(dm,other.hostId!);
  expect(ws.remoteEnabled(dm,first.cwd)).toBe(false);
  await ws.flush();
});

async function privateRemoteContext(web?: StartChannelDeps['web']) {
  const dir=await mkdtemp(join(tmpdir(),'private-remote-'));
  const saved=paths.appDir;
  paths.appDir=dir;
  const owner='ou_example', dm='oc_dm';
  const cfg:any={accounts:{app:{id:'demo',secret:'fake',tenant:'feishu'}},preferences:personalPreferences(owner)};
  const controls:any={cfg,processId:'dummy'};
  const sessions=new SessionStore(join(dir,'sessions.json'));
  const workspaces=new WorkspaceStore(join(dir,'workspaces.json'));
  const projectCatalog=new LocalProjectCatalog(cfg);
  const projectBindings=new JsonProjectBindingStore(join(dir,'projects.json'));
  projectBindings.registerProjects(await projectCatalog.list());
  const taskStore=new JsonTaskStore(join(dir,'tasks.json'));
  const localRun=vi.fn();
  const agent:any={id:'codex',displayName:'Codex',run:localRun,listRecentSessions:async()=>[],listSessions:async()=>[]};
  const first=remoteProjects()[0]!, other=remoteProjects().find(p=>p.hostId!==first.hostId)!;
  const run=vi.fn((options:AgentRunOptions)=>({
    events:(async function*(){
      yield {type:'system',sessionId:options.sessionId??'t-created',cwd:options.cwd};
      yield {type:'text',delta:'OK'};
      yield {type:'done'};
    })(),stop:vi.fn(),waitForExit:async()=>true,
  }));
  routeAgent.mockImplementation((_local:any,cwd:string)=>({
    ...agent,run,listSessions:async()=>[{cwd,status:'idle',name:'demo title',preview:'',threadId:'t-remote',updatedAt:1}],
  }));
  io.on.mockClear(); io.send.mockClear(); io.updateCard.mockClear();
  let i=0;
  io.send.mockImplementation(async()=>({messageId:'om_'+(++i)}));
  io.getChatMode.mockImplementation(async (id:string)=>id===dm?'p2p':'group');
  io.rawClient={im:{v1:{message:{patch:async (p:any)=>{
    await io.updateCard(p.path.message_id,JSON.parse(p.data.content));return {code:0};
  }}}}};
  const bridge=await startChannel({agent,cfg,controls,sessions,workspaces,projectCatalog,projectBindings,taskStore,web});
  const handlers=io.on.mock.calls[0]![0];
  const msg=(content:string,overrides:Record<string,unknown>={})=>handlers.message({
    content,messageId:'om_in'+(++i),chatId:dm,senderId:owner,chatType:'p2p',mentions:[],resources:[],
    createTime:Date.now(),rawContentType:'text',...overrides,
  });
  const click=(cmd:string,arg:string,openId=owner)=>handlers.cardAction({
    chatId:dm,messageId:'om_'+(++i),operator:{openId},action:{value:{cmd,arg},tag:'button'},
  });
  const settle=()=>new Promise(resolve=>setTimeout(resolve,730));
  const close=async()=>{
    refresh.mockReturnValue(true);
    await bridge.disconnect();
    paths.appDir=saved;
  };
  return {msg,click,first,other,owner,dm,workspaces,sessions,taskStore,localRun,run,settle,close,projectBindings,handlers,
    mobile:bridge.mobile};
}

const fakeLinkToken = 'a'.repeat(43);
const delayedLinkToken = '_-'.repeat(21) + 'b';

function webPairing() {
  const origin = 'https://mobile.example';
  const pair = vi.fn<NonNullable<StartChannelDeps['web']>['pair']>(async () => ({
    origin, code:'01234567', linkToken:fakeLinkToken,
  }));
  return {origin, pair, revoke:vi.fn()};
}

function checkPairingCard(card: any, origin: string, code: string, token: string) {
  expect(card.config.enable_forward).toBe(false);
  const items = card.body.elements;
  expect(items[0].text.content).toMatch(/一键连接.*请勿转发/);
  expect(items[1].text.content).toBe('打开网页');
  const action = items[1].behaviors[0];
  expect(action).toEqual({type:'open_url',default_url:origin+'/#pair='+token});
  expect(action.default_url).not.toContain(code);
  expect(items.at(-2).text.content).toContain('备用配对码　' + code);
  expect(items.at(-1).text.content).toBe(origin);
  const rest = structuredClone(card);
  delete rest.body.elements[1].behaviors[0].default_url;
  expect(JSON.stringify(rest)).not.toContain(token);
  expect(JSON.stringify(rest)).not.toContain('#pair=');
  expect(JSON.stringify([card.config,card.header])).not.toContain(code);
}

function delayPairing(web: ReturnType<typeof webPairing>) {
  let release!: () => void;
  web.pair.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({origin:web.origin,code:'98765432',linkToken:delayedLinkToken,expiresAt:Date.now() + 60_000});
  }));
  return () => release();
}

it('keeps the web desk off by default and handles the pairing command without running Codex', async () => {
  const {msg, dm, mobile, localRun, run, taskStore, close} = await privateRemoteContext();
  try {
    expect(mobile).toBeUndefined();
    await msg('网页');
    expect(io.send.mock.calls[0]?.slice(0, 2)).toEqual([dm, {markdown:expect.stringContaining('网页未开启')}]);
    expect(io.send.mock.calls[0]?.[1].markdown).toContain('--web');
    expect(taskStore.list()).toHaveLength(0);
    expect(localRun).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  } finally { await close(); }
});

it('pairs and revokes the web desk only from the verified owner DM', async () => {
  const web = webPairing();
  const {msg, dm, mobile, taskStore, close} = await privateRemoteContext(web);
  try {
    await msg('网页', {senderId:'ou_other'});
    await msg('网页', {chatType:'group',chatId:'oc_group'});
    expect(web.pair).not.toHaveBeenCalled();
    expect(io.send).not.toHaveBeenCalled();
    await msg('网页', {messageId:'om_pair'});
    expect(web.pair).toHaveBeenCalledExactlyOnceWith(dm, 'om_pair');
    expect(io.send.mock.calls[0]?.[0]).toBe(dm);
    const card = io.send.mock.calls[0]?.[1].card;
    checkPairingCard(card,web.origin,'01234567',fakeLinkToken);
    expect(card.body.elements[0].text.content).toContain('5 分钟');
    expect(JSON.stringify(card)).not.toContain('自动关闭');
    await msg('/web', {chatId:'oc_another_dm'});
    await msg('退出网页', {senderId:'ou_other'});
    expect(web.pair).toHaveBeenCalledOnce();
    expect(web.revoke).not.toHaveBeenCalled();
    expect(io.send).toHaveBeenCalledOnce();
    await msg('退出网页');
    expect(web.revoke).toHaveBeenCalledOnce();
    expect(io.send.mock.calls[1]?.[1].markdown).toContain('已退出网页');
    await expect(mobile!.handle(dm, 'om_pair', 'projects', {}, () => !web.revoke.mock.calls.length))
      .rejects.toThrow('重新配对');
    expect(taskStore.list()).toHaveLength(0);
  } finally { await close(); }
  expect(web.revoke).toHaveBeenCalledTimes(2);
});

it('coalesces pending tunnel commands, shows the local deadline and pairs again only on a new message', async () => {
  const web = webPairing();
  const release = delayPairing(web);
  const {msg, close} = await privateRemoteContext(web);
  try {
    const first = msg('网页', {messageId:'om_first'});
    await vi.waitFor(() => expect(web.pair).toHaveBeenCalledOnce());
    await msg('网页', {messageId:'om_first'});
    await msg('/web', {messageId:'om_second'});
    expect(io.send).not.toHaveBeenCalled();
    release();
    await first;
    const card = io.send.mock.calls[0]?.[1].card;
    checkPairingCard(card,web.origin,'98765432',delayedLinkToken);
    expect(card.body.elements[0].text.content).not.toContain('5 分钟');
    expect(card.body.elements[2].text.content).toMatch(/\d+ 月 \d+ 日 \d{2}:\d{2}（Mac 时间）自动关闭.*「关闭网页」/);
    await msg('网页', {messageId:'om_second'});
    expect(web.pair).toHaveBeenCalledOnce();
    await msg('网页');
    expect(web.pair).toHaveBeenCalledTimes(2);
    checkPairingCard(io.send.mock.calls[1]?.[1].card,web.origin,'01234567',fakeLinkToken);
    expect(web.revoke).not.toHaveBeenCalled();
  } finally { await close(); }
});

it('closes a pending tunnel on the owner command and drops its result even after a new pairing', async () => {
  const web = webPairing();
  const release = delayPairing(web);
  const {msg, close} = await privateRemoteContext(web);
  try {
    const first = msg('网页', {messageId:'om_first'});
    await vi.waitFor(() => expect(web.pair).toHaveBeenCalledOnce());
    await msg('关闭网页', {senderId:'ou_stranger'});
    expect(web.revoke).not.toHaveBeenCalled();
    await msg('关闭网页', {messageId:'om_close'});
    expect(web.revoke).toHaveBeenCalledOnce();
    await msg('/web');
    release();
    await first;
    await msg('网页', {messageId:'om_first'});
    await msg('关闭网页', {messageId:'om_close'});
    expect(web.revoke).toHaveBeenCalledOnce();
    expect(io.send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(io.send.mock.calls)).not.toContain('98765432');
    expect(JSON.stringify(io.send.mock.calls)).not.toContain(delayedLinkToken);
    checkPairingCard(io.send.mock.calls[1]?.[1].card,web.origin,'01234567',fakeLinkToken);
  } finally { await close(); }
});

it('ignores a pending pairing across a websocket reconnect or a bridge shutdown', async () => {
  const web = webPairing();
  const {msg, handlers, close} = await privateRemoteContext(web);
  const release = delayPairing(web);
  const first = msg('网页');
  try {
    await vi.waitFor(() => expect(web.pair).toHaveBeenCalledOnce());
    handlers.reconnecting();
    handlers.reconnected();
    release();
    await first;
    expect(web.revoke).toHaveBeenCalledOnce();
    expect(io.send).not.toHaveBeenCalled();
  } finally { await close(); }

  const second = await privateRemoteContext(web);
  const releaseSecond = delayPairing(web);
  const next = second.msg('/web');
  try {
    await vi.waitFor(() => expect(web.pair).toHaveBeenCalledTimes(2));
  } finally { await second.close(); }
  releaseSecond();
  await next;
  expect(io.send).not.toHaveBeenCalled();
});

it('reports safe pairing errors without leaking provider details or delivering an expired link', async () => {
  const web = webPairing();
  web.pair.mockRejectedValueOnce(new Error('secret tunnel credentials'))
    .mockRejectedValueOnce(new MobileError('临时隧道繁忙。'))
    .mockResolvedValueOnce({origin:web.origin,code:'98765432',linkToken:delayedLinkToken,expiresAt:Date.now()-1});
  const {msg, close} = await privateRemoteContext(web);
  try {
    for (let i=0; i<3; i++) await msg('网页');
    expect(io.send.mock.calls[0]?.[1].markdown).toContain('重新发送「网页」');
    expect(io.send.mock.calls[1]?.[1].markdown).toContain('临时隧道繁忙');
    expect(io.send.mock.calls[2]?.[1].markdown).toContain('到期');
    expect(JSON.stringify(io.send.mock.calls)).not.toMatch(/secret|98765432|mobile.example/);
    expect(JSON.stringify(io.send.mock.calls)).not.toContain(delayedLinkToken);
    io.send.mockRejectedValueOnce(new Error('secret payload ' + web.origin + '/#pair=' + fakeLinkToken));
    await msg('/web');
    expect(web.revoke).toHaveBeenCalledOnce();
    expect(io.send.mock.calls[4]?.[1].markdown).toContain('重新发送「网页」');
    expect(io.send.mock.calls[4]?.[1].markdown).not.toContain('secret');
    expect(io.send.mock.calls[4]?.[1].markdown).not.toContain(fakeLinkToken);
  } finally { await close(); }
});

it('keeps pairing fragments out of SDK errors and refuses malformed token URLs', async () => {
  const web = webPairing();
  const url = web.origin + '/#pair=' + fakeLinkToken;
  web.pair.mockRejectedValueOnce(new MobileError('无法打开 ' + url))
    .mockResolvedValueOnce({origin:web.origin,code:'01234567',linkToken:fakeLinkToken + '&other=secret'});
  const {msg,handlers,close} = await privateRemoteContext(web);
  try {
    handlers.error(new Error('failed to send ' + url));
    handlers.error(new Error(encodeURIComponent(url)));
    await msg('网页');
    await msg('网页');
    expect(web.revoke).toHaveBeenCalledOnce();
    expect(io.send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(io.send.mock.calls)).not.toContain(fakeLinkToken);
    for (const logger of [log.info,log.warn,log.fail]) {
      expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toContain(fakeLinkToken);
      expect(vi.mocked(logger).mock.calls.flat().map(String).join(' ')).not.toContain(fakeLinkToken);
    }
  } finally { await close(); }
});

it('does not forward the web pairing card or its code into Codex via quotes', async () => {
  const web = webPairing();
  const {msg,dm,close} = await privateRemoteContext(web);
  try {
    await msg('网页');
    const card = io.send.mock.calls[0]?.[1].card;
    const fallback = structuredClone(card);
    delete fallback.body.elements[1].behaviors;
    const ordinary = {schema:'2.0', body:{elements:[{tag:'plain_text',content:'查看编号 ' + fakeLinkToken}]}};
    for (const entry of [card, fallback, ordinary]) {
      io.rawClient.im.v1.message.get = async () => ({data:{items:[{
        chat_id:dm, message_id:'om_card', msg_type:'interactive', sender:{id:'ou_example'},
        body:{content:JSON.stringify(entry)},
      }]}});
      const quote = await fetchQuotedContext(io as any, 'om_card', dm);
      if (entry === ordinary) expect(quote?.content).toContain('查看编号 ' + fakeLinkToken);
      else expect(quote).toBeUndefined();
    }
  } finally { await close(); }
});

it('continues a paired web turn on the same Mac session only after the owner approves its exact card', async () => {
  const web = webPairing();
  const {msg, dm, owner, mobile, taskStore, localRun, run, sessions, handlers, close} = await privateRemoteContext(web);
  const cwd = PROJECT_ROOTS[0]!, project = routeToken(cwd), session = 't-desktop';
  const prompt = '继续原会话', requestId = 'approve-desktop', cardMessage = 'om_desktop_approval';
  const call = (action: string, data: Record<string, unknown> = {}) =>
    mobile!.handle(dm, 'om_pair', action, data, () => !web.revoke.mock.calls.length);
  routeAgent.mockImplementation(local => ({
    ...local, listSessions:async () => [{cwd,threadId:session,status:'idle',preview:'',updatedAt:1}],
  }));
  const create = vi.fn().mockResolvedValue({data:{card_id:'card_desktop'}});
  const deliver = vi.fn().mockResolvedValue({data:{message_id:cardMessage}});
  io.rawClient.cardkit = {v1:{card:{create, update:vi.fn().mockResolvedValue({code:0})}}};
  io.rawClient.im.v1.message.create = deliver;
  let accept!: () => void, complete!: () => void, desktopRunning = false;
  const approved = new Promise<void>(resolve => { accept = resolve; });
  const answer = new Promise<void>(resolve => { complete = resolve; });
  const respondToUi = vi.fn(() => { accept(); return true; });
  const stop = vi.fn(async () => { accept(); complete(); });
  localRun.mockImplementation((options: AgentRunOptions) => ({
    events: (async function* () {
      yield {type:'system',sessionId:options.sessionId,cwd:options.cwd};
      yield {type:'ui_request',request:{
        method:'approval',id:requestId,title:'原会话已在 Mac 上打开',message:options.prompt,
        decisions:['accept','decline'],approvalScope:'desktop',
      }};
      await approved;
      desktopRunning = true;
      yield {type:'ui_status',status:{key:'Mac 接续',text:'等待 Mac 接收'}};
      yield {type:'ui_status',status:{key:'Mac 轮次',text:'matched-turn'}};
      yield {type:'ui_status',status:{key:'Mac 接续',text:'Mac 正在处理'}};
      await answer;
      yield {type:'text',delta:'原会话的回复'};
      yield {type:'done',sessionId:options.sessionId};
    })(),
    get desktopRunning() { return desktopRunning; },
    respondToUi, stop, waitForExit:async () => true,
  }));
  try {
    await msg('/web', {messageId:'om_pair'});
    io.send.mockClear();
    const {job} = await call('send', {project,session,prompt,requestId:'send-local'});
    await vi.waitFor(async () => expect((await call('activity')).job).toMatchObject({
      id:job!.id, session, waiting:true, status:expect.stringContaining('交给 Mac 继续'), finished:false,
    }));
    expect(taskStore.latestForScope(dm)).toMatchObject({createdBy:owner, cwd, codexThreadId:session, status:'waiting_approval'});
    expect(localRun).toHaveBeenCalledOnce();
    const options: AgentRunOptions = localRun.mock.calls[0]![0];
    expect(options).toMatchObject({cwd, sessionId:session, prompt});
    expect(options.desktopContinuation?.current()).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({data:expect.objectContaining({receive_id:dm})}));
    const card = JSON.parse(create.mock.calls[0]![0].data.data);
    const buttons = cardElements(card).filter(e => e.tag === 'button');
    expect(buttons.map(b => b.text.content)).toEqual(['交给 Mac 继续','拒绝']);
    expect(JSON.stringify(card)).toContain('完全访问');
    const value = buttons[0].behaviors[0].value;
    const press = (openId = owner, messageId = cardMessage, override = {}) => handlers.cardAction({
      chatId:dm, messageId, operator:{openId}, action:{tag:'button',value:{...value,...override}},
    });
    await press('ou_other');
    await press(owner, 'om_pair');
    await press(owner, cardMessage, {requestId:'stale'});
    await press(owner, cardMessage, {action:'acceptForSession'});
    expect(respondToUi).not.toHaveBeenCalled();
    await press();
    await press();
    expect(respondToUi).toHaveBeenCalledExactlyOnceWith(requestId, {decision:'accept'});
    await vi.waitFor(async () => expect((await call('activity')).job).toMatchObject({
      id:job!.id, session, desktop:true, turnId:'matched-turn', waiting:false, finished:false, status:'Mac 正在处理',
    }));
    expect(taskStore.latestForScope(dm)).toMatchObject({status:'running',stage:'Mac 正在处理'});
    await expect(call('stop',{id:job!.id})).rejects.toThrow(/Mac/);
    expect(stop).not.toHaveBeenCalled();
    expect(options.desktopContinuation?.current()).toBe(true);
    complete();
    await vi.waitFor(async () => expect((await call('activity')).job).toMatchObject({
      id:job!.id, session, turnId:'matched-turn', finished:true, reply:'原会话的回复',
    }));
    expect(options.desktopContinuation?.current()).toBe(false);
    expect(sessions.resumeFor(dm,cwd)).toBe(session);
    expect(taskStore.latestForScope(dm)).toMatchObject({status:'succeeded',codexThreadId:session});
    expect(taskStore.list()).toHaveLength(1);
    expect(io.send).not.toHaveBeenCalled();
  } finally { accept(); complete(); await close(); }
});

it('runs a paired web turn on its SSH host and sends only the standalone approval to Feishu', async () => {
  const web = webPairing();
  const {msg, dm, owner, mobile, first, taskStore, localRun, workspaces, sessions, handlers, close} =
    await privateRemoteContext(web);
  const project = routeToken(first.cwd), session = 't-remote', model = 'demo-model', effort = 'low';
  const request = {project, session, model, effort, prompt:'Check the project', requestId:'send-1'};
  const call = (action: string, data: Record<string, unknown> = {}, chat = dm) =>
    mobile!.handle(chat, 'om_pair', action, data, () => !web.revoke.mock.calls.length);
  const create = vi.fn().mockResolvedValue({data:{card_id:'card_web'}});
  const update = vi.fn().mockResolvedValue({code:0});
  const deliver = vi.fn().mockResolvedValue({data:{message_id:'om_web_approval'}});
  const reply = vi.fn();
  io.rawClient.cardkit = {v1:{card:{create, update}}};
  Object.assign(io.rawClient.im.v1.message, {create:deliver, reply});
  let release!: () => void;
  const approval = new Promise<void>(resolve => { release = resolve; });
  const respondToUi = vi.fn(() => { release(); return true; });
  const run = vi.fn((options: AgentRunOptions) => ({
    events: (async function* () {
      yield {type:'system',sessionId:options.sessionId,cwd:options.cwd};
      yield {type:'ui_request',request:{
        method:'approval',id:'request-web',title:'确认命令',message:'pwd',decisions:['accept','decline'],
      }};
      await approval;
      yield {type:'text',delta:'Project checked'};
      yield {type:'done'};
    })(),
    respondToUi, stop:async () => release(), waitForExit:async () => true,
  }));
  routeAgent.mockImplementation(() => ({
    run, listModels:async () => [{model,efforts:[effort]}],
    listSessions:async () => [{cwd:first.cwd,threadId:session,status:'idle',preview:'',updatedAt:1}],
  }));
  try {
    await msg('/web', {messageId:'om_pair'});
    expect(web.pair).toHaveBeenCalledExactlyOnceWith(dm, 'om_pair');
    io.send.mockClear();
    await expect(call('send', request, 'oc_other')).rejects.toThrow('重新配对');
    await expect(call('send', {...request, effort:'unavailable'})).rejects.toThrow('模型');
    await expect(call('send', {...request, session:'unknown'})).rejects.toThrow('会话');
    expect(taskStore.list()).toHaveLength(0);
    const {job} = await call('send', request);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
    const task = taskStore.latestForScope(dm)!;
    expect(task).toMatchObject({createdBy:owner, scope:dm, chatId:dm, projectKey:first.projectKey,
      cwd:first.cwd, codexThreadId:session, status:'waiting_approval'});
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      cwd:first.cwd, sessionId:session, prompt:request.prompt, model, effort, clientUserMessageId:task.taskId,
    }));
    expect(run.mock.calls[0]![0].desktopContinuation).toBeUndefined();
    expect(workspaces.remoteEnabled(dm,first.cwd)).toBe(true);
    expect(sessions.resumeFor(dm,first.cwd)).toBe(session);
    const waiting = (await call('activity')).job;
    expect(waiting).toMatchObject({id:job!.id, project, session, waiting:true, finished:false});
    expect(JSON.stringify(waiting)).not.toContain('pwd');
    await expect(call('send', {...request,requestId:'while-busy'})).rejects.toThrow();
    expect(deliver).toHaveBeenCalledWith({
      params:{receive_id_type:'chat_id'}, data:{receive_id:dm,msg_type:'interactive',
        content:JSON.stringify({type:'card',data:{card_id:'card_web'}})},
    });
    const card = JSON.parse(create.mock.calls[0]![0].data.data);
    expect(card.body.elements[0].text.content).toContain(first.hostId);
    const value = card.body.elements.at(-1).columns[0].elements[0].behaviors[0].value;
    const press = (openId=owner, messageId='om_web_approval') => handlers.cardAction({
      chatId:dm, messageId, operator:{openId}, action:{tag:'button',value},
    });
    await press('ou_other');
    await press(owner, 'om_pair');
    expect(respondToUi).not.toHaveBeenCalled();
    await press();
    await press();
    expect(respondToUi).toHaveBeenCalledExactlyOnceWith('request-web', {decision:'accept'});
    expect(update).toHaveBeenCalledOnce();
    await vi.waitFor(async () => expect((await call('activity')).job).toMatchObject({
      id:job!.id, waiting:false, finished:true, reply:'Project checked',
    }));
    expect(taskStore.latestForScope(dm)?.status).toBe('succeeded');
    await expect(call('send', request)).rejects.toThrow('已收到');
    expect(taskStore.list()).toHaveLength(1);
    expect(run).toHaveBeenCalledOnce();
    expect(localRun).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledOnce();
    expect(reply).not.toHaveBeenCalled();
    expect(io.send).not.toHaveBeenCalled();
    expect(io.updateCard).not.toHaveBeenCalled();
  } finally { release(); await close(); }
});

it('dispatches an owner-selected remote session or new text turn only to its own host',async()=>{
  const {msg,click,first,other,owner,dm,workspaces,sessions,taskStore,localRun,run,settle,close}=await privateRemoteContext();
  try {
    await msg('项目 '+first.hostId);
    await click('project.work',routeToken(first.cwd),'ou_not_owner');
    expect(workspaces.remoteEnabled(dm,first.cwd)).toBe(false);
    await msg('/use 1');
    expect(workspaces.remoteEnabled(dm,first.cwd)).toBe(true);
    await msg('/resume 1');
    expect(sessions.resumeFor(dm,first.cwd)).toBe('t-remote');
    await msg('other',{senderId:'ou_unknown'});
    await msg('different chat',{chatId:'oc_elsewhere'});
    await msg('group',{chatId:'oc_group',chatType:'group'});
    await msg('quoted',{replyToMessageId:'om_local'});
    await msg('file',{resources:[{type:'file',fileKey:'key'}]});
    await msg('local card',{rawContentType:'interactive'});
    expect(taskStore.list()).toHaveLength(0);
    await msg('continue remote');
    await vi.waitFor(()=>expect(run).toHaveBeenCalledTimes(1),{timeout:2200});
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      cwd:first.cwd,sessionId:'t-remote',prompt:'continue remote',imagePaths:[],
    });
    expect(taskStore.latestForScope(dm)).toMatchObject({
      projectKey:first.projectKey,createdBy:owner,cwd:first.cwd,codexThreadId:'t-remote',
    });
    await msg('/new');
    expect(sessions.getRaw(dm)).toBeUndefined();
    await msg('new remote task');
    await vi.waitFor(()=>expect(run).toHaveBeenCalledTimes(2),{timeout:2200});
    expect(run.mock.calls[1]?.[0]).toMatchObject({cwd:first.cwd,prompt:'new remote task',sessionId:undefined});
    expect(sessions.resumeFor(dm,first.cwd)).toBe('t-created');

    await msg('recalled grant');
    workspaces.setCwd(dm,first.cwd);
    workspaces.enableRemote(dm,first.cwd);
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
    await msg('deleted project');
    refresh.mockReturnValue(false);
    await settle();
    refresh.mockReturnValue(true);
    expect(run).toHaveBeenCalledTimes(2);
    await msg('wrong session');
    sessions.set(dm,'t-other',first.cwd);
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
    await msg('switched host');
    workspaces.selectHost(dm,other.hostId!);
    workspaces.setCwd(dm,other.cwd);
    workspaces.enableRemote(dm,other.cwd);
    sessions.set(dm,'t-other',other.cwd);
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
    expect(localRun).not.toHaveBeenCalled();
    expect(taskStore.list()).toHaveLength(2);
    await click('remote.action',routeToken(first.cwd)+' session.open t-remote');
    expect(sessions.resumeFor(dm,other.cwd)).toBe('t-other');
    routeAgent.mockImplementationOnce(()=>{throw new Error('offline');});
    await msg('unavailable agent');
    await settle();
    expect(taskStore.latestForScope(dm)).toMatchObject({status:'failed',cwd:other.cwd});
    expect(run).toHaveBeenCalledTimes(2);
    expect(localRun).not.toHaveBeenCalled();
  } finally { await close(); }
},13_000);

it('keeps each Feishu answer in one message and its model preferences separate from paired web turns', async () => {
  const web = webPairing();
  const {msg, click, dm, owner, mobile, first, handlers, workspaces, sessions, taskStore, close} = await privateRemoteContext(web);
  const project = routeToken(first.cwd);
  const session = 't-remote';
  const history = vi.fn(async () => ({
    cwd:first.cwd, threadId:session, status:'idle', updatedAt:1, turns:[],
  }));
  const run = vi.fn((options:AgentRunOptions) => ({
    events:(async function* () {
      yield {type:'system', sessionId:session, cwd:first.cwd};
      options.onTurnDiff?.('diff --git a/file b/file\n@@ -1 +1 @@\n-previous\n+updated');
      yield {type:'text', delta:'Tests passed'};
      yield {type:'done'};
    })(), stop:vi.fn(), waitForExit:async () => true,
  }));
  routeAgent.mockImplementation(() => ({
    run, readHistory:history,
    listModels:async () => [{model:'sample-model',displayName:'Sample',efforts:['low', 'high']}],
    listSessions:async () => [{cwd:first.cwd,threadId:session,status:'idle',preview:'',updatedAt:1}],
  }));
  const press = async (card:any, id:string, label:string, who=owner) => {
    const el = cardElements(card).find(el => el.tag === 'button' && el.text.content.startsWith(label));
    expect(el, 'button ' + label).toBeDefined();
    await handlers.cardAction({chatId:dm,messageId:id,operator:{openId:who},
      action:{tag:'button',value:el.behaviors[0].value}});
  };
  const lastSent = () => io.send.mock.calls.at(-1)![1].card;
  const lastId = async () => (await io.send.mock.results.at(-1)!.value).messageId;
  const edited = () => io.updateCard.mock.calls.at(-1)![1];
  try {
    await msg('项目 '+first.hostId);
    await click('project.work',project);
    io.send.mockClear(); io.updateCard.mockClear();
    await msg('check this project');
    await vi.waitFor(() => expect(taskStore.latestForScope(dm)?.status).toBe('succeeded'), {timeout:2200});
    const reply = await lastId();
    expect(io.send).toHaveBeenCalledOnce();
    expect(JSON.stringify(lastSent())).toContain('task.stop');
    expect(history).not.toHaveBeenCalled();
    expect(io.updateCard.mock.calls.at(-1)?.[0]).toBe(reply);
    expect(JSON.stringify(edited())).toContain('Tests passed');
    expect(JSON.stringify(edited())).not.toContain('+updated');
    await press(edited(), reply, '查看改动');
    expect(JSON.stringify(edited())).toContain('+updated');
    await press(edited(), reply, '返回回答');
    expect(JSON.stringify(edited())).toContain('Tests passed');
    await press(edited(), reply, '更多');
    const menu = lastSent(), menuId = await lastId();
    expect(menuId).not.toBe(reply);
    await press(menu, menuId, '新会话', 'ou_other');
    expect(sessions.resumeFor(dm, first.cwd)).toBe(session);
    await press(menu, menuId, '模型设置');
    await press(edited(), menuId, 'Sample');
    await press(edited(), menuId, '高');
    expect(io.updateCard.mock.calls.at(-1)?.[0]).toBe(menuId);
    expect(JSON.stringify(edited())).toContain('Sample · 高');
    expect(web.pair).not.toHaveBeenCalled();
    await msg('second question');
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2), {timeout:2200});
    expect(run.mock.calls[1]?.[0]).toMatchObject({sessionId:session, model:'sample-model', effort:'high'});
    const answer = edited(), answerId = await lastId();
    await press(answer, answerId, '新建');
    expect(sessions.resumeFor(dm,first.cwd)).toBeUndefined();
    expect(workspaces.remoteEnabled(dm,first.cwd)).toBe(true);
    await msg('网页', {messageId:'om_pair'});
    const count = io.send.mock.calls.length;
    await mobile!.handle(dm,'om_pair','send',{project,session,prompt:'web only',requestId:'web-1'},()=>true);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    expect(run.mock.calls[2]?.[0].model).toBeUndefined();
    expect(run.mock.calls[2]?.[0].effort).toBeUndefined();
    expect(io.send).toHaveBeenCalledTimes(count);
    await press(answer, answerId, '新建');
    expect(sessions.resumeFor(dm,first.cwd)).toBe(session);
    expect(io.send.mock.calls.at(-1)![1].markdown).toContain('过期');
  } finally { await close(); }
}, 9000);

it('offers a picker on first contact without saving the message as a future turn', async () => {
  const {msg, taskStore, workspaces, dm, localRun, run, settle, close} = await privateRemoteContext();
  try {
    await msg('please review');
    const content = JSON.stringify(io.send.mock.calls.at(-1)![1].card);
    expect(content).toContain('panel.host');
    expect(content).toContain('请重新发送');
    expect(content).not.toContain('please review');
    workspaces.setCwd(dm,PROJECT_ROOTS[0]!);
    await settle();
    expect(taskStore.list()).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
    expect(localRun).not.toHaveBeenCalled();
  } finally { await close(); }
});

it('binds DM menu actions to the current selection, message and revision', async () => {
  const {msg, dm, owner, handlers, workspaces, sessions, localRun, run, close} = await privateRemoteContext();
  const cwd = PROJECT_ROOTS[0]!;
  const menu = async () => {
    await msg('菜单');
    const card = io.send.mock.calls.at(-1)![1].card;
    const messageId = (await io.send.mock.results.at(-1)!.value).messageId;
    return (action:string, id=messageId) => handlers.cardAction({
      chatId:dm, messageId:id, operator:{openId:owner},
      action:{tag:'button', value:cardElements(card).find(el => el.text?.content===action).behaviors[0].value},
    });
  };
  try {
    workspaces.setCwd(dm, cwd);
    sessions.set(dm,'original',cwd);
    const old = await menu();
    const current = await menu();
    await old('新会话');
    await current('新会话','om_unrelated');
    expect(sessions.resumeFor(dm,cwd)).toBe('original');
    workspaces.setCwd(dm,cwd);
    await current('新会话');
    expect(sessions.resumeFor(dm,cwd)).toBe('original');
    const choose = await menu();
    await choose('切换会话');
    expect(workspaces.isBrowsing(dm)).toBe(true);
    expect(sessions.resumeFor(dm,cwd)).toBeUndefined();
    expect(JSON.stringify(io.updateCard.mock.calls.at(-1))).toContain('panel.create');
    await choose('新会话');
    expect(workspaces.isBrowsing(dm)).toBe(true);
    expect(localRun).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  } finally { await close(); }
});

it('binds owner steering and stop to the current active remote task',async()=>{
  const {msg,click,handlers,owner,first,dm,workspaces,sessions,taskStore,localRun,close}=await privateRemoteContext();
  let release!:()=>void;
  const block=new Promise<void>(resolve=>{release=resolve;});
  const stop=vi.fn(async()=>{release();});
  const submitPrompt=vi.fn(async()=>true);
  try {
    await msg('项目 '+first.hostId);
    await click('project.work',routeToken(first.cwd));
    expect(workspaces.remoteEnabled(dm,first.cwd)).toBe(true);
    routeAgent.mockImplementationOnce(()=>({run:()=>({
      events:(async function*(){
        yield {type:'system',sessionId:'t-running',cwd:first.cwd};
        await block;
        yield {type:'done'};
      })(),stop,submitPrompt,waitForExit:async()=>true,
    })}));
    await msg('work');
    await vi.waitFor(()=>expect(sessions.resumeFor(dm,first.cwd)).toBe('t-running'),{timeout:2200});
    const id=taskStore.latestForScope(dm)!.taskId;
    expect(JSON.stringify(io.send.mock.calls)).toContain(JSON.stringify({cmd:'task.stop',arg:id}));
    const progressId = (await io.send.mock.results.at(-1)!.value).messageId;
    await msg('! from stranger',{senderId:'ou_other'});
    await msg('! attachment',{resources:[{type:'image',fileKey:'image'}]});
    expect(submitPrompt).not.toHaveBeenCalled();
    const count = io.send.mock.calls.length;
    await msg('先只运行测试');
    expect(submitPrompt).toHaveBeenCalledWith('steer','先只运行测试',undefined,undefined);
    await msg('! clarify');
    expect(submitPrompt).toHaveBeenCalledTimes(2);
    expect(submitPrompt).toHaveBeenCalledWith('steer','! clarify',undefined,undefined);
    await click('task.stop','task_stale');
    await click('task.stop',id,'ou_other');
    expect(stop).not.toHaveBeenCalled();
    expect(io.send).toHaveBeenCalledTimes(count);
    await handlers.cardAction({chatId:dm,messageId:progressId,operator:{openId:owner},
      action:{tag:'button',value:{cmd:'task.stop',arg:id}}});
    expect(stop).toHaveBeenCalled();
    await vi.waitFor(()=>expect(taskStore.get(id)?.status).toBe('cancelled'));
    const edits = io.updateCard.mock.calls.filter(([messageId]) => messageId === progressId);
    expect(JSON.stringify(edits.at(-1))).toContain('已补充 2 条');
    expect(JSON.stringify(edits.at(-1))).toContain('已请求停止');
    expect(JSON.stringify(edits)).not.toContain('返回任务');
    expect(taskStore.list()).toHaveLength(1);
    expect(localRun).not.toHaveBeenCalled();
  } finally {release();await close();}
  expect(workspaces.remoteEnabled(dm,first.cwd)).toBe(false);
});

it('refuses mismatched remote system events and cancels approvals that cannot reach the owner',async()=>{
  const {msg,first,other,dm,sessions,taskStore,localRun,close}=await privateRemoteContext();
  const stop=vi.fn(async()=>{});
  const respondToUi=vi.fn(()=>true);
  try {
    await msg('项目 '+first.hostId);
    await msg('/use 1');
    await msg('/resume 1');
    routeAgent.mockImplementationOnce(()=>({run:()=>({
      events:(async function*(){
        yield {type:'system',sessionId:'t-bad',cwd:other.cwd};
        yield {type:'done'};
      })(),stop,waitForExit:async()=>true,
    })}));
    await msg('check bad result');
    await vi.waitFor(()=>expect(taskStore.latestForScope(dm)?.status).toBe('failed'),{timeout:2200});
    expect(stop).toHaveBeenCalled();
    expect(sessions.resumeFor(dm,first.cwd)).toBe('t-remote');
    expect(sessions.resumeFor(dm,other.cwd)).toBeUndefined();
    stop.mockClear();
    // No CardKit mock is installed, so the attempted approval delivery fails.
    routeAgent.mockImplementationOnce(()=>({run:()=>({
      events:(async function*(){
        yield {type:'system',sessionId:'t-remote',cwd:first.cwd};
        yield {type:'ui_request',request:{id:'r',method:'approval',title:'confirm',message:'check',decisions:['accept','decline']}};
        yield {type:'done'};
      })(),stop,respondToUi,waitForExit:async()=>true,
    })}));
    await msg('check failed delivery');
    await vi.waitFor(()=>expect(respondToUi).toHaveBeenCalledWith('r',{cancelled:true}),{timeout:2200});
    expect(stop).toHaveBeenCalled();
    expect(taskStore.latestForScope(dm)?.status).toBe('cancelled');
    expect(localRun).not.toHaveBeenCalled();
  } finally { await close(); }
});

async function privateGroupContext() {
  const context=await privateRemoteContext();
  const {owner,first,projectBindings,handlers,msg}=context;
  const chatId='oc_remote', threadId='omt_group', rootId='om_root';
  const info={chat_type:'private',chat_mode:'group',group_message_type:'thread',external:false,
    user_count:'1',bot_count:'1',owner_id:owner,add_member_permission:'only_owner',share_card_permission:'not_allowed'};
  await projectBindings.bindProject(first.projectKey,chatId);
  const api=io.rawClient.im.v1;
  api.chat={get:vi.fn(async()=>({code:0,data:info}))};
  const get=vi.fn(async(p:any)=>({code:0,data:{items:[{
    chat_id:chatId,message_id:p.path.message_id,root_id:rootId,thread_id:threadId,
    ...(p.path.message_id===rootId?{sender:{sender_type:'app'},msg_type:'interactive',
      body:{content:'新会话 · 11:22:00 当前位置：Codex 工作话题'}}:{}),
  }]}}));
  api.message.get=get;
  const send=(content:string,extra:Record<string,unknown>={})=>
    msg(content,{chatId,chatType:'group',threadId,rootId,replyToMessageId:rootId,...extra});
  const press=(messageId:string,value:unknown,openId=owner,eventId?:string)=>
    handlers.cardAction({messageId,chatId,operator:{openId},action:{value,tag:'button'},raw:{event_id:eventId}});
  return {...context,chatId,threadId,rootId,scope:chatId+':'+threadId,send,press,get,info,api};
}

it('creates a private server topic and resumes it with the same cwd, om root and omt thread even without DM access',async()=>{
  const {first,owner,dm,workspaces,sessions,taskStore,localRun,run,projectBindings,
    chatId,threadId,rootId,scope,send,get,close}=await privateGroupContext();
  try {
    await send('new remote topic',{messageId:rootId,replyToMessageId:undefined,rootId:undefined});
    await vi.waitFor(()=>expect(sessions.resumeFor(scope,first.cwd)).toBe('t-created'),{timeout:2200});
    expect(projectBindings.findTopic(chatId,threadId)).toMatchObject({
      chatId,topicId:threadId,rootMessageId:rootId,codexThreadId:'t-created',createdBy:owner,projectKey:first.projectKey,
    });
    expect(taskStore.latestForScope(scope)).toMatchObject({
      chatId,topicId:threadId,cwd:first.cwd,projectKey:first.projectKey,createdBy:owner,codexThreadId:'t-created',
    });
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      cwd:first.cwd,sessionId:undefined,prompt:'new remote topic',imagePaths:[],
    });
    await send('reply to the topic');
    await vi.waitFor(()=>expect(run).toHaveBeenCalledTimes(2),{timeout:2200});
    expect(run.mock.calls[1]?.[0]).toMatchObject({cwd:first.cwd,sessionId:'t-created',prompt:'reply to the topic'});
    expect(get).not.toHaveBeenCalled();
    expect(io.send.mock.calls.some(([chat,,opts])=>chat===chatId && opts?.replyInThread)).toBe(true);
    get.mockRejectedValueOnce(new Error('no thread_id'));
    await send('resolve from root',{threadId:undefined});
    await vi.waitFor(()=>expect(run).toHaveBeenCalledTimes(3),{timeout:2200});
    expect(run.mock.calls[2]?.[0]).toMatchObject({sessionId:'t-created',prompt:'resolve from root'});
    expect(workspaces.cwdFor(dm)).toBeUndefined();
    expect(sessions.getRaw(dm)).toBeUndefined();
    expect(localRun).not.toHaveBeenCalled();
  } finally {await close();}
},9000);

it('keeps explicit existing bindings and legacy root bindings separate from new topics and rejects conflicts',async()=>{
  const {first,owner,localRun,run,taskStore,projectBindings,chatId,threadId,rootId,scope,send,settle,close}=await privateGroupContext();
  try {
    await projectBindings.bindTopic({chatId,topicId:rootId,projectKey:first.projectKey,codexThreadId:'t-existing',createdBy:owner,updatedAt:1});
    await send('old root binding');
    await vi.waitFor(()=>expect(run).toHaveBeenCalledTimes(1),{timeout:2200});
    expect(run.mock.calls[0]?.[0]).toMatchObject({sessionId:'t-existing',cwd:first.cwd});
    await projectBindings.bindTopic({chatId,topicId:threadId,projectKey:first.projectKey,codexThreadId:'t-conflict',createdBy:owner,updatedAt:2});
    await send('conflict');
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(localRun).not.toHaveBeenCalled();
    expect(taskStore.latestForScope(scope)?.codexThreadId).toBe('t-existing');
  } finally {await close();}
});

it('drops unauthorized group senders, attachments, stale projects, changed members and changed sessions before dispatch',async()=>{
  const {first,other,owner,taskStore,sessions,localRun,run,projectBindings,chatId,threadId,scope,send,info,settle,close}=await privateGroupContext();
  try {
    await send('fake owner',{senderId:'ou_stranger'});
    await send('fake direct',{chatType:'p2p'});
    await send('attachment',{resources:[{type:'image',fileKey:'file'}]});
    await send('interactive',{rawContentType:'interactive'});
    sessions.set(scope,'orphan',other.cwd);
    await send('no orphan resume');
    sessions.clear(scope);
    await settle();
    expect(taskStore.list()).toHaveLength(0);
    await send('change membership while queued');
    info.user_count='2';
    await settle();
    info.user_count='1';
    await send('change project while queued');
    refresh.mockReturnValue(false);
    await settle();
    refresh.mockReturnValue(true);
    await send('rebound topic');
    await projectBindings.bindTopic({chatId,topicId:threadId,projectKey:first.projectKey,codexThreadId:'rebound',createdBy:owner,updatedAt:1});
    await settle();
    await projectBindings.clearTopic(chatId,threadId);
    await projectBindings.bindTopic({chatId,topicId:threadId,projectKey:other.projectKey,codexThreadId:'other',createdBy:owner,updatedAt:1});
    await send('other server topic');
    await projectBindings.clearTopic(chatId,threadId);
    await projectBindings.bindTopic({chatId,topicId:threadId,projectKey:first.projectKey,codexThreadId:'other',createdBy:'ou_stranger',updatedAt:1});
    await send('wrong creator');
    await settle();
    expect(taskStore.list()).toHaveLength(0);
    expect(localRun).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  } finally {await close();}
},9000);

it('uses the real DM card callback only once for its live owner, session and approval', async () => {
  const {msg, first, owner, dm, sessions, workspaces, handlers, taskStore, close} = await privateRemoteContext();
  let release!: () => void;
  const block = new Promise<void>(resolve => { release = resolve; });
  const respondToUi = vi.fn(() => true).mockReturnValueOnce(false);
  const cards: any[] = [];
  const update = vi.fn(async () => ({code: 0}));
  io.rawClient.cardkit = {v1: {card: {update, create: async (p: any) => {
    cards.push(JSON.parse(p.data.data));
    return {data: {card_id: 'card_dm_' + cards.length}};
  }}}};
  io.rawClient.im.v1.message.reply = async () => ({data: {message_id: 'om_dm_' + cards.length}});
  const request = {method: 'approval', title: 'Codex · 运行命令', message: 'pwd', decisions: ['accept', 'decline']};
  const press = (n: number, changes = {}, openId = owner) => {
    const row = cards[n - 1].body.elements.at(-1);
    const value = row.columns[0].elements[0].behaviors[0].value;
    return handlers.cardAction({
      chatId: dm, messageId: 'om_dm_' + n, operator: {openId}, action: {tag: 'button', value: {...value, ...changes}},
    });
  };
  try {
    await msg('项目 ' + first.hostId);
    await msg('/use 1');
    routeAgent.mockImplementationOnce(() => ({run: () => ({
      events: (async function*() {
        yield {type: 'system', sessionId: 't-new', cwd: first.cwd};
        yield {type: 'ui_request', request: {...request, id: 'r-old'}};
        yield {type: 'ui_cancel', targetId: 'r-old'};
        yield {type: 'ui_request', request: {...request, id: 'r-current'}};
        yield {type: 'ui_request', request: {...request, id: 'r-other'}};
        await block;
        yield {type: 'done'};
      })(), respondToUi, stop: async () => { release(); }, waitForExit: async () => true,
    })}));
    await msg('test approval in a new conversation');
    await vi.waitFor(() => expect(cards).toHaveLength(3), {timeout: 2200});
    expect(cards[1].body.elements[0].text.content).toBe('【' + first.hostId + '】' + request.title);
    expect(taskStore.latestForScope(dm)?.status).toBe('waiting_approval');
    expect(sessions.resumeFor(dm, first.cwd)).toBe('t-new');
    expect(update).toHaveBeenCalledTimes(1);
    await press(1);
    await press(2, {}, 'ou_other');
    await press(2, {action: 'acceptForSession'});
    await press(2, {method: 'confirm', action: 'confirm'});
    await press(2, {requestId: 'r-other'});
    sessions.set(dm, 't-different', first.cwd);
    await press(2);
    sessions.set(dm, 't-new', first.cwd);
    expect(respondToUi).not.toHaveBeenCalled();
    // The adapter can reject a choice that Codex did not offer.
    await press(2, {action: 'decline'});
    expect(respondToUi).toHaveBeenCalledWith('r-current', {decision: 'decline'});
    expect(update).toHaveBeenCalledTimes(1);
    await press(2);
    await press(2);
    expect(respondToUi).toHaveBeenCalledTimes(2);
    expect(respondToUi).toHaveBeenLastCalledWith('r-current', {decision: 'accept'});
    expect(update).toHaveBeenCalledTimes(2);
    // Re-enabling the same project does not revalidate an earlier approval.
    workspaces.enableRemote(dm, first.cwd);
    await press(3);
    expect(respondToUi).toHaveBeenCalledTimes(2);
  } finally { release(); await close(); }
});

it('accepts approvals and stop only from the current owner, task card, project and topic',async()=>{
  const {first,owner,taskStore,localRun,chatId,threadId,rootId,scope,send,press,get,info,api,close}=await privateGroupContext();
  let release!:()=>void;
  const block=new Promise<void>(resolve=>{release=resolve;});
  const stop=vi.fn(async()=>{release();});
  const submitPrompt=vi.fn(async()=>true);
  const respondToUi=vi.fn(()=>true);
  const create=vi.fn(async()=>({data:{card_id:'card_ui'}}));
  const reply=vi.fn(async()=>({data:{message_id:'om_ui'}}));
  io.rawClient.cardkit={v1:{card:{create,update:vi.fn(async()=>({code:0}))}}};
  api.message.reply=reply;
  routeAgent.mockImplementationOnce(()=>({run:()=>({
    events:(async function*(){
      yield {type:'system',sessionId:'t-active',cwd:first.cwd};
      yield {type:'ui_request',request:{id:'r',method:'approval',title:'confirm',message:'check',decisions:['accept','decline']}};
      await block;
      yield {type:'done'};
    })(),stop,submitPrompt,respondToUi,waitForExit:async()=>true,
  })}));
  try {
    await send('start task');
    await vi.waitFor(()=>expect(reply).toHaveBeenCalled(),{timeout:2200});
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({reply_in_thread:true})}));
    const task=taskStore.latestForScope(scope)!;
    const approve={__omp_ui:true,scope,requestId:'r',method:'approval',action:'accept'};
    const halt={cmd:'task.stop',arg:task.taskId};
    await press('om_ui',approve,'ou_stranger');
    await press('om_other',approve);
    await press('om_ui',{...approve,scope:chatId+':'+rootId});
    await press('om_ui',{...approve,requestId:'stale'});
    get.mockResolvedValueOnce({code:0,data:{items:[{chat_id:chatId,message_id:'om_ui',root_id:'om_other',thread_id:'omt_other'}]}});
    await press('om_ui',approve);
    info.user_count='2';
    await press('om_ui',approve);
    info.user_count='1';
    expect(respondToUi).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({code:0,data:{items:[{chat_id:chatId,message_id:'om_ui',root_id:rootId,thread_id:''}]}});
    await press('om_ui',approve,owner,'first');
    await press('om_ui',approve,owner,'first');
    await press('om_ui',approve,owner,'second');
    expect(respondToUi).toHaveBeenCalledTimes(1);
    expect(respondToUi).toHaveBeenCalledWith('r',{decision:'accept'});
    taskStore.update(task.taskId,{status:'running'});
    await send('! one correction');
    expect(submitPrompt).toHaveBeenCalledWith('steer','! one correction',undefined,undefined);
    await send('! wrong scope',{threadId:'omt_wrong',rootId:'om_wrong'});
    expect(submitPrompt).toHaveBeenCalledTimes(1);
    await press('om_progress',{cmd:'stop'});
    await press('om_progress',{...halt,arg:'stale'});
    get.mockResolvedValueOnce({code:0,data:{items:[{chat_id:chatId,message_id:'om_progress',root_id:'om_other',thread_id:'omt_other'}]}});
    await press('om_progress',halt);
    expect(stop).not.toHaveBeenCalled();
    await press('om_progress',halt);
    await vi.waitFor(()=>expect(stop).toHaveBeenCalled());
    expect(task.topicId).toBe(threadId);
    expect(localRun).not.toHaveBeenCalled();
  } finally {release();await close();}
});

it('permits repeat navigation while retaining long-lived SDK deduplication for IMs, approvals and task stops',async()=>{
  const opts={namespace:'channel:seen'};
  const prefix='card:om_msg:ou_me:button|||';
  const nav=[prefix+'{"cmd":"sessions"}',prefix+'{"cmd":"sessions.page","arg":"1"}',
    prefix+'{"cmd":"dm.reply","arg":"id more"}',prefix+'{"cmd":"dm.menu","arg":"id model"}',
    prefix+'{"cmd":"model.select","arg":"id:1"}',
    prefix+'{"cmd":"new"}',prefix+'{"cmd":"remote.action","arg":"token new"}',
    prefix+'{"cmd":"panel.work"}',prefix+'{"cmd":"panel.preview"}',
    ...['chat','create','page','switch','retry','sessions','manage','picker']
      .map(action=>prefix+JSON.stringify({cmd:'panel.'+action})),
    'card:om_msg:ou_me:select_static|panel_host|rev:host|""'];
  const blocked=['om_msg',prefix+'{"cmd":"panel.group"}',prefix+'{"cmd":"task.stop","arg":"running"}',prefix+'{"__omp_ui":true,"action":"accept"}'];
  vi.useFakeTimers();
  try {
    for (const key of [...nav,...blocked]) {
      await channelCache.set(key,'1',Date.now()+750,opts);
      expect(await channelCache.get(key,opts)).toBe('1');
    }
    vi.advanceTimersByTime(1_000);
    for (const key of nav) expect(await channelCache.get(key,opts)).toBeUndefined();
    for (const key of blocked) expect(await channelCache.get(key,opts)).toBe('1');
  } finally {vi.useRealTimers();}
});

it('opens the real remote session picker action, binds its new group topic, and resumes the selected server session',async()=>{
  const {send,press,first,dm,scope,threadId,chatId,projectBindings,workspaces,sessions,localRun,run,get,close}=await privateGroupContext();
  try {
    get.mockImplementation(async({path:{message_id}}:any)=>({code:0,data:{items:[{
      chat_id:chatId,message_id,root_id:'',thread_id:message_id==='om_home'?'omt_home':threadId,
    }]}}));
    await press('om_home',{cmd:'sessions'},undefined,'click-one');
    const firstCount=io.send.mock.calls.length;
    expect(firstCount).toBeGreaterThan(0);
    await press('om_home',{cmd:'sessions'},undefined,'click-one');
    expect(io.send.mock.calls.length).toBe(firstCount);
    await press('om_home',{cmd:'sessions'},undefined,'click-two');
    expect(io.send.mock.calls.length).toBe(firstCount+1);
    const picker=io.send.mock.calls.at(-1)?.[1]?.card;
    const menuId=(await io.send.mock.results.at(-1)?.value).messageId;
    const resume=picker.elements.flatMap((item:any)=>item.actions??[])
      .find((button:any)=>button.text?.content==='继续此会话').value;
    expect(resume).toMatchObject({cmd:'remote.action',arg:routeToken(first.cwd)+' session.open t-remote'});
    await press(menuId,resume);
    const topic=projectBindings.findTopic(chatId,threadId);
    expect(topic).toMatchObject({codexThreadId:'t-remote',projectKey:first.projectKey,rootMessageId:expect.any(String)});
    await send('continue this task',{rootId:topic!.rootMessageId,replyToMessageId:topic!.rootMessageId});
    await vi.waitFor(()=>expect(sessions.resumeFor(scope,first.cwd)).toBe('t-remote'),{timeout:2200});
    expect(run.mock.calls[0]?.[0]).toMatchObject({cwd:first.cwd,sessionId:'t-remote',prompt:'continue this task'});
    expect(workspaces.remoteEnabled(dm,first.cwd)).toBe(false);
    expect(localRun).not.toHaveBeenCalled();
  } finally {await close();}
});

it('never queues idle remote steering or drops a pending request when a status command completes',async()=>{
  const {msg,first,run,taskStore,settle,close}=await privateRemoteContext();
  try {
    await msg('项目 '+first.hostId);
    await msg('/use 1');
    await msg('  ! idle correction');
    await settle();
    expect(taskStore.list()).toHaveLength(0);
    await msg('keep this request');
    await msg('/status');
    await vi.waitFor(()=>expect(run).toHaveBeenCalledTimes(1),{timeout:2200});
    expect(run.mock.calls[0]?.[0]?.prompt).toBe('keep this request');
  } finally {await close();}
});

it('does not replay idle, refused or stale local steering as a fresh task',async()=>{
  const {msg,localRun,taskStore,dm,workspaces,sessions,settle,close}=await privateRemoteContext();
  const cwd=PROJECT_ROOTS[0]!;
  let release!:()=>void;
  const block=new Promise<void>(resolve=>{release=resolve;});
  const submitPrompt=vi.fn(async()=>false);
  localRun.mockImplementation(()=>({
    events:(async function*(){yield {type:'system',sessionId:'s-local',cwd};await block;yield {type:'done'};})(),
    stop:vi.fn(async()=>release()),submitPrompt,waitForExit:async()=>true,
  }));
  try {
    workspaces.setCwd(dm,cwd);
    await msg('! idle correction');
    await settle();
    expect(localRun).not.toHaveBeenCalled();
    await msg('start');
    await vi.waitFor(()=>expect(sessions.resumeFor(dm,cwd)).toBe('s-local'),{timeout:2200});
    const task=taskStore.latestForScope(dm)!;
    await msg('! refused');
    expect(submitPrompt).toHaveBeenCalledTimes(1);
    expect(io.send.mock.calls.at(-1)?.[1]?.markdown).toContain('暂时不能接收');
    const stale=msg('! stale');
    const latest=vi.spyOn(taskStore,'latestForScope').mockReturnValue({...task,taskId:'task_changed'});
    await stale;
    latest.mockRestore();
    expect(submitPrompt).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(()=>expect(taskStore.get(task.taskId)?.status).toBe('succeeded'));
    await settle();
    expect(localRun).toHaveBeenCalledTimes(1);
    expect(taskStore.list()).toHaveLength(1);
  } finally {release();await close();}
});

it('stops a flushed group request waiting for a pool slot before it reaches a server',async()=>{
  const {send,msg,localRun,run,dm,workspaces,sessions,settle,close}=await privateGroupContext();
  const cwd=PROJECT_ROOTS[0]!;
  let release!:()=>void;
  const block=new Promise<void>(resolve=>{release=resolve;});
  localRun.mockImplementation(()=>({
    events:(async function*(){yield {type:'system',sessionId:'s-blocked',cwd};await block;yield {type:'done'};})(),
    stop:vi.fn(async()=>release()),waitForExit:async()=>true,
  }));
  try {
    workspaces.setCwd(dm,cwd);
    await msg('occupy the only slot');
    await vi.waitFor(()=>expect(sessions.resumeFor(dm,cwd)).toBe('s-blocked'),{timeout:2200});
    await send('do not start this request');
    await settle();
    await send('/stop');
    release();
    await settle();
    expect(run).not.toHaveBeenCalled();
    await send('now a fresh request');
    await vi.waitFor(()=>expect(run).toHaveBeenCalledTimes(1),{timeout:2200});
    expect(run.mock.calls[0]?.[0].prompt).toBe('now a fresh request');
  } finally {release();await close();}
},8500);

it('cancels an undeliverable local DM approval and informs the owner',async()=>{
  const {msg,localRun,dm,workspaces,taskStore,close}=await privateRemoteContext();
  const cwd=PROJECT_ROOTS[0]!;
  const stop=vi.fn(async()=>{});
  const respondToUi=vi.fn(()=>false);
  localRun.mockImplementation(()=>({
    events:(async function*(){
      yield {type:'system',sessionId:'s-local',cwd};
      yield {type:'ui_request',request:{id:'approve',method:'approval',title:'confirm',message:'check',decisions:['accept','decline']}};
      yield {type:'done'};
    })(),stop,respondToUi,waitForExit:async()=>true,
  }));
  try {
    workspaces.setCwd(dm,cwd);
    await msg('local approval');
    await vi.waitFor(()=>expect(taskStore.latestForScope(dm)?.status).toBe('cancelled'),{timeout:2200});
    expect(stop).toHaveBeenCalled();
    expect(respondToUi).toHaveBeenCalledWith('approve',{cancelled:true});
    expect(JSON.stringify(io.send.mock.calls)).toContain('未能送达审批');
  } finally {await close();}
});

it('does not start a task from an accidental reply to a group menu or a lost root',async()=>{
  const {api,chatId,rootId,threadId,send,run,localRun,taskStore,settle,close}=await privateGroupContext();
  try {
    api.message.get.mockResolvedValueOnce({code:0,data:{items:[{
      chat_id:chatId,message_id:rootId,thread_id:threadId,sender:{sender_type:'app'},
      msg_type:'interactive',body:{content:'项目工作台 · 查看会话'},
    }]}});
    await send('accidental reply');
    expect(io.send.mock.calls.at(-1)?.[1]?.markdown).toContain('未启动任务');
    api.message.get.mockRejectedValueOnce(new Error('root unavailable'));
    await send('unknown topic');
    await settle();
    expect(taskStore.list()).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
    expect(localRun).not.toHaveBeenCalled();
  } finally {await close();}
});

it('blocks replies to local DM history cards before queuing or steering, preserving ordinary quotes', async () => {
  const {msg,localRun,dm,workspaces,sessions,taskStore,settle,close} = await privateRemoteContext();
  const cwd = PROJECT_ROOTS[0]!;
  let release!: () => void;
  const block = new Promise<void>(resolve => { release = resolve; });
  const submitPrompt = vi.fn(async () => true);
  localRun.mockImplementation(() => ({
    events: (async function*() {
      yield {type:'system',sessionId:'selected',cwd};
      await block;
      yield {type:'done'};
    })(),
    stop:vi.fn(async () => release()), submitPrompt, waitForExit:async () => true,
  }));
  const get = vi.fn(async ({path:{message_id:id}}: {path:{message_id:string}}) => {
    if (id === 'om_unavailable') throw new Error('offline');
    const plain = id === 'om_plain';
    const card = id === 'om_title' ? { title:'对话历史 · Test' } :
      id === 'om_diff' ? { summary:{content:'Codex 改动'} } :
      id === 'om_reply' ? { cmd:'dm.reply' } :
      id === 'om_model' ? { cmd:'model.select' } : { cmd:'history.nav' };
    return {code:0,data:{items:[{
      chat_id:dm, message_id:id, msg_type:plain ? 'text' : 'interactive', sender:{id:'ou_example'},
      body:{content:JSON.stringify(plain ? {text:'quoted detail'} : {...card,text:'private transcript'})},
    }]}};
  });
  io.rawClient.im.v1.message.get = get;
  try {
    workspaces.setCwd(dm,cwd);
    sessions.set(dm,'selected',cwd);
    for (const replyToMessageId of ['om_history','om_title','om_unavailable','om_diff','om_reply','om_model']) {
      await msg('wrong thread',{replyToMessageId});
      expect(io.send.mock.calls.at(-1)?.[1]?.markdown).toContain('继续此会话');
    }
    await msg('normal request',{replyToMessageId:'om_plain'});
    await vi.waitFor(() => expect(localRun).toHaveBeenCalledTimes(1), {timeout:2200});
    const request = localRun.mock.calls[0]![0];
    expect(request.sessionId).toBe('selected');
    expect(request.prompt).toContain('normal request');
    expect(request.prompt).toContain('quoted detail');
    expect(request.desktopContinuation).toBeUndefined();
    expect(request.prompt).not.toMatch(/wrong thread|private transcript/);
    expect(get.mock.calls.filter(([req]) => req.path.message_id === 'om_plain')).toHaveLength(1);
    for (const text of ['! redirect', 'add work']) {
      await msg(text,{replyToMessageId:'om_history'});
      expect(io.send.mock.calls.at(-1)?.[1]?.markdown).toContain('继续此会话');
    }
    expect(submitPrompt).not.toHaveBeenCalled();
    await msg('! adjust',{replyToMessageId:'om_plain'});
    expect(submitPrompt).toHaveBeenCalledWith('steer',expect.stringContaining('quoted detail'),[],undefined);
    release();
    await settle();
    expect(localRun).toHaveBeenCalledTimes(1);
    expect(taskStore.list()).toHaveLength(1);
  } finally {release(); await close();}
});

it('keeps a bound local topic reply in its session without forwarding the history card', async () => {
  const {msg,owner,localRun,projectBindings,api,close} = await privateGroupContext();
  const chatId = 'oc_local', threadId = 'omt_local', rootId = 'om_work';
  const cwd = PROJECT_ROOTS[0]!;
  const projectKey = 'local::' + cwd;
  try {
    await projectBindings.bindProject(projectKey,chatId);
    await projectBindings.bindTopic({
      chatId,topicId:threadId,rootMessageId:rootId,projectKey,createdBy:owner,
      codexThreadId:'bound',updatedAt:1,
    });
    api.message.get = async ({path:{message_id:id}}: {path:{message_id:string}}) => ({
      code:0,data:{items:[{
        chat_id:chatId,message_id:id,msg_type:'interactive',thread_id:threadId,
        body:{content:JSON.stringify({cmd:'history.nav',text:'private transcript'})},
      }]},
    });
    localRun.mockImplementation(() => ({
      events:(async function*(){yield {type:'system',sessionId:'bound',cwd}; yield {type:'done'};})(),
      stop:vi.fn(),waitForExit:async () => true,
    }));
    await msg('normal topic request',{chatId,chatType:'group',threadId,rootId,replyToMessageId:'om_history'});
    await vi.waitFor(() => expect(localRun).toHaveBeenCalledTimes(1), {timeout:2200});
    expect(localRun.mock.calls[0]![0]).toMatchObject({cwd,sessionId:'bound',prompt:'normal topic request'});
    expect(localRun.mock.calls[0]![0].desktopContinuation).toBeUndefined();
  } finally {await close();}
});

it('keeps DM commands available during browsing and blocks text even if selection completes during intake', async () => {
  const {workspaces,dm,msg,taskStore,sessions,localRun,run,first,close} = await privateRemoteContext();
  const prompt = '请先点一个会话标题或「新会话」，再发送消息。';
  const cwd = PROJECT_ROOTS[0]!;
  try {
    workspaces.browse(dm,cwd);
    await msg('/help');
    expect(io.send.mock.calls.at(-1)?.[1]?.markdown).toContain('/sessions');
    expect(workspaces.isBrowsing(dm)).toBe(true);
    const early = msg('before choosing');
    workspaces.setReady(dm,cwd);
    await early;
    expect(io.send.mock.calls.at(-1)?.[1]?.markdown).toBe(prompt);
    expect(sessions.getRaw(dm)).toBeUndefined();

    workspaces.selectHost(dm,first.hostId!);
    workspaces.browse(dm,first.cwd);
    workspaces.enableRemote(dm,first.cwd);
    await msg('server text while browsing');
    expect(io.send.mock.calls.at(-1)?.[1]?.markdown).toBe(prompt);
    expect(taskStore.list()).toHaveLength(0);
    sessions.set(dm,'selected',first.cwd);
    workspaces.setReady(dm,first.cwd);
    await msg('intended request');
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1),{timeout:2200});
    expect(run.mock.calls[0]?.[0]).toMatchObject({cwd:first.cwd,sessionId:'selected',prompt:'intended request'});
    expect(localRun).not.toHaveBeenCalled();
  } finally {await close();}
});

it('drops queued local and remote DM text after a same-directory reselection', async () => {
  const {workspaces,dm,msg,taskStore,sessions,localRun,run,first,settle,close} = await privateRemoteContext();
  try {
    for (const project of [{cwd:PROJECT_ROOTS[0]!,hostId:'local'},first]) {
      workspaces.selectHost(dm,project.hostId!);
      workspaces.setCwd(dm,project.cwd);
      if (project === first) workspaces.enableRemote(dm,first.cwd);
      sessions.set(dm,'same-session',project.cwd);
      await msg('stale request');
      // No host, directory, grant or session id changed.
      workspaces.setReady(dm,project.cwd);
      await settle();
      expect(io.send.mock.calls.at(-1)?.[1]?.markdown).toContain('本次任务未执行');
    }
    expect(localRun).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(taskStore.list()).toHaveLength(0);
  } finally {await close();}
});

it('rechecks the DM selection after the last asynchronous project lookup before dispatch', async () => {
  const {workspaces,dm,msg,taskStore,localRun,close} = await privateRemoteContext();
  const cwd = PROJECT_ROOTS[0]!;
  const lookup = vi.spyOn(LocalProjectCatalog.prototype,'get');
  try {
    workspaces.setCwd(dm,cwd);
    await msg('queued before a round trip');
    lookup.mockImplementationOnce(async projectKey => {
      workspaces.browse(dm,PROJECT_ROOTS[1]!);
      workspaces.browse(dm,cwd);
      workspaces.setReady(dm,cwd);
      return {cwd,projectKey,name:'Demo'};
    });
    await vi.waitFor(() => expect(io.send.mock.calls.at(-1)?.[1]?.markdown).toContain('本次任务未执行'),{timeout:2200});
    expect(localRun).not.toHaveBeenCalled();
    expect(taskStore.list()).toHaveLength(0);
  } finally {lookup.mockRestore(); await close();}
});

it('accepts a search only from the current DM form and never interprets the query as work', async () => {
  const {dm, owner, msg, handlers, workspaces, sessions, run, localRun, first, close} = await privateRemoteContext();
  const listSessions = vi.fn(async (cwd:string) => [
    {cwd,status:'idle',name:'First',preview:'',threadId:'t-first',updatedAt:2},
    {cwd,status:'idle',name:'Second',preview:'/new',threadId:'t-second',updatedAt:1},
  ]);
  routeAgent.mockImplementation(() => ({ run, listSessions }));
  try {
    await msg('项目');
    const carrier = (await io.send.mock.results[0]!.value).messageId;
    const panel = () => io.updateCard.mock.calls.at(-1)?.[1] ?? io.send.mock.calls[0]![1].card;
    const click = (action:object, query?:unknown, openId=owner, messageId=carrier) => handlers.cardAction({
      chatId:dm, messageId, operator:{openId}, action,
      raw: query === undefined ? undefined : {action:{form_value:{session_query:query}}},
    });
    await click(panelChoice(panel(), 'host', first.hostId!));
    await click(panelChoice(panel(), 'project', routeToken(first.cwd)));
    const form = panel().body.elements.find((e:any) => e.tag === 'form');
    const name = form.elements[0].columns[1].elements[0].name;
    const action = {tag:'button', name};
    const before = io.updateCard.mock.calls.length;
    await click(action, '/new', 'ou_else');
    await click(action, '/new', owner, 'om_wrong');
    await click(action, ['First']);
    await click(action, '界'.repeat(81));
    await click({tag:'button',value:{cmd:'panel.search',arg:name.slice(7)}}, 'First');
    expect(io.updateCard).toHaveBeenCalledTimes(before);
    await click(action, '/new');
    await vi.waitFor(() => expect(JSON.stringify(panel())).toContain('清空筛选'), {timeout:1800});
    expect(JSON.stringify(panel())).toContain('Second');
    expect(JSON.stringify(panel())).not.toMatch(/First|t-second|\/new/);
    await click(action, 'First');
    const clear = panel().body.elements.flatMap((e:any) => e.columns?.map((c:any) => c.elements[0]) ?? [])
      .find((e:any) => e.text?.content === '清空筛选');
    await click({tag:'button',value:clear.behaviors[0].value});
    expect(JSON.stringify(panel())).toContain('First');
    expect(io.updateCard).toHaveBeenCalledTimes(before + 2);
    expect(io.updateCard.mock.calls.every(([id]) => id === carrier)).toBe(true);
    expect(io.send).toHaveBeenCalledOnce();
    expect(listSessions).toHaveBeenCalledOnce();
    expect(workspaces.remoteEnabled(dm, first.cwd)).toBe(false);
    expect(sessions.getRaw(dm)).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(localRun).not.toHaveBeenCalled();
  } finally { await close(); }
});

it('opens history on the same DM card, then sends the next text to exactly that remote session', async () => {
  const {dm, owner, msg, handlers, workspaces, run, localRun, first, close} = await privateRemoteContext();
  routeAgent.mockImplementation((_local:any,cwd:string)=>({
    run, listSessions:async()=>[{cwd,status:'idle',name:'Pick this title',preview:'',threadId:'t-remote',updatedAt:1}],
    readHistory:async(path:string,id:string)=>({cwd:path,threadId:id,status:'idle',updatedAt:1,
      turns:[{id:'one',messages:[{role:'assistant',text:'older reply'}]}]}),
  }));
  try {
    await msg('项目');
    const carrier=(await io.send.mock.results.at(-1)!.value).messageId;
    const panel=()=>io.updateCard.mock.calls.at(-1)?.[1]??io.send.mock.calls.at(-1)?.[1].card;
    const choose=(name:string,id:string)=>handlers.cardAction({chatId:dm,messageId:carrier,operator:{openId:owner},
      action:panelChoice(panel(),name,id)});
    await choose('host',first.hostId!);
    await choose('project',routeToken(first.cwd));
    const title=cardElements(panel()).find((e:any)=>e.text?.content==='Pick this title');
    const action={tag:'button',value:title.behaviors[0].value};
    await handlers.cardAction({chatId:dm,messageId:carrier,operator:{openId:'ou_other'},action});
    expect(workspaces.isBrowsing(dm)).toBe(true);
    await handlers.cardAction({chatId:dm,messageId:carrier,operator:{openId:owner},action});
    expect(io.updateCard.mock.calls.at(-1)?.[0]).toBe(carrier);
    expect(JSON.stringify(panel())).toContain('older reply');
    expect(io.send).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    await msg('next question');
    await vi.waitFor(()=>expect(run).toHaveBeenCalledTimes(1),{timeout:2200});
    const frozen = io.updateCard.mock.calls.filter(([id]) => id === carrier).at(-1)![1];
    expect(JSON.stringify(frozen)).toContain('已停止同步');
    expect(JSON.stringify(frozen)).toContain('older reply');
    expect(JSON.stringify(frozen)).not.toMatch(/codex_prompt|history.nav/);
    expect(run.mock.calls[0]?.[0]).toMatchObject({cwd:first.cwd,sessionId:'t-remote',prompt:'next question'});
    expect(localRun).not.toHaveBeenCalled();
  } finally {await close();}
});

it('keeps form prompts, progress and results on one DM panel across existing and new remote and local sessions', async () => {
  const {dm, owner, msg, handlers, sessions, taskStore, run, localRun, first, settle, close} = await privateRemoteContext();
  const replies = new Map<string, {prompt: string; answer: string}>();
  const reader = {
    listSessions: async (cwd: string) => [
      {cwd, status:'idle', name:'Open this session', preview:'', threadId:'existing', updatedAt:1},
    ],
    readHistory: async (cwd: string, threadId: string) => {
      const result = replies.get(cwd + '/' + threadId);
      const messages = result
        ? [{role:'user', text:result.prompt}, {role:'assistant', text:result.answer}]
        : [{role:'assistant', text:'previous exchange'}];
      return {cwd, threadId, status:'idle', updatedAt:1, turns:[{id:result ? 'new' : 'old', messages}]};
    },
  };
  // Both hosts use the same thread IDs. A project switch must isolate them.
  routeAgent.mockImplementation(local => {
    Object.assign(local, reader);
    return {...reader, run};
  });
  let release = () => {};
  const execute = ({cwd, sessionId = 'created', prompt}: AgentRunOptions) => {
    const gate = new Promise<void>(resolve => { release = resolve; });
    return {
      events:(async function* () {
        yield {type:'system', sessionId, cwd};
        yield {type:'thinking', delta:'working'};
        const answer = 'reply to ' + prompt;
        await gate;
        replies.set(cwd + '/' + sessionId, {prompt, answer});
        yield {type:'text', delta:answer};
        yield {type:'done'};
      })(),
      stop:vi.fn(async () => release()), waitForExit:async () => true,
    };
  };
  run.mockImplementation(execute);
  localRun.mockImplementation(execute);
  try {
    await msg('项目');
    const carrier = (await io.send.mock.results[0]!.value).messageId;
    const panel = () => io.updateCard.mock.calls.at(-1)?.[1] ?? io.send.mock.calls[0]![1].card;
    const elements = () => cardElements(panel());
    const click = (action:object) => handlers.cardAction({
      chatId:dm, messageId:carrier, operator:{openId:owner}, action,
    });
    const choose = (name:string, id:string) => click(panelChoice(panel(), name, id));
    const press = (label:string) => click({tag:'button', value:elements()
      .find((el:any) => el.tag === 'button' && el.text.content === label).behaviors[0].value});
    const formButton = () => elements().find((el:any) => el.form_action_type === 'submit')?.name;
    let event = 0;
    const submit = (name:string, prompt:string, openId = owner, messageId = carrier) => handlers.cardAction({
      chatId:dm, messageId, operator:{openId}, action:{tag:'button', name},
      raw:{event_id:'click-' + ++event, action:{form_value:{codex_prompt:prompt}}},
    });
    let stale: string | undefined;
    let count = 0;
    for (const {host, cwd, executor} of [
      {host:first.hostId!, cwd:first.cwd, executor:run},
      {host:'local', cwd:PROJECT_ROOTS[0]!, executor:localRun},
    ]) {
      if (count) await press('换项目');
      await choose('host', host);
      await choose('project', routeToken(cwd));
      for (const fresh of [false, true]) {
        await press(fresh ? '新会话' : 'Open this session');
        const name = formButton();
        expect(name).toMatch(/^send_.+/);
        expect(JSON.stringify(panel())).not.toContain('reply to ');
        if (!fresh) expect(JSON.stringify(panel())).toContain('previous exchange');
        expect(sessions.resumeFor(dm, cwd)).toBe(fresh ? undefined : 'existing');
        if (stale) await submit(stale, 'from the previous session');
        await submit(name, 'wrong owner', 'ou_other');
        await submit(name, 'wrong card', owner, 'om_other');
        const prompt = 'request ' + ++count;
        await Promise.all([submit(name, prompt), submit(name, 'duplicate')]);
        await vi.waitFor(() => {
          expect(executor).toHaveBeenCalledTimes(fresh ? 2 : 1);
          expect(JSON.stringify(panel())).toContain('task.stop');
        }, {timeout:3500});
        expect(executor.mock.calls.at(-1)?.[0]).toMatchObject({prompt, cwd, sessionId:fresh ? undefined : 'existing'});
        expect(JSON.stringify(panel())).toContain(prompt);
        expect(formButton()).toBeUndefined();
        release();
        await vi.waitFor(() => {
          expect(taskStore.latestForScope(dm)?.status).toBe('succeeded');
          expect(elements().filter((el:any) => el.text?.content === 'reply to ' + prompt)).toHaveLength(1);
          expect(formButton()).toMatch(/^send_.+/);
        }, {timeout:3500});
        expect(sessions.resumeFor(dm, cwd)).toBe(fresh ? 'created' : 'existing');
        stale = formButton();
        expect(stale).not.toBe(name);
        await press('换会话');
        expect(JSON.stringify(panel())).not.toContain(prompt);
      }
    }
    await submit(stale!, 'from a closed form');
    await settle();
    expect(taskStore.list()).toHaveLength(4);
    expect(run).toHaveBeenCalledTimes(2);
    expect(localRun).toHaveBeenCalledTimes(2);
    expect(io.send).toHaveBeenCalledOnce();
    expect(io.updateCard.mock.calls.every(([id]) => id === carrier)).toBe(true);
  } finally { release(); await close(); }
}, 20000);
