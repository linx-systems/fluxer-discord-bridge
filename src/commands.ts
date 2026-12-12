import { errMessage } from './errors.js';
import type { PlatformAdapter } from './platforms/adapter.js';
import { isForum, isThread } from './platforms/channel-api.js';
import { requireWebhookToken } from './platforms/webhook.js';
import type { LinkSideInput, PairingOrigin, Store } from './store/store.js';
import {
  type BackfillResult,
  type CommandContext,
  type Link,
  type LinkSettings,
  otherPlatform,
  PLATFORM_LABEL,
  PLATFORMS,
  type PlatformName,
} from './types.js';

const BOOL_KEYS = [
  'enabled',
  'attachments',
  'replies',
  'tag',
  'edits',
  'deletes',
  'embeds',
  'reactions',
  'bots',
  'voice',
  'pins',
  'typing',
  'topic',
  'threads',
  'catchup',
] as const satisfies ReadonlyArray<keyof LinkSettings>;
export const CONFIG_KEYS: readonly string[] = BOOL_KEYS;

const KEY_HELP: Record<(typeof BOOL_KEYS)[number], string> = {
  enabled: 'Mirror messages (off pauses the link)',
  attachments: 'Upload attachments (off uses links)',
  replies: 'Mirror replies as references or quotes',
  edits: 'Mirror edits',
  deletes: 'Mirror deletions',
  embeds: 'Mirror rich embeds',
  reactions: 'Mirror reactions',
  voice:
    'Relay live voice with approval on both platforms. Mute or suppress pauses outgoing audio. Deafen pauses incoming audio on Discord and both directions on Fluxer.',
  pins: 'Mirror new pins and unpins',
  typing: 'Show typing from the linked channel',
  topic: 'Mirror channel topic changes',
  threads: 'Mirror public threads and forum posts',
  catchup: 'Silently mirror recent messages missed during downtime',
  bots: 'Relay messages from other bots and webhooks',
  tag: 'Add the platform name to the display name, for example "Alice (Discord)"',
};

export const parseBool = (v: string): boolean | undefined => {
  const s = v.toLowerCase();
  if (['on', 'true', '1', 'yes'].includes(s)) return true;
  if (['off', 'false', '0', 'no'].includes(s)) return false;
  return undefined;
};

export interface VoiceCommands {
  validate(link: Link): Promise<string | undefined>;
  changed(id: number): void;
  status(id: number): string;
}

const VOICE_NOTICE =
  'Voice bridge enabled. Audio is relayed live to the linked platform and is never recorded. Fluxer audio is not end-to-end encrypted.';
const VOICE_OFF = 'Voice bridge disabled. Audio is no longer relayed.';

/** Platform-neutral bridge commands. Returns the reply text for the caller to show. */
export class Commands {
  private readonly changingVoice = new Set<number>();
  private readonly cancelledVoice = new Set<number>();

  constructor(
    private readonly store: Store,
    private readonly adapters: Record<PlatformName, PlatformAdapter>,
    private readonly canManageTarget: (target: PairingOrigin) => Promise<boolean>,
    private readonly log?: (line: string) => void,
    private readonly trace?: (line: string) => void,
    private readonly voice?: VoiceCommands,
    private readonly channelSettingsChanged?: (id: number, key: 'pins' | 'topic' | 'enabled') => void,
    private readonly backfill?: (context: CommandContext, count: number) => Promise<BackfillResult>,
  ) {}

  async run(ctx: CommandContext, sub: string | undefined, args: string[]): Promise<string> {
    // Never log arguments or replies, they can carry pairing codes.
    const known = ['link', 'confirm', 'unlink', 'status', 'config', 'backfill', 'help'].find(
      (k) => k === (sub ?? 'help').toLowerCase(),
    );
    this.trace?.(
      `command ${ctx.platform} ${known ?? 'unknown'}${known === 'link' ? (args[0] ? ' redeem' : ' generate') : ''} channel=${ctx.channelId}`,
    );
    try {
      return await this.execute(ctx, sub, args);
    } catch (error) {
      this.log?.('command failed: ' + errMessage(error));
      return 'The bridge could not complete that command.';
    }
  }

