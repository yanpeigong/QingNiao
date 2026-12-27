// No conversation, grant, or credential is persisted in browser storage.
const $ = id => document.getElementById(id);
function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}
const paths = {
  panel: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2Zm4 0v16',
  new: 'M12 4H6q-3 0-3 3v11q0 3 3 3h11q3 0 3-3v-6M18 3l3 3-10 10-4 1 1-4Z',
  folder: 'M3 6q0-2 2-2h5l3 3h6q2 0 2 2v9q0 2-2 2H5q-2 0-2-2Z',
  swap: 'm8 9 4-4 4 4m-8 6 4 4 4-4', chevron:'m7 10 5 5 5-5',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6',
  refresh:'M4 10a8 8 0 0 1 14-3l2 3m0-6v6h-6m6 4a8 8 0 0 1-14 3l-2-3m0 6v-6h6',
  close:'m6 6 12 12m0-12L6 18', up:'M12 20V4m-7 7 7-7 7 7', down:'M12 4v16m-7-7 7 7 7-7',
  tune:'M3 7h5m4 0h9M3 17h9m4 0h5M12 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm4 10a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  stop:'M7 7h10v10H7Z', shield:'M12 3 4 6v5q0 7 8 10 8-3 8-10V6ZM9 12l2 2 4-5',
  logout:'M11 4H5Q3 4 3 6v12q0 2 2 2h6m-1-8h11m-5-5 5 5-5 5',
  play:'M6 4v16l14-8Z', review:'M3 12h5m8 0h5M12 7v10M4 5h3m10 14h3',
  copy:'M10 8h9q2 0 2 2v9q0 2-2 2h-9q-2 0-2-2v-9q0-2 2-2Zm5-3q0-2-2-2H5q-2 0-2 2v8q0 2 2 2',
  check:'m4 12 5 5L20 6',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  path.setAttribute('d', paths[name]);
  path.setAttribute('stroke','currentColor');
  path.setAttribute('fill',name === 'stop' ? 'currentColor' : 'none');
  path.setAttribute('stroke-width','1.7');
  path.setAttribute('stroke-linecap','round');
  path.setAttribute('stroke-linejoin','round');
  svg.append(path);
  return svg;
}
document.querySelectorAll('[data-icon]').forEach(el => el.append(icon(el.dataset.icon)));

let projects = [], project, sessions = [], session, readOnly = false, remoteBusy = false;
let turns = [], cursor, job, lastChange, model, effort, loading = false, sending = false;
let demo = false;
let view = 0, dialogId = 0, polling = false, loggedIn = false, lastSync = 0;
const phone = matchMedia('(max-width:760px)');
const stream = $('stream'), input = $('input'), app = $('app');
const hostLabel = p => p.host === 'local' ? '本地 Mac' : p.host;
const effortNames = {none:'关闭', minimal:'最低', low:'低', medium:'中', high:'高', xhigh:'极高', ultra:'超高'};
const running = () => job && !job.finished;
const locked = () => sending || running();
const route = () => ({project:project.id, session:session?.id});
const nearBottom = () => stream.scrollHeight - stream.scrollTop - stream.clientHeight < 90;
const bottom = () => { stream.scrollTop = stream.scrollHeight; };
function note(text = '') {
  $('note').textContent = text;
  $('note').hidden = !text;
}
function drawer(open) {
  app.classList.toggle('opened', open && phone.matches);
  app.classList.toggle('collapsed', !open && !phone.matches);
  $('chat').inert = open && phone.matches;
}
$('show').onclick = () => drawer(true);
$('hide').onclick = $('shade').onclick = () => drawer(false);
phone.onchange = () => drawer(!phone.matches);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('sheet').open && phone.matches) drawer(false);
});
function login() {
  $('connecting').hidden = true;
  loggedIn = loading = sending = readOnly = remoteBusy = false;
  drafts.clear();
  view++;
  $('sheet').close();
  app.hidden = true;
  $('login').hidden = false;
  project = session = model = effort = job = lastChange = cursor = undefined;
  projects = []; sessions = []; turns = [];
  input.value = $('query').value = $('pin').value = '';
  for (const id of ['transcript','progress','options','sessions','title','subtitle','projectName','host','note']) $(id).replaceChildren();
}
async function api(action, data = {}) {
  let response;
  try {
    response = await fetch('/api/' + action, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data),
      signal:AbortSignal.timeout(45000), redirect:'error',
    });
  } catch { throw Error('连接中断，请检查网络和 Mac。已发送的任务不会自动重试。'); }
  if (response.status === 401) { login(); throw Error('请先配对。'); }
  const result = await response.json();
  if (!response.ok) throw Error(result.error || '暂时无法连接。');
  return result;
}
$('pair').onsubmit = async e => {
  e.preventDefault();
  const button = e.submitter;
  button.disabled = true;
  $('pairError').textContent = '';
  try {
    await api('pair',{code:$('pin').value.trim()});
    $('pin').value = '';
    await connect();
  } catch (error) { $('pairError').textContent = error.message; }
  finally { button.disabled = false; }
};
$('logout').onclick = async () => {
  try { await api('logout'); location.reload(); }
  catch (error) { drawer(false); note(error.message); }
};

