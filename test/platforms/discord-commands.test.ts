import { expect, it, vi } from 'vitest';
import { CONFIG_KEYS } from '../../src/commands.js';
import { DiscordAdapter } from '../../src/platforms/discord.js';
import { connectGateway } from '../../src/platforms/gateway.js';
import { RequestQueue } from '../../src/platforms/rate-limit.js';
import { WebhookClient } from '../../src/platforms/webhook.js';

vi.mock('../../src/platforms/gateway.js', () => ({
  connectGateway: vi.fn(),
  errMessage: () => 'internal error',
}));

it('registers English slash commands and current configuration choices when the gateway is ready', async () => {
  const discord = new DiscordAdapter(
    'test',
    new WebhookClient('https://discord.example/api/v10', new RequestQueue()),
    { maxContent: 2000, maxUploadBytes: 1000, maxFiles: 10 },
    [],
  );
  const put = vi.spyOn(discord.rest, 'put').mockResolvedValue([]);
  await discord.start({ onMessage: vi.fn(), onEvent: vi.fn(), onCommand: async () => '', log: vi.fn() });
  const gateway = vi.mocked(connectGateway).mock.calls[0]![0];
  gateway.onDispatch({ t: 'READY', d: { user: { id: '42' }, application: { id: '43' } } });

  expect(put).toHaveBeenCalledOnce();
  expect(put).toHaveBeenCalledWith('/applications/43/commands', {
    body: [
      expect.objectContaining({
        name: 'bridge',
        description: 'Manage the Fluxer bridge',
        options: expect.arrayContaining([
          expect.objectContaining({
            name: 'config',
            description: 'Show or change a setting',
            options: expect.arrayContaining([
              expect.objectContaining({
                name: 'key',
                description: 'Setting',
                choices: CONFIG_KEYS.map((key) => ({ name: key, value: key })),
              }),
            ]),
          }),
        ]),
      }),
    ],
  });
});
