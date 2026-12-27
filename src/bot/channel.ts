import { MobileDesk } from '../mobile/desk';
import { MobileError } from '../mobile/server';
import { historyFor, type CardTurn } from '../session/history';
import { stopLiveView } from '../project/live-view';
import { keyForRoute, refreshRemoteProjects, remoteInfo } from '../project/routes';
import { agentForRoute } from '../agent/codex/for-route';
import { desktopMessages, desktopNotice } from '../agent/codex/desktop-queue';
import { PrivateChannel, canStartTopic, checkRecipient, matchesPrivateProject, projectTopic, resolveProjectThread } from '../private-channel';
import type {
  LarkChannel,
  LarkChannelOptions,
  NormalizedMessage,
} from '@larksuiteoapi/node-sdk';
import { Domain, LoggerLevel, createLarkChannel, internalCache } from '@larksuiteoapi/node-sdk';
import type { AgentAdapter, AgentUiRequest } from '../agent/types';
import { handleCardAction, setUiTarget } from '../card/dispatcher';
import { DmProgress, dmTurns } from '../card/dm-progress';
import { dmModelFor, validateDmModel } from '../commands/dm-model';
import { sendManagedCard, updateManagedCard } from '../card/managed';
import { renderOmpUiRequestCard, renderOmpUiResultCard } from '../card/omp-ui';
import { renderCard } from '../card/run-renderer';
import {
  ReliableProgress,
  renderMarkdownProgressCard,
  renderNonStreamingCard,
} from '../card/reliable-progress';
import {
  finalizeIfRunning,
  visibleReply,
  initialState,
  markIdleTimeout,
  markInterrupted,
  reduce,
  type RunState,
} from '../card/run-state';
import { renderText } from '../card/text-renderer';
import { welcomeCard } from '../card/templates';
import { offerDmProjects, tryHandleCommand, type Controls } from '../commands';
import type { AppConfig } from '../config/schema';
import {
  getAgentStopGraceMs,
  getAgentBackend,
  getIncludeRoutingIdsInPrompt,
  getOmpModel,
  getMaxConcurrentRuns,
  getMessageReplyMode,
  getRequireMentionInGroup,
  getRunIdleTimeoutMs,
  getShowToolCalls,
  isChatAllowed,
  isProjectAllowed,
  isUserAllowed,
} from '../config/schema';
import { resolveAppSecret } from '../config/secret-resolver';
import { log, withTrace } from '../core/logger';
import { MediaCache, type LocalAttachment } from '../media/cache';
import type { SessionStore } from '../session/store';
import { JsonTaskStore } from '../task/store';
import type { TaskRecord, TaskStatus } from '../task/types';
import type { WorkspaceStore } from '../workspace/store';
import type { ProjectCatalog } from '../project/catalog';
import type { Project, ProjectBindingStore } from '../project/types';
import { ActiveRuns, type RunHandle } from './active-runs';
import { ChatModeCache, type ChatMode } from './chat-mode-cache';



import { expandInteractiveCard } from './interactive-card';
import { startKeepalive } from './keepalive';
import { configureNetwork } from './network-config';
import { PendingQueue } from './pending-queue';
import { ProcessPool } from './process-pool';
import { containsPairingLink, fetchQuotedContext, renderQuotedBlock, type QuotedContext } from './quote';
import { removeReaction } from './reaction';
import { isThreadScoped } from './scope';
import { SessionSyncManager } from '../session/sync';
import { bindNativeTopicSession } from '../project/topic-session';
import { fetchFeishuTopicTitle } from '../project/topic-title-sync';
import { requireOwner, requireTestRoot } from '../private-test';
import { threadTitleFromText } from './thread-title';

const DEBOUNCE_MS = 600;