function copyButton(text, withText = false) {
  const button = node('button','copy');
  button.setAttribute('aria-label','复制');
  button.title = '复制';
  function reset() { button.replaceChildren(icon('copy'), withText ? '复制' : ''); }
  reset();
  button.onclick = async () => {
    try { await navigator.clipboard.writeText(text); button.replaceChildren(icon('check'),'已复制'); }
    catch { button.textContent = '请长按文字复制'; }
    setTimeout(reset, 1600);
  };
  return button;
}
// Parse a small text-only subset. Links, mentions and raw HTML stay inert.
function prose(parent, text) {
  for (const part of text.split(/(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*)/g)) {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) parent.append(node('strong','',part.slice(2,-2)));
    else if (/^\x60[^\x60\n]+\x60$/.test(part)) parent.append(node('code','',part.slice(1,-1)));
    else parent.append(part);
  }
}
function message(role, text, live = false) {
  const el = node('article','message ' + role);
  el.setAttribute('aria-label',role === 'user' ? '我' : 'Codex');
  if (role === 'user') { el.textContent = text; return el; }
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const start = ++i;
      while (i < lines.length && !(lines[i].trim().startsWith(fence[1]) &&
        !lines[i].trim().slice(fence[1].length).replaceAll(fence[1][0],''))) i++;
      const code = lines.slice(start,i).join('\n');
      const block = node('div','codebox'), bar = node('div','bar',fence[2].trim().slice(0,36) || '代码');
      bar.append(copyButton(code,true));
      block.append(bar,node('pre','',code));
      el.append(block);
    } else if (/^#{1,5} /.test(line)) {
      const heading = node('h3');
      prose(heading,line.replace(/^#+ /,''));
      el.append(heading);
    } else {
      prose(el,line.replace(/^[-*] /,'•  '));
      if (i < lines.length - 1 && !/^ {0,3}(\x60{3,}|~{3,})/.test(lines[i+1])) el.append('\n');
    }
  }
  if (text && !live) el.append(copyButton(text));
  return el;
}
function transcript() {
  const body = document.createDocumentFragment();
  for (const turn of turns) for (const item of turn.messages) body.append(message(item.role,item.text));
  $('transcript').replaceChildren(body);
  $('older').hidden = !cursor;
}
function progress() {
  const el = $('progress');
  const expanded = el.querySelector('details')?.open;
  el.replaceChildren();
  if (!job || job.project !== project?.id || (job.session && session?.id !== job.session)) return;
  el.append(message('user',job.prompt));
  for (const extra of job.adjustments) el.append(message('user',extra));
  if (job.plan?.length || job.changes) {
    const details = node('details');
    details.open = !!expanded;
    if (job.plan?.length) {
      details.append(node('summary','','执行计划'),node('div','',job.plan.join('\n')));
      el.append(details);
    }
    if (job.changes && !job.hasDiff) el.append(node('small','',job.changes));
  }
  if (job.reply) el.append(message('assistant',job.reply,!job.finished));
  if (!job.finished) el.append(node('div','activity',job.status));
}
function controls() {
  const ready = project && !project.pending;
  if (job?.id === lastChange?.id && !job?.hasDiff) lastChange = undefined;
  if (job?.hasDiff && job.session && job.session === session?.id && job.project === project?.id)
    lastChange = {id:job.id, project:job.project, session:job.session};
  $('diff').hidden = !lastChange || lastChange.project !== project?.id || lastChange.session !== session?.id;
  const busy = locked();
  $('title').textContent = session?.title || (ready ? '新会话' : '青鸟');
  $('subtitle').textContent = project ? project.name + ' · ' + hostLabel(project) : '选择项目';
  $('projectName').textContent = project?.name || '选择项目';
  $('host').textContent = project ? hostLabel(project) : '';
  $('welcome').hidden = !!(session || job || turns.length || loading);
  $('ideas').hidden = !ready || readOnly;
  $('choose').hidden = !!ready && !readOnly;
  $('greeting').textContent = !ready ? '选择一个项目开始' : readOnly ? '当前项目仅供阅读' : '想让 Codex 做什么？';
  for (const id of ['new','compose']) $(id).disabled = !ready || busy || readOnly || loading;
  for (const id of ['where','project','refresh','reload','older','model']) $(id).disabled = !!(busy || loading);
  $('ask').hidden = !ready || readOnly || (remoteBusy && !running());
  const desktop = running() && job.desktop;
  input.disabled = !!(loading || sending || job?.waiting || desktop);
  input.placeholder = desktop ? '等待 Mac 回复…' :
    running() ? '补充指令，调整当前任务' : demo ? '模拟发送消息' : '给 Codex 发送消息';
  $('stop').hidden = !running() || !!desktop;
  $('send').disabled = !input.value.trim() || input.disabled;
  $('modelName').textContent = model ? model.displayName + (effort ? ' · ' + (effortNames[effort] || effort) : '') : '跟随 Codex';
}
function list() {
  const q = $('query').value.trim().toLowerCase();
  const el = $('sessions');
  el.replaceChildren();
  const today = new Date().setHours(0,0,0,0);
  let group;
  for (const row of sessions.filter(s => s.title.toLowerCase().includes(q))) {
    const stamp = new Date(row.updated);
    const label = row.updated >= today ? '今天' : row.updated >= today - 86400000 ? '昨天' :
      row.updated >= today - 6*86400000 ? '近 7 天' : '更早';
    if (label !== group) el.append(node('div','group',group = label));
    const selected = session?.id === row.id;
    const button = node('button','session' + (selected ? ' active' : ''));
    button.append(node('span',row.active ? 'running' : '',row.title),
      node('small','',label === '今天' ? stamp.toTimeString().slice(0,5) : (stamp.getMonth()+1)+'/'+stamp.getDate()));
    button.title = row.title;
    button.onclick = () => {
      if (locked()) { drawer(false); note('当前任务结束后即可切换会话。'); return; }
      openSession(row);
    };
    el.append(button);
  }
  if (!el.childElementCount) el.append(node('div','muted',q ? '没有匹配的会话' : loading ? '正在读取会话…' : '暂无会话'));
}
$('query').oninput = list;
input.oninput = () => {
  input.rows = 1;
  input.rows = Math.min(7, Math.max(1, Math.round(input.scrollHeight / parseFloat(getComputedStyle(input).lineHeight))));
  controls();
};
input.onkeydown = e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && (!phone.matches || e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    if (!$('send').disabled) $('ask').requestSubmit();
  }
};
$('ideas').onclick = e => {
  const button = e.target.closest('button');
  if (button) { input.value = button.dataset.text; input.oninput(); input.focus(); }
};
stream.onscroll = () => { $('latest').hidden = nearBottom(); };
$('latest').onclick = bottom;

