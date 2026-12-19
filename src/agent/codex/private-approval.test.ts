import { describe, expect, it, vi } from 'vitest';
import { CodexAdapter } from './adapter';
import type { CodexAppServerClient } from './app-server';

const command = 'item/commandExecution/requestApproval';
const permission = 'item/permissions/requestApproval';
const patch = 'item/fileChange/requestApproval';
const context = { threadId: 'old', turnId: 'current', itemId: 'same-item' };
type Params = Record<string, unknown>;

async function fixture() {
  const adapter = new CodexAdapter({ privateTest: true });
  const client = (adapter as unknown as { client: CodexAppServerClient }).client;
  const wire = client as unknown as { handleLine(line: string): void; disconnectHandlers: Set<() => void> };
  vi.spyOn(client, 'ensureStarted').mockResolvedValue();
  const rpc = vi.spyOn(client, 'request').mockImplementation(async method => {
    if (method === 'thread/resume') return { thread: { id: context.threadId } };
    if (method === 'turn/start') return { turn: { id: context.turnId } };
    return {};
  });
  const respond = vi.spyOn(client, 'respond').mockImplementation(() => {});
  const run = adapter.run({ prompt: 'test', sessionId: context.threadId, cwd: '/project', model: 'test' });
  const iterator = run.events[Symbol.asyncIterator]();
  const next = async () => (await iterator.next()).value;
  expect(await next()).toMatchObject({ type: 'system', sessionId: context.threadId });
  const send = (method: string, params: Params, id?: string | number) =>
    wire.handleLine(JSON.stringify({ id, method, params: { ...context, ...params } }));
  const approval = async () => {
    const event = await next();
    if (event?.type !== 'ui_request' || event.request.method !== 'approval') throw new Error('Expected approval card');
    return event.request;
  };
  return { run, rpc, respond, next, send, approval, disconnect: () => wire.disconnectHandlers.forEach(f => f()) };
}

