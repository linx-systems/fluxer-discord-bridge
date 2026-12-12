# Fluxer Discord Bridge

Mirrors messages, attachments, replies, edits, deletions, rich embeds, reactions, pins, typing indicators, public threads, and forum posts between paired Fluxer and Discord channels.

## Setup

Install Node.js 24 or newer. Add a bot to each server with View Channel, Read Message History, Send Messages, and Manage Webhooks in the channels you want to link. Grant Add Reactions if you use reaction mirroring. Enable the Discord bot's Message Content intent in the Developer Portal.

Create `.env` in the repository root:

```dotenv
DISCORD_BOT_TOKEN_FILE=/absolute/path/to/discord-token
FLUXER_BOT_TOKEN_FILE=/absolute/path/to/fluxer-token
# BRIDGE_DB=./data/bridge.sqlite
```

Each token file contains one bot token. Alternatively, set `DISCORD_BOT_TOKEN` and `FLUXER_BOT_TOKEN` directly in `.env`. Keep the token files and SQLite database private.

```sh
npm ci
npm run build
node --env-file=.env dist/main.js
```

Optional environment variables:

| Variable                                              | Purpose                                                                                                                                 |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `BRIDGE_DB`                                           | SQLite path (default `./data/bridge.sqlite`)                                                                                            |
| `DISCORD_API_BASE`                                    | Discord webhook API base (default `https://discord.com/api/v10`)                                                                        |
| `FLUXER_API_BASE`                                     | Fluxer webhook and bot REST base, including gateway discovery (default `https://fluxer.com/api/v1`)                                     |
| `BRIDGE_ADMIN_IDS_DISCORD`, `BRIDGE_ADMIN_IDS_FLUXER` | Comma-separated admin user IDs (default empty)                                                                                          |
| `BRIDGE_COMMAND_PREFIX`                               | Fluxer text command prefix (default `!bridge`)                                                                                          |
| `BRIDGE_OTHER_BOTS`                                   | Relay other bots and webhooks by default (off)                                                                                          |
| `FLUXER_WEBHOOK_REPLY`                                | Use native replies on Fluxer (on)                                                                                                       |
| `DISCORD_MAX_UPLOAD_MIB`, `FLUXER_MAX_UPLOAD_MIB`     | Target upload budget in MiB (default 10, effective maximum 32 per message)                                                              |
| `ATTACHMENT_HOSTS`                                    | Comma-separated download host allowlist (default `cdn.discordapp.com,media.discordapp.net,fluxerusercontent.com,fluxer.com,fluxer.app`) |

Edits and deletions are mirrored for up to 30 days after the original relay. Deletions made while a link is paused are not replayed.

## Docker Compose

Put `DISCORD_BOT_TOKEN` and `FLUXER_BOT_TOKEN` in `.env` and run `docker compose up -d --build`.
Compose stores SQLite at `/app/data/bridge.sqlite` in the `bridge-data` volume.
Pushes to `main` and `v*` tags publish `ghcr.io/linx-systems/fluxer-discord-bridge` (tags `edge`, `sha-<short>`, and `1.2.3` / `1.2` for releases).

A fatal gateway close stops the bridge and marks the container unhealthy. Fix the cause and run `docker compose restart bridge`.

To move an existing database, stop the old bridge, then run this from the repository root before the first Compose start (it copies nothing if the volume already has a database):

```sh
docker compose build bridge
docker compose run --rm --no-deps --user root -v "$PWD/data:/from:ro" bridge sh -ec '
  test ! -e /app/data/bridge.sqlite
  cp /from/bridge.sqlite* /app/data/
  chown node:node /app/data/bridge.sqlite*
'
```

## Commands

Run **link** in the first channel, enter the pairing code in the second within 10 minutes, then verify the destination and **confirm** with the request ID in the first channel within 2 minutes. Managing the link requires Administrator, Manage Channels, or Manage Webhooks permissions, or a user ID in the comma-separated `BRIDGE_ADMIN_IDS_DISCORD` or `BRIDGE_ADMIN_IDS_FLUXER` list.

| Action           | Discord                           | Fluxer                   |
| ---------------- | --------------------------------- | ------------------------ |
| Generate a code  | `/bridge link`                    | `!bridge link`           |
| Redeem the code  | `/bridge link code:ABCD-EFGH`     | `!bridge link ABCD-EFGH` |
| Confirm pairing  | `/bridge confirm code:<ID>`       | `!bridge confirm <ID>`   |
| Show link status | `/bridge status`                  | `!bridge status`         |
| Unlink           | `/bridge unlink`                  | `!bridge unlink`         |
| List settings    | `/bridge config`                  | `!bridge config`         |
| Change a setting | `/bridge config key:tag value:on` | `!bridge config tag on`  |
| Show help        | `/bridge help`                    | `!bridge help`           |