function sheet(title) {
  $('sheet').classList.remove('changes');
  $('heading').textContent = title;
  $('options').replaceChildren();
  if (!$('sheet').open) $('sheet').showModal();
  return ++dialogId;
}
function option(label, selected, click, detail) {
  const b = node('button','option' + (selected ? ' active' : ''),label);
  if (detail) b.append(node('small','',detail));
  else if (selected) b.append(icon('check'));
  b.onclick = click;
  $('options').append(b);
  return b;
}
$('close').onclick = () => $('sheet').close();
$('sheet').onclose = () => { dialogId++; };
$('sheet').onclick = e => { if (e.target === $('sheet')) $('sheet').close(); };
$('project').onclick = $('where').onclick = $('choose').onclick = async () => {
  const id = sheet('选择项目');
  $('options').append(node('p','muted','正在同步…'));
  try {
    const result = await api('projects');
    if (id !== dialogId) return;
    projects = result.projects;
    $('options').replaceChildren();
    for (const host of new Set(projects.map(p => p.host))) {
      const rows = projects.filter(p => p.host === host);
      $('options').append(node('div','group',hostLabel(rows[0])));
      for (const p of rows) {
        option(p.name, project?.id === p.id, () => {
          $('sheet').close();
          if (p.id !== project?.id) selectProject(p);
          else drawer(true);
        },p.pending ? '待授权' : '').disabled = p.pending;
      }
    }
    if (!projects.length || projects.some(p => p.pending))
      $('options').append(node('div','muted','请在 Codex 桌面端添加项目，再到飞书私聊发送「项目」核对授权。'));
  } catch (error) { if (id === dialogId) $('options').textContent = error.message; }
};
$('diff').onclick = async () => {
  const id = sheet('本轮改动');
  $('sheet').classList.add('changes');
  const target = $('options');
  target.append(node('div','muted','正在读取…'));
  try {
    const {diff,truncated} = await api('diff',lastChange);
    if (id !== dialogId) return;
    const pre = node('pre','patch');
    // A single large patch can contain many tiny lines. Group adjacent
    // additions and removals so the phone only draws a few spans per hunk.
    const groups = diff.split(/\r?\n/).reduce((all,line) => {
      const style = line.startsWith('+') ? 'added' : line.startsWith('-') ? 'deleted' :
        line.startsWith('@@') || line.startsWith('diff --git') ? 'hunk' : '';
      if (all.at(-1)?.style === style) all.at(-1).lines.push(line);
      else all.push({style,lines:[line]});
      return all;
    },[]);
    for (const g of groups) pre.append(node('span',g.style,g.lines.join('\n') + '\n'));
    target.replaceChildren(pre);
    if (truncated) target.append(node('p','muted','改动较长，仅预览前 65,536 个字符。'));
  } catch (error) { if (id === dialogId) target.textContent = error.message; }
};
$('model').onclick = async () => {
  const id = sheet('选择模型');
  $('options').append(node('div','muted','正在读取主机可用模型…'));
  try {
    const {models} = await api('models',route());
    if (id !== dialogId) return;
    $('options').replaceChildren();
    const choose = (m, value) => {
      model = m; effort = value;
      controls();
      $('sheet').close();
    };
    option('跟随 Codex',!model,() => choose());
    for (const m of models) {
      option(m.displayName,model?.model === m.model,() => {
        if (!m.efforts.length) return choose(m);
        sheet('推理强度');
        $('options').append(node('div','group',m.displayName));
        option('跟随模型',model?.model === m.model && !effort,() => choose(m));
        for (const value of m.efforts)
          option(effortNames[value] || value,model?.model === m.model && effort === value,() => choose(m,value),
            value === m.defaultEffort ? '默认' : '');
      });
    }
    if (!models.length) $('options').append(node('div','muted','此主机未提供其他模型。'));
  } catch (error) { if (id === dialogId) $('options').textContent = error.message; }
};

