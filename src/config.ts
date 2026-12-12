import { readFileSync } from 'node:fs';

export interface Config {
  discordToken: string;
  fluxerToken: string;
  fluxerApiBase: string;
  discordApiBase: string;
  dbPath: string;
  commandPrefix: string;
  adminIds: { discord: string[]; fluxer: string[] };
  bridgeOtherBots: boolean;
  fluxerWebhookReply: boolean;
  maxUploadBytes: { discord: number; fluxer: number };
  attachmentHosts: string[];
}

type Env = Record<string, string | undefined>;

// NAME_FILE wins over NAME, so secrets can come from a mounted file.
function secret(env: Env, name: string): string {
  const file = env[`${name}_FILE`];
  const v = file ? readFileSync(file, 'utf8') : env[name];
  if (!v?.trim()) throw new Error(`${name} or ${name}_FILE is required`);
  return v.trim();
}

const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
// An unrecognised value warns and counts as false, even where the default is true.
function bool(env: Env, name: string, fallback: boolean, warn: (line: string) => void): boolean {
  const value = env[name]?.toLowerCase();
  if (!value) return fallback;
  if (['1', 'true', 'on', 'yes'].includes(value)) return true;
  if (!['0', 'false', 'off', 'no'].includes(value)) warn(`Unrecognized boolean for ${name}`);
  return false;
}
const MIB = 1024 * 1024;

// MiB, fractions allowed. 0 sends attachments as links only.
function uploadLimit(env: Env, key: string): number {
  const raw = env[key] ?? '10';
  const bytes = Math.floor(Number(raw) * MIB);
  if (!raw.trim() || !Number.isSafeInteger(bytes) || Number(raw) < 0)
    throw new Error(key + ' must be a nonnegative number');
  return bytes;
}

export function loadConfig(env: Env = process.env, warn = console.warn): Config {
  return {
    discordToken: secret(env, 'DISCORD_BOT_TOKEN'),
    fluxerToken: secret(env, 'FLUXER_BOT_TOKEN'),
    fluxerApiBase: env.FLUXER_API_BASE ?? 'https://fluxer.com/api/v1',
    discordApiBase: env.DISCORD_API_BASE ?? 'https://discord.com/api/v10',
    dbPath: env.BRIDGE_DB ?? './data/bridge.sqlite',
    commandPrefix: env.BRIDGE_COMMAND_PREFIX || '!bridge',
    adminIds: { discord: list(env.BRIDGE_ADMIN_IDS_DISCORD), fluxer: list(env.BRIDGE_ADMIN_IDS_FLUXER) },
    bridgeOtherBots: bool(env, 'BRIDGE_OTHER_BOTS', false, warn),
    fluxerWebhookReply: bool(env, 'FLUXER_WEBHOOK_REPLY', true, warn),
    maxUploadBytes: {
      discord: uploadLimit(env, 'DISCORD_MAX_UPLOAD_MIB'),
      fluxer: uploadLimit(env, 'FLUXER_MAX_UPLOAD_MIB'),
    },
    // Attachments are downloaded only from these hosts.
    attachmentHosts: env.ATTACHMENT_HOSTS
      ? list(env.ATTACHMENT_HOSTS).map((host) => host.toLowerCase())
      : ['cdn.discordapp.com', 'media.discordapp.net', 'fluxerusercontent.com', 'fluxer.com', 'fluxer.app'],
  };
}
