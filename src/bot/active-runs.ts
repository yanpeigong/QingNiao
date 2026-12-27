import type { AgentAdditionalContext, AgentRun, AgentUiResponse } from '../agent/types';

export interface RunHandle {
  run: AgentRun;
  interrupted: boolean;
  pendingUiRequests: Set<string>;
  onUiSettled?: () => void;
}

export class ActiveRuns {
  private readonly handles = new Map<string, RunHandle>();
  private readonly starts = new Map<string, AbortController>();

  // Flushing a queue can wait on a pool slot and several network reads.
  // Keep that work stoppable without advertising a steerable process.
  starting(scope: string): {signal: AbortSignal; done: () => void} {
    this.starts.get(scope)?.abort();
    const start = new AbortController();
    this.starts.set(scope, start);
    return {
      signal: start.signal,
      done: () => {
        if (this.starts.get(scope) === start) this.starts.delete(scope);
      },
    };
  }

  register(chatId: string, run: AgentRun): RunHandle {
    this.starts.delete(chatId);
    const handle: RunHandle = { run, interrupted: false, pendingUiRequests: new Set() };
    this.handles.set(chatId, handle);
    return handle;
  }

  unregister(chatId: string, run: AgentRun): void {
    const existing = this.handles.get(chatId);
    if (existing?.run === run) this.handles.delete(chatId);
  }

  has(chatId: string): boolean {
    return this.handles.has(chatId);
  }

  desktopRunning(chatId: string): boolean {
    return this.handles.get(chatId)?.run.desktopRunning === true;
  }

  /**
   * Interrupt the current run for this chat, if any. Returns true if an
   * interrupt was issued. Fires stop() fire-and-forget — the old run's
   * generator exits on its own as the subprocess dies.
   */
  interrupt(chatId: string): boolean {
    if (this.desktopRunning(chatId)) return false;
    const start = this.starts.get(chatId);
    this.starts.delete(chatId);
    start?.abort();
    const h = this.handles.get(chatId);
    if (!h) return !!start;
    h.interrupted = true;
    this.handles.delete(chatId);
    void h.run.stop().catch(() => {
      /* stop errors are non-fatal */
    });
    return true;
  }

  respondToUi(chatId: string, requestId: string, response: AgentUiResponse): boolean {
    const h = this.handles.get(chatId);
    const ok = h?.run.respondToUi?.(requestId, response) === true;
    if (ok) h?.pendingUiRequests.delete(requestId);
    if (ok) h?.onUiSettled?.();
    return ok;
  }

  submitPrompt(
    chatId: string,
    kind: 'steer' | 'follow_up',
    message: string,
    imagePaths?: string[],
    additionalContext?: AgentAdditionalContext,
  ): Promise<boolean> {
    const h = this.handles.get(chatId);
    return h?.run.submitPrompt?.(kind, message, imagePaths, additionalContext) ?? Promise.resolve(false);
  }

  async stopAll(): Promise<void> {
    for (const start of this.starts.values()) start.abort();
    this.starts.clear();
    const all = [...this.handles.values()];
    this.handles.clear();
    for (const h of all) h.interrupted = true;
    await Promise.allSettled(all.map((h) => h.run.stop()));
  }
}
