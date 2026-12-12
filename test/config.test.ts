import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';

const base = { DISCORD_BOT_TOKEN: 'dummy-d', FLUXER_BOT_TOKEN: 'dummy-f' };
let dir: string | undefined;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('loadConfig', () => {
  it('applies the documented defaults', () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({
      fluxerApiBase: 'https://fluxer.com/api/v1',
      dbPath: './data/bridge.sqlite',
      commandPrefix: '!bridge',
      adminIds: { discord: [], fluxer: [] },
      bridgeOtherBots: false,
      fluxerWebhookReply: true,
      maxUploadBytes: { discord: 10 * 1024 * 1024, fluxer: 10 * 1024 * 1024 },
    });
    expect(c.attachmentHosts).toContain('cdn.discordapp.com');
  });
  it('requires both tokens and rejects blank ones', () => {
    expect(() => loadConfig({ FLUXER_BOT_TOKEN: 'x' })).toThrow('DISCORD_BOT_TOKEN');
    expect(() => loadConfig({ DISCORD_BOT_TOKEN: 'x' })).toThrow('FLUXER_BOT_TOKEN');
    expect(() => loadConfig({ ...base, DISCORD_BOT_TOKEN: '   ' })).toThrow('DISCORD_BOT_TOKEN');
    expect(() => loadConfig({ ...base, FLUXER_BOT_TOKEN: '' })).toThrow('FLUXER_BOT_TOKEN');
  });
  it('reads a token file, trims it and prefers it over the plain variable', () => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-cfg-'));
    const file = join(dir, 'tok');
    writeFileSync(file, '  from-file\n');
    expect(loadConfig({ ...base, DISCORD_BOT_TOKEN_FILE: file, DISCORD_BOT_TOKEN: 'from-env' }).discordToken).toBe(
      'from-file',
    );
  });
  it('fails clearly for a missing or empty token file', () => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-cfg-'));
    expect(() => loadConfig({ ...base, DISCORD_BOT_TOKEN_FILE: join(dir!, 'nope') })).toThrow();
    const empty = join(dir, 'empty');
    writeFileSync(empty, '\n');
    expect(() => loadConfig({ ...base, DISCORD_BOT_TOKEN_FILE: empty })).toThrow('DISCORD_BOT_TOKEN');
  });
  it('parses lists with spaces and empty entries', () => {
    const c = loadConfig({
      ...base,
      BRIDGE_ADMIN_IDS_DISCORD: ' 1, 2 ,,3 ',
      ATTACHMENT_HOSTS: 'a.example , b.example',
    });
    expect(c.adminIds.discord).toEqual(['1', '2', '3']);
    expect(c.attachmentHosts).toEqual(['a.example', 'b.example']);
  });
  it('parses booleans in any case and falls back for empty values', () => {
    expect(loadConfig({ ...base, BRIDGE_OTHER_BOTS: 'TRUE' }).bridgeOtherBots).toBe(true);
    expect(loadConfig({ ...base, BRIDGE_OTHER_BOTS: 'on' }).bridgeOtherBots).toBe(true);
    expect(loadConfig({ ...base, BRIDGE_OTHER_BOTS: '' }).bridgeOtherBots).toBe(false);
    expect(loadConfig({ ...base, FLUXER_WEBHOOK_REPLY: 'false' }).fluxerWebhookReply).toBe(false);
    expect(loadConfig({ ...base, FLUXER_WEBHOOK_REPLY: '' }).fluxerWebhookReply).toBe(true);
  });
  it('converts upload limits from MiB, including fractions', () => {
    const c = loadConfig({ ...base, DISCORD_MAX_UPLOAD_MIB: '25', FLUXER_MAX_UPLOAD_MIB: '0.5' });
    expect(c.maxUploadBytes).toEqual({ discord: 25 * 1024 * 1024, fluxer: 512 * 1024 });
  });
});

describe('regressions', () => {
  it('BUG-7 a non numeric upload limit is rejected instead of disabling the size check', () => {
    const base = { DISCORD_BOT_TOKEN: 'dummy', FLUXER_BOT_TOKEN: 'dummy' };
    const limit = () => loadConfig({ ...base, DISCORD_MAX_UPLOAD_MIB: '10MB' }).maxUploadBytes.discord;
    let value: number | undefined;
    try {
      value = limit();
    } catch {
      return; // throwing a clear config error is a valid fix
    }
    expect(Number.isNaN(value)).toBe(false);
  });

  it('BUG-8 ATTACHMENT_HOSTS entries are matched case insensitively', () => {
    const c = loadConfig({
      DISCORD_BOT_TOKEN: 'dummy',
      FLUXER_BOT_TOKEN: 'dummy',
      ATTACHMENT_HOSTS: 'CDN.Example.com',
    });
    expect(c.attachmentHosts).toEqual(['cdn.example.com']);
  });
});

it('defaults an empty prefix and warns about an unknown boolean without exposing its value', () => {
  const warn = vi.fn();
  const cfg = loadConfig({ ...base, BRIDGE_COMMAND_PREFIX: '', FLUXER_WEBHOOK_REPLY: 'unexpected' }, warn);
  expect(cfg.commandPrefix).toBe('!bridge');
  expect(cfg.fluxerWebhookReply).toBe(false);
  expect(warn.mock.calls).toEqual([['Unrecognized boolean for FLUXER_WEBHOOK_REPLY']]);
});