`enabled`, `attachments`, `replies`, `edits`, `deletes`, `embeds`, `reactions`, `pins`, `typing`, `threads`, and `catchup` default to on. Set `enabled` to off to pause a link. `tag` adds the platform to sender names and `bots` mirrors other bots and webhooks. Both default to off.

Pin mirroring requires Pin Messages (`PIN_MESSAGES`) and Read Message History on both sides. It mirrors new pins and unpins for recent bridged messages. Pins from before the first sync are left alone.

Typing indicators show the bridge bot and are limited to one relay every eight seconds per target channel. Fluxer stickers are uploaded to Discord when `attachments` is on and fall back to their name if the upload is unavailable.

`topic` defaults to off. Enable it to mirror future topic changes in either direction, including clearing a topic. It requires Manage Channels (`MANAGE_CHANNELS`) on both sides.

`threads` mirrors new messages in public threads and forum posts. Run bridge commands inside a thread to manage its parent. Pair forums and media channels with other forums or media channels. Existing threads are paired when new messages arrive. Forum tags are matched by name, with the first unmoderated target tag used if a tag is required and none match.

Allow Create Public Threads (`CREATE_PUBLIC_THREADS`) and Send Messages in Threads (`SEND_MESSAGES_IN_THREADS`) on both sides. Manage Threads (`MANAGE_THREADS`) allows the bot to mirror renames. Deleting a thread retires its pair and leaves the surviving thread in place. Locked threads do not receive new messages. After three uncertain creates, the queue holds until the source thread is deleted or the parent is unlinked. Drain the queue before downgrading, since older versions drop queued thread messages and re-read pending history replays from the source without notification suppression or original timestamps. Messages sent during the switch can arrive late.

`catchup` silently queues missed messages after a fresh gateway login, up to 200 per direction from the last 24 hours. It starts tracking without replaying on first use and covers active public threads and linked threads recently archived under linked channels. Turning off `catchup` or `enabled` clears the cursor. If history exceeds the cap, the bridge keeps the newest 200. If history stays unavailable after retries, it logs the gap and resumes live delivery past it. Both history modes require Read Message History in the source channel.

Use `/bridge backfill count:25` or `!bridge backfill 25` as a bridge admin to inspect the last 1 to 200 messages in the current channel. New copies appear below existing messages with their original time in UTC, oldest first and without notifications. Source IDs remain after message-map pruning. Unlinking and relinking can duplicate earlier copies. Backfill can also repeat copies whose mappings were pruned before this version.

[Platform notes](docs/platform-notes.md)

### Delivery retries

The bridge queues new messages and edits in SQLite and retries across restarts for up to 24 hours. Creates stay in order per link and direction. Retries fetch the current source message. The queue holds up to 1,000 entries per direction and logs drops without message content. Messages sent while the bridge is offline are outside this queue.

Grant the bots View Channel and Read Message History on both sides and keep the host clock NTP synced. After an uncertain webhook POST, the bridge checks history just before retrying, at least 30 seconds after the POST. A cancelled send can be checked after 30 seconds. The failure limit applies once a job is two hours old and has ten counted failures: HTTP 500 source reads or confirmed missing sends after an HTTP 500 or network failure. An outage can reach that limit if sends keep failing this way while history stays readable; 429, 502, 503, 504 and failed history checks do not count. The bridge drops the job if history is inaccessible or inconclusive after checking up to 500 messages and records a temporary hash to prevent mistaken adoption. Pausing or unlinking discards pending sends.

### Voice channels

Voice support requires Node.js 24.17 or newer. Pair two regular voice channels using the bridge commands in their text chats.
A manager on each platform must approve voice with `/bridge config key:voice value:on`
on Discord and `!bridge config voice on` on Fluxer. Voice is off by default.
Turning voice off on either side clears both approvals. Moving a bridge bot
requires renewed approval on that platform, as does a Discord kick. After a
Fluxer disconnect reported by its gateway, the Fluxer side waits for its
channel to empty before rejoining, or for voice to be turned off and approved
again. Server mute or suppress pauses audio to the restricted channel. Server
deafen pauses audio from Discord and pauses both directions on Fluxer. The bot
stays connected and resumes audio when the restriction is lifted. Both bots need
View Channel, Connect and Speak, in addition to the permissions for the text
bridge. The bots join occupied channels and relay live audio in both directions
when both sides are connected. The bridge does not record audio. Fluxer audio is
not end-to-end encrypted. Fluxer calls with encrypted media or peer-to-peer
transport are unsupported.

Discord allows one active voice connection per bot per server. If several
links need it, other links wait. Use the bridge status command to check the
connection. Voice runs in a separate process. If its optional native packages
cannot load on your host, the text bridge remains available.

## Development

`npm run check` (Biome lint, format and import order), `npm run typecheck` and `npm test` run in CI. `npm run format` rewrites files. WebStorm and VS Code have a Biome plugin; the settings come from `biome.json`.

## License

[MIT](LICENSE)
