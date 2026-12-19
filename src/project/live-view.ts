import type { LarkChannel } from '@larksuiteoapi/node-sdk';

// The private channel admits exactly one owner DM. Only its newest screen
// can have a poll in progress. A slow reply cannot revive a previous screen.
const active = new WeakMap<LarkChannel, {timer?: NodeJS.Timeout}>();
export function stopLiveView(channel:LarkChannel) {
  const current=active.get(channel);
  if(current?.timer) clearTimeout(current.timer);
  return active.delete(channel);
}

export function beginLiveView(channel:LarkChannel, continuous=false) {
  stopLiveView(channel);
  const entry:{timer?:NodeJS.Timeout}={};
  active.set(channel,entry);
  const until=continuous ? Infinity : Date.now()+10*60_000;
  const current=()=>active.get(channel)===entry && Date.now()<until;
  function watch(refresh:()=>Promise<void>,interval=15_000) {
    const tick=async ()=>{
      if(!current()) return;
      try { await refresh(); } catch {
        // Stop after an edit/authorization failure. Never send a replacement
        // message to a different chat as a fallback for a background update.
        if(current()) stopLiveView(channel);
        return;
      }
      schedule();
    };
    function schedule() {
      if(current()) entry.timer=setTimeout(tick,interval).unref();
    }
    schedule();
  }
  return {current,watch,until};
}
