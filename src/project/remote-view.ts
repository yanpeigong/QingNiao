import { randomBytes } from 'node:crypto';
import type { CommandContext } from '../commands';
import { projectFeedbackCard } from '../card/templates';
import { requireOwner } from '../private-test';
import { log } from '../core/logger';
import type { Project } from './types';
import { remoteInfo, keyForRoute, routeToken, refreshRemoteProjects } from './routes';
import { syncTitles, type RemoteResult } from './remote-sync';
import { beginLiveView, stopLiveView } from './live-view';

const PAGE=5;
const clean=(s:string)=>s.replace(/[\x00-\x1f\x7f<>*_~\[\]{}()`@]/g,' ').trim().slice(0,64);
const clock=(value:number|string)=>new Date(value).toLocaleTimeString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'});
const stamp=(value:string)=>new Date(value).toLocaleString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'});

export async function showRemoteProject(ctx:CommandContext,project:Project,args=''):Promise<void> {
  const info=remoteInfo(project.cwd), chat=ctx.msg.chatId;
  if(!info || ctx.msg.senderId!==requireOwner(ctx.controls.cfg) || ctx.chatMode!=='p2p' ||
     ctx.scope!==chat || ctx.projectBindings?.findProjectByChat(chat) ||
     project.projectKey!==keyForRoute(project.cwd) || project.hostId!==info.host) return;
  const selected=()=>ctx.workspaces.selectedHost(chat)===info.host &&
    ctx.workspaces.cwdFor(chat)===project.cwd && !ctx.projectBindings?.findProjectByChat(chat);
  if(!selected()) return;
  const id=routeToken(project.cwd);
  const {host,root}=info;
  const input=/^page (\S+) (\d+)$/.exec(args);
  if(args.startsWith('page') && (!input || !ctx.fromCardAction || input[1]!==id)){
    await ctx.channel.send(chat,{markdown:'此卡片已过期或属于另一个项目，请发送「项目」重新选择。'}); return;
  }
  const view=beginLiveView(ctx.channel,args==='auto');
  const current=()=>view.current() && selected() && ctx.msg.senderId===requireOwner(ctx.controls.cfg);
  const showList=!!input || args==='sessions' || args==='auto';
  const requested=Number(input?.[2]??0);

  function render(result:RemoteResult, label:string) {
    const revision=randomBytes(6).toString('hex');
    const back={text:'返回项目列表', value:{revision,cmd:'projects.host',arg:host}};
    const hosts={text:'切换主机', value:{revision,cmd:'projects'}};
    const pageBtn=(page:number,text:string)=>({text, value:{revision,cmd:'remote.page',arg:id+' '+page}, style:'primary' as const});
    const rows=result.titles?.items??[];
    const meta=['服务器 · **'+host+'**','目录 · `'+root.replace(/[`<>]/g,' ')+'`'];
    const nav:Array<typeof back|typeof hosts|ReturnType<typeof pageBtn>>=[];
    const pages=Math.max(1,Math.ceil(rows.length/PAGE));
    const page=Math.min(requested,pages-1);
    if(result.status==='offline'){
      meta.push(result.titles?'服务器离线，以下为上次成功同步的缓存。':'服务器暂时无法连接，还没有会话缓存。');
    }else if(result.status==='unavailable'){
      meta.push('暂时无法读取当前账号的会话索引。请检查 Mac 上的 Codex 和 SSH 连接。');
    }
    if(result.titles){
      if(!rows.length) meta.push('没有匹配的未归档会话。');
      else if(showList){
        meta.push('','**会话标题 · 第 '+(page+1)+'/'+pages+' 页**');
        rows.slice(page*PAGE,(page+1)*PAGE).forEach((name,i)=>meta.push((page*PAGE+i+1)+'. '+(clean(name)||'未命名会话')));
        if(page>0) nav.push(pageBtn(page-1,'上一页'));
        if(page+1<pages) nav.push(pageBtn(page+1,'下一页'));
      } else nav.push(pageBtn(0,'查看会话标题（'+rows.length+'）'));
      if(result.titles.more) meta.push('仅显示最近 '+rows.length+' 条。');
      meta.push('','数据时间 · '+stamp(result.titles.asOf));
    }
    if(showList || !rows.length) nav.push(pageBtn(page,'立即刷新'));
    const enabled=ctx.workspaces.remoteEnabled?.(chat,project.cwd);
    meta.push((enabled?'已启用私聊任务':'只读')+' · 每 15 秒检查'+(Number.isFinite(view.until)?'至 '+clock(view.until):'，发 /sync stop 停止'));
    if(result.status==='live') nav.push(
      {text:'查看历史会话',value:{revision,cmd:'remote.action',arg:id+' sessions.history'}},
      {text:'私聊使用',value:{revision,cmd:'project.work',arg:id}},
    );
    nav.push(back,hosts);
    // Split navigation into a second row on small screens.
    const card = projectFeedbackCard(label,meta.join('\n'),nav.slice(0,-2)) as {elements:object[]};
    const footer = projectFeedbackCard('', '', nav.slice(-2)) as {elements:object[]};
    card.elements.push(footer.elements.at(-1)!);
    return card;
  }

  async function load() {
    const registered=refreshRemoteProjects();
    if(!remoteInfo(project.cwd)) return;
    const data:RemoteResult=registered ? await syncTitles(project.cwd) : {status:'unavailable'};
    if(registered && !refreshRemoteProjects()) return;
    const latest=remoteInfo(project.cwd);
    if(!latest || routeToken(project.cwd)!==id) return;
    return {card:render(data,latest.label), key:JSON.stringify([latest.label,data.status,data.titles?.items,data.titles?.more])};
  }

  const initial=await load();
  if(!current()) return;
  if(!initial) {
    await ctx.channel.send(chat,{markdown:'项目登记已变化或暂不可用，请发送「项目」刷新。'});
    return;
  }
  const receipt=await ctx.channel.send(chat,{card:initial.card});
  if(!receipt?.messageId) throw new Error('未收到项目卡片回执');
  log.info('private','remote-project-viewed',{showList});
  let key=initial.key;
  view.watch(async()=>{
    if(!current()) return stop();
    const next=await load();
    if(!current()) return stop();
    if(!next) {
      await ctx.channel.updateCard(receipt.messageId,projectFeedbackCard('项目已变化','请重新发送「项目」选择主机。'));
      return stop();
    }
    if(key!==next.key){
      await ctx.channel.updateCard(receipt.messageId,next.card);
      key=next.key;
    }
  });
  function stop(){ if(view.current()) stopLiveView(ctx.channel); }
}