  private async execute(ctx: CommandContext, sub: string | undefined, args: string[]): Promise<string> {
    const name = (sub ?? 'help').toLowerCase();
    if (name === 'help') return this.help(ctx.platform);
    if (!['link', 'confirm', 'unlink', 'status', 'config', 'backfill'].includes(name))
      return `Unknown command.\n${this.help(ctx.platform)}`;
    // Reading is open to everyone in the channel, changing needs permission.
    const readOnly = name === 'status' || (name === 'config' && args.length < 2);
    if (!readOnly && !(await ctx.isAdmin()))
      return 'You need permission to do that (Administrator, Manage Channels, or Manage Webhooks).';
    if (name === 'backfill') {
      const count = Number(args[0]);
      if (args.length !== 1 || !/^\d+$/.test(args[0] ?? '') || !Number.isInteger(count) || count < 1 || count > 200) {
        return 'Backfill count must be an integer from 1 to 200.';
      }
      const { queued, reason } = (await this.backfill?.(ctx, count)) ?? { queued: 0, reason: 'Backfill unavailable.' };
      return `Queued ${queued} message${queued === 1 ? '' : 's'} for silent backfill.${reason ? ' ' + reason : ''}`;
    }
    const adapter = this.adapters[ctx.platform];
    const linked = this.store.linkByChannel(ctx.platform, ctx.channelId);
    const channel = linked && linked.parentId === undefined ? undefined : await adapter.channels?.info(ctx.channelId);
    if (channel && isThread(channel.type)) {
      if (!channel.parentId || channel.guildId !== ctx.guildId) return 'The parent channel could not be verified.';
      ctx = { ...ctx, channelId: channel.parentId, noticeChannelId: ctx.channelId };
    } else if (linked?.parentId !== undefined) {
      const parent = this.store.linkById(linked.parentId);
      if (!parent) return 'The parent channel could not be verified.';
      ctx = { ...ctx, channelId: parent.sides[ctx.platform].channelId, noticeChannelId: ctx.channelId };
    }
    // In a thread, commands act on the parent channel and the reply goes to the thread (noticeChannelId).
    switch (name) {
      case 'link':
        return args[0] ? this.redeem(ctx, args[0]) : this.generate(ctx);
      case 'confirm':
        return this.confirm(ctx, args[0] ?? '');
      case 'unlink':
        return this.unlink(ctx);
      case 'status':
        return this.status(ctx);
      default:
        return this.config(ctx, args);
    }
  }

  help(p: PlatformName): string {
    const h = (s: string) => this.adapters[p].commandHint(s);
    return [
      'Bridge commands:',
      `${h('link')}: Generate a single-use pairing code (valid for 10 minutes)`,
      `${h('link <code>')}: Redeem a code from the other platform`,
      `${h('confirm <code>')}: Confirm the pairing in the source channel (within 2 minutes)`,
      `${h('unlink')}: Unlink this channel`,
      `${h('status')}: Show the link and its settings`,
      `${h('backfill <count>')}: Silently copy up to 200 recent messages from this channel`,
      `${h('config <key> <on|off>')}: Change a setting (${CONFIG_KEYS.join(', ')})`,
    ].join('\n');
  }

  private generate(ctx: CommandContext): string {
    if (this.store.linkByChannel(ctx.platform, ctx.channelId))
      return 'This channel is already linked. Unlink it first.';
    const code = this.store.createPairingCode({
      platform: ctx.platform,
      channelId: ctx.channelId,
      guildId: ctx.guildId,
      userId: ctx.userId,
      noticeChannelId: ctx.noticeChannelId,
    });
    const other = otherPlatform(ctx.platform);
    return `Pairing code: ${code}\nValid for 10 minutes and one use. In the target channel on ${PLATFORM_LABEL[other]} enter: ${this.adapters[other].commandHint(`link ${code}`)}`;
  }