const drafts = new Map();
function saveDraft() {
  if (!project || loading) return;
  const key = JSON.stringify(route());
  if (input.value && !running()) drafts.set(key,input.value);
  else drafts.delete(key);
}
function resetView() {
  note();
  session = job = cursor = undefined;
  remoteBusy = false;
  turns = [];
  transcript();
  progress();
  input.value = '';
  input.rows = 1;
  lastSync = 0;
  return ++view;
}
function status() {
  if (readOnly) note('当前服务器仅支持查看历史。');
  else if (remoteBusy && !running()) note('会话正在其他客户端执行，结束后即可续聊。');
  else note();
}
// The Mac may accept another message before we refresh. Only the turn
// identified by the relay can replace its stream, even for repeated prompts.
function recordedTurn(rows, current) {
  if (current.desktop) {
    const turn = current.turnId && rows.find(t => t.id === current.turnId);
    if (turn && (!current.reply || turn.messages.some(m => m.role === 'assistant'))) return turn;
    return;
  }
  if (!current.reply && current.notice) return;
  const tail = rows.at(-1);
  if (tail?.messages.some(m => m.role === 'assistant') &&
      tail.messages.some(m => m.role === 'user' && m.text === current.prompt)) return tail;
}
function removeLiveTurn() {
  if (!job?.turnId || !turns.some(t => t.id === job.turnId)) return;
  turns = turns.filter(t => t.id !== job.turnId);
  transcript();
}
async function sync(older = false, force = false) {
  const id = view;
  const page = await api('history',{...route(),cursor:older ? cursor : undefined});
  if (id !== view || running() || sending) return;
  const height = stream.scrollHeight, follow = nearBottom();
  if (job?.finished && (!older || job.desktop) && recordedTurn(page.turns, job)) {
    job = undefined;
    progress();
  } else if (job?.turnId) {
    // History may contain the submitted prompt before the response appears.
    page.turns = page.turns.filter(t => t.id !== job.turnId);
  }
  const additions = new Set(page.turns.map(t => t.id));
  const rest = turns.filter(t => !additions.has(t.id));
  // A live page can slide forward while the user is reading older turns.
  const overlap = rest.length !== turns.length;
  const merged = older ? [...page.turns,...rest] : overlap ? [...rest,...page.turns] : page.turns;
  if (older || !overlap || !rest.length) cursor = page.next;
  if (force || JSON.stringify(merged) !== JSON.stringify(turns)) {
    turns = merged;
    transcript();
  }
  $('older').hidden = !cursor;
  if (!older) {
    lastSync = Date.now();
    if (remoteBusy !== page.active) {
      remoteBusy = page.active;
      status();
    }
  }
  if (older) stream.scrollTop += stream.scrollHeight - height;
  else if (follow || force) bottom();
  controls();
}
async function openSession(next, restoreJob) {
  if (locked()) return;
  saveDraft();
  const id = resetView();
  session = next;
  job = restoreJob;
  loading = !!next;
  if (phone.matches) drawer(false);
  input.value = drafts.get(JSON.stringify(route())) || '';
  input.oninput();
  list();
  progress();
  if (next) {
    note('正在读取对话…');
    try {
      if (running()) {
        const page = await api('history',route());
        if (id !== view) return;
        turns = page.turns.filter(turn => job.desktop ? turn.id !== job.turnId :
          !page.active || turn !== page.turns.at(-1) || !turn.messages.some(m => m.role === 'user' && m.text === job.prompt));
        cursor = page.next;
        transcript();
      } else await sync(false,true);
    } catch (error) {
      if (id === view) {
        loading = false;
        remoteBusy = !running();
        note(error.message + ' 可在项目列表重新选择。');
        controls();
      }
      return;
    }
  }
  if (id !== view) return;
  loading = false;
  status();
  controls();
  bottom();
}
async function selectProject(p, restoreJob) {
  if (locked()) return;
  saveDraft();
  const id = resetView();
  project = p;
  model = effort = undefined;
  $('query').value = '';
  sessions = [];
  readOnly = false;
  loading = true;
  controls(); list();
  note('正在读取会话…');
  try {
    const result = await api('sessions',route());
    if (id !== view) return;
    sessions = result.sessions;
    readOnly = result.readOnly;
    const target = restoreJob ? restoreJob.session : p.session;
    const selected = sessions.find(s => s.id === target) ||
      (restoreJob?.session ? {id:target,title:restoreJob.prompt.slice(0,48)} : undefined);
    await openSession(selected,restoreJob);
    if (project === p && !session && !restoreJob && sessions.length && !locked()) drawer(true);
  } catch (error) {
    if (id !== view) return;
    loading = false;
    readOnly = true;
    controls(); list();
    note(error.message + ' 请检查主机后刷新。');
  }
}
$('new').onclick = $('compose').onclick = () => {
  if (session) openSession();
  else { if (phone.matches) drawer(false); input.focus(); }
};
$('reload').onclick = $('refresh').onclick = async () => {
  if (!project) return connect();
  const id = ++view;
  loading = true; controls();
  if (phone.matches) drawer(false);
  try {
    const result = await api('sessions',route());
    if (id !== view) return;
    readOnly = result.readOnly;
    sessions = result.sessions;
    list();
    if (session) await sync(false,true);
    if (id === view) status();
  } catch (error) { if (id === view) note(error.message); }
  finally { if (id === view) { loading = false; controls(); } }
};
$('older').onclick = async () => {
  const id = ++view;
  loading = true;
  controls();
  try { await sync(true); }
  catch (error) { if (id === view) note(error.message); }
  finally { if (id === view) { loading = false; controls(); } }
};
function bindJob() {
  if (!job?.session) return;
  const row = sessions.find(s => s.id === job.session) || {id:job.session,title:job.prompt.slice(0,64)};
  row.updated = Date.now();
  row.active = running();
  session = row;
  sessions = [row,...sessions.filter(s => s !== row)];
  list();
}
async function finish() {
  const done = job;
  const id = ++view;
  const follow = nearBottom();
  loading = true;
  controls();
  // Keep the final stream on screen if the server's history index lags.
  if (session) {
    try {
      const page = await api('history',route());
      if (view !== id) return;
      const recorded = recordedTurn(page.turns, done);
      if (recorded && (done.desktop || !turns.some(t => t.id === recorded.id))) {
        const ids = new Set(page.turns.map(t => t.id));
        const older = turns.filter(t => !ids.has(t.id));
        if (!older.length) cursor = page.next;
        turns = [...older,...page.turns];
        job = undefined;
        transcript(); progress();
      }
    } catch { /* The streamed answer is still available. */ }
  }
  if (id !== view) return;
  lastSync = Date.now();
  loading = false;
  note(done.notice);
  controls();
  if (follow) bottom();
}
async function poll() {
  if (!loggedIn || polling || document.hidden || loading || sending) return;
  const id = view;
  polling = true;
  try {
    if (running()) {
      const result = await api('activity');
      if (id !== view || sending) return;
      if (!result.job || result.job.id !== job.id) {
        job = undefined;
        progress(); controls();
        note('任务已切换，请刷新会话。');
        return;
      }
      const follow = nearBottom();
      job = result.job;
      // The first refresh after reopening can race the relay's ID lookup.
      removeLiveTurn();
      if (session?.id !== job.session || job.finished) bindJob();
      progress(); controls();
      if (follow) bottom();
      if (job.finished) await finish();
    } else if (!session && Date.now() - lastSync > 15000) {
      lastSync = Date.now();
      await api('ping');
    } else if (session && Date.now() - lastSync > 5000) {
      await sync();
    }
  } catch (error) {
    if (id === view) { lastSync = Date.now(); note(error.message); }
  } finally { polling = false; }
}
$('ask').onsubmit = async e => {
  e.preventDefault();
  const prompt = input.value.trim();
  if (!prompt || !project || readOnly || loading || sending || input.disabled || remoteBusy && !running()) return;
  const steer = running();
  const id = ++view;
  sending = true;
  note(steer ? '正在补充…' : '正在核对项目与会话…');
  controls();
  try {
    const payload = {...route(),prompt,requestId:crypto.randomUUID()};
    if (steer) {
      await api('steer',{...payload,id:job.id});
      if (id !== view) return;
      job.adjustments.push(prompt);
    } else {
      const result = await api('send',{...payload,model:model?.model,effort});
      if (id !== view) return;
      drafts.delete(JSON.stringify(route()));
      lastChange = undefined;
      if (job?.finished && job.reply) turns.push({id:job.turnId || job.id,messages:[
        {role:'user',text:job.prompt},{role:'assistant',text:job.reply},
      ]});
      job = result.job;
      bindJob();
      transcript();
    }
    input.value = '';
    input.rows = 1;
    note();
    progress();
    bottom();
    if (job.finished) await finish();
  } catch (error) {
    if (id === view) note(error.message);
  } finally { sending = false; controls(); }
};
$('stop').onclick = async () => {
  if (!running() || job.desktop) return;
  $('stop').disabled = true;
  try { await api('stop',{id:job.id}); note('已请求停止，正在等待任务状态。'); }
  catch (error) { note(error.message); }
  finally { $('stop').disabled = false; }
};

