import {expect,describe,vi,it} from 'vitest';
import type {LarkChannel} from '@larksuiteoapi/node-sdk';
import {PrivateChannel} from './private-channel';
import {assertPrivateGroup, PROJECT_ROOTS, PROJECT_LABELS, requireTestRoot, personalPreferences} from './private-test';
import {LocalProjectCatalog} from './project/catalog';
import type {AppConfig} from './config/schema';

const owner='ou_self';
const group={chat_type:'private', chat_mode:'group', external:false, user_count:'1', bot_count:'1',
  owner_id:owner, add_member_permission:'only_owner', share_card_permission:'not_allowed',group_message_type:'thread'};
function make() {
 const info={...group};
 const io={rawClient:{im:{v1:{chat:{get:vi.fn(async()=>({code:0,data:info}))}}}},send:vi.fn(async()=>({messageId:'om_msg'})),updateCard:vi.fn()};
 const cwd=PROJECT_ROOTS[0]!;
 const project={cwd,projectKey:'local::'+cwd};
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