describe('private Codex approval callbacks', () => {
  it('pins the RPC turn, displays the entire action, and routes each approval by its own RPC id', async () => {
    const { send, approval, run, respond } = await fixture();
    send('turn/started', { turnId: undefined, turn: { id: 'other' } });
    send(command, { turnId: 'other', command: 'stale' }, 5);
    send(command, { threadId: 'other', command: 'foreign' }, 6);
    send(command, {
      kind: 'humanCommand', cwd: '/project/sub', command: 'echo "a"\n\u202E<hidden>',
      reason: 'permission test', environmentId: 'local', additionalPermissions: { network: { enabled: true } },
      networkApprovalContext: { host: 'example.test', protocol: 'https' },
      availableDecisions: ['accept', 'acceptForSession', { acceptWithExecpolicyAmendment: {} }, 'decline'],
    }, 7);
    send(command, { command: 'pwd', approvalId: 'retry' }, '7');
    const first = await approval();
    const second = await approval();
    expect(first.title).toContain('人工确认');
    for (const text of ['/project/sub', 'permission test', 'local', 'enabled', 'example.test', 'https', '\\n\\u202e\\u003chidden\\u003e']) {
      expect(first.message).toContain(text);
    }
    expect(first.decisions).toEqual(['accept', 'decline']);
    expect(first.id).not.toBe(second.id);
    expect(second.message).toContain('pwd');
    expect(respond).not.toHaveBeenCalled();
    expect(run.respondToUi!(first.id, { confirmed: true })).toBe(false);
    expect(run.respondToUi!(first.id, { decision: 'acceptForSession' })).toBe(false);
    expect(run.respondToUi!(first.id, { decision: 'cancel' })).toBe(false);
    expect(run.respondToUi!(second.id, { decision: 'decline' })).toBe(true);
    expect(run.respondToUi!(first.id, { decision: 'accept' })).toBe(true);
    expect(run.respondToUi!(first.id, { decision: 'accept' })).toBe(false);
    expect(respond.mock.calls).toEqual([['7', { decision: 'decline' }], [7, { decision: 'accept' }]]);
    await run.stop();
  });

  it('retires only a matching resolved RPC and cancels an outstanding approval on local disconnect', async () => {
    const { send, approval, run, respond, next, disconnect } = await fixture();
    send(command, { command: 'pwd' }, 2);
    send(command, { kind: 'writeStdin', command: 'n' }, '2');
    const first = await approval();
    const second = await approval();
    send('serverRequest/resolved', { threadId: 'other', requestId: '2' });
    send('serverRequest/resolved', { requestId: 2 });
    expect(await next()).toEqual({ type: 'ui_cancel', targetId: first.id });
    expect(run.respondToUi!(first.id, { decision: 'accept' })).toBe(false);
    disconnect();
    expect(await next()).toEqual({ type: 'ui_cancel', targetId: second.id });
    expect(await next()).toMatchObject({ type: 'error' });
    expect(run.respondToUi!(second.id, { decision: 'accept' })).toBe(false);
    expect(respond).not.toHaveBeenCalled();
  });

  it('limits permission grants to the current turn, grants nothing on refusal and interrupts on cancellation', async () => {
    const { send, approval, run, respond, rpc } = await fixture();
    const permissions = { fileSystem: { write: ['/project/sub'] }, network: null };
    for (const decision of ['accept', 'decline', 'cancel'] as const) {
      send(permission, { permissions, reason: 'write' }, decision);
      const card = await approval();
      expect(card.title).toContain('本轮');
      expect(card.approvalScope).toBe('turn');
      expect(card.message).toContain(JSON.stringify(permissions));
      expect(run.respondToUi!(card.id, { decision: 'acceptForSession' })).toBe(false);
      expect(run.respondToUi!(card.id, { decision })).toBe(true);
      expect(respond).toHaveBeenCalledWith(decision, { permissions: decision === 'accept' ? permissions : {}, scope: 'turn' });
    }
    expect(rpc).toHaveBeenCalledWith('turn/interrupt', { threadId: 'old', turnId: 'current' });
    await run.stop();
  });

  it('shows only the exact file changes associated with the current item', async () => {
    const { send, approval, run, respond } = await fixture();
    const changes = [{ path: '/project/file', kind: { type: 'update' }, diff: '+new' }];
    send('item/fileChange/patchUpdated', { changes });
    send('item/fileChange/patchUpdated', { itemId: 'other', changes: [] });
    send(patch, {}, 3);
    const request = await approval();
    expect(request.message).toContain(JSON.stringify(changes));
    expect(run.respondToUi!(request.id, { decision: 'accept' })).toBe(true);
    expect(respond).toHaveBeenCalledWith(3, { decision: 'accept' });
    await run.stop();
  });

  it.each<[string, Params, object]>([
    [command, { command: 'pwd', availableDecisions: [] }, { decision: 'cancel' }],
    [command, { command: 'pwd', availableDecisions: ['acceptForSession'] }, { decision: 'cancel' }],
    [command, { command: 'pwd', kind: 'unknown' }, { decision: 'cancel' }],
    [command, { command: null }, { decision: 'cancel' }],
    [command, { command: 'pwd', reason: 'x'.repeat(2600) }, { decision: 'cancel' }],
    [patch, { grantRoot: '/project' }, { decision: 'cancel' }],
    [patch, {}, { decision: 'cancel' }],
    [permission, { permissions: {} }, { permissions: {}, scope: 'turn' }],
    ['item/tool/requestUserInput', { questions: [{ id: 'password', isSecret: true }] }, { answers: {} }],
    ['item/tool/call', {}, { success: false, contentItems: [] }],
    ['mcpServer/elicitation/request', {}, { action: 'cancel' }],
    ['execCommandApproval', { threadId: undefined, conversationId: 'old' }, { decision: 'abort' }],
  ])('denies unsafe or unsupported %s without a grant or a dangling card', async (method, params, denial) => {
    const { send, next, respond, rpc } = await fixture();
    send(method, params, 'opaque');
    expect(await next()).toMatchObject({ type: 'error' });
    expect(respond).toHaveBeenCalledWith('opaque', denial);
    expect(rpc).toHaveBeenCalledWith('turn/interrupt', { threadId: 'old', turnId: 'current' });
  });
});