async function connect() {
  const id = ++view;
  const result = await api('projects');
  if (view !== id) return;
  projects = result.projects;
  demo = !!result.demo;
  if (demo) {
    $('connection').textContent = '本机演示';
    document.title = '青鸟 · 本机演示';
    input.placeholder = '模拟发送消息';
  }
  $('login').hidden = true;
  $('connecting').hidden = true;
  app.hidden = false;
  drawer(!phone.matches);
  let active;
  try { active = (await api('activity')).job; } catch { /* A removed project has no accessible activity. */ }
  if (id !== view) return;
  loggedIn = true;
  lastSync = Date.now();
  if (active?.hasDiff && active.session)
    lastChange = {project:active.project,session:active.session,id:active.id};
  if (active?.finished) active = undefined;
  const target = projects.find(p => !p.pending && p.id === active?.project)
    || projects.find(p => !p.pending && p.selected);
  if (target) await selectProject(target,active?.project === target.id ? active : undefined);
  else { controls(); list(); $('choose').click(); }
}
document.addEventListener('visibilitychange',poll);
setInterval(poll,1000);

// The Feishu button carries its credential in a fragment. Strip it from the
// current history entry before any API call, including in a hidden tab.
function takeLink() {
  if (!location.hash) return;
  const token = /^#pair=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
  try { history.replaceState(null, '', location.pathname); }
  catch {
    // Some embedded browsers disable history changes. Fall back to the
    // clean login page without redeeming a link we couldn't remove.
    location.replace(location.pathname);
    return;
  }
  return token;
}

let entry = 0;
async function enter() {
  const id = ++entry;
  let linkToken = takeLink();
  let hint = '';
  if (linkToken) {
    if (!loggedIn) {
      $('login').hidden = true;
      $('connecting').hidden = false;
    }
    // A background preview must not claim the user's one-time login.
    if (document.prerendering || document.hidden) await new Promise(resolve => {
      function visible() {
        if (document.prerendering || document.hidden) return;
        document.removeEventListener('prerenderingchange',visible);
        document.removeEventListener('visibilitychange',visible);
        resolve();
      }
      document.addEventListener('prerenderingchange',visible);
      document.addEventListener('visibilitychange',visible);
    });
    if (id !== entry) return;
    try { await api('pair',{linkToken}); }
    catch { hint = '未能自动连接。请使用最新的备用码，或在飞书重新发送「网页」。'; }
    finally { linkToken = undefined; }
  }
  // Reopening a used button should still work with a valid session cookie.
  if (id !== entry || loggedIn) return;
  try { await connect(); }
  catch (error) {
    if (id !== entry) return;
    login();
    $('pairError').textContent = error.message === '请先配对。' ? hint : error.message;
  }
}
window.addEventListener('hashchange',enter);
enter();