// SDK deduplication keys use the carrier id, operator and button value,
// *not* the click event id. A 12-hour lock makes static menus one-shot.
// Only navigation gets a short double-tap window. Keep the SDK's normal
// retention for IMs, approvals, stop, command forms and unknown buttons.
const NAVIGATION_DEBOUNCE_MS = 750;
const EVENT_RETENTION_MS = 12 * 3_600_000;
function navigationKey(key: string): boolean {
  const payload = /^card:[^:]+:[^:]+:[^|]*\|[^|]*\|[^|]*\|(.*)$/.exec(key)?.[1];
  if (!payload) return /^card:[^:]+:[^:]+:select_static\|panel_(host|project)\|/.test(key);
  const cmd = /"cmd":"([a-z.]+)"/.exec(payload)?.[1] ?? '';
  return /^(history\.(nav|current)|panel\.(host|project|projects|clear|home|back|refresh|work|preview|chat|create|page|switch|retry|sessions|manage|picker)|projects(\.(host|page|refresh))?|project\.(sessions|status|open|use|work)|sessions(\.(search|page|refresh))?|session\.(detail|open)|archived(\.(page|detail))?|tasks|task\.detail|help|status|welcome|new|sync|remote\.page)$/.test(cmd)
    || cmd === 'dm.reply' || cmd === 'dm.menu' || cmd === 'model.select'
    || (cmd === 'session' && /"arg":"new"/.test(payload))
    || (cmd === 'remote.action' && /"arg":"[^ "]+ (sessions(\.(page|refresh|search))?|session\.(detail|open)|new|sync|status|tasks)( |")/.test(payload))
    || /^card:[^:]+:[^:]+:select_static\|panel_(host|project)\|/.test(key);
}

export const channelCache: NonNullable<LarkChannelOptions['cache']> = {
  get: (key, options) => internalCache.get(key, options),
  set: (key, value, expires, options) => {
    if (options?.namespace === 'channel:seen' && (typeof key !== 'string' || !navigationKey(key)))
      expires = Date.now() + EVENT_RETENTION_MS;
    return internalCache.set(key, value, expires, options);
  },
};

interface QueuedRoute {
  cwd: string;
  projectKey: string;
  session?: string;
  grant?: symbol;
  selectionVersion?: symbol;
  groupTopic?: string;
  dmQuote?: QuotedContext;
}
const queuedRoute = new WeakMap<NormalizedMessage, QueuedRoute>();

function dmSelection(workspaces: WorkspaceStore, sessions: SessionStore, scope: string, currentTask?: string) {
  const cwd = workspaces.cwdFor(scope);
  return {
    cwd, host: workspaces.selectedHost(scope) ?? 'local', currentTask,
    browsing: workspaces.isBrowsing(scope), selectionVersion: workspaces.selectionVersion(scope),
    grant: cwd ? workspaces.remoteGrant(scope, cwd) : undefined,
    session: cwd ? sessions.resumeFor(scope, cwd) : undefined,
  };
}

function dmReady(workspaces: WorkspaceStore, scope: string, version: symbol | undefined): boolean {
  return !workspaces.isBrowsing(scope) && workspaces.selectionVersion(scope) === version;
}

function remoteText(msg: NormalizedMessage): boolean {
  return msg.rawContentType === 'text' && !msg.resources.length &&
    (msg.chatType === 'group' || !msg.replyToMessageId) && !!msg.content.trim();
}

function groupSelection(bindings: ProjectBindingStore | undefined, msg: NormalizedMessage,
                        activeRuns: ActiveRuns, tasks: JsonTaskStore) {
  const project = bindings?.findProjectByChat(msg.chatId);
  if (!bindings || !project || msg.chatType !== 'group') return;
  const records = bindings.topicsForProject(project.projectKey).filter(t => t.chatId === msg.chatId);
  const topics = new Map(records.map(t => [t.topicId, t.codexThreadId]));
  const alias = msg.rootId && records.find(t => t.rootMessageId === msg.rootId)?.topicId;
  const scope = msg.chatId + ':' + (msg.threadId || alias || msg.rootId || msg.messageId);
  return {cwd:project.cwd, projectKey:project.projectKey, topics,
    currentTask:activeRuns.has(scope) ? tasks.latestForScope(scope)?.taskId : undefined};
}

function matchesRemote(workspaces: WorkspaceStore, scope: string, project: Project, grant: symbol): boolean {
  const info = remoteInfo(project.cwd);
  return !!info && !project.chatId && project.hostId === info.host &&
    project.projectKey === keyForRoute(project.cwd) &&
    workspaces.remoteGrant(scope, project.cwd) === grant;
}

// Lark SDK logs API errors at error level even when the caller catches them.
// These specific codes are EXPECTED in our flow (wiki-node lookup that
// usually misses, fileComment.get that we deliberately let fall back to
// .list) and the surrounding noise is already covered by our own logs.
const SUPPRESSED_API_ERROR_CODES = new Set([
  131005, // wiki.space.getNode "not found" — the doc isn't a wiki node
  1069307, // drive.fileComment.get "not exist" — fall back to .list
  1069302, // drive.fileCommentReply.create — whole-doc comments don't accept replies; fall back to fileComment.create
]);

function buildQuietLogger(): {
  error: (...m: unknown[]) => void;
  warn: (...m: unknown[]) => void;
  info: (...m: unknown[]) => void;
  debug: (...m: unknown[]) => void;
  trace: (...m: unknown[]) => void;
} {
  // Match either `{ code: <feishu-code> }` (the response data SDK logs as
  // its second arg) or an AxiosError where the feishu code lives at
  // `err.response.data.code` (which the SDK logs raw).
  const codeFromObj = (m: unknown): number | undefined => {
    if (!m || typeof m !== 'object') return undefined;
    const top = (m as { code?: unknown }).code;
    if (typeof top === 'number') return top;
    const nested = (m as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
    return typeof nested === 'number' ? nested : undefined;
  };
  const isSuppressed = (msg: unknown): boolean => {
    if (Array.isArray(msg)) return msg.some(isSuppressed);
    const code = codeFromObj(msg);
    return code !== undefined && SUPPRESSED_API_ERROR_CODES.has(code);
  };
  return {
    error: (...args: unknown[]) => {
      if (args.some(isSuppressed)) return;
      log.warn('sdk', 'error', { args: stringifyArgs(args) });
    },
    warn: (...args: unknown[]) => log.warn('sdk', 'warn', { args: stringifyArgs(args) }),
    info: (...args: unknown[]) => log.info('sdk', 'info', { args: stringifyArgs(args) }),
    debug: () => {},
    trace: () => {},
  };
}

function stringifyArgs(args: unknown[]): string {
  // SDK exceptions may include a full request body and its headers.
  return args.map(a=>{
    if (typeof a==='string' && /^[a-zA-Z :_./-]{1,96}$/.test(a)) return a;
    const code=(a as {code?:unknown}|null)?.code;
    return typeof code==='number' ? 'code='+String(code) : '[private]';
  }).join(' ');
}

export interface BridgeChannel {
  mobile?: MobileDesk;
  channel: LarkChannel;
  disconnect(): Promise<void>;
}

interface WebPairing {
  origin: string;
  code: string;
  linkToken: string;
  expiresAt?: number;
}

function pairingCard({origin, code, linkToken, expiresAt}: WebPairing) {
  if (!/^[\w-]{43}$/.test(linkToken) || !/^\d{8}$/.test(code) || URL.parse(origin)?.origin !== origin)
    throw Error('网页配对信息无效。');
  const end = expiresAt === undefined ? undefined : new Date(expiresAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  const deadline = end && `${end.getMonth() + 1} 月 ${end.getDate()} 日 ${pad(end.getHours())}:${pad(end.getMinutes())}`;
  const validity = end && end.getTime() - Date.now() < 5 * 60_000 ? '网页关闭前有效' : '5 分钟内有效';
  const line = (content: string) => ({tag:'div', text:{tag:'plain_text', content}});
  return {
    schema:'2.0', config:{enable_forward:false,summary:{content:'青鸟网页配对'}},
    header:{template:'blue',title:{tag:'plain_text',content:'连接青鸟网页版'}},
    body:{elements:[
      line('点击按钮一键连接。' + validity + '，请勿转发。'),
      {tag:'button',text:{tag:'plain_text',content:'打开网页'},width:'fill',type:'primary_filled',
        behaviors:[{type:'open_url',default_url:origin + '/#pair=' + linkToken}]},
      ...(deadline ? [line(`网页将于 ${deadline}（Mac 时间）自动关闭。发送「关闭网页」可提前关闭。`)] : []),
      line('若未自动连接，可在浏览器打开下方地址。\n备用配对码　' + code),
      line(origin),
    ]},
  };
}

export interface StartChannelDeps {
  web?: { pair(chat: string, message: string): Promise<WebPairing>; revoke(): void };
  cfg: AppConfig;
  agent: AgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  controls: Controls;
  projectCatalog?: ProjectCatalog;
  projectBindings?: ProjectBindingStore;
  taskStore?: JsonTaskStore;
}

export async function startChannel(deps: StartChannelDeps): Promise<BridgeChannel> {
  const { cfg, agent, sessions, workspaces, controls, projectCatalog, projectBindings } = deps;
  const owner = requireOwner(cfg);
  const shutdown = new AbortController();

  const taskStore = deps.taskStore ?? new JsonTaskStore();
  const activeRuns = new ActiveRuns();
  const sessionSync = new SessionSyncManager();
  // ChatModeCache stays per-bridge-instance — invalidated on restart along
  // with everything else. Topic-mode chats only need one chat.get() call ever.
  const chatModeCache = new ChatModeCache();
  // Concurrency cap — reads `preferences.maxConcurrentRuns` on each acquire,
  // so /config bumps take effect for the next run.
  const pool = new ProcessPool(() => getMaxConcurrentRuns(controls.cfg));

  // Apply network-layer overrides (HTTP timeout + proxy from env). Idempotent;
  // safe to call on every startChannel (used by /account change hot-reload too).
  const netOverrides = configureNetwork();

  // Resolve the App Secret to plaintext. The config field can be a literal
  // string, a "${VAR}" template, or a {source, id} SecretRef referencing
  // the encrypted keystore / env / file / exec provider. Re-resolved on
  // every startChannel so /account change picks up new secrets.
  const appSecret = await resolveAppSecret(cfg);

  const opts: LarkChannelOptions = {
    appId: cfg.accounts.app.id,
    appSecret,
    domain: cfg.accounts.app.tenant === 'lark' ? Domain.Lark : Domain.Feishu,
    source: 'feishu-omp-bridge',
    loggerLevel: LoggerLevel.info,
    logger: buildQuietLogger(),
    policy: {
      dmMode: 'allowlist', dmAllowlist: [owner],
      requireMention: false,
      respondToMentionAll: false,
    },
    // Disable per-chat serialization so we can implement our own
    // debounce + run-chain policy (see pending-queue + runChain below).
    cache: channelCache,
    safety: {
      dedup: { ttl: NAVIGATION_DEBOUNCE_MS },
      chatQueue: { enabled: false },
    },
    // Attach raw Feishu event body to normalized events so we can read fields
    // the normalizer drops (e.g. action.form_value on CardKit 2.0 form submits).
    includeRawEvent: true,
    outbound: {
      streamThrottleMs: 400,
    },
    // SDK 1.65.0-alpha.3+ knobs.
    wsConfig: {
      // 3s liveness watchdog: if no inbound message arrives within 3s after
      // the last ping, SDK presumes connection dead and forces a reconnect.
      pingTimeout: 3,
    },
    // 8s handshake timeout (replaces hardcoded 15s). Fast-fail + fast-retry
    // beats slow-fail in unstable networks.
    handshakeTimeoutMs: 8_000,
    // Optional WS-layer proxy agent (only when HTTPS_PROXY / HTTP_PROXY env set).
    ...(netOverrides.agent ? { agent: netOverrides.agent } : {}),
  };

  const guard = new PrivateChannel(createLarkChannel(opts),owner,projectBindings);
  await guard.restore();
  const channel = guard.channel;
  const media = new MediaCache(channel);
  // Pending → run handoff: while a run is active on a chat, block its pending
  // queue so messages keep accumulating without flushing. When the run ends,
  // unblock arms a fresh quiet-window timer. Net effect: at most one run per
  // chat in flight, and everything sent during a run merges into the next
  // batch (only flushed once 600ms of silence has passed *after* the run).
  const flush = (scope: string, batch: NormalizedMessage[], inline?: CardTurn) => {
    const firstMsg = batch[0];
    if (!firstMsg) return;
    pending.block(scope);
    const start = activeRuns.starting(scope);
    const signal = AbortSignal.any([shutdown.signal, start.signal]);
    void withTrace({ chatId: firstMsg.chatId }, async () => {
      log.info('flush', 'start', { scope, batchSize: batch.length });
      // Pool slot acquired here, released in finally. Across-the-bridge cap.
      let release: (()=>void) | undefined;
      try {
        if (inline && !await inline.ready()) return;
        release = await pool.acquire();
        if (signal.aborted) return;
        const mode = await chatModeCache.resolve(channel, firstMsg.chatId);
        await runAgentBatch({
          inline,
          sessionSync,
          shutdown: signal,
          channel,
          agent,
          sessions,
          workspaces,
          activeRuns,
          media,
          batch,
          controls,
          scope,
          mode,
          projectCatalog,
          projectBindings,
          taskStore,
        });
      } catch (err) {
        log.fail('flush', err);
      } finally {
        start.done();
        release?.();
        // No-op if runAgentBatch already displayed the terminal state.
        if (inline) await inline.finish('本轮未正常完成，请确认任务状态后再试。')
          .catch(() => log.warn('history', 'finish-failed'));
        pending.unblock(scope);
        log.info('flush', 'end');
      }
    });
  };
  const pending = new PendingQueue(DEBOUNCE_MS, flush);
  const mobile = deps.web && projectCatalog ? new MobileDesk({
    agent, controls, catalog: projectCatalog, activeRuns, taskStore, pending, workspaces, sessions,
    direct: chat => !shutdown.signal.aborted && guard.direct(chat) && !projectBindings?.findProjectByChat(chat),
    submit(message, turn) {
      const chat = message.chatId;
      const route = dmSelection(workspaces, sessions, chat);
      if (!route.cwd || route.browsing || (route.host !== 'local' && !route.grant))
        throw new Error('网页会话已失效');
      historyFor(channel).clear(chat);
      sessionSync.stop(chat);
      stopLiveView(channel);
      queuedRoute.set(message, {
        cwd:route.cwd, session:route.session, grant:route.grant,
        selectionVersion:route.selectionVersion, projectKey:keyForRoute(route.cwd),
      });
      chatModeCache.rememberPrivate(chat);
      flush(chat, [message], turn);
    },
  }) : undefined;

  // Counter for stdout reconnect escalation; reset on `reconnected`.
  let consecutiveReconnects = 0;

  // The SDK does not serialize DMs. The first recipient check can touch disk,
  // so remember arrival order before awaiting it. Closing must win over an
  // earlier request, even while Cloudflare is still assigning the URL.
  const webMessages = new Set<string>();
  let receivedWeb = 0, handledWeb = 0, pairing = 0;
  async function handleWeb(msg: NormalizedMessage, order: number) {
    const {chatId, messageId} = msg;
    const allowed = () => !shutdown.signal.aborted && guard.direct(chatId) &&
      !projectBindings?.findProjectByChat(chatId) && cfg.accounts.app.id === controls.cfg.accounts.app.id &&
      msg.senderId === owner && isUserAllowed(controls.cfg, owner) && owner === requireOwner(controls.cfg);
    if (!messageId || !allowed() || webMessages.has(messageId)) return;
    if (webMessages.size >= 1024) webMessages.delete(webMessages.values().next().value!);
    webMessages.add(messageId);
    if (order <= handledWeb) return;
    handledWeb = order;
    const web = deps.web;
    if (!mobile || !web) {
      await channel.send(chatId, {markdown:'网页未开启。启动青鸟时加上 `--web quick` 可按需开启临时公网链接，也可发「项目」继续使用飞书。'});
      return;
    }
    if (['退出网页','关闭网页','/web logout'].includes(msg.content.trim())) {
      pairing = 0;
      web.revoke();
      await channel.send(chatId, {markdown:'已退出网页，旧链接和配对码已失效。进行中的任务可用 /stop 停止。'});
      return;
    }
    if (pairing) return;
    pairing = order;
    const current = () => pairing === order && allowed();
    let issued = false;
    try {
      const ticket = await web.pair(chatId, messageId);
      if (!current()) return;
      if (ticket.expiresAt !== undefined && ticket.expiresAt <= Date.now())
        throw new MobileError('临时网页已到期。');
      issued = true;
      await channel.send(chatId, {card:pairingCard(ticket)});
    } catch (err) {
      if (!current()) return;
      // Never echo a provider or SDK exception, including a failed card payload.
      if (issued) web.revoke();
      const reason = !issued && err instanceof MobileError && !containsPairingLink(err.message)
        ? err.message : '暂时无法发送网页配对信息。';
      const markdown = /重试|重新发送/.test(reason) ? reason : reason + ' 请稍后重新发送「网页」。';
      await channel.send(chatId, {markdown});
    } finally {
      if (pairing === order) pairing = 0;
    }
  }

  const clickEvents = new Map<string,number>();
  channel.on({
    message: async (msg) => {
      // Freeze the route before awaiting even the private recipient check.
      const received = msg.chatType === 'p2p' ? dmSelection(workspaces, sessions, msg.chatId,
        activeRuns.has(msg.chatId) ? taskStore.latestForScope(msg.chatId)?.taskId : undefined,
      ) : undefined;
      const group = msg.senderId === owner ? groupSelection(projectBindings, msg, activeRuns, taskStore) : undefined;
      const webOrder = msg.chatType === 'p2p' && msg.rawContentType === 'text' &&
        ['网页','/web','退出网页','关闭网页','/web logout'].includes(msg.content.trim()) ? ++receivedWeb : 0;
      if (shutdown.signal.aborted || !await guard.message(msg)) return;
      if(msg.chatType==='p2p') chatModeCache.rememberPrivate(msg.chatId);
      if (webOrder) {
        await handleWeb(msg, webOrder).catch(() => log.warn('web', 'pairing-reply-failed'));
        return;
      }
      await withTrace({ chatId: msg.chatId, msgId: msg.messageId }, () =>
        intakeMessage({
          received, group, shutdown: shutdown.signal,
          channel,
          agent,
          sessions,
          workspaces,
          activeRuns,
          media,
          pending,
          msg,
          controls,
          chatModeCache,
          projectCatalog,
          projectBindings,
          sessionSync,
          taskStore,
        }),
      ).catch((err) => log.fail('intake', err));
    },
    reject: (evt) => {
      log.info('intake', 'reject', { chatId: evt.chatId, reason: evt.reason });
    },
    cardAction: async (evt) => {
      if (shutdown.signal.aborted || evt.operator?.openId !== owner) return;
      const raw = evt.raw as {event_id?:string; header?:{event_id?:string}} | undefined;
      const eventId = raw?.event_id || raw?.header?.event_id;
      if (eventId) {
        if ((clickEvents.get(eventId) ?? 0) > Date.now()) return;
        if (clickEvents.size >= 8192) clickEvents.delete(clickEvents.keys().next().value!);
        clickEvents.set(eventId, Date.now() + EVENT_RETENTION_MS);
      }
      const work = withTrace({ chatId: evt.chatId, msgId: evt.messageId }, async () => {
        if (!await guard.card(evt.operator?.openId, evt.chatId,evt.messageId) || shutdown.signal.aborted) return;
        if (guard.direct(evt.chatId)) chatModeCache.rememberPrivate(evt.chatId);
        const submit = evt.action.tag === 'button' && /^send_([0-9a-f]{20})$/.exec(evt.action.name ?? '');
        if (submit) {
          // A form is one complete plain-text turn. It has no attachments,
          // quoted message, slash commands or agent-defined callbacks.
          const chat = evt.chatId;
          if (!guard.direct(chat) || owner !== requireOwner(controls.cfg) ||
              !isUserAllowed(controls.cfg, owner) || getAgentBackend(controls.cfg) !== 'codex') return;
          const form = (evt.raw as {action?: {form_value?: Record<string,unknown>}})?.action?.form_value;
          const input = form?.codex_prompt;
          const text = typeof input === 'string' && input.length <= 2000 && Array.from(input).length <= 1000
            ? input.trim() : '';
          const route = dmSelection(workspaces, sessions, chat);
          if (!route.cwd || route.browsing) return;
          const projectKey = keyForRoute(route.cwd);
          const inline = historyFor(channel).claim(chat, owner, evt.messageId, submit[1]!, text, Date.now() + 550);
          if (!inline) return;
          if (!text) return inline.finish('请输入 1 至 1000 字的消息。');
          // Checking the bridge from the card must never start a Codex turn.
          if (text === '/status') {
            const state = activeRuns.has(chat) ? '执行中' : !pending.idle(chat) ? '准备中' :
              route.session ? '已连接，当前空闲' : '新会话，等待第一条消息';
            return inline.finish(state + '。');
          }
          if (!pending.idle(chat) || activeRuns.has(chat))
            return inline.finish('上一条消息仍在处理中，请稍后再发送。');
          const { cwd, host, session, grant, selectionVersion } = route;
          if (!isProjectAllowed(controls.cfg, projectKey, owner) ||
              (host !== 'local' || cwd.startsWith('ssh://')) && !grant)
            return inline.finish('当前项目不可执行，请重新选择会话。');
          const msg: NormalizedMessage = {
            chatId: chat, chatType: 'p2p', senderId: owner, messageId: evt.messageId,
            rawContentType: 'text', content: text, resources: [], mentions: [],
            mentionAll: false, mentionedBot: false, createTime: Date.now(),
          };
          // A submitted form must never merge with a simultaneous native
          // message. Use the regular pool, route rechecks and approval path.
          queuedRoute.set(msg, {cwd, session, grant, selectionVersion, projectKey});
          flush(chat, [msg], inline);
          return;
        }
        await handleCardAction({
          channel,
          evt,
          sessions,
          workspaces,
          activeRuns,
          agent,
          controls,
          pending,
          chatModeCache,
          projectCatalog,
          projectBindings,
          sessionSync,
          taskStore,
        });
      }).catch((err) => log.fail('cardAction', err));
      // Feishu expects a prompt acknowledgement even when group privacy
      // checks or the remote project lookup take several seconds.
      let timeout: NodeJS.Timeout | undefined;
      await Promise.race([work, new Promise<void>(resolve => {
        timeout = setTimeout(resolve, raw && (guard.direct(evt.chatId) || (evt.action.value as {cmd?:string})?.cmd==='history.nav') ? 50 : 1200);
      })]).finally(() => clearTimeout(timeout));
    },
    reconnecting: () => {
      handledWeb = receivedWeb;
      if (pairing) {
        pairing = 0;
        deps.web?.revoke();
      }
      consecutiveReconnects++;
      log.warn('ws', 'reconnecting', { consecutive: consecutiveReconnects });
      // Stdout escalation — surface jitter that's hidden in the file log.
      if (consecutiveReconnects === 3) {
        console.error('⚠️ 已连续重连 3 次,网络可能不稳。');
      } else if (consecutiveReconnects === 10) {
        console.error('❌ 已连续重连 10 次,建议在飞书发 /reconnect 或重启 bot。');
      }
    },
    reconnected: () => {
      if (consecutiveReconnects > 1) {
        log.info('ws', 'recovered', { afterAttempts: consecutiveReconnects });
      } else {
        log.info('ws', 'reconnected');
      }
      consecutiveReconnects = 0;
    },
    // Classify common WS errors into the `network` phase so /doctor and grep
    // can find them without scanning generic `ws.fail` entries.
    error: (err) => {
      const msg = err?.message ?? String(err);
      if (containsPairingLink(msg) || containsPairingLink(err?.stack ?? '')) {
        log.warn('ws', 'private-card-error');
        return;
      }
      if (/ENOTFOUND|getaddrinfo/.test(msg)) {
        log.fail('network', err, { kind: 'dns', code: err.code });
      } else if (/handshake|did not complete/.test(msg)) {
        log.fail('network', err, { kind: 'handshake-timeout', code: err.code });
      } else if (/timeout/i.test(msg)) {
        log.fail('network', err, { kind: 'timeout', code: err.code });
      } else {
        log.fail('ws', err, { code: err.code });
      }
    },
  });

  await channel.connect();

  const identity = channel.botIdentity;
  log.info('ws', 'connected', {
    bot: identity?.name ?? 'unknown',
    openId: identity?.openId ?? '-',
    agent: `${agent.displayName} (${agent.id})`,
    appId: cfg.accounts.app.id,
    procId: controls.processId,
  });
  console.log('正在监听消息。按 Ctrl+C 退出。\n');

  // App-level keepalive: 15s probe + wake-up detection + HTTP reachability.
  // Defense-in-depth — the SDK's pingTimeout watchdog handles half-dead WS,
  // this catches anything that the SDK misses (silent state stuck, etc.).
  const probeDomain =
    cfg.accounts.app.tenant === 'lark'
      ? 'https://open.larksuite.com'
      : 'https://open.feishu.cn';
  const keepalive = startKeepalive({
    channel,
    domain: probeDomain,
    forceReconnect: () => controls.restart(),
  });

  return {
    channel, mobile,
    disconnect: async () => {
      mobile?.close();
      deps.web?.revoke();
      shutdown.abort();
      // A reconnect may reuse the WorkspaceStore in this process.
      workspaces.clearRemoteGrants();
      keepalive.stop();
      historyFor(channel).close();
      sessionSync.stopAll();
      stopLiveView(channel);
      pending.cancelAll();
      await channel.disconnect();
      taskStore.markInFlightStale();
      await activeRuns.stopAll();
      await Promise.allSettled([sessions.flush(), workspaces.flush(), projectBindings?.flush(), taskStore.flush()]);
    },
  };
}

interface IntakeDeps {
  received?: ReturnType<typeof dmSelection>;
  group?: ReturnType<typeof groupSelection>;
  shutdown: AbortSignal;
  channel: LarkChannel;
  agent: AgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  media: MediaCache;
  pending: PendingQueue;
  msg: NormalizedMessage;
  controls: Controls;
  chatModeCache: ChatModeCache;
  projectCatalog?: ProjectCatalog;
  projectBindings?: ProjectBindingStore;
  sessionSync?: SessionSyncManager;
  taskStore: JsonTaskStore;
}

async function intakeMessage(deps: IntakeDeps): Promise<void> {
  const {
    channel,
    agent,
    sessions,
    workspaces,
    activeRuns,
    media,
    pending,
    msg: original,
    controls,
    chatModeCache,
    projectCatalog,
    projectBindings,
    sessionSync,
    taskStore,
  } = deps;

  // Resolve scope (and underlying chat mode) once at intake — every
  // downstream consumer keys off these.
  const chatMode = await chatModeCache.resolve(channel, original.chatId);
  const project = projectBindings?.findProjectByChat(original.chatId);
  let msg = original;
  if (original.chatType === 'group') {
    if (!project || !projectBindings || !deps.group || chatMode === 'p2p' ||
        deps.group.cwd !== project.cwd || deps.group.projectKey !== project.projectKey) return;
    const ids = await resolveProjectThread(channel, project, projectBindings, original);
    if (!ids) return;
    msg = {...original, ...ids};
  } else if (project || chatMode !== 'p2p') return;
  const threadScoped = isThreadScoped(chatMode, msg.threadId, Boolean(project));
  const topicBinding = project && projectBindings ? projectTopic(projectBindings, project, msg) : undefined;
  const scope = threadScoped
    ? `${msg.chatId}:${msg.threadId}`
    : msg.chatId;
  log.info('intake', 'enter', {
    scope,
    chatType: msg.chatType,
    chatMode,
    threadId: msg.threadId,
    threadScoped,
    sender: msg.senderId,
    preview: "[private]",
    resources: msg.resources.length,
  });

  // Access control. Silent drop — replying would reveal the bot to
  // unauthorized users and let them spam the chat with denial messages.
  // Operator-defined lists; both empty = allow all (back-compat).
  if (!isUserAllowed(controls.cfg, msg.senderId)) {
    log.info('intake', 'skip-not-allowed-user', {
      scope,
      sender: msg.senderId.slice(-6),
    });
    return;
  }
  // `allowedChats` is intentionally a group-only gate. p2p chat_ids are
  // generated per-user-pair and can't be hijacked by an unauthorized
  // sender, so the user allowlist above is already authoritative for DMs.
  // Restricting p2p by chat_id would also create a chicken-and-egg lockout
  // hazard (the operator must know the chat_id before they ever DM the bot).
  if (msg.chatType !== 'p2p' && !isChatAllowed(controls.cfg, msg.chatId)) {
    log.info('intake', 'skip-not-allowed-chat', {
      scope,
      chatId: msg.chatId.slice(-6),
    });
    return;
  }
  if (project && !isProjectAllowed(controls.cfg, project.projectKey, msg.senderId)) {
    log.info('intake', 'skip-not-allowed-project', {
      scope,
      project: project.projectKey,
      sender: msg.senderId.slice(-6),
    });
    return;
  }

  // Group-mention policy. p2p is always unrestricted; in groups (regular and
  // topic) we drop messages that don't @bot when the user has opted into the
  // quiet-by-default behavior. Slash commands are NOT exempt — the user
  // chose strict mode so the group stays uniformly quiet unless mentioned.
  // @全员 is already filtered by SDK (`respondToMentionAll: false`), so any
  // event reaching here is either targeted or undirected chatter.
  if (
    msg.chatType !== 'p2p' &&
    getRequireMentionInGroup(controls.cfg) &&
    !msg.mentionedBot &&
    !project
  ) {
    log.info('intake', 'skip-no-mention', { scope, chatType: msg.chatType });
    return;
  }

  const currentGroup = () => {
    if (!deps.group || !project || !projectBindings || !msg.threadId || !threadScoped) return false;
    const current = projectBindings.findProjectByChat(msg.chatId);
    if (!matchesPrivateProject(current,msg.chatId) || current.cwd !== deps.group.cwd ||
        current.projectKey !== deps.group.projectKey) return false;
    const topic = projectTopic(projectBindings, current, msg);
    const receivedSession = deps.group.topics.get(msg.threadId) ??
      (msg.rootId ? deps.group.topics.get(msg.rootId) : undefined);
    return topic?.codexThreadId === receivedSession && topic?.topicId === topicBinding?.topicId;
  };
  if (project && !currentGroup()) return;
  const context = {
    channel,
    msg,
    scope,
    chatMode,
    sessions,
    workspaces,
    agent,
    activeRuns,
    controls,
    projectCatalog,
    projectBindings,
    taskStore,
    pending,
    sessionSync,
  };
  if (await tryHandleCommand(context)) {
    // Only commands that explicitly stop or change the target may clear pending work.
    log.info('intake', 'command', { scope });
    return;
  }

  if (deps.shutdown.aborted) return;
  const received = deps.received;
  const rejectMessage = async (markdown: string) => {
    await channel.send(msg.chatId, { markdown }, { replyTo: msg.messageId, ...(threadScoped ? { replyInThread: true } : {}) });
  };
  if (received) {
    const current = dmSelection(workspaces, sessions, scope);
    // Commands remain available while the owner is choosing a session.
    // Text received during that window cannot become a new task afterwards.
    if (received.browsing || current.browsing)
      return rejectMessage('请先点一个会话标题或「新会话」，再发送消息。');
    if (received.selectionVersion !== current.selectionVersion ||
        received.host !== current.host || received.cwd !== current.cwd ||
        received.grant !== current.grant || received.session !== current.session) {
      return rejectMessage('项目或会话已变更。请确认当前会话后重发。');
    }
  }
  const explicit = msg.content.trimStart().startsWith('!');
  const dmTurn = received ? dmTurns.get(channel) : undefined;
  const automatic = !!received?.currentTask && !!dmTurn && dmTurn.taskId === received.currentTask &&
    dmTurn.version === received.selectionVersion && dmTurn.grant === received.grant && remoteText(msg);
  const steering = explicit || automatic;
  if (activeRuns.desktopRunning(scope))
    return rejectMessage('Mac 正在处理上一条消息，请等待回复后再发送。');
  const receivedTask = received?.currentTask ?? deps.group?.currentTask;
  const sameSteeringTask = () => {
    const task = taskStore.latestForScope(scope);
    return !!receivedTask && activeRuns.has(scope) && task?.taskId === receivedTask &&
      task.status === 'running' && task.chatId === msg.chatId && task.createdBy === msg.senderId &&
      task.topicId === msg.threadId && (!automatic || (
        !!received.session && task.codexThreadId === received.session && task.cwd === received.cwd &&
        task.projectKey === keyForRoute(task.cwd) && dmTurn === dmTurns.get(channel)
      ));
  };
  if (steering && !sameSteeringTask())
    return rejectMessage(automatic ? '当前任务暂时不能接收补充，请检查进度或待确认的操作。' : '当前没有可调整的运行中任务，未提交调整。');
  if (project && !topicBinding) {
    if (!await canStartTopic(channel,msg)) {
      return rejectMessage('未启动任务。请回复「Codex 工作话题」，或私聊机器人发「项目」，选好项目后点会话标题直接聊。');
    }
    if (deps.shutdown.aborted || !currentGroup()) return;
  }
  let executionProject = project;
  // In a verified private group the group binding is the grant. Never use a
  // DM workspace, its grant, or an unbound scope's remembered session here.
  if (getAgentBackend(controls.cfg) === 'codex') {
    if (project?.cwd.startsWith('ssh://')) {
      if (!deps.group || !currentGroup() || msg.senderId !== requireOwner(controls.cfg)) return;
      if (!remoteText(msg)) return rejectMessage('服务器任务仅接收文字，请移除附件后重发。');
      const session = topicBinding?.codexThreadId;
      if (sessions.getRaw(scope)?.sessionId && (!session || sessions.resumeFor(scope,project.cwd) !== session))
        return rejectMessage('会话记录与当前话题不匹配，请从工作台重新打开会话。');
      if (deps.group.currentTask || activeRuns.has(scope) || steering) {
        if (!steering)
          return rejectMessage('当前话题的任务正在运行。请等待完成，或在调整内容前加 !，也可发送 /stop。');
        await checkRecipient(channel,msg.chatId);
        const task = taskStore.latestForScope(scope);
        if (deps.shutdown.aborted || !task || task.taskId !== deps.group.currentTask || task.status !== 'running' ||
            task.chatId !== msg.chatId || task.topicId !== msg.threadId || task.createdBy !== msg.senderId ||
            task.projectKey !== project.projectKey || task.cwd !== project.cwd || !session ||
            task.codexThreadId !== session || !activeRuns.has(scope) || !currentGroup())
          return rejectMessage('没有可确认的当前话题任务，未提交调整。');
        const sent = await activeRuns.submitPrompt(scope,'steer',msg.content.trim()).catch(() => false);
        return rejectMessage(sent ? '已把这条调整加入当前服务器任务。' : '未能提交调整，请检查当前任务状态。');
      }
      queuedRoute.set(msg, {cwd:project.cwd,projectKey:project.projectKey,session,groupTopic:msg.threadId});
      pending.push(scope,msg);
      return;
    }
    const selected=workspaces.cwdFor(scope);
    const host=workspaces.selectedHost(scope) ?? 'local';
    if (received && !selected && projectCatalog) return offerDmProjects(context);
    if (received && (host !== 'local' || selected?.startsWith('ssh://'))) {
      if (chatMode !== 'p2p' || msg.chatId !== scope || msg.senderId !== requireOwner(controls.cfg) ||
          project || topicBinding || msg.threadId) return;
      if (!selected) return rejectMessage('请先选择该服务器上的项目。');
      if (!remoteText(msg)) return rejectMessage('服务器任务仅接收直接发送的文字。请移除附件和消息引用后重发。');
      if (!refreshRemoteProjects() || !remoteInfo(selected)) {
        return rejectMessage('暂时无法核对服务器项目，未发送任务。请重新发送「项目」查看。');
      }
      if (!received.grant) return rejectMessage('当前仅浏览服务器项目。请点「私聊使用」，或发送 /sessions 选择要继续的会话。');
      const remote = await projectCatalog?.get(keyForRoute(selected));
      if (!dmReady(workspaces, scope, received.selectionVersion) ||
          !remote || remote.cwd !== selected || !matchesRemote(workspaces, scope, remote, received.grant) ||
          received.session !== sessions.resumeFor(scope, selected) || !isProjectAllowed(controls.cfg, remote.projectKey, msg.senderId)) {
        return rejectMessage('服务器、项目或会话已变更，未发送任务。请重新选择。');
      }
      if (deps.shutdown.aborted) return;
      if (received.currentTask || activeRuns.has(scope) || steering) {
        // Do not silently create another turn or replay a follow-up after a disconnect.
        if (!steering) {
          return rejectMessage('这条消息未提交。请在当前任务中补充，或等待任务结束。');
        }
        const task = taskStore.latestForScope(scope);
        if (!task || !sameSteeringTask() ||
            task.chatId !== scope || task.createdBy !== msg.senderId ||
            task.projectKey !== remote.projectKey || task.cwd !== selected || !received.session ||
            task.codexThreadId !== received.session || !refreshRemoteProjects() ||
            !matchesRemote(workspaces, scope, remote, received.grant)) {
          return rejectMessage('无法确认正在运行的远程会话，未提交调整。');
        }
        const sent = await activeRuns.submitPrompt(scope, 'steer', msg.content.trim()).catch(() => false);
        if (sent && dmTurn?.progress?.acknowledge()) return;
        return rejectMessage(sent ? '已把这条调整加入当前服务器任务。' : '未能提交调整，请检查当前任务状态。');
      }
      if (sessions.getRaw(scope)?.sessionId && !received.session) {
        return rejectMessage('已绑定的会话不属于此服务器项目。请重新选择会话，或发送 /new。');
      }
      queuedRoute.set(msg, { cwd: selected, projectKey: remote.projectKey, session: received.session,
        grant: received.grant, selectionVersion: received.selectionVersion });
      pending.push(scope, msg);
      return;
    }
    if (!executionProject && msg.chatType==='p2p' && selected && host==='local' && !selected.startsWith('ssh://'))
      executionProject = await projectCatalog?.get('local::'+selected);
    if (!executionProject && msg.chatType === 'p2p') {
      await channel.send(msg.chatId, { markdown: '请先发送「项目」选择主机和项目，也可以直接发送 /use 项目名。' }, { replyTo: msg.messageId });
      pending.cancel(scope);
      return;
    }
    // A Feishu-native topic is the creation gesture for a Codex session.
    // Leave an unbound project topic on the normal run path: the first agent
    // system event supplies the new session id, which is persisted below.
    if (project && msg.threadId && !topicBinding) {
      log.info('session', 'native-topic-start', { scope, topicId: msg.threadId });
    }
  }

  const localStillSelected = () => !deps.shutdown.aborted && (project ? currentGroup() : !!received && (
    dmReady(workspaces, scope, received.selectionVersion) &&
    received.host === 'local' && received.cwd === executionProject?.cwd && !!received.cwd &&
    (workspaces.selectedHost(scope) ?? 'local') === 'local' && workspaces.cwdFor(scope) === received.cwd &&
    received.session === sessions.resumeFor(scope, received.cwd) &&
    (!activeRuns.has(scope) || taskStore.latestForScope(scope)?.cwd === received.cwd)
  ));
  if (!localStillSelected()) return;
  if (steering && !sameSteeringTask()) return rejectMessage('原任务已结束或已切换，未提交调整。');
  // Quoting a preview or stale DM card must not send its reply to the
  // currently selected thread. Check before both live steering and queuing.
  let dmQuote: QuotedContext | undefined;
  if (msg.chatType === 'p2p' && msg.replyToMessageId) {
    dmQuote = await fetchQuotedContext(channel, msg.replyToMessageId, msg.chatId);
    if (!localStillSelected()) return;
    if (!dmQuote) {
      return rejectMessage('未提交任务。引用旧回复不能指定会话。请用「会话」选中目标或点「继续此会话」，再直接发送需求。');
    }
  }
  if (received && !steering && (received.currentTask || activeRuns.has(scope)) && getAgentBackend(controls.cfg) === 'codex')
    return rejectMessage('这条消息未提交。请在当前飞书任务下直接发送文字，或等待任务结束。');
  if (await submitToActiveRun({
    dmQuote,
    steering,
    progress: dmTurn?.progress,
    stillSelected: () => localStillSelected() && (!steering || sameSteeringTask()),
    channel,
    activeRuns,
    media,
    msg,
    scope,
    metadataFirst: getAgentBackend(controls.cfg) !== 'codex',
    project: executionProject,
  })) {
    log.info('intake', 'submitted-active-run', { scope });
    return;
  }

  if (steering || !executionProject) return;
  if (!localStillSelected()) return;
  queuedRoute.set(msg, {
    cwd: requireTestRoot(executionProject.cwd), projectKey: executionProject.projectKey,
    session: project ? topicBinding?.codexThreadId : sessions.resumeFor(scope, executionProject.cwd),
    groupTopic: project ? msg.threadId : undefined,
    selectionVersion: received?.selectionVersion,
    dmQuote,
  });
  const size = pending.push(scope, msg);
  log.info('intake', 'queued', { scope, queueSize: size, debounceMs: DEBOUNCE_MS });
}

async function submitToActiveRun(deps: {
  dmQuote?: QuotedContext;
  steering: boolean;
  progress?: DmProgress;
  stillSelected: () => boolean;
  channel: LarkChannel;
  activeRuns: ActiveRuns;
  media: MediaCache;
  msg: NormalizedMessage;
  scope: string;
  metadataFirst: boolean;
  project?: Project;
}): Promise<boolean> {
  const { channel, activeRuns, media, msg, scope, metadataFirst, project } = deps;
  if (!activeRuns.has(scope)) return false;
  const resources = msg.resources.map((resource) => ({ messageId: msg.messageId, resource }));
  const attachments = await media.resolve(msg.chatId, resources);
  const imagePaths = attachments.filter((attachment) => attachment.kind === 'image').map((attachment) => attachment.path);
  const quotes: QuotedContext[] = [];
  if (msg.replyToMessageId) {
    const quote = deps.dmQuote ?? await fetchQuotedContext(channel, msg.replyToMessageId);
    if (quote) quotes.push(quote);
  }
  const prompt = buildPrompt(
    [msg],
    attachments,
    quotes,
    metadataFirst,
  );
  const kind = deps.steering ? 'steer' : 'follow_up';
  try {
    if (!deps.stillSelected()) return true;
    const submitted = await activeRuns.submitPrompt(
      scope,
      kind,
      prompt,
      imagePaths,
      undefined,
    );
    if (kind === 'steer' && !(submitted && deps.progress?.acknowledge())) {
      await channel.send(
        msg.chatId,
        { markdown: submitted ? '✓ 已把这条调整加入当前执行。' : '当前任务暂时不能接收执行中调整。' },
        { replyTo: msg.messageId, ...(msg.threadId ? { replyInThread: true } : {}) },
      );
    }
    // A refused steering request is terminal. Never replay it as a new turn.
    return kind === 'steer' || submitted;
  } catch (err) {
    if (kind !== 'steer') throw err;
    log.warn('agent', 'steer-failed', { scope, error: err instanceof Error ? err.message : String(err) });
    await channel.send(
      msg.chatId,
      { markdown: `未能加入当前执行：${err instanceof Error ? err.message : String(err)}` },
      { replyTo: msg.messageId, ...(msg.threadId ? { replyInThread: true } : {}) },
    );
    return true;
  }
}

interface RunBatchDeps {
  inline?: CardTurn;
  sessionSync: SessionSyncManager;
  shutdown: AbortSignal;
  channel: LarkChannel;
  agent: AgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  media: MediaCache;
  batch: NormalizedMessage[];
  controls: Controls;
  scope: string;
  mode: ChatMode;
  projectCatalog?: ProjectCatalog;
  projectBindings?: ProjectBindingStore;
  taskStore: JsonTaskStore;
}

interface AgentStreamHooks {
  onUiRequest(request: AgentUiRequest): Promise<void>;
  onUiCancel(targetId: string): Promise<void>;
  onSystem?(sessionId: string, cwd?: string): Promise<void>;
}

async function runAgentBatch(deps: RunBatchDeps): Promise<void> {
  const {
    channel,
    agent,
    sessions,
    workspaces,
    activeRuns,
    media,
    batch,
    controls,
    scope,
    mode,
    projectCatalog,
    projectBindings,
    taskStore,
  } = deps;
  if (batch.length === 0) return;
  const firstMsg = batch[0];
  const lastMsg = batch[batch.length - 1];
  if (!firstMsg || !lastMsg) return;

  const chatId = firstMsg.chatId;
  const threadId = firstMsg.threadId;
  const ticket = queuedRoute.get(firstMsg);
  if (!ticket || deps.shutdown.aborted) return;
  const group = ticket.groupTopic !== undefined;
  const remote = ticket.grant !== undefined || (group && ticket.cwd.startsWith('ssh://'));
  const inline = deps.inline;
  const changed = () => inline ? inline.finish('项目或会话已变更，本次任务未执行。') : channel.send(chatId, {
    markdown:'等待期间项目、会话或授权已变更，本次任务未执行。请确认当前会话后重发。',
  }, {replyTo:lastMsg.messageId, ...(group ? {replyInThread:true} : {})});
  await checkRecipient(channel,chatId);
  if (deps.shutdown.aborted) return;
  if ((!group && !dmReady(workspaces, scope, ticket.selectionVersion)) || batch.some(msg => {
    const route = queuedRoute.get(msg);
    return !route || route.selectionVersion !== ticket.selectionVersion ||
      route.grant !== ticket.grant || route.cwd !== ticket.cwd ||
      route.projectKey !== ticket.projectKey || route.session !== ticket.session ||
      msg.senderId !== requireOwner(controls.cfg) || msg.chatId !== chatId ||
      route.groupTopic !== ticket.groupTopic || (remote && !remoteText(msg)) ||
      (group ? (ticket.grant || msg.chatType !== 'group' || mode === 'p2p' ||
        msg.threadId !== ticket.groupTopic || scope !== chatId + ':' + ticket.groupTopic)
        : (msg.chatType !== 'p2p' || scope !== chatId || mode !== 'p2p' || !!msg.threadId));
  })) {
    await changed();
    return;
  }

  const resourceItems = batch.flatMap((m) =>
    m.resources.map((r) => ({ messageId: m.messageId, resource: r })),
  );
  const attachments = remote ? [] : await media.resolve(chatId, resourceItems);
  if (deps.shutdown.aborted) return;
  if (attachments.length > 0) {
    log.info('media', 'resolved', { count: attachments.length });
  }
  const imagePaths = attachments
    .filter((attachment) => attachment.kind === 'image')
    .map((attachment) => attachment.path);

  // Use the DM quote checked at intake, even if the card was edited in
  // the meantime. Deduplicate targets and skip messages already in the batch.
  const batchIds = new Set(batch.map((m) => m.messageId));
  const quoteTargets = new Map<string, QuotedContext | undefined>();
  if (!remote) {
    for (const msg of batch) {
      const id = msg.replyToMessageId;
      if (id && !batchIds.has(id)) quoteTargets.set(id, queuedRoute.get(msg)?.dmQuote);
    }
  }
  const quotes: QuotedContext[] = [];
  for (const [targetId, dmQuote] of quoteTargets) {
    const q = dmQuote ?? await fetchQuotedContext(channel, targetId);
    if (deps.shutdown.aborted) return;
    if (q) {
      quotes.push(q);
      log.info('quote', 'fetched', {
        messageId: targetId,
        type: q.rawContentType,
        contentChars: q.content.length,
      });
    }
  }

  const prompt = buildPrompt(
    batch,
    attachments,
    quotes,
    getAgentBackend(controls.cfg) !== 'codex',
    getIncludeRoutingIdsInPrompt(controls.cfg),
  );
  const fallbackTitle = deriveThreadTitle(batch, attachments.length > 0);
  log.info('prompt', 'built', { promptChars: prompt.length, quotes: quotes.length });

  const boundProject = projectBindings?.findProjectByChat(chatId);
  if (group !== !!boundProject || (remote && (!refreshRemoteProjects() || !remoteInfo(ticket.cwd)))) {
    await changed();
    return;
  }
  const project = boundProject ?? await projectCatalog?.get(ticket.projectKey);
  if (deps.shutdown.aborted) return;
  let topicBinding = boundProject && projectBindings ? projectTopic(projectBindings, boundProject, firstMsg) : undefined;
  const threadScoped = isThreadScoped(mode, threadId, Boolean(boundProject));
  const nativeTopicId = threadScoped ? (threadId ?? firstMsg.rootId) : undefined;
  const title = nativeTopicId && !remote && topicBinding
    ? await fetchFeishuTopicTitle(
      channel,
      nativeTopicId,
      firstMsg.rootId ?? topicBinding.rootMessageId,
    ) ?? fallbackTitle
    : fallbackTitle;
  if (deps.shutdown.aborted) return;
  const feishuDm = !group && !inline?.web && mode === 'p2p' && getAgentBackend(controls.cfg) === 'codex';
  const choice = feishuDm ? dmModelFor(workspaces, scope, ticket.cwd) : undefined;
  if (choice && !remote) {
    try {
      await validateDmModel(agent, ticket.cwd, choice);
    } catch {
      if (deps.shutdown.aborted) return;
      const notice = '无法确认所选模型，本次任务未执行。请发送「模型」重新选择。';
      if (inline) await inline.finish(notice);
      else await channel.send(chatId, { markdown: notice });
      return;
    }
  }
  await checkRecipient(channel,chatId);
  if (deps.shutdown.aborted) return;
  // Nothing between this final check and agent.run may yield control: the
  // owner could otherwise select a different host or session during a flush.
  const groupStillBound = (session?: string) => {
    const current = projectBindings?.findProjectByChat(chatId);
    return !!projectBindings && matchesPrivateProject(current,chatId) &&
      current.cwd === ticket.cwd && current.projectKey === ticket.projectKey &&
      isProjectAllowed(controls.cfg, ticket.projectKey, firstMsg.senderId) &&
      batch.every(msg => projectTopic(projectBindings, current, msg)?.codexThreadId === session);
  };
  const resumeFrom = group ? topicBinding?.codexThreadId : sessions.resumeFor(scope, ticket.cwd);
  if (inline && (!inline.current() || group || batch.length !== 1 || activeRuns.has(scope) ||
      !isUserAllowed(controls.cfg, firstMsg.senderId) || !isProjectAllowed(controls.cfg, ticket.projectKey, firstMsg.senderId))) {
    await changed();
    return;
  }
  if (!project || project.cwd !== ticket.cwd || project.projectKey !== ticket.projectKey ||
      (feishuDm && choice !== dmModelFor(workspaces, scope, ticket.cwd)) ||
      resumeFrom !== ticket.session || (topicBinding && (topicBinding.projectKey !== ticket.projectKey ||
      topicBinding.createdBy !== requireOwner(controls.cfg))) ||
      (!boundProject && (mode !== 'p2p' || scope !== chatId || workspaces.cwdFor(scope) !== ticket.cwd ||
        !dmReady(workspaces, scope, ticket.selectionVersion)))) {
    await changed();
    return;
  }
  if (group) {
    if (!nativeTopicId || !groupStillBound(resumeFrom) || activeRuns.has(scope) ||
        (remote && sessions.getRaw(scope)?.sessionId && (!resumeFrom || sessions.resumeFor(scope,ticket.cwd) !== resumeFrom))) {
      await changed();
      return;
    }
  } else if (ticket.grant) {
    if (topicBinding || projectBindings?.findProjectByChat(chatId) || !refreshRemoteProjects() ||
        !matchesRemote(workspaces, scope, project, ticket.grant) || firstMsg.senderId !== requireOwner(controls.cfg) ||
        (sessions.getRaw(scope)?.sessionId && !resumeFrom) ||
        !isProjectAllowed(controls.cfg, ticket.projectKey, firstMsg.senderId) || activeRuns.has(scope)) {
      await changed();
      return;
    }
  } else if (project.projectKey !== 'local::' + requireTestRoot(ticket.cwd) ||
             (!boundProject && (workspaces.selectedHost(scope) ?? 'local') !== 'local')) {
    await changed();
    return;
  }
  const cwd = ticket.cwd;
  if (resumeFrom) {
    log.info('session', 'resume', { sessionId: resumeFrom, cwd });
  } else {
    const stale = sessions.getRaw(scope);
    if (stale && stale.cwd !== cwd) {
      log.info('session', 'stale-cleared', { staleCwd: stale.cwd, newCwd: cwd });
      sessions.clear(scope);
    } else {
      log.info('session', 'fresh', { cwd });
    }
  }

  const task = taskStore.create({
    scope,
    chatId,
    ...(threadId ? { topicId: threadId } : {}),
    ...(project?.projectKey ? { projectKey: project.projectKey } : {}),
    ...(project?.name ? { projectName: project.name } : {}),
    cwd,
    sourceMessageId: lastMsg.messageId,
    title,
    createdBy: firstMsg.senderId,
  });
  taskStore.update(task.taskId, {
    ...(resumeFrom ? { codexThreadId: resumeFrom } : {}),
    stage: '准备执行',
  });
  log.info('task', 'created', { taskId: task.taskId, scope });

  const replyMode = remote ? 'card' : getMessageReplyMode(controls.cfg);
  const dmProgress = feishuDm && !inline && replyMode !== 'text' ? new DmProgress({
    channel, chatId, owner: firstMsg.senderId, project, taskId: task.taskId, title,
    session: resumeFrom, selectionVersion: ticket.selectionVersion, grant: ticket.grant,
    modelLabel: choice?.label,
  }) : undefined;
  const onTurnDiff = inline?.onTurnDiff ?? dmProgress?.onTurnDiff;
  // A website login may request a handoff, but only the owner's original DM
  // approval card can authorize the single, verbatim message.
  const desktopContinuation = !group && !remote && resumeFrom && mode === 'p2p' &&
    (feishuDm || inline?.web) && batch.length === 1 && remoteText(firstMsg) &&
    !attachments.length && !quotes.length && prompt === firstMsg.content.trim() ? {
      current: () => !deps.shutdown.aborted && (!inline || inline.current()) &&
        !projectBindings?.findProjectByChat(chatId) && scope === chatId &&
        firstMsg.senderId === requireOwner(controls.cfg) && isUserAllowed(controls.cfg,firstMsg.senderId) &&
        isProjectAllowed(controls.cfg,ticket.projectKey,firstMsg.senderId) &&
        dmReady(workspaces,scope,ticket.selectionVersion) && workspaces.cwdFor(scope) === cwd &&
        (workspaces.selectedHost(scope) ?? 'local') === 'local' &&
        sessions.resumeFor(scope,cwd) === resumeFrom && taskStore.latestForScope(scope)?.taskId === task.taskId,
    } : undefined;
  let run: ReturnType<AgentAdapter['run']>;
  try {
    const executor = remote ? agentForRoute(agent, cwd) : agent;
    if (remote && executor === agent) throw new Error('服务器执行通道不可用。');
    run = executor.run({
      prompt,
      ...(desktopContinuation ? { desktopContinuation } : {}),
      clientUserMessageId: inline ? task.taskId : lastMsg.messageId,
      ...(onTurnDiff ? { onTurnDiff } : {}),
      title,
      sessionId: resumeFrom,
      cwd,
      ...(inline?.model ? { model:inline.model, effort:inline.effort }
        : choice ? { model:choice.model, effort:choice.effort }
        : !remote ? { model:getOmpModel(controls.cfg) } : {}),
      imagePaths,
      stopGraceMs: getAgentStopGraceMs(controls.cfg),
    });
  } catch (err) {
    taskStore.finish(task.taskId, 'failed', {
      error: truncateTaskText(err instanceof Error ? err.message : String(err), 280),
    });
    if (inline) {
      await inline.finish('未能启动任务，请检查项目连接及授权。');
      return;
    }
    if (remote) {
      await channel.send(chatId, { markdown:'服务器任务启动失败，请检查服务器连接和项目授权。' },
        { replyTo:lastMsg.messageId, ...(group ? {replyInThread:true} : {}) });
      return;
    }
    throw err;
  }
  const handle = activeRuns.register(scope, run);
  if (feishuDm) {
    dmTurns.set(channel, { taskId: task.taskId, version: ticket.selectionVersion, grant: ticket.grant, progress: dmProgress });
    // Freeze the previous reader instead of showing the new reply twice.
    if (!inline) {
      deps.sessionSync.stop(scope);
      historyFor(channel).continueInChat(scope);
      stopLiveView(channel);
    }
  }

  // Resolve idle-timeout for this run: scope override (on SessionEntry) wins
  // over global default (preferences). 0 / undefined = no watchdog.
  const scopeOverride = sessions.getIdleTimeoutMinutes(scope);
  const idleTimeoutMs =
    scopeOverride !== undefined
      ? scopeOverride > 0
        ? scopeOverride * 60_000
        : undefined
      : getRunIdleTimeoutMs(controls.cfg);
  if (idleTimeoutMs) {
    log.info('flush', 'idle-watchdog', { idleTimeoutMs });
  }

  // Remote progress cards identify the server and target the exact task on stop.
  log.info('flush', 'reply-mode', { mode: replyMode });

  // Re-read prefs on every flush so toggling /config mid-stream takes
  // effect immediately. Cheap object lookups, no allocation when on.
  const filterForPrefs = (state: RunState): RunState => {
    if (state.ui.statuses['Mac 轮次']) {
      const { ['Mac 轮次']: _turnId, ...statuses } = state.ui.statuses;
      state = {...state, ui:{...state.ui,statuses}};
    }
    if (getShowToolCalls(controls.cfg)) return state;
    return { ...state, blocks: state.blocks.filter((b) => b.kind !== 'tool') };
  };

  // For topic groups: thread the reply so it lands in the same topic as the
  // user's message. Otherwise the SDK posts at top level and the user's
  // topic discussion breaks visually.
  const sendOpts = {
    replyTo: lastMsg.messageId,
    ...(threadScoped ? { replyInThread: true } : {}),
  };

  const uiCards = new Map<string, { messageId: string; title: string; approval: boolean }>();
  let expectedSession = resumeFrom;
  const uiHooks: AgentStreamHooks = {
    async onSystem(sessionId, effectiveCwd) {
      if (remote || group || inline) {
        try {
          if (group) await checkRecipient(channel,chatId);
          if ((inline && !inline.current()) || effectiveCwd !== cwd || (expectedSession && sessionId !== expectedSession) ||
              (group && !groupStillBound(expectedSession)) ||
              (ticket.grant && !matchesRemote(workspaces, scope, project, ticket.grant)) || deps.shutdown.aborted)
            throw new Error('会话与本次任务不匹配，已停止。');
        } catch (err) {
          await run.stop().catch(() => {});
          throw err;
        }
      }
      expectedSession = sessionId;
      inline?.bind(sessionId);
      taskStore.update(task.taskId, { codexThreadId: sessionId, stage: '已连接 Codex 会话' });
      if (!projectBindings || topicBinding || !nativeTopicId) return;
      const result = await bindNativeTopicSession(projectBindings, {
        project,
        chatId,
        topicId: nativeTopicId,
        rootMessageId: firstMsg.rootId || (!firstMsg.replyToMessageId ? firstMsg.messageId : undefined),
        sessionId,
        createdBy: firstMsg.senderId,
      }).then(result => {
        if (result.binding.codexThreadId !== sessionId || !groupStillBound(sessionId))
          throw new Error('话题绑定已变化，已停止执行。');
        return result;
      }).catch(async err => {
        await run.stop().catch(() => {});
        throw err;
      });
      topicBinding = result.binding;
      log.info('session', result.created ? 'native-topic-bound' : 'native-topic-reused', {
        topicId: nativeTopicId,
        sessionId: result.binding.codexThreadId,
        projectKey: project.projectKey,
      });
    },
    async onUiRequest(request) {
      if (remote) request = { ...request, title: '【' + project.hostId + '】' + request.title };
      taskStore.update(task.taskId, {
        status: request.method === 'approval' ? 'waiting_approval' : 'waiting_input',
        stage: request.title,
      });
      try {
        const existing = uiCards.get(request.id);
        const target = {
          scope, taskId: task.taskId, requestId: request.id, method: request.method,
          selectionVersion: ticket.selectionVersion, grant: ticket.grant,
        };
        if (existing) {
          await updateManagedCard(channel, existing.messageId, renderOmpUiRequestCard(request, scope));
          existing.title = request.title;
          setUiTarget(channel, existing.messageId, target);
          return;
        }
        const sent = await sendManagedCard(channel, chatId, renderOmpUiRequestCard(request, scope), inline?.web ? undefined : lastMsg.messageId, threadScoped);
        setUiTarget(channel, sent.messageId, target);
        uiCards.set(request.id, { messageId: sent.messageId, title: request.title, approval: request.method === 'approval' });
      } catch (err) {
        // No request should remain suspended when Feishu cannot show it.
        log.fail('omp-ui', err, { scope, requestId: request.id, method: request.method });
        try {
          activeRuns.respondToUi(scope, request.id, { cancelled: true });
        } catch (cancelError) {
          log.fail('omp-ui', cancelError, {scope, step:'cancel-undeliverable'});
        } finally {
          handle.pendingUiRequests.delete(request.id);
          handle.interrupted = true;
          await run.stop().catch(() => {});
        }
        await channel.send(chatId, { markdown:'飞书未能送达审批或输入卡片，已停止当前任务。' }, sendOpts)
          .catch(() => {});
      }
    },
    async onUiCancel(targetId) {
      taskStore.update(task.taskId, { status: 'running', stage: '继续执行' });
      const entry = uiCards.get(targetId);
      if (!entry) return;
      uiCards.delete(targetId);
      setUiTarget(channel,entry.messageId);
      try {
        await updateManagedCard(channel, entry.messageId, renderOmpUiResultCard(entry.title, 'cancelled'));
      } catch (err) {
        log.fail('omp-ui', err, { scope, requestId: targetId, step: 'cancel-update' });
      }
    },
  };

  // For non-card modes OMP's output doesn't surface visually until either
  // a first streamed token (markdown mode) or the whole run ends (text mode).
  // Add a "Typing" reaction to the triggering message as an instant ack;
  // remove it in finally. Card mode has a visible "正在思考…" footer the
  // moment the initial card lands, so the extra reaction would be redundant.
  const reactionId =
    undefined;

  const persistTaskState = async (state: RunState): Promise<void> => {
    const patch = taskPatchFromRunState(state);
    // Other tool events may arrive while one or more cards still need a decision.
    if (state.terminal === 'running' && handle.pendingUiRequests.size) {
      const approval = [...handle.pendingUiRequests].some(id => uiCards.get(id)?.approval);
      patch.status = approval ? 'waiting_approval' : 'waiting_input';
      patch.stage = approval ? '等待你在飞书确认' : '等待输入';
    }
    taskStore.update(task.taskId, patch);
  };

  const finishTask = (state: RunState): void => {
    const status = taskStatusFromRunState(state);
    if (status === 'running' || status === 'waiting_input' || status === 'waiting_approval' || status === 'queued') return;
    taskStore.finish(task.taskId, status, taskPatchFromRunState(state));
  };

  const failTask = (err: unknown): void => {
    const current = taskStore.get(task.taskId);
    if (current?.status === 'succeeded' || current?.status === 'cancelled') return;
    taskStore.finish(task.taskId, 'failed', {
      error: truncateTaskText(err instanceof Error ? err.message : String(err), 280),
    });
  };

  try {
    if (inline) {
      inline.progress(task.taskId, '正在思考…');
      const state = await processAgentStream(handle, sessions, scope, cwd, idleTimeoutMs, async state => {
        await persistTaskState(state);
        if (state.terminal !== 'running') return;
        const block = state.blocks.at(-1);
        const status = state.footer === 'waiting_input' ? '请处理飞书中的审批或输入请求。'
          : block?.kind === 'text' ? block.content.slice(-220) : footerText(state.footer);
        if (inline.web) {
          const waiting = handle.pendingUiRequests.size > 0;
          inline.progress(task.taskId, waiting
            ? state.ui.desktopApproval ? '请回飞书私聊，点「交给 Mac 继续」' : '请在飞书中处理审批或输入请求'
            : state.ui.statuses['Mac 接续'] ?? footerText(state.footer) ?? '执行中',
            waiting ? { ...state, footer:'waiting_input' } : state);
        }
        else if (status) inline.progress(task.taskId, status);
      }, uiHooks);
      finishTask(state);
      const notice = state.terminal === 'done' ? undefined : desktopNotice(state.errorMsg) ??
        (state.ui.statuses['Mac 接续'] ? desktopMessages.unknown :
          state.terminal === 'interrupted' ? (remote ? '已请求停止，请核对远端状态。' : '已停止任务。') : '本轮执行未完成，请检查任务状态。');
      await inline.finish(notice, visibleReply(state));
    } else if (dmProgress || replyMode === 'card') {
      const progress = dmProgress ?? new ReliableProgress(
        channel,
        chatId,
        sendOpts,
        renderNonStreamingCard((state) => renderCard(filterForPrefs(state), {
          sessionActions: Boolean(project && threadScoped && !remote),
          remoteHost: remote ? project.hostId : undefined,
          taskId: task.taskId,
        })),
        initialState,
        { renderFinal: (state) => renderText(filterForPrefs(state)) },
      );
      await progress.start();
      try {
        const finalState = await processAgentStream(
          handle,
          sessions,
          scope,
          cwd,
          idleTimeoutMs,
          async (state) => {
            await persistTaskState(state);
            const visible = dmProgress ? filterForPrefs(state) : state;
            await progress.update(dmProgress && handle.pendingUiRequests.size && visible.terminal === 'running'
              ? { ...visible, footer: 'waiting_input' } : visible);
          },
          uiHooks,
        );
        finishTask(finalState);
        await progress.complete(dmProgress ? filterForPrefs(finalState) : finalState);
      } catch (err) {
        failTask(err);
        await progress.fail(err);
        throw err;
      }
    } else if (replyMode === 'markdown') {
      const progress = new ReliableProgress(
        channel,
        chatId,
        sendOpts,
        (state, meta) => renderMarkdownProgressCard(filterForPrefs(state), meta, task.taskId),
        initialState,
        { renderFinal: (state) => renderText(filterForPrefs(state)) },
      );
      await progress.start();
      try {
        const finalState = await processAgentStream(
          handle,
          sessions,
          scope,
          cwd,
          idleTimeoutMs,
          async (state) => {
            await persistTaskState(state);
            await progress.update(state);
          },
          uiHooks,
        );
        finishTask(finalState);
        await progress.complete(finalState);
      } catch (err) {
        failTask(err);
        await progress.fail(err);
        throw err;
      }
    } else {
      // text mode: drain the agent stream without sending anything during
      // the run, then post the final rendered text once as a plain markdown
      // (msg_type=post) message — no card, no streaming, no typewriter.
      const finalState = await processAgentStream(handle, sessions, scope, cwd, idleTimeoutMs, async (state) => {
        await persistTaskState(state);
      }, uiHooks);
      finishTask(finalState);
      const body = renderText(filterForPrefs(finalState));
      if (body.trim()) {
        await channel.send(chatId, { markdown: body }, sendOpts);
      }
    }
  } catch (err) {
    failTask(err);
    log.fail('stream', err);
  } finally {
    for (const [id, {messageId, title}] of uiCards) {
      setUiTarget(channel, messageId);
      // A terminal event or /stop can end the stream before ui_cancel is read.
      if (handle.pendingUiRequests.has(id)) {
        void updateManagedCard(channel, messageId, renderOmpUiResultCard(title, 'unavailable'))
          .catch(() => log.warn('omp-ui', 'expired-card-update-failed'));
      }
    }
    activeRuns.unregister(scope, run);
    if (dmTurns.get(channel)?.taskId === task.taskId) dmTurns.delete(channel);
    // A new Feishu topic has no session to follow until its first turn. Start
    // following only once, after persistence, without delaying task cleanup.
    if (!feishuDm && !inline && !resumeFrom && expectedSession && !deps.shutdown.aborted &&
        taskStore.get(task.taskId)?.status==='succeeded' && agent.readHistory) {
      try {
        const reader=remote ? agentForRoute(agent,cwd) : agent;
        const target={project,session:expectedSession,title:'新会话',topic:topicBinding};
        void historyFor(channel).open({
          channel,msg:firstMsg,scope,chatMode:mode,sessions,workspaces,activeRuns,
          agent:reader,controls,projectBindings,projectCatalog,taskStore,
        },target).catch(()=>log.warn('history','start-failed'));
      } catch { log.warn('history','unavailable'); }
    }
    if (reactionId) {
      await removeReaction(channel, lastMsg.messageId, reactionId!);
    }
  }
}

function taskPatchFromRunState(state: RunState): Partial<TaskRecord> {
  const tools = state.blocks
    .filter((block): block is Extract<RunState['blocks'][number], { kind: 'tool' }> => block.kind === 'tool');
  const tests = tools.filter((tool) => /\b(?:test|vitest|jest|pytest|cargo test|go test)\b/i.test(JSON.stringify(tool.tool.input)));
  const latestText = [...state.blocks]
    .reverse()
    .find((block): block is Extract<RunState['blocks'][number], { kind: 'text' }> => block.kind === 'text' && !block.streaming);
  const diffStatus = state.ui.statuses['代码改动'];
  const changedLines = diffStatus?.match(/(\d+)\s*行/)?.[1];
  const currentTool = [...tools].reverse().find((tool) => tool.tool.status === 'running')?.tool.name;
  const stage = (state.terminal === 'running' ? state.ui.statuses['Mac 接续'] : undefined) ?? state.ui.statuses['会话状态']
    ?? (state.footer === 'tool_running' ? currentTool ?? '调用工具' : footerText(state.footer));

  return {
    status: taskStatusFromRunState(state),
    stage,
    ...(currentTool ? { currentTool } : {}),
    toolCount: tools.length,
    failedToolCount: tools.filter((tool) => tool.tool.status === 'error').length,
    testCount: tests.length,
    failedTestCount: tests.filter((tool) => tool.tool.status === 'error').length,
    ...(changedLines ? { changedLines: Number(changedLines) } : {}),
    ...(latestText?.content ? { summary: truncateTaskText(latestText.content, 280) } : {}),
    ...(state.errorMsg ? { error: truncateTaskText(state.errorMsg, 280) } : {}),
    ...(state.usage ? {
      usage: {
        totalTokens: state.usage.totalTokens,
        contextTokens: state.usage.contextTokens,
        modelContextWindow: state.usage.modelContextWindow,
      },
    } : {}),
  };
}

function taskStatusFromRunState(state: RunState): TaskStatus {
  if (state.terminal === 'done') return 'succeeded';
  if (state.terminal === 'error' || state.terminal === 'idle_timeout') return 'failed';
  if (state.terminal === 'interrupted') return 'cancelled';
  if (state.footer === 'waiting_input') return 'waiting_input';
  return 'running';
}

function footerText(footer: RunState['footer']): string | undefined {
  if (footer === 'thinking') return '思考中';
  if (footer === 'tool_running') return '调用工具';
  if (footer === 'streaming') return '输出中';
  if (footer === 'waiting_input') return '等待输入';
  return undefined;
}

function truncateTaskText(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

/**
 * Drive the agent's event stream into a stateful RunState, calling `flush`
 * on every state transition. Used by both card and markdown reply modes —
 * the only difference between the two is what `flush` does with the state.
 */
async function processAgentStream(
  handle: RunHandle,
  sessions: SessionStore,
  scope: string,
  cwd: string,
  idleTimeoutMs: number | undefined,
  flush: (state: RunState) => Promise<void>,
  hooks?: AgentStreamHooks,
): Promise<RunState> {
  let state: RunState = initialState;

  // Idle watchdog: OMP going silent for `idleTimeoutMs` is treated as
  // "presumed hung", we stop() and surface a timeout marker on the card.
  //
  // BUT — OMP can legitimately be silent for a long time when it's
  // waiting on a long-running tool call (e.g. `lark-cli` printing an
  // OAuth URL and blocking until the user clicks authorize) or on an OMP
  // native UI prompt that the user must answer from a Feishu card.
  // Pause the watchdog while either a tool or UI request is in flight.
  //
  // The watchdog re-arms when:
  //  - a tool_result drains the in-flight set to zero, OR
  //  - any non-tool event arrives while the set is empty.
  let idleFired = false;
  let timer: NodeJS.Timeout | undefined;
  const inFlightTools = new Set<string>();
  const armOrPauseIdle = (): void => {
    if (!idleTimeoutMs) return;
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (inFlightTools.size > 0 || handle.pendingUiRequests.size > 0) return;
    timer = setTimeout(() => {
      idleFired = true;
      handle.interrupted = true;
      log.warn('agent', 'idle-timeout', { scope, idleTimeoutMs });
      void handle.run.stop().catch(() => {
        /* stop errors are non-fatal */
      });
    }, idleTimeoutMs);
  };
  handle.onUiSettled = armOrPauseIdle;
  armOrPauseIdle();

  try {
    for await (const evt of handle.run.events) {
      if (handle.interrupted) break;

      // Track tool/UI flight before re-arming the idle timer so the arm step
      // sees the correct set size. tool_use/ui_request open a window;
      // tool_result/ui response/cancel closes it.
      if (evt.type === 'tool_use') {
        inFlightTools.add(evt.id);
        log.info('agent', 'tool-in-flight', {
          tool: evt.name,
          inFlight: inFlightTools.size,
        });
      } else if (evt.type === 'tool_result') {
        inFlightTools.delete(evt.id);
        log.info('agent', 'tool-done', { inFlight: inFlightTools.size });
      } else if (evt.type === 'ui_request') {
        handle.pendingUiRequests.add(evt.request.id);
        log.info('agent', 'ui-in-flight', { method: evt.request.method, inFlight: handle.pendingUiRequests.size });
      } else if (evt.type === 'ui_cancel') {
        handle.pendingUiRequests.delete(evt.targetId);
        log.info('agent', 'ui-cancelled', { inFlight: handle.pendingUiRequests.size });
      }
      armOrPauseIdle();

      if (evt.type === 'system') {
        if (evt.sessionId) {
          const effectiveCwd = evt.cwd ?? cwd;
          await hooks?.onSystem?.(evt.sessionId, effectiveCwd);
          if (handle.interrupted) break;
          sessions.set(scope, evt.sessionId, effectiveCwd);
          log.info('session', 'set', { sessionId: evt.sessionId });
        }
        state = reduce(state, evt);
        continue;
      }
      if (evt.type === 'usage') {
        if (evt.costUsd !== undefined) {
          log.info('agent', 'usage', { costUsd: Number(evt.costUsd.toFixed(4)) });
        }
        state = reduce(state, evt);
        await flush(state);
        continue;
      }
      if (evt.type === 'ui_request') {
        await hooks?.onUiRequest(evt.request);
      } else if (evt.type === 'ui_cancel') {
        await hooks?.onUiCancel(evt.targetId);
      }

      const prevTerminal = state.terminal;
      const prevFooter = state.footer;
      state = reduce(state, evt);
      if (state.footer !== prevFooter || state.terminal !== prevTerminal) {
        log.info('card', 'transition', { footer: state.footer, terminal: state.terminal });
      }
      await flush(state);
      // Stop iterating as soon as we have a terminal state. Some OMP
      // RPC runs may leave stdout open briefly after agent_end, which
      // would leave the for-await waiting forever otherwise.
      if (state.terminal !== 'running') break;
    }
  } finally {
    if (handle.onUiSettled === armOrPauseIdle) handle.onUiSettled = undefined;
    if (timer) clearTimeout(timer);
  }

  // If state already reached a terminal event (done/error/etc.) before the
  // watchdog or interrupt could land, don't clobber it — that real terminal
  // wins. This avoids "OMP finished but flush was slow → timer fired
  // mid-flush → user sees 'idle_timeout' on a successful run".
  if (state.terminal === 'running') {
    if (idleFired) {
      state = markIdleTimeout(state, Math.round(idleTimeoutMs! / 60_000));
    } else if (handle.interrupted) {
      state = markInterrupted(state);
    } else {
      state = finalizeIfRunning(state);
    }
  }
  log.info('card', 'final', { terminal: state.terminal, interrupted: handle.interrupted });
  await flush(state);
    // Reap the subprocess. Two regimes:
  //  - Interrupted (user /stop, idle watchdog, disconnect): stop() was already
  //    fire-and-forgotten by whoever set handle.interrupted; this awaits it.
  //  - Natural done: agent_end can arrive before OMP has fully closed stdout.
  //    Wait it out so the run exits with
  //    code 0; only SIGTERM as a hung-process safety net.
  if (handle.interrupted) {
    await handle.run.stop();
  } else {
    const exited = await handle.run.waitForExit(POST_DONE_EXIT_GRACE_MS);
    if (!exited) {
      log.warn('agent', 'post-done-timeout', { graceMs: POST_DONE_EXIT_GRACE_MS });
      await handle.run.stop();
    }
  }
  return state;
}

/**
 * How long to wait for OMP to close stdout after a terminal event before
 * forcing a SIGTERM. Empirically OMP's post-agent_end tail is well under a
 * second; 2s leaves headroom for slow flushes without making the user notice
 * a stall (the card has already rendered terminal state by this point).
 */
const POST_DONE_EXIT_GRACE_MS = 2000;

/**
 * For interactive-card messages the SDK flattens to text-bearing nodes or
 * the literal "[interactive card]" placeholder, losing v2 `user_dsl` and the
 * raw v1 JSON. Pull the raw webhook content (attached via `includeRawEvent`)
 * and feed it to `expandInteractiveCard` so direct-receive cards get the
 * same `<interactive_card>` injection that quoted cards already get.
 */
function expandedMessageContent(m: NormalizedMessage): string {
  if (m.rawContentType !== 'interactive') return m.content;
  const rawContent = (m.raw as { message?: { content?: unknown } } | undefined)
    ?.message?.content;
  if (typeof rawContent !== 'string') return m.content;
  return expandInteractiveCard(m.content, rawContent);
}

export function buildPrompt(
  batch: NormalizedMessage[],
  attachments: LocalAttachment[],
  quotes: QuotedContext[] = [],
  metadataFirst = false,
  includeRoutingIds = false,
): string {
  const fileKeys = batch.flatMap((m) => m.resources.map((r) => r.fileKey));
  const texts = messageTexts(batch, fileKeys);
  const ctxHeader = metadataFirst ? buildBridgeContextHeader(batch, includeRoutingIds) : '';
  const quoteBlock = renderQuotedBlock(quotes);
  const userPart = texts.length > 0
    ? texts.join('\n\n')
    : attachments.length > 0
      ? '请看下面的附件。'
      : '请处理这条消息。';
  const userParts = [userPart];

  if (attachments.length > 0) {
    const attachLines = attachments.map((a) => {
      const label =
        a.kind === 'image'
          ? '图片'
          : a.kind === 'audio'
            ? '音频'
            : a.kind === 'video'
              ? '视频'
              : '文件';
      const name = a.originalName ? ` (${a.originalName})` : '';
      return `- ${a.path}${name} — ${label}`;
    });
    userParts.push(`附件（本地路径）：\n${attachLines.join('\n')}`);
  }

  if (metadataFirst) {
    // Preserve OMP's established prompt contract.
    return [ctxHeader, quoteBlock, ...userParts].filter(Boolean).join('\n\n');
  }

  // Codex receives transport metadata through TurnStartParams.additionalContext.
  // Keep only user-authored content and quoted content in the visible prompt.
  return [...userParts, quoteBlock].filter(Boolean).join('\n\n');
}

export function deriveThreadTitle(
  batch: NormalizedMessage[],
  hasAttachments = false,
): string {
  const fileKeys = batch.flatMap((m) => m.resources.map((r) => r.fileKey));
  const text = messageTexts(batch, fileKeys)[0];
  return threadTitleFromText(text, hasAttachments ? '查看附件' : '飞书新会话');
}

function messageTexts(batch: NormalizedMessage[], fileKeys: string[]): string[] {
  return batch
    .map((m) => stripAttachmentRefs(expandedMessageContent(m), fileKeys).trim())
    .filter(Boolean);
}

function buildBridgeContextHeader(batch: NormalizedMessage[], includeRoutingIds: boolean): string {
  const m = batch[0];
  if (!m) return '';
  const lines = [
    '<bridge_context>',
    `chat_type: ${m.chatType}`,
  ];
  if (m.senderName) lines.push(`sender_name: ${m.senderName}`);
  if (includeRoutingIds) {
    lines.splice(1, 0, `chat_id: ${m.chatId}`, `sender_id: ${m.senderId}`);
    if (m.threadId) lines.push(`thread_id: ${m.threadId}`);
  }
  lines.push('</bridge_context>');
  return lines.join('\n');
}

function stripAttachmentRefs(text: string, fileKeys: string[]): string {
  if (!text || fileKeys.length === 0) return text;
  let out = text;
  for (const key of fileKeys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`!?\\[[^\\]]*\\]\\(${escaped}\\)`, 'g'), '');
  }
  return out.replace(/\n{3,}/g, '\n\n');
}
