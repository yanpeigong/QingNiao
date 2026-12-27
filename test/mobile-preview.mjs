// Local UI fixture only. All state is in memory, with no bridge or Codex imports.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const projects = [
  { id: 'bird', host: 'local', name: 'QingNiao' },
  { id: 'notes', host: 'local', name: '山海笔记' },
  { id: 'atlas', host: 'studio', name: 'Atlas' },
  { id: 'docs', host: 'studio', name: '设计文档', pending: true },
];
const models = [
  { model: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
  { model: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', isDefault: false, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
];
const sessions = [];
function turn(prompt, reply, extra = []) {
  return { id: randomUUID(), messages: [
    ...[prompt, ...extra].map(text => ({ role: 'user', text })), { role: 'assistant', text: reply },
  ] };
}
function add(project, title, minutes = 0, ...turns) {
  const session = { project, id: randomUUID(), title, updated: Date.now() - minutes * 60000, branch: 'main', turns };
  sessions.push(session);
  return session;
}
let selected = add('bird', '优化项目搜索', 4,
  turn('搜项目时，能忽略大小写和首尾空格吗？',
    '可以。项目名和关键词都先做一次处理，再比较。\n\n```ts\nconst normalize = (s: string) =>\n  s.trim().toLowerCase()\n```'),
  turn('再测一下中英文混合的项目名。', '补了 3 个用例，**全部通过**。\n\n输入 `codex` 就能找到「青鸟 Codex」。清空搜索框后，项目会恢复原来的顺序。'));
add('bird', '整理飞书审批提示', 47, turn('审批卡片上要放哪些信息？', '先放主机、目录和完整命令，再说明原因。'));
add('bird', '修复代码块换行', 180, turn('窄屏上长代码怎么显示？', '保留缩进，代码块可以独立横向滚动。'));
add('bird', '同步远端会话进度', 1520, turn('切到旧消息时还会自动滚动吗？', '不会。收到新消息时，可以点向下箭头回到最新位置。'));
add('bird', '补充首次连接指南', 2040, turn('把首次连接的步骤写短一点。', '在飞书发送「网页」，打开链接，输入 8 位配对码。'));
add('bird', '排查 SSH 重连超时', 4700, turn('重连时会重复发送吗？', '不会自动重发，请先检查原会话中的进度。'));
add('bird', '调整深色模式对比度', 14500, turn('辅助文字太暗了。', '已调亮深色模式下的时间、分支名和输入提示。'));
add('notes', '按月份整理旅行照片', 24, turn('按拍摄时间还是导入时间分组？', '优先用拍摄时间，缺少拍摄信息时再用导入时间。'));
add('atlas', '检查地图加载速度', 16, turn('地图首次加载为什么慢？', '首屏请求了视口之外的图块，可以等拖动地图时再加载。'));
add('atlas', '给地点列表加筛选', 80, turn('怎么只看收藏过的地点？', '点列表顶部的「已收藏」，再点一次恢复全部地点。'));
add('atlas', '整理部署脚本', 3200, turn('构建产物放在哪里？', '前端构建产物都在 `dist` 目录下。'));

let loggedIn = true;
let job = null;
let started = 0;
const busy = () => !!job && !job.finished;
function advance(stop = false) {
  if (!busy()) return;
  const elapsed = Date.now() - started;
  if (elapsed >= 1500) {
    job.status = '检查中';
    job.hasDiff = true;
    job.changes = '已生成改动';
    job.reply = '已读完相关代码，正在核对测试用例。';
  }
  if (elapsed >= 3500) job.status = '运行测试';
  if (!stop && elapsed < 6000) return;
  job.finished = true;
  job.status = stop ? '已停止' : '已完成';
  job.reply = stop ? '已停止这次演示。' :
    '演示完成。' + (job.adjustments.length ? '已收到补充指令。' : '') + '模拟测试全部通过，未执行真实命令。';
  selected.turns.push(turn(job.prompt, job.reply, job.adjustments));
  selected.updated = Date.now();
}

function api(action, data, send) {
  const error = message => send(400, { error: message });
  advance();
  if (action === 'pair') {
    if (data.code !== '12345678') return error('预览环境请使用演示码 12345678。');
    loggedIn = true;
    return send(200, { ok: true });
  }
  if (!loggedIn) return send(401, { error: '请使用演示码 12345678。' });
  if (action === 'logout') {
    loggedIn = false;
    return send(200, { ok: true });
  }
  if (action === 'ping') return send(200, {ok:true});
  if (action === 'projects') return send(200, { demo:true, projects: projects.map(p => ({
    ...p, pending: !!p.pending, selected: p.id === selected.project, session: p.id === selected.project ? selected.id : undefined,
  })) });
  if (action === 'diff' && job?.hasDiff && job.id === data.id)
    return send(200, {diff: 'diff --git a/search.ts b/search.ts\n--- a/search.ts\n+++ b/search.ts\n@@ -1 +1 @@\n-const key = input.toLowerCase()\n+const key = input.trim().toLowerCase()'});
  if (action === 'activity') return send(200, { job });
  if ((action === 'send' || action === 'steer') && (typeof data.prompt !== 'string' || !data.prompt.trim()))
    return error('请输入消息。');
  if (action === 'stop' || action === 'steer') {
    if (!busy() || job.id !== data.id) return error('这次任务已经结束。');
    if (action === 'stop') advance(true);
    else job.adjustments.push(data.prompt);
    return send(200, { ok: true });
  }
  const project = projects.find(p => p.id === data.project);
  if (!project || project.pending) return error('请先在飞书授权该项目。');
  if (action === 'models') return send(200, { models });
  const list = sessions.filter(s => s.project === project.id).sort((a, b) => b.updated - a.updated);
  const active = s => busy() && s.id === job.session;
  if (action === 'sessions') return send(200, { readOnly: false,
    sessions: list.map(({ turns, project, ...s }) => ({ ...s, active: active(s) })) });
  const session = list.find(s => s.id === data.session);
  if (action === 'history' && session) {
    const end = data.cursor ? Number(data.cursor) : session.turns.length;
    const start = Math.max(0, end - 2);
    return send(200, { turns: session.turns.slice(start, end), active: active(session), next: start ? String(start) : undefined });
  }
  if (action !== 'send' || (data.session && !session)) return error('请选择会话。');
  if (busy()) return error('已有任务在执行。');
  const prompt = data.prompt.trim();
  selected = session ?? add(project.id, prompt.slice(0, 22));
  started = selected.updated = Date.now();
  job = { id: randomUUID(), project: project.id, session: selected.id, prompt, status: '思考中',
    plan: ['查看项目代码', '核对测试用例', '运行测试'], reply: '', adjustments: [], finished: false };
  send(200, { job });
}

const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']], ['/logo.png', ['logo.png', 'image/png']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']], ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);
createServer(async (req, res) => {
  // Exercise the same browser restrictions as the bundled UI.
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; " +
    "img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  function send(status, data, type = 'application/json; charset=utf-8') {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
  }
  const host = req.headers.host;
  if (!['127.0.0.1:4318', 'localhost:4318'].includes(host) ||
      (req.headers.origin && req.headers.origin !== 'http://' + host)) return send(403, { error: '仅限本机预览。' });
  const file = files.get(req.url);
  if (req.method === 'GET' && file) {
    try { return send(200, await readFile(new URL('../dist/mobile/' + file[0], import.meta.url)), file[1]); }
    catch { return send(503, { error: '请先运行 pnpm build。' }); }
  }
  const action = /^\/api\/([a-z]+)$/.exec(req.url)?.[1];
  if (req.method !== 'POST' || !action) return send(404, { error: '未找到页面。' });
  try {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 32768) return send(413, { error: '消息过长。' });
    }
    api(action, JSON.parse(body || '{}'), send);
  } catch { send(400, { error: '请求格式有误。' }); }
}).listen(4318, '127.0.0.1', () => {
  console.log('青鸟本机预览 http://127.0.0.1:4318/ · 仅使用演示数据 · 退出后用 12345678 登录');
});