  private async redeem(ctx: CommandContext, code: string): Promise<string> {
    if (this.store.linkByChannel(ctx.platform, ctx.channelId))
      return 'This channel is already linked. Unlink it first.';
    const target = {
      platform: ctx.platform,
      channelId: ctx.channelId,
      guildId: ctx.guildId,
      userId: ctx.userId,
      noticeChannelId: ctx.noticeChannelId,
    };
    const preview = this.store.redeemPairingCode(code, target, false);
    if (preview.ok) {
      const mismatch = await this.pairingMismatch(preview.origin, target);
      if (mismatch) return mismatch;
    }
    // Redeeming only stages the pairing. The source channel must confirm, so a leaked code alone links nothing.
    const res = preview.ok ? this.store.stagePairing(code, target) : preview;
    if (!res.ok) {
      if (res.reason === 'throttled') return 'Too many invalid codes. Try again in 10 minutes.';
      if (res.reason === 'same-platform') return 'Redeem the code on the other platform.';
      if (res.reason === 'busy') return 'A channel is already linked or has a pending pairing request.';
      return 'Invalid or expired code.';
    }
    const { origin, id } = res;
    try {
      const adapter = this.adapters[target.platform];
      const label = (await adapter.describeChannel?.(target.channelId, target.guildId, target.userId)) ?? [
        target.channelId,
        target.guildId,
        target.userId,
      ];
      // Names come from the other platform. Control characters and backticks are stripped so they cannot break out of the code span.
      const describe = (name: string | undefined) =>
        JSON.stringify(name?.replace(/[\p{C}`]/gu, '').slice(0, 100) ?? '?');
      const [channel, guild, user] = label.map(describe);
      const confirmation = this.adapters[origin.platform].commandHint(
        origin.platform === 'discord' ? 'confirm code:' + id : 'confirm ' + id,
      );
      await this.adapters[origin.platform].sendMessage(
        origin.noticeChannelId ?? origin.channelId,
        `Pairing request from ${PLATFORM_LABEL[target.platform]}\nChannel: \`${channel}\` (ID ${target.channelId})\nServer: \`${guild}\` (ID ${target.guildId ?? '?'})\nUser: \`${user}\` (ID ${target.userId})\nIf you recognize the target channel, confirm within 2 minutes using \`${confirmation}\`.`,
      );
    } catch (error) {
      this.store.releasePairing(id);
      throw error;
    }
    return 'Waiting for confirmation in the source channel.';
  }

  private async confirm(ctx: CommandContext, id: string): Promise<string> {
    const o = this.store.claimPairing(ctx, id);
    if (!o) return 'No valid pairing request for this channel.';
    // Permission is checked again here: the redeemer may have lost it since.
    try {
      if (!(await this.canManageTarget(o))) {
        return 'The person who redeemed the code no longer has permission in the target channel. Generate a new code.';
      }
      return await this.connect(id, ctx, o);
    } finally {
      this.store.releasePairing(id);
    }
  }

  private async pairingMismatch(a: PairingOrigin, b: PairingOrigin): Promise<string | undefined> {
    const source = this.adapters[a.platform].channels;
    const target = this.adapters[b.platform].channels;
    if (!source || !target) return;
    const [left, right] = await Promise.all([source.info(a.channelId), target.info(b.channelId)]);
    if (
      !left ||
      !right ||
      left.guildId !== a.guildId ||
      right.guildId !== b.guildId ||
      isThread(left.type) ||
      isThread(right.type)
    )
      return 'The pairing channels could not be verified.';
    if (isForum(left.type) !== isForum(right.type))
      return 'Forum and media channels can only be linked to another forum or media channel.';
  }

  private async connect(id: string, ctx: CommandContext, o: PairingOrigin): Promise<string> {
    if (this.store.linkByChannel(ctx.platform, ctx.channelId) || this.store.linkByChannel(o.platform, o.channelId)) {
      return 'A channel is already linked.';
    }
    const mismatch = await this.pairingMismatch(ctx, o);
    if (mismatch) return mismatch;
    // Both webhooks exist before the link is stored. If anything fails, deleting the ones already created is attempted.
    const created: Array<{ p: PlatformName; ref: { id: string; token: string } }> = [];
    try {
      const there = await this.adapters[o.platform].createWebhook(o.channelId);
      created.push({ p: o.platform, ref: there });
      requireWebhookToken(there);
      const here = await this.adapters[ctx.platform].createWebhook(ctx.channelId);
      created.push({ p: ctx.platform, ref: here });
      requireWebhookToken(here);
      const origin: LinkSideInput = { channelId: ctx.channelId, guildId: ctx.guildId, webhook: here };
      const target: LinkSideInput = { channelId: o.channelId, guildId: o.guildId, webhook: there };
      this.store.completePairing(
        id,
        ctx.platform === 'discord' ? { discord: origin, fluxer: target } : { discord: target, fluxer: origin },
      );
    } catch (e) {
      for (const c of created) await this.adapters[c.p].deleteWebhook(c.ref).catch(() => undefined);
      this.log?.('pairing failed: ' + errMessage(e));
      return 'Pairing failed. Check the bot’s webhook permissions and generate a new code.';
    }
    this.trace?.(`linked ${o.platform} channel=${o.channelId} <-> ${ctx.platform} channel=${ctx.channelId}`);
    await this.adapters[o.platform]
      .sendMessage(
        o.noticeChannelId ?? o.channelId,
        `Linked to a channel on ${PLATFORM_LABEL[ctx.platform]}. Messages will now be mirrored.`,
      )
      .catch(() => undefined);
    return `Linked to a channel on ${PLATFORM_LABEL[o.platform]}. Messages will now be mirrored.`;
  }

  private async unlink(ctx: CommandContext): Promise<string> {
    const link = this.store.linkByChannel(ctx.platform, ctx.channelId);
    if (!link) return 'This channel is not linked.';
    const other = otherPlatform(ctx.platform);
    this.store.deleteLink(link.id);
    this.voice?.changed(link.id);
    if (link.settings.voice && link.settings.enabled) await this.voiceNotice(link, VOICE_OFF).catch(() => undefined);
    for (const p of [ctx.platform, other] as const)
      await this.adapters[p].deleteWebhook(link.sides[p].webhook).catch(() => undefined);
    await this.adapters[other]
      .sendMessage(link.sides[other].channelId, `The link to ${PLATFORM_LABEL[ctx.platform]} was removed.`)
      .catch(() => undefined);
    return 'Link removed.';
  }

  private status(ctx: CommandContext): string {
    const link = this.store.linkByChannel(ctx.platform, ctx.channelId);
    if (!link)
      return `This channel is not linked. ${this.adapters[ctx.platform].commandHint('link')} generates a pairing code.`;
    const s = link.settings;
    const onoff = (b: boolean) => (b ? 'on' : 'off');
    const missing = PLATFORMS.filter((p) => !s.voiceConsent?.[p]).map((p) => PLATFORM_LABEL[p]);
    const voice = missing.length
      ? `\nVoice approval missing: ${missing.join(', ')}.`
      : `\nVoice: ${s.enabled ? (this.voice?.status(link.id) ?? 'unavailable') : 'link paused'}.`;
    return `Linked to ${PLATFORM_LABEL[otherPlatform(ctx.platform)]}.\n${BOOL_KEYS.map((k) => `${k}: ${onoff(s[k])}`).join(', ')}${voice}`;
  }

  private async voiceNotice(link: Link, text: string) {
    await Promise.all(PLATFORMS.map((p) => this.adapters[p].sendMessage(link.sides[p].channelId, text)));
  }

  private async config(ctx: CommandContext, args: string[]): Promise<string> {
    const link = this.store.linkByChannel(ctx.platform, ctx.channelId);
    if (!link) return 'This channel is not linked.';
    const [key, value] = args;
    if (!key) return BOOL_KEYS.map((k) => `${k} (${link.settings[k] ? 'on' : 'off'}): ${KEY_HELP[k]}`).join('\n');
    if (!(CONFIG_KEYS as readonly string[]).includes(key))
      return `Unknown setting. Available settings: ${CONFIG_KEYS.join(', ')}`;
    const k = key as (typeof BOOL_KEYS)[number];
    if (value === undefined) return `${k}: ${link.settings[k] ? 'on' : 'off'} (${KEY_HELP[k]})`;
    const b = parseBool(value);
    if (b === undefined) return 'The value must be on or off.';
    if (k === 'voice' || k === 'enabled') {
      if (this.changingVoice.has(link.id) && b) return 'A voice setting is already changing. Try again shortly.';
      const wasActive = link.settings.enabled && link.settings.voice;
      if (!b) {
        if (this.changingVoice.has(link.id)) this.cancelledVoice.add(link.id);
        this.store.updateSettings(link.id, k === 'voice' ? { voice: false, voiceConsent: {} } : { enabled: false });
        this.voice?.changed(link.id);
        if (k === 'enabled' && b !== link.settings.enabled) this.channelSettingsChanged?.(link.id, k);
        if (wasActive) await this.voiceNotice(link, VOICE_OFF).catch(() => undefined);
        return `${k} is now off.`;
      }
      const consent = { ...link.settings.voiceConsent };
      if (k === 'voice') consent[ctx.platform] = true;
      const approved = consent.discord === true && consent.fluxer === true;
      const next = k === 'voice' ? { voice: approved, voiceConsent: consent } : { enabled: true };
      const willBeActive = approved && (k === 'enabled' || link.settings.enabled);
      this.changingVoice.add(link.id);
      try {
        if (k === 'voice' || willBeActive) {
          if (!this.voice) return 'Voice is unavailable.';
          const error = await this.voice.validate(link);
          if (error) return error;
        }
        if (!wasActive && willBeActive) await this.voiceNotice(link, VOICE_NOTICE);
        // The awaits above can race a settings change or a disable, so the link is compared with what this command started from.
        const current = this.store.linkById(link.id);
        if (
          !current ||
          JSON.stringify(current.settings) !== JSON.stringify(link.settings) ||
          this.cancelledVoice.has(link.id)
        )
          return 'The link changed. Try again.';
        this.store.updateSettings(link.id, next);
        this.voice?.changed(link.id);
        if (k === 'enabled' && b !== link.settings.enabled) this.channelSettingsChanged?.(link.id, k);
        if (k === 'voice' && !approved)
          return `Voice approved on ${PLATFORM_LABEL[ctx.platform]}. Waiting for ${PLATFORM_LABEL[otherPlatform(ctx.platform)]} approval.`;
        if (k === 'voice' && !willBeActive) return 'Voice approved on both platforms. The link is paused.';
      } finally {
        this.changingVoice.delete(link.id);
        this.cancelledVoice.delete(link.id);
      }
    } else {
      this.store.updateSettings(link.id, { [k]: b });
      if (k === 'threads' && b !== link.settings[k]) this.channelSettingsChanged?.(link.id, 'pins');
      if ((k === 'topic' || k === 'pins') && b !== link.settings[k]) this.channelSettingsChanged?.(link.id, k);
    }
    return `${k} is now ${b ? 'on' : 'off'}.`;
  }
}
