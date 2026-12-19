import { randomBytes } from 'node:crypto';
import type { Project } from '../project/types';
import { routeToken, hostForRoute } from '../project/routes';

const plain = (content:string) => ({tag:'plain_text',content});
const md = (content:string) => ({tag:'markdown',content});
const safe = (s:string) => s.replace(/[\x00-\x1f<>@*_~\[\]`]/g,' ').trim().slice(0,80);
const hostTitle = (h:string)=>h==='local'?'本地 Mac':h;
const row = (...elements:object[]) => ({
  tag:'column_set',flex_mode:'none',horizontal_spacing:'medium',
  columns:elements.map(element=>({tag:'column',width:'weighted',weight:1,elements:[element]})),
});
export type PanelData = {
  host:string;
  token?:string;
  hosts:readonly string[];
  projects:Project[];
  groups:Record<string,string>;
  fresh:boolean;
  active?:string;
  note?:string;
};

// All controls on one card share a revision. Selecting an option never starts
// a task. Only an action bound to the displayed host and project may do that.
export function projectPanel(data:PanelData) {
  const {host,hosts,projects,groups,token}=data;
  const rev=randomBytes(5).toString('hex');
  const local=host==='local';
  const entries=projects.filter(p=>hostForRoute(p.cwd)===host);
  const focus=entries.find(p=>routeToken(p.cwd)===token);
  const current=projects.find(p=>!p.pending && p.cwd===data.active);
  const controls=(cmd:string,arg?:string)=>[{type:'callback',value:{revision:rev,cmd:'panel.'+cmd,arg:rev+':'+(arg??'')}}];
  const button=(label:string,cmd:string,primary=false)=>({
    tag:'button',text:plain(label),type:primary?'primary':'default',width:'fill',
    behaviors:controls(cmd,focus?routeToken(focus.cwd):''),
  });
  const open=(label:string,chat:string)=>({
    tag:'button',text:plain(label),type:'default',width:'fill',
    behaviors:[{type:'open_url',default_url:'https://applink.feishu.cn/client/chat/open?openChatId='+encodeURIComponent(chat)}],
  });
  const select=(kind:'host'|'project',placeholder:string,items:[string,string][],initial?:string)=>({
    tag:'select_static',name:'panel_'+kind,width:'fill',placeholder:plain(placeholder),
    options:items.map(([id,text])=>({text:plain(text),value:rev+':'+id})),
    ...(initial?{initial_option:rev+':'+initial}:{}),behaviors:controls(kind),
  });
  const count=(h:string)=>projects.filter(p=>hostForRoute(p.cwd)===h).length;
  const hostItems=hosts.map(h=>[h,hostTitle(h)+'（'+count(h)+' 个项目）'] as [string,string]);
  const projectItems=entries.map(p=>[routeToken(p.cwd),p.name+(p.pending?' · 待授权':groups[p.projectKey]?'  ·  已建群':'')] as [string,string]);
  const elements:object[]=[
    md('**选择主机**'),
    select('host','本地 Mac 或服务器',hostItems,host),
    md('**选择项目**'),
    entries.length?select('project','从 '+entries.length+' 个项目中选择',projectItems,focus?token:undefined):md('此主机尚无可用项目。'),
  ];
  if(focus?.pending) {
    elements.push(row(button('查看授权','inspect',true)));
  } else if(focus){
    const chat=groups[focus.projectKey];
    const create={
      ...button('创建项目群','group'),
      confirm:{title:plain('创建私人项目群'),text:plain(hostTitle(host)+' · '+focus.name+'\n群内只会有你和机器人。')},
    };
    const actions:object[]=[];
    if(data.fresh || local) actions.push(button('私聊使用','work',true));
    if(chat) actions.push(open('打开项目群',chat));
    else if(data.fresh || local) actions.push(create);
    if(actions.length) elements.push(row(...actions));
    if(!local) elements.push(row(button('只读预览','preview'),button('刷新面板','refresh')));
    else elements.push(row(button('刷新面板','refresh')));
  } else {
    const bound=entries.filter(p=>!p.pending && groups[p.projectKey]);
    if(bound.length) {
      elements.push(md('**常用项目群**'));
      const buttons=bound.slice(0,4).map(p=>open(p.name,groups[p.projectKey]!));
      for(let i=0;i<buttons.length;i+=2) elements.push(row(...buttons.slice(i,i+2)));
    }
    elements.push(row(button('刷新面板','refresh')));
  }
  const active=focus?.pending?'先核对目录并授权，再创建项目群。':current?'当前私聊 · '+hostTitle(hostForRoute(current.cwd))+' / '+safe(current.name):
    (focus?'点「私聊使用」选择会话，或进入独立项目群。':'选择项目后可继续会话或创建私人项目群。');
  elements.push({...md(data.note||(!data.fresh&&!local?'项目清单暂不可用，当前仅供查看。':active)),text_size:'notation'});
  return {rev,card:{
    schema:'2.0',config:{update_multi:true,width_mode:'default',enable_forward:false,summary:{content:'Codex 项目面板'}},
    header:{template:'blue',title:plain('Codex 项目面板')},
    body:{direction:'vertical',vertical_spacing:'medium',elements},
  }};
}
