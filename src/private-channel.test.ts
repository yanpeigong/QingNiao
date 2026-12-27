import {expect,describe,vi,it} from 'vitest';
import type {LarkChannel} from '@larksuiteoapi/node-sdk';
import {PrivateChannel, resolveProjectThread} from './private-channel';
import * as access from './project/access';
import {remoteProjects} from './project/routes';
import type {Project} from './project/types';
const {refresh} = vi.hoisted(()=>({refresh:vi.fn(()=>true)}));
vi.mock('./project/routes', async original=>({...await original<object>(),refreshRemoteProjects:refresh}));
import {assertPrivateGroup, PROJECT_ROOTS, PROJECT_LABELS, requireTestRoot, personalPreferences} from './private-test';
import {LocalProjectCatalog} from './project/catalog';
import type {AppConfig} from './config/schema';

const owner='ou_self';
const group={chat_type:'private', chat_mode:'group', external:false, user_count:'1', bot_count:'1',
  owner_id:owner, add_member_permission:'only_owner', share_card_permission:'not_allowed',group_message_type:'thread'};
function make(projectOverride?: Project) {
 const info={...group};
 const io={rawClient:{im:{v1:{chat:{get:vi.fn(async()=>({code:0,data:info}))}}}},send:vi.fn(async()=>({messageId:'om_msg'})),updateCard:vi.fn()};
 const cwd=PROJECT_ROOTS[0]!;
 const project=projectOverride??{cwd,projectKey:'local::'+cwd,chatId:'oc_g'};
 const guard=new PrivateChannel(io as unknown as LarkChannel,owner,{findProjectByChat:(chat:string)=>chat==='oc_g'?project:undefined} as any);
 return {info,io,guard};
}
describe('private owner and project checks',()=>{
 it('blocks unknown groups, non-owners, arbitrary callbacks, and changes during a response',async()=>{
  const {info,io,guard}=make();
  expect(await guard.message({chatId:'oc_x',chatType:'group',senderId:owner} as any)).toBe(false);
  expect(await guard.message({chatId:'oc_g',chatType:'group',senderId:'ou_other'} as any)).toBe(false);
  expect(await guard.card('ou_other','oc_g','om_card')).toBe(false);
  expect(await guard.card(owner,'oc_unknown','om_card')).toBe(false);
  expect(await guard.message({chatId:'oc_g',chatType:'group',senderId:owner} as any)).toBe(true);
  expect(await guard.card(owner,'oc_g','om_card')).toBe(true);
  await guard.channel.send('oc_g',{markdown:'sample'});
  info.user_count='2';
  await expect(guard.channel.send('oc_g',{markdown:'sample'})).rejects.toThrow();
  await expect(guard.channel.updateCard('om_msg',{})).rejects.toThrow();
  expect(await guard.card(owner,'oc_g','om_card')).toBe(false);
  expect(io.send).toHaveBeenCalledTimes(1);
  expect(io.updateCard).not.toHaveBeenCalled();
 });
 it('checks the Feishu API status even when the transport succeeded',async()=>{
   const {guard,io}=make();
   const patch=vi.fn().mockResolvedValueOnce({code:230002}).mockResolvedValueOnce({code:0});
   Object.assign(io.rawClient.im.v1,{message:{patch}});
   await guard.channel.send('oc_g',{markdown:'initial'});
   await expect(guard.channel.updateCard('om_msg',{})).rejects.toThrow('230002');
   await expect(guard.channel.updateCard('om_msg',{})).resolves.toBeUndefined();
   await expect(guard.channel.updateCard('om_unknown',{})).rejects.toThrow();
   expect(patch).toHaveBeenCalledTimes(2);
 });
 it.each([{chat_type:'public'}, {owner_id:'ou_other'}, {external:true}, {bot_count:'2'}, {user_count:undefined}, {share_card_permission:'allowed'},{add_member_permission:'all_members'}])('rejects unsafe group %j',async(change)=>{
   const {guard,info}=make(); Object.assign(info,change);
   await expect(assertPrivateGroup(guard.channel,'oc_g',owner)).rejects.toThrow();
 });
 it('includes all and only the selected local directories and preserves desktop names',async()=>{
   const discover=vi.fn(async()=>['/tmp']);
   const list=await new LocalProjectCatalog({preferences:personalPreferences(owner)} as AppConfig,'local',discover).list();
   const local=list.filter(p=>p.hostId==='local');
   expect(local.length).toEqual(21);
   expect(Object.fromEntries(local.map(p=>[p.cwd,p.name]))).toEqual(PROJECT_LABELS);
   expect(discover).not.toHaveBeenCalled();
   expect(()=>requireTestRoot()).toThrow();
   expect(()=>requireTestRoot('/tmp')).toThrow();
   expect(()=>requireTestRoot(PROJECT_ROOTS[0]+'/../')).toThrow();
 });
});

