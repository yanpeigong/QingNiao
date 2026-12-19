import { vi, it, expect, afterEach } from 'vitest';
import { beginLiveView,stopLiveView } from './live-view';
import { showRemoteProject } from './remote-view';
import { remoteProjects } from './routes';
import { syncTitles } from './remote-sync';
import { personalPreferences } from '../private-test';

vi.mock('./routes',async original=>({...await original<object>(),refreshRemoteProjects:()=>true}));
vi.mock('./remote-sync',()=>({syncTitles:vi.fn()}));
afterEach(()=>{ vi.useRealTimers(); vi.resetAllMocks(); });

it('limits polling to one screen, supports continuous sync and suppresses late results',async()=>{
  vi.useFakeTimers();
  const channel={} as any;
  const first=beginLiveView(channel);
  const refresh=vi.fn(async()=>{});
  first.watch(refresh);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(refresh).toHaveBeenCalledTimes(1);
  const second=beginLiveView(channel);
  expect(first.current()).toBe(false);
  await vi.advanceTimersByTimeAsync(601_000);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(second.current()).toBe(false);
  const untilStopped=beginLiveView(channel,true);
  await vi.advanceTimersByTimeAsync(601_000);
  expect(untilStopped.current()).toBe(true);
  stopLiveView(channel);
  expect(untilStopped.current()).toBe(false);
});

it('edits the same private card on title and connection changes only, then stops on switch',async()=>{
  vi.useFakeTimers();
  const project=remoteProjects()[0]!;
  const channel={send:vi.fn(async()=>({messageId:'om_card'})),updateCard:vi.fn()};
  const owner='ou_test';
  let cwd=project.cwd;
  const ctx:any={channel,controls:{cfg:{preferences:personalPreferences(owner)}},
    msg:{chatId:'oc_dm',senderId:owner},chatMode:'p2p',scope:'oc_dm',
    workspaces:{selectedHost:()=>project.hostId,cwdFor:()=>cwd}};
  const titles={items:['one'],more:false,asOf:new Date().toISOString()};
  const read=vi.mocked(syncTitles);
  read.mockResolvedValue({status:'live',titles});
  await showRemoteProject(ctx,project,'sessions');
  expect(channel.send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(channel.updateCard).not.toHaveBeenCalled();
  read.mockResolvedValueOnce({status:'offline',titles});
  await vi.advanceTimersByTimeAsync(15_000);
  expect(JSON.stringify(channel.updateCard.mock.calls[0])).toContain('缓存');
  read.mockResolvedValueOnce({status:'live',titles:{...titles,items:['two']}});
  await vi.advanceTimersByTimeAsync(15_000);
  expect(channel.updateCard.mock.calls[1]?.[0]).toBe('om_card');
  expect(JSON.stringify(channel.updateCard.mock.calls[1])).toContain('1. two');
  read.mockImplementationOnce(async()=>{cwd='/other';return {status:'live',titles};});
  await vi.advanceTimersByTimeAsync(45_000);
  expect(channel.updateCard).toHaveBeenCalledTimes(2);
  expect(channel.send).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(5);
});
