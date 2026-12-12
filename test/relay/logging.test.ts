import { describe, expect, it } from 'vitest';
import { WebhookError } from '../../src/errors.js';
import { limitLines } from '../../src/log-limit.js';
import { edit, file, reaction, remove } from '../helpers/events.js';
import { codeIn, confirmationIn, fluxerMsg, msg, setup } from '../helpers/fakes.js';

const gif = 'https://cdn.discordapp.com/attachments/1/2/example.gif';

describe('activity log', () => {
  it('ignores traffic in channels without a link', async () => {
    const lines: string[] = [];
    const { bridge } = setup({ trace: (l: string) => lines.push(l) });
    await bridge.handleMessage(msg({ channelId: 'D9' }));
    await bridge.handleMessage(fluxerMsg({ channelId: 'F9' }));
    expect(lines).toEqual([]);
  });
  it('caps lines per window and reports how many were dropped', () => {
    const lines: string[] = [];
    let now = 0;
    const write = limitLines(
      (l) => lines.push(l),
      2,
      1000,
      () => now,
    );
    for (const l of ['a', 'b', 'c', 'd']) write(l);
    expect(lines).toEqual(['a', 'b']);
    now = 1000;
    write('e');
    expect(lines).toEqual(['a', 'b', 'activity log limited, dropped=2', 'e']);
  });
  it('shows receipt and relay without content or names', async () => {
    const lines: string[] = [];
    const { bridge } = setup({ trace: (l: string) => lines.push(l) });
    await bridge.handleMessage(msg({ content: 'geheimer Inhalt', authorName: 'Klarname' }));
    expect(lines[0]).toContain('received discord');
    expect(lines[0]).toContain('chars=15');
    expect(lines.at(-1)).toContain('-> fluxer');
    expect(lines.join('\n')).not.toMatch(/geheimer|Klarname/);
  });
  it('never contains pairing codes or confirmation ids', async () => {
    const lines: string[] = [];
    const { bridge, discord } = setup({ trace: (l: string) => lines.push(l) }, false);
    const code = codeIn(
      await bridge.commands.run(
        bridge.contextFor({ platform: 'discord', channelId: 'D2', guildId: 'DG', authorId: 'u' }),
        'link',
        [],
      ),
    );
    await bridge.handleMessage(fluxerMsg({ channelId: 'F2', content: `!bridge link ${code}` }));
    const id = confirmationIn(discord.texts.at(-1)!.content);
    await bridge.commands.run(
      bridge.contextFor({ platform: 'discord', channelId: 'D2', guildId: 'DG', userId: 'u' }),
      'confirm',
      [id],
    );
    await bridge.handleMessage(fluxerMsg({ channelId: 'F2', content: `!bridge ${code}` }));
    const all = lines.join('\n');
    expect(all).toContain('command fluxer link redeem');
    expect(all).toContain('linked fluxer channel=F2 <-> discord channel=D2');
    expect(all).toContain('command fluxer unknown');
    expect(all).not.toContain(code);
    expect(all).not.toContain(id);
  });
});

describe('what leaves the process', () => {
  it('never logs content, names, URLs, filenames or webhook tokens on the new paths', async () => {
    const lines: string[] = [];
    const { bridge, fluxer } = setup({ trace: (line) => lines.push(line), log: (line) => lines.push(line) });
    const source = msg({
      content: 'TOPSECRET ' + gif,
      authorName: 'SECRETNAME',
      attachments: [file('SECRETFILE')],
      embeds: [{ type: 'rich', title: 'SECRETTITLE' }],
    });
    await bridge.handleMessage(source);
    fluxer.onEdit = () => {
      throw new WebhookError(500);
    };
    await bridge.handleEvent(edit({ ...source, content: 'TOPSECRET two' }));
    fluxer.onEdit = () => {
      throw new Error('TOPSECRET in an internal error');
    };
    await bridge.handleEvent(edit({ ...source, content: 'TOPSECRET three' }));
    fluxer.onRemove = () => {
      throw new Error('SECRET url ' + gif);
    };
    await bridge.handleEvent(remove(source));
    fluxer.messages.react = async () => {
      throw new Error('SECRETemoji');
    };
    await bridge.handleEvent(reaction(source, 'add', { name: 'SECRETemoji' }, 'u'));
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.join('\n')).not.toMatch(/SECRET|cdn\.discordapp|\.png|\.gif/i);
  });
});

describe('relay resource and error handling', () => {
  it('does not recreate for an ambiguous 404 or log response text', async () => {
    const { bridge, fluxer, state } = setup();
    fluxer.onExecute = () => {
      throw Object.assign(new WebhookError(404), { message: 'sensitive body' });
    };
    await bridge.handleMessage(msg());
    expect(fluxer.created).toEqual([]);
    expect(state.logs.join('')).toContain('HTTP 404');
    expect(state.logs.join('')).not.toContain('sensitive body');
  });
});
