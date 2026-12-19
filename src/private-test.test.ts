import { describe, it, expect } from 'vitest';
import { personalPreferences, requireOwner, PrivateInbox } from './private-test';
import type { AppConfig } from './config/schema';
describe('personal Feishu bridge restrictions', () => {
  const owner='ou_self';
  it('pins one operator and refuses incomplete or expanded lists', () => {
    const cfg={preferences:personalPreferences(owner)} as AppConfig;
    expect(requireOwner(cfg)).toEqual(owner);
    expect(()=>requireOwner({} as AppConfig)).toThrow();
    cfg.preferences!.access!.allowedUsers = ['ou_other'];
    expect(()=>requireOwner(cfg)).toThrow();
    cfg.preferences!.access!.allowedUsers = [owner,'ou_other'];
    expect(()=>requireOwner(cfg)).toThrow();
    cfg.preferences!.access!.allowedUsers = [];
    expect(()=>requireOwner(cfg)).toThrow();
    expect(()=>personalPreferences('')).toThrow();
  });
  it('only accepts direct messages from the scanner and matching card actions',()=>{
    const inbox=new PrivateInbox(owner);
    expect(inbox.card(owner,'dm')).toBe(false);
    expect(inbox.message('ou_other','p2p','dm')).toBe(false);
    expect(inbox.message(owner,'group','g')).toBe(false);
    expect(inbox.message(owner,'p2p','dm')).toBe(true);
    expect(inbox.card(owner,'dm')).toBe(true);
    expect(inbox.card('ou_other','dm')).toBe(false);
    expect(inbox.card(owner,'g')).toBe(false);
    expect(inbox.message(owner,'p2p','other')).toBe(false);
  });
});
