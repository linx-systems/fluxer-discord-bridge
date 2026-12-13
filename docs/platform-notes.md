# Platform notes

- Fluxer has no application command endpoint. Bridge commands use channel messages there and slash commands on Discord.
- Fluxer's gateway READY payload omits `application`, which the high-level discord.js client expects. The bridge uses the REST and gateway packages directly.
- Fluxer webhooks accept native replies. Discord webhooks use quotes. An unknown Fluxer reply target returns `404 UNKNOWN_MESSAGE` even with `fail_if_not_exists: false`, so the bridge retries with a quote.
- Both platforms generate link previews. Preview updates arrive as `MESSAGE_UPDATE` with a null `edited_timestamp`. Both regenerate or clear the preview when a webhook edit sends `embeds: []` and changes the link.
- Unsigned Discord CDN attachment URLs can return 404. The bot-token endpoint `POST /attachments/refresh-urls` returns refreshed URLs for re-upload.
- Custom reaction emoji IDs are server-specific. The destination emoji must resolve locally. Fluxer accepts the URL-encoded `name:id` identifier.

Fluxer returns 200 for attachment removal via PATCH but keeps the files, so the bridge sends a replacement copy.

