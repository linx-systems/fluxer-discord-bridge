import { errMessage, isPermanentClientError } from '../errors.js';
import type { PlatformAdapter } from '../platforms/adapter.js';
import { emojiKey, isUnknownEmoji } from '../platforms/message-api.js';
import type { MessagePart, Store } from '../store/store.js';
import { type Link, type MessageLocation, otherPlatform, type PlatformName, type ReactionEvent } from '../types.js';

/** Mirrors reactions between bridged messages and tracks which target reactions the bridge itself added. */
export class Reactions {
  constructor(
    private readonly store: Store,
    private readonly adapters: Record<PlatformName, PlatformAdapter>,
    private readonly limitedLog: (line: string) => void,
  ) {}

  async cleanupCopyReactions(
    link: Link,
    msg: MessageLocation,
    part: Pick<MessagePart, 'id'>,
    active: () => boolean,
  ): Promise<void> {
    const to = otherPlatform(msg.platform);
    // Reactions originating on a deleted part no longer have a human source.
    await this.unmirror(link, to, part.id, this.store.mirroredReactions(to, part.id), active);
  }

  async retargetReactions(
    link: Link,
    msg: MessageLocation,
    part: Pick<MessagePart, 'id'>,
    active: () => boolean,
  ): Promise<void> {
    const to = otherPlatform(msg.platform);
    const replacement = this.store.parts(link.id, msg.platform, msg.id).find((row) => row.part === 0);
    if (!replacement || replacement.id === part.id) return;
    const transientErrors: unknown[] = [];
    for (const reaction of this.store.mirroredReactions(msg.platform, msg.id)) {
      if (reaction.targetId !== part.id || !active()) continue;
      try {
        await this.adapters[to].messages.react(link.sides[to].channelId, replacement.id, reaction.target, true);
      } catch (error) {
        if (isPermanentClientError(error)) {
          this.limitedLog('replacement reaction failed: ' + errMessage(error));
          if (active()) this.store.forgetReaction(msg.platform, msg.id, reaction.source);
        } else transientErrors.push(error);
        continue;
      }
      if (active())
        this.store.saveReaction(link.id, msg.platform, msg.id, replacement.id, reaction.source, reaction.target);
    }
    if (transientErrors.length) throw transientErrors[0];
  }

  private async unmirror(
    link: Link,
    platform: PlatformName,
    id: string,
    reactions: ReturnType<Store['mirroredReactions']>,
    active: () => boolean | undefined,
  ): Promise<void> {
    const to = otherPlatform(platform);
    for (const reaction of reactions) {
      if (!active()) return;
      // Keep the target reaction while another source emoji still maps to it.
      if (!this.store.hasOtherReaction(platform, id, reaction.targetId, reaction.target, reaction.source)) {
        try {
          await this.adapters[to].messages.react(link.sides[to].channelId, reaction.targetId, reaction.target, false);
        } catch (error) {
          if ((error as { status?: number }).status !== 404) throw error;
        }
      }
      this.store.forgetReaction(platform, id, reaction.source);
    }
  }

  async mirrorReaction(link: Link, event: ReactionEvent): Promise<void> {
    const { platform, id, channelId, emoji, kind } = event;
    const source = this.adapters[platform];
    const target = this.adapters[otherPlatform(platform)];
    const side = link.sides[target.name];
    const targetId = this.store.reactionCounterpart(link.id, platform, id);
    if (!targetId) return;
    const known = this.store.mirroredReactions(platform, id);
    const key = emoji && emojiKey(emoji);
    const active = () => {
      const settings = this.store.linkById(link.id)?.settings;
      return settings?.enabled && settings.reactions;
    };
    let hasHumanReaction = kind === 'add';
    if (kind === 'remove' && key) {
      // Any reaction other than the bridge's own keeps the mirror.
      const users = await source.messages.reactors(channelId, id, key);
      hasHumanReaction = users.some((user) => user !== source.botUserId());
    }
    if (hasHumanReaction && emoji && key) {
      if (known.some((reaction) => reaction.source === key && reaction.targetId === targetId)) return;
      let match = await target.messages.matchingEmoji(side.guildId, emoji);
      if (!match) {
        this.limitedLog('reaction emoji unavailable ' + platform + ' msg=' + id);
        return;
      }
      if (!active()) return;
      try {
        await target.messages.react(side.channelId, targetId, match, true);
      } catch (error) {
        // The emoji cache can be stale: refresh once and retry.
        if (!side.guildId || !emoji.id || !isUnknownEmoji(error)) throw error;
        target.messages.invalidateEmoji(side.guildId, match);
        match = await target.messages.matchingEmoji(side.guildId, emoji);
        if (!match || !active()) return;
        await target.messages.react(side.channelId, targetId, match, true);
      }
      if (this.store.linkById(link.id)) this.store.saveReaction(link.id, platform, id, targetId, key, match);
      return;
    }

    await this.unmirror(
      link,
      platform,
      id,
      known.filter((item) => kind === 'clear' || item.source === key),
      active,
    );
  }
}
