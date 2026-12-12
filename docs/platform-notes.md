# Platform notes

- Fluxer has no application command endpoint. Bridge commands use channel messages there and slash commands on Discord.
- Fluxer's gateway READY payload omits `application`, which the high-level discord.js client expects. The bridge uses the REST and gateway packages directly.
- Fluxer webhooks accept native replies. Discord webhooks use quotes. An unknown Fluxer reply target returns `404 UNKNOWN_MESSAGE` even with `fail_if_not_exists: false`, so the bridge retries with a quote.
- Both platforms generate link previews. Preview updates arrive as `MESSAGE_UPDATE` with a null `edited_timestamp`. Both regenerate or clear the preview when a webhook edit sends `embeds: []` and changes the link.
- Unsigned Discord CDN attachment URLs can return 404. The bot-token endpoint `POST /attachments/refresh-urls` returns refreshed URLs for re-upload.
- Custom reaction emoji IDs are server-specific. The destination emoji must resolve locally. Fluxer accepts the URL-encoded `name:id` identifier.

Fluxer returns 200 for attachment removal via PATCH but keeps the files, so the bridge sends a replacement copy.

### Voice capability probe

On 2026-12-10, the bridge bots joined the Discord and Fluxer development servers
from the bridge host. Discord completed UDP discovery and negotiated DAVE v1.
Fluxer issued two LiveKit grants for the same bot. One connection published a
440 Hz synthetic tone and the other received nonzero decoded samples. Creating
and deleting a webhook in a regular voice channel succeeded on both platforms.
The built bridge also connected both media legs and disconnected when voice
was disabled, using simulated presence and real transport connections.
These checks did not exercise Discord speech reception or cross-platform audio.

- [Discord voice protocol](https://docs.discord.com/developers/topics/voice-connections)
- [Fluxer voice protocol](https://docs.fluxer.com/voice/)
- [Fluxer Gateway Identify](https://docs.fluxer.com/gateway/commands/#identify)

The package lock pins `@discordjs/voice` to
`1.0.0-dev.1796515307-1b0ed9914` for the upstream DAVE transition-0 recovery
fix in [discord.js #11653](https://github.com/discordjs/discord.js/issues/11653).
This release emits received Opus packets with RTP metadata. The other voice
pins are DAVEY 0.2.0, @evan/opus 1.0.3 and LiveKit RTC Node 1.2.4.

A follow-up on the same servers verified that Discord stayed connected while
Fluxer joined and left after simulated presence changes. A local benchmark of
ten Opus decoders, mixing and one encode measured 0.57 ms at p99 and 0.67 ms
maximum over 1,000 20 ms frames, excluding network and SDK scheduling.

A follow-up moderation probe on the development servers showed that Fluxer
clears the bot's gateway voice state immediately after a moderator disconnect
and about 21 seconds into a frozen media process. The moderator disconnect
produced no LiveKit terminal disconnect reason in the seven-second observation
window. After resuming the process, LiveKit emitted reconnecting and reconnected
events. A UDP-only block also produced reconnecting and reconnected events
without a terminal reason. When Fluxer clears the matching gateway voice state,
the bridge keeps approval and pauses the Fluxer side until its channel empties.
