import type { Config } from './config.js';
import { limitLines } from './log-limit.js';
import type { PlatformHandlers } from './platforms/base.js';
import { DiscordAdapter } from './platforms/discord.js';
import { FluxerAdapter } from './platforms/fluxer.js';
import { RequestQueue } from './platforms/rate-limit.js';
import { WebhookClient } from './platforms/webhook.js';
import { Bridge } from './relay/bridge.js';
import { Store } from './store/store.js';
import { ChannelSync } from './sync/channels.js';
import type { PlatformName } from './types.js';
import { VoiceControl } from './voice/control.js';

export function createApp(cfg: Config, log: (line: string) => void, shutdownMs = 10_000) {
  const store = new Store(cfg.dbPath);
  store.prune();
  const timer = setInterval(() => {
    try {
      store.prune();
    } catch {
      log('hourly prune failed');
    }
  }, 3600_000);
  timer.unref();

  const queue = new RequestQueue();
  const discord = new DiscordAdapter(
    cfg.discordToken,
    new WebhookClient(cfg.discordApiBase, queue),
    { maxContent: 2000, maxUploadBytes: cfg.maxUploadBytes.discord, maxFiles: 10 },
    cfg.adminIds.discord,
  );
  const fluxer = new FluxerAdapter(
    cfg.fluxerToken,
    cfg.fluxerApiBase,
    new WebhookClient(cfg.fluxerApiBase, queue),
    { maxContent: 2000, maxUploadBytes: cfg.maxUploadBytes.fluxer, maxFiles: 10 },
    cfg.adminIds.fluxer,
    cfg.fluxerWebhookReply,
    undefined,
    cfg.commandPrefix,
  );

  const voice = new VoiceControl(store, { discord, fluxer }, log);
  const logActivity = limitLines(log, 120, 60_000);
  const channelSync = new ChannelSync(store, { discord, fluxer }, logActivity);
  store.onMessageMapped = (id, from, source, copy, forumCreated) => {
    if (!stopping) {
      const task = forumCreated
        ? channelSync.settingsChanged(id, 'pins')
        : channelSync.messageMapped(id, from, source, copy);
      void track(task).catch(() => logActivity('mapped pin sync failed'));
    }
  };
  const bridge = new Bridge(
    store,
    { discord, fluxer },
    {
      voice,
      channelSettingsChanged: (id, key) => {
        if (!stopping)
          void track(channelSync.settingsChanged(id, key)).catch(() => logActivity('channel sync setup failed'));
      },
      // The outbox starts in start(), after both gateways are up.
      deferOutbox: true,
      bridgeOtherBots: cfg.bridgeOtherBots,
      allowedAttachmentHosts: cfg.attachmentHosts,
      commandPrefix: cfg.commandPrefix,
      textCommandPlatforms: ['fluxer'],
      isAdmin: (p, m) => (p === 'fluxer' ? fluxer : discord).isAdmin(m.guildId, m.userId, m.channelId),
      log,
      trace: logActivity,
    },
  );

  const drainDeletions = () => void bridge.drainDeletions().catch(() => logActivity('deletion worker failed'));
  const deletionTimer = setInterval(drainDeletions, 1000);
  deletionTimer.unref();

  const drainOutbox = () => void bridge.drainOutbox().catch(() => logActivity('outbox worker failed'));
  const outboxTimer = setInterval(drainOutbox, 1000);
  outboxTimer.unref();

  let stopping: Promise<void> | undefined;
  // Background tasks, so stop() can wait for them.
  const pending = new Set<Promise<unknown>>();
  const track = <T>(task: Promise<T>): Promise<T> => {
    const tracked = task.finally(() => {
      pending.delete(tracked);
    });
    pending.add(tracked);
    return tracked;
  };
  const handlers: Pick<PlatformHandlers, 'onChannelEvent' | 'onEvent' | 'onMessage' | 'log'> = {
    log,
    onChannelEvent(event) {
      if (!stopping) void track(channelSync.handle(event)).catch(() => logActivity('channel event handling failed'));
    },
    onEvent(event) {
      if (!stopping) void track(bridge.catchup.event(event)).catch(() => logActivity('message event handling failed'));
    },
    onMessage(message) {
      if (!stopping) void track(bridge.catchup.live(message)).catch(() => logActivity('message handling failed'));
    },
  };
  const platformHandlers = (platform: PlatformName, onFatalClose?: (code: number) => void): PlatformHandlers => ({
    ...handlers,
    onFatalClose,
    onVoiceDispatch: (event) => voice.dispatch(platform, event),
    onThreadEvent: (event) => {
      if (!stopping)
        void track(bridge.threads.handle(platform, event)).catch(() => logActivity('thread event handling failed'));
    },
    onGatewayLost: () => voice.gatewayLost(platform),
    onReady: () => {
      if (!stopping) void track(bridge.catchup.ready(platform)).catch(() => logActivity('catchup startup failed'));
    },
  });
  return {
    store,
    bridge,
    discord,
    fluxer,
    async start(onFatalClose?: (code: number) => void) {
      // Links without a pin cutoff get one now. Existing cutoffs are kept, so a restart does not re-mirror old pins.
      const pinStart = Date.now();
      for (const link of store.allLinks(true)) {
        if (link.settings.enabled && link.settings.pins) store.pinSince(link.id, pinStart);
      }
      await discord.start({
        ...platformHandlers('discord', onFatalClose),
        onCommand: (c) =>
          stopping
            ? Promise.resolve('The bridge is shutting down.')
            : track(
                bridge.commands.run(
                  {
                    platform: 'discord',
                    channelId: c.channelId,
                    guildId: c.guildId,
                    userId: c.userId,
                    isAdmin: async () => c.isAdmin,
                  },
                  c.sub,
                  c.args,
                ),
              ),
      });
      if (stopping) return;
      await fluxer.start(platformHandlers('fluxer', onFatalClose));
      if (!stopping) {
        void track(channelSync.start(pinStart)).catch(() => logActivity('channel sync startup failed'));
        drainDeletions();
        void bridge.startOutbox().catch(() => logActivity('outbox startup failed'));
      }
    },
    stop(): Promise<void> {
      stopping ??= Promise.resolve().then(async () => {
        bridge.catchup.stop();
        clearInterval(timer);
        clearInterval(deletionTimer);
        clearInterval(outboxTimer);
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          // In-flight work gets shutdownMs. The gateways close only after voice has stopped.
          await Promise.race([
            Promise.allSettled([
              ...pending,
              channelSync.stop(),
              bridge.stopOutbox(),
              voice.stop().finally(() => Promise.allSettled([discord.stop(), fluxer.stop()])),
              bridge.stopDeletions(),
            ]),
            new Promise<void>((resolve) => {
              deadline = setTimeout(() => {
                log('shutdown deadline reached');
                resolve();
              }, shutdownMs);
            }),
          ]);
        } finally {
          clearTimeout(deadline);
          store.close();
        }
      });
      return stopping;
    },
  };
}