describe('project-group route and carrier verification',()=>{
 it.each(['local', 'studio'])('checks %s group identity before the next scheduled desktop sync', async host => {
   const root = '/work/demo';
   const cwd = host === 'local' ? root : 'ssh://' + host + root;
   const project: Project = {
     cwd, hostId:host, projectKey:host+'::'+root, name:'Demo', chatId:'oc_g', registryToken:'original',
   };
   const {guard,io} = make(project);
   let token = 'original';
   const require = vi.fn((dir:string, expected?:string) => {
     if (dir !== cwd || expected !== token) throw new Error('changed');
     return {cwd, host, root};
   });
   const live = vi.spyOn(access, 'liveAccess').mockReturnValue({autoAuthorize:true, require} as unknown as access.ProjectAccess);
   try {
     expect(await guard.card(owner, 'oc_g', 'om_home')).toBe(true);
     expect(require).toHaveBeenCalledWith(cwd, token);
     token = 'replacement';
     expect(await guard.card(owner, 'oc_g', 'om_home')).toBe(false);
     await expect(guard.channel.send('oc_g',{markdown:'private'})).rejects.toThrow();
     expect(io.send).not.toHaveBeenCalled();
     delete project.registryToken;
     expect(await guard.card(owner, 'oc_g', 'om_home')).toBe(false);
     project.registryToken = token;
     io.rawClient.im.v1.chat.get.mockImplementationOnce(async () => {
       project.registryToken = token = 'changed during membership check';
       return {code:0, data:group};
     });
     expect(await guard.card(owner, 'oc_g', 'om_home')).toBe(false);
   } finally { live.mockRestore(); }
 });
 it('checks remote host, path, live registry and privacy at every read and write',async()=>{
   const first=remoteProjects()[0]!;
   const project={...first,chatId:'oc_g',homeMessageId:'om_home'};
   const {guard,io,info}=make(project);
   const patch=vi.fn(async()=>({code:0}));
   Object.assign(io.rawClient.im.v1,{message:{patch}});
   const msg={chatId:'oc_g',chatType:'group',senderId:owner};
   try {
     expect(await guard.message({...msg,chatType:'p2p'} as any)).toBe(false);
     expect(await guard.message(msg as any)).toBe(true);
     await guard.channel.updateCard('om_home',{});
     expect(patch).toHaveBeenCalledOnce();
     await guard.channel.send('oc_g',{markdown:'demo'});
     project.hostId='other-host';
     expect(await guard.card(owner,'oc_g','om_home')).toBe(false);
     await expect(guard.channel.updateCard('om_home',{})).rejects.toThrow();
     project.hostId=first.hostId;
     project.projectKey='local::'+first.cwd;
     expect(await guard.message(msg as any)).toBe(false);
     project.projectKey=first.projectKey;
     project.cwd=first.cwd+'/../unlisted';
     expect(await guard.message(msg as any)).toBe(false);
     project.cwd=first.cwd;
     refresh.mockReturnValue(false);
     await expect(guard.channel.send('oc_g',{markdown:'private'})).rejects.toThrow();
     expect(await guard.message(msg as any)).toBe(false);
     refresh.mockReturnValue(true);
     info.user_count='2';
     await expect(guard.channel.send('oc_g',{markdown:'private'})).rejects.toThrow();
     expect(io.send).toHaveBeenCalledOnce();
     expect(patch).toHaveBeenCalledOnce();
   } finally {refresh.mockReturnValue(true);}
 });
 it('rejects changed carrier identities and unrelated parents, retaining the id of a true new topic',async()=>{
   const project={...remoteProjects()[0]!,chatId:'oc_g'};
   const {guard,io}=make(project);
   const get=vi.fn()
    .mockResolvedValueOnce({code:0,data:{items:[{chat_id:'oc_elsewhere',thread_id:'omt_wrong'}]}})
    .mockResolvedValueOnce({code:0,data:{items:[{message_id:'om_other',thread_id:'omt_wrong'}]}})
    .mockRejectedValue(new Error('offline'));
   Object.assign(io.rawClient.im.v1,{message:{get}});
   const bindings={topicsForProject:()=>[]} as any;
   const msg={messageId:'om_new',chatId:'oc_g'};
   expect(await resolveProjectThread(guard.channel,project,bindings,msg)).toBeUndefined();
   expect(await resolveProjectThread(guard.channel,project,bindings,msg)).toBeUndefined();
   expect(await resolveProjectThread(guard.channel,project,bindings,{...msg,replyToMessageId:'om_parent'})).toBeUndefined();
   expect(await resolveProjectThread(guard.channel,project,bindings,msg)).toMatchObject({threadId:'om_new'});
 });
});
