// Live end-to-end check against real test channels. Not part of `npm test`.
// Needs: DISCORD_BOT_TOKEN_FILE, FLUXER_BOT_TOKEN_FILE, E2E_DISCORD_CHANNEL, E2E_FLUXER_CHANNEL, E2E_DISCORD_GUILD, E2E_FLUXER_GUILD
// Seeds a link directly (the pairing flow needs a human and is covered by unit tests), uses extra webhooks to act as "users".
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Routes } from 'discord-api-types/v10';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/config.js';
import { sourceHash } from '../dist/content/message-content.js';
import { errMessage, isUnknownMessage } from '../dist/errors.js';
import { renderedHash } from '../dist/relay/outbox.js';
import { Store } from '../dist/store/store.js';

const env = process.env;
const DCH = env.E2E_DISCORD_CHANNEL,
  FCH = env.E2E_FLUXER_CHANNEL;
if (![DCH, FCH, env.E2E_DISCORD_GUILD, env.E2E_FLUXER_GUILD].every((id) => /^\d+$/.test(id ?? ''))) {
  console.error('E2E test channel and guild IDs are required');
  process.exit(1);
}
const base = loadConfig();
const dbDir = mkdtempSync(join(tmpdir(), 'e2e-'));
process.on('exit', () => rmSync(dbDir, { recursive: true, force: true }));
const cfg = { ...base, dbPath: join(dbDir, 'e2e.sqlite'), bridgeOtherBots: true };
const logs = [];
let app = createApp(cfg, (l) => logs.push(l));
const results = [];
const check = (name, ok, extra = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' | ' + extra : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const created = [];
// Registered for cleanup as soon as it exists, so a later failure cannot leak it.
const ownWebhook = async (adapter, channelId) => {
  const ref = await adapter.createWebhook(channelId);
  created.push({ adapter, ref });
  return ref;
};
class Missing extends Error {}
const need = (value, what) => {
  if (!value) throw new Missing(what);
  return value;
};
// A broken section counts as one failed check; the sections after it still run.
const section = async (name, run) => {
  try {
    await run();
  } catch (e) {
    check(`${name} (section aborted)`, false, e instanceof Missing ? e.message : errMessage(e));
  }
};
const errorLines = () => logs.filter((l) => /failed|queue full|deletion will retry/.test(l));
// Every field we sent has to come back; the API adds more and omits `false`.
const covers = (actual, sent) => {
  if (Array.isArray(sent)) return actual?.length === sent.length && sent.every((v, i) => covers(actual[i], v));
  if (sent && typeof sent === 'object')
    return !!actual && Object.entries(sent).every(([k, v]) => (v === false ? !actual[k] : covers(actual[k], v)));
  return actual === sent;
};
// The adapter does not export its command definition, so note what it registers on READY.
let registration;
const restPut = app.discord.rest.put.bind(app.discord.rest);
app.discord.rest.put = (route, options) => {
  const done = restPut(route, options);
  if (/^\/applications\/\d+\/commands$/.test(route))
    registration = done.then(
      () => options.body[0],
      () => undefined,
    );
  return done;
};

async function simHook(adapter, channelId, base) {
  const ref = await ownWebhook(adapter, channelId);
  return {
    ref,
    post: async (payload, files = []) => {
      const body = { allowed_mentions: { parse: [] }, ...payload };
      let init;
      if (files.length === 0)
        init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
      else {
        const form = new FormData();
        form.append(
          'payload_json',
          JSON.stringify({ ...body, attachments: files.map((f, i) => ({ id: i, filename: f.name })) }),
        );
        for (const [i, f] of files.entries()) form.append(`files[${i}]`, new Blob([f.data]), f.name);
        init = { method: 'POST', body: form };
      }
      const r = await fetch(`${base}/webhooks/${ref.id}/${ref.token}?wait=true`, init);
      if (!r.ok) {
        await r.body?.cancel();
        throw Object.assign(new Error('sim post failed'), { status: r.status });
      }
      return r.json();
    },
  };
}
const recent = async (adapter, ch) =>
  adapter.rest.get(adapter.name === 'discord' ? Routes.channelMessages(ch) : `/channels/${ch}/messages`, {
    query: new URLSearchParams({ limit: '100' }),
  });
const findBy = async (adapter, ch, pred, tries = 12) => {
  for (let i = 0; i < tries; i++) {
    const m = (await recent(adapter, ch)).find(pred);
    if (m) return m;
    await sleep(1000);
  }
};
const png = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
);
const tag = `e2e-${Date.now().toString(36)}`;

try {
  await app.start();
  await sleep(4000);
  const { discord, fluxer, store } = app;
  const dw = await ownWebhook(discord, DCH),
    fw = await ownWebhook(fluxer, FCH);
  const link = store.createLink({
    discord: { channelId: DCH, guildId: env.E2E_DISCORD_GUILD, webhook: dw },
    fluxer: { channelId: FCH, guildId: env.E2E_FLUXER_GUILD, webhook: fw },
  });
  const dSim = await simHook(discord, DCH, cfg.discordApiBase),
    fSim = await simHook(fluxer, FCH, cfg.fluxerApiBase);
  const dBot = await discord.rest.get(Routes.user('@me'));
  const avatar = `https://cdn.discordapp.com/avatars/${dBot.id}/${dBot.avatar}.png?size=128`;

  let f1, d2src, f2;

  // 1 text + profile, Fluxer -> Discord
  await section('text Fluxer->Discord', async () => {
    const t1 = `${tag} hello from fluxer @everyone`;
    f1 = await fSim.post({ content: t1, username: 'Alice Flux', avatar_url: avatar });
    const d1 = await findBy(
      discord,
      DCH,
      (m) => m.webhook_id === dw.id && m.content.includes(`${tag} hello from fluxer`),
    );
    check('text Fluxer->Discord', !!d1);
    check('profile name Fluxer->Discord', d1?.author.username === 'Alice Flux');
    check('@everyone neutralized', d1 && !d1.mention_everyone && !/@everyone/.test(d1.content));
  });

  // 2 text + profile, Discord -> Fluxer
  await section('text Discord->Fluxer', async () => {
    const t2 = `${tag} hello from discord`;
    d2src = await dSim.post({ content: t2, username: 'Bob Dee', avatar_url: avatar });
    f2 = await findBy(fluxer, FCH, (m) => m.webhook_id === fw.id && m.content.includes(t2));
    check('text Discord->Fluxer', !!f2);
    check('profile name Discord->Fluxer', f2?.author.username === 'Bob Dee');
  });

  // 3 attachments (small re-upload, big -> link)
  await section('attachments', async () => {
    await dSim.post({ content: `${tag} pic`, username: 'Bob Dee' }, [{ name: 'pixel.png', data: png }]);
    const f3 = await findBy(fluxer, FCH, (m) => m.webhook_id === fw.id && m.content.includes(`${tag} pic`));
    check(
      'attachment re-upload Discord->Fluxer',
      f3?.attachments?.length === 1 && f3.attachments[0].filename === 'pixel.png',
    );
    await fSim.post({ content: `${tag} pic2`, username: 'Alice Flux' }, [{ name: 'pixel.png', data: png }]);
    const d4 = await findBy(discord, DCH, (m) => m.webhook_id === dw.id && m.content.includes(`${tag} pic2`));
    check('attachment re-upload Fluxer->Discord', d4?.attachments?.length === 1);
    fluxer.limits.maxUploadBytes = 1000;
    try {
      const big = new Uint8Array(5000).map((_, i) => i % 251);
      await dSim.post({ content: `${tag} big`, username: 'Bob Dee' }, [{ name: 'big.bin', data: big }]);
      const f5 = await findBy(fluxer, FCH, (m) => m.webhook_id === fw.id && m.content.includes(`${tag} big`));
      check(
        'oversize attachment falls back to link',
        f5 && (f5.attachments?.length ?? 0) === 0 && /big\.bin/.test(f5.content) && /https:\/\//.test(f5.content),
      );
    } finally {
      fluxer.limits.maxUploadBytes = cfg.maxUploadBytes.fluxer;
    }
  });

  // 4 replies. Fluxer webhook reply to the Fluxer original -> Discord gets a quote line.
  await section('replies', async () => {
    await fSim.post({
      content: `${tag} reply`,
      username: 'Alice Flux',
      message_reference: { message_id: need(f1, 'no Fluxer original').id },
    });
    const d6 = await findBy(discord, DCH, (m) => m.webhook_id === dw.id && m.content.includes(`${tag} reply`));
    const [quote = '', ...replyText] = d6?.content.split('\n') ?? [];
    check(
      'reply Fluxer->Discord as quote line',
      quote.startsWith('> ↪ **Alice Flux:** ') &&
        quote.includes(`${tag} hello from fluxer`) &&
        !quote.includes('@everyone') &&
        replyText.join('\n') === `${tag} reply`,
    );
    // Discord message replied to on Discord -> Fluxer gets a native reference (synthetic reply event, real ids).
    await app.bridge.handleMessage({
      platform: 'discord',
      id: `${tag}-synthetic`,
      channelId: DCH,
      guildId: env.E2E_DISCORD_GUILD,
      authorId: 'human',
      authorName: 'Bob Dee',
      authorIsBot: false,
      content: `${tag} native reply`,
      attachments: [],
      mentions: [],
      replyToId: need(d2src, 'no Discord original').id,
    });
    const f7 = await findBy(fluxer, FCH, (m) => m.webhook_id === fw.id && m.content.includes(`${tag} native reply`));
    check(
      'reply Discord->Fluxer as native reference',
      !!f2 && f7?.message_reference?.message_id === f2.id && f7.type === 19,
    );
  });

  // 5 loop protection: wait, then nothing of ours bounced
  await section('loop protection', async () => {
    await sleep(6000);
    const dAll = await recent(discord, DCH),
      fAll = await recent(fluxer, FCH);
    const countD = dAll.filter((m) => m.content.includes(tag) && m.webhook_id === dw.id).length;
    const countF = fAll.filter((m) => m.content.includes(tag) && m.webhook_id === fw.id).length;
    check(
      'no loops (each message relayed exactly once)',
      countD === 3 && countF === 4,
      `bridged on discord=${countD} (expect 3), on fluxer=${countF} (expect 4)`,
    );
    check('no relay errors logged', errorLines().length === 0, errorLines().join(' | '));
  });

  // 6 Phase 3. Helpers: edit and delete as the "user" webhook, wait until a condition holds.
  const hookCall = async (sim, base, method, id, body) => {
    const r = await fetch(`${base}/webhooks/${sim.ref.id}/${sim.ref.token}/messages/${id}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body && JSON.stringify({ allowed_mentions: { parse: [] }, ...body }),
    });
    await r.body?.cancel();
    if (!r.ok) throw Object.assign(new Error('sim change failed'), { status: r.status });
  };
  const dEdit = (id, body) => hookCall(dSim, cfg.discordApiBase, 'PATCH', id, body);
  const fEdit = (id, body) => hookCall(fSim, cfg.fluxerApiBase, 'PATCH', id, body);
  const dDel = (id) => hookCall(dSim, cfg.discordApiBase, 'DELETE', id);
  const fDel = (id) => hookCall(fSim, cfg.fluxerApiBase, 'DELETE', id);
  const copies = async (adapter, ch, hook, pred) =>
    (await recent(adapter, ch)).filter((m) => m.webhook_id === hook.id && pred(m));
  const until = async (fn, tries = 20) => {
    for (let i = 0; i < tries; i++) {
      const v = await fn();
      if (v) return v;
      await sleep(1000);
    }
    return false;
  };
  const onF = (pred) => copies(fluxer, FCH, fw, pred),
    onD = (pred) => copies(discord, DCH, dw, pred);
  const getF = (id) => fluxer.rest.get(`/channels/${FCH}/messages/${id}`),
    getD = (id) => discord.rest.get(Routes.channelMessage(DCH, id));
  const gone = async (get, id) => {
    try {
      await get(id);
      return false;
    } catch (e) {
      return e.status === 404;
    }
  };

  // edit + delete, both directions
  await section('edit and delete', async () => {
    const e1 = await dSim.post({ content: `${tag} edit-d before`, username: 'Bob Dee' });
    const e1c = await findBy(fluxer, FCH, (m) => m.content.includes(`${tag} edit-d before`));
    await dEdit(e1.id, { content: `${tag} edit-d after` });
    check(
      'edit Discord->Fluxer',
      !!(e1c && (await until(async () => (await getF(e1c.id)).content.includes('edit-d after')))),
    );
    await dDel(e1.id);
    check('delete Discord->Fluxer', !!(e1c && (await until(() => gone(getF, e1c.id)))));
    const e2 = await fSim.post({ content: `${tag} edit-f before`, username: 'Alice Flux' });
    const e2c = await findBy(discord, DCH, (m) => m.content.includes(`${tag} edit-f before`));
    await fEdit(e2.id, { content: `${tag} edit-f after @everyone` });
    check(
      'edit Fluxer->Discord without ping',
      !!(
        e2c &&
        (await until(async () => {
          const m = await getD(e2c.id);
          return m.content.includes('edit-f after') && !m.mention_everyone && !m.content.includes('@everyone');
        }))
      ),
    );
    await fDel(e2.id);
    check('delete Fluxer->Discord', !!(e2c && (await until(() => gone(getD, e2c.id)))));
  });

  // multipart: lower the target limit so one source becomes several copies
  await section('multipart', async () => {
    fluxer.limits.maxContent = 120;
    try {
      const long = (n, label) =>
        Array.from({ length: n }, (_, i) => `${tag} ${label} ${i} ${'x'.repeat(80)}`).join('\n');
      const m1 = await dSim.post({ content: long(3, 'multi'), username: 'Bob Dee' });
      const three = await until(async () => {
        const c = await onF((m) => m.content.includes(`${tag} multi`));
        return c.length === 3 && c;
      });
      check('multipart send (3 parts)', !!three);
      await dEdit(m1.id, { content: long(1, 'multi') });
      check(
        'multipart edit shrinks to 1',
        !!(await until(async () => (await onF((m) => m.content.includes(`${tag} multi`))).length === 1)),
      );
      await dEdit(m1.id, { content: long(4, 'multi') });
      check(
        'multipart edit grows to 4',
        !!(await until(async () => (await onF((m) => m.content.includes(`${tag} multi`))).length === 4)),
      );
      await dDel(m1.id);
      check(
        'multipart delete removes all',
        !!(await until(async () => (await onF((m) => m.content.includes(`${tag} multi`))).length === 0)),
      );
    } finally {
      fluxer.limits.maxContent = 2000;
    }
  });

  // bulk delete
  await section('bulk delete', async () => {
    const bulk = [];
    for (let i = 0; i < 3; i++) bulk.push(await dSim.post({ content: `${tag} bulk ${i}`, username: 'Bob Dee' }));
    const bulkCopies = await until(async () => {
      const labels = bulk.map((_, i) => `${tag} bulk ${i}`);
      const copies = await onF((m) => labels.includes(m.content));
      const ids = labels.map((label) => copies.find((m) => m.content === label)?.id);
      return ids.every(Boolean) && new Set(ids).size === bulk.length && ids;
    });
    check('all bulk delete sources mirrored to Fluxer', !!bulkCopies);
    if (bulkCopies) {
      await discord.rest.post(Routes.channelBulkDelete(DCH), { body: { messages: bulk.map((m) => m.id) } });
      check(
        'bulk delete Discord->Fluxer',
        !!(await until(async () => (await Promise.all(bulkCopies.map((id) => gone(getF, id)))).every(Boolean))),
      );
    }
  });

  // rich embeds + edit
  await section('embeds', async () => {
    const em = await dSim.post({
      username: 'Bob Dee',
      embeds: [{ title: `${tag} embed`, description: 'body one', color: 3447003, fields: [{ name: 'n', value: 'v' }] }],
    });
    const emc = await until(async () => (await onF((m) => m.embeds?.[0]?.title === `${tag} embed`))[0]);
    check('embed Discord->Fluxer', emc?.embeds?.[0]?.description === 'body one' && emc.embeds[0].fields?.length === 1);
    await dEdit(em.id, { embeds: [{ title: `${tag} embed`, description: 'body two' }] });
    check(
      'embed edit Discord->Fluxer',
      !!(emc && (await until(async () => (await getF(emc.id)).embeds?.[0]?.description === 'body two'))),
    );
    await fSim.post({ username: 'Alice Flux', embeds: [{ title: `${tag} embedf`, description: 'from fluxer' }] });
    check(
      'embed Fluxer->Discord',
      !!(await until(async () => (await onD((m) => m.embeds?.[0]?.title === `${tag} embedf`))[0])),
    );
  });

  // GIFs: real animated file, then the unsigned CDN link as the GIF favourites post it
  await section('GIFs', async () => {
    const gif = new Uint8Array(Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64'));
    const g1 = await dSim.post({ content: `${tag} giffile`, username: 'Bob Dee' }, [{ name: 'anim.gif', data: gif }]);
    const g1c = await until(async () => (await onF((m) => m.content.includes(`${tag} giffile`)))[0]);
    check(
      'GIF file Discord->Fluxer',
      g1c?.attachments?.[0]?.filename === 'anim.gif' && g1c.attachments[0].size === gif.length,
    );
    const bare = need(g1.attachments?.[0]?.url, 'GIF source has no attachment').split('?')[0];
    await dSim.post({ content: bare, username: 'Gif Link' });
    const g2c = await until(async () => (await onF((m) => m.author.username === 'Gif Link'))[0]);
    check(
      'unsigned Discord CDN GIF link arrives as file without link text',
      g2c?.attachments?.length === 1 && !g2c.content.includes('http'),
      `files=${g2c?.attachments?.length} linkInText=${g2c?.content.includes('http')}`,
    );
    const tenor = 'https://tenor.com/view/cat-bed-bedtime-pat-tuck-in-gif-21243881';
    await dSim.post({ content: tenor, username: 'Tenor Link' });
    await until(async () => (await onF((m) => m.author.username === 'Tenor Link'))[0]);
    await sleep(6000);
    const tn = await onF((m) => m.author.username === 'Tenor Link');
    check(
      'Tenor link: one copy, one preview',
      tn.length === 1 && tn[0].embeds?.length === 1 && (tn[0].attachments?.length ?? 0) === 0,
      `copies=${tn.length} embeds=${tn[0]?.embeds?.length}`,
    );
  });

  // attachment removed on edit: Fluxer copy has to be replaced
  await section('attachment removal', async () => {
    const a1 = await dSim.post({ content: `${tag} twofiles`, username: 'Bob Dee' }, [
      { name: 'a.png', data: png },
      { name: 'b.png', data: png },
    ]);
    const a1c = await until(async () => (await onF((m) => m.content.includes(`${tag} twofiles`)))[0]);
    await dEdit(a1.id, {
      content: `${tag} twofiles`,
      attachments: [{ id: need(a1.attachments?.[1], 'source lacks the second attachment').id }],
    });
    const replaced = await until(async () => {
      const c = await onF((m) => m.content.includes(`${tag} twofiles`));
      return c.length === 1 && c[0].attachments?.length === 1 && c[0].attachments[0].filename === 'b.png';
    });
    check('removed attachment: Fluxer copy replaced once', !!(a1c && replaced));
  });

  // reactions: the bridge ignores its own bot, so pretend on one side that the bot is a person
  const reactPath = (ch, id, e) => `/channels/${ch}/messages/${id}/reactions/${encodeURIComponent(e)}/@me`;
  for (const [fromName, from, fromCh, to, toCh, sim] of [
    ['Discord', discord, DCH, fluxer, FCH, dSim],
    ['Fluxer', fluxer, FCH, discord, DCH, fSim],
  ]) {
    await section(`reactions from ${fromName}`, async () => {
      const src = await sim.post({ content: `${tag} react ${fromName}`, username: 'Reactor' });
      const copy = need(
        await until(async () =>
          (await recent(to, toCh)).find((m) => m.webhook_id && m.content.includes(`${tag} react ${fromName}`)),
        ),
        'reaction source was not mirrored',
      );
      const reactions = async () => (await to.rest.get(`/channels/${toCh}/messages/${copy.id}`)).reactions ?? [];
      const mine = async () => (await reactions()).find((r) => r.emoji.name === '👍');
      const real = from.botUserId;
      from.botUserId = () => 'e2e-nobody';
      try {
        await from.rest.put(reactPath(fromCh, src.id, '👍'));
        const added = !!(await until(async () => (await mine())?.me));
        check(`reaction add from ${fromName}`, added);
        await from.rest.delete(reactPath(fromCh, src.id, '👍'));
        check(
          `reaction remove from ${fromName}`,
          added && !!(await until(async () => !(await mine()))),
          added ? '' : 'nothing to remove, the add failed',
        );
        if (fromName !== 'Discord') return;
        await section('custom emoji', async () => {
          const custom = need(
            (await from.rest.get(`/guilds/${env.E2E_DISCORD_GUILD}/emojis`)).find((e) => !e.animated),
            'the Discord test server needs a static custom emoji',
          );
          const key = `${custom.name}:${custom.id}`;
          await from.rest.put(reactPath(fromCh, src.id, key));
          await sleep(4000);
          check(
            'custom emoji missing on other side: skipped and logged',
            (await reactions()).length === 0 && logs.some((l) => /emoji unavailable/.test(l)),
          );
          await from.rest.delete(reactPath(fromCh, src.id, key));
          const made = await to.rest.post(`/guilds/${env.E2E_FLUXER_GUILD}/emojis`, {
            body: { name: custom.name, image: `data:image/png;base64,${Buffer.from(png).toString('base64')}` },
          });
          try {
            await from.rest.put(reactPath(fromCh, src.id, key));
            check(
              'custom emoji with same name is mirrored',
              !!(await until(async () => (await reactions()).some((r) => r.emoji.id === made.id))),
            );
            await from.rest.delete(reactPath(fromCh, src.id, key));
          } finally {
            await to.rest.delete(`/guilds/${env.E2E_FLUXER_GUILD}/emojis/${made.id}`).catch(() => {});
          }
        });
      } finally {
        from.botUserId = real;
      }
    });
  }

  // slash command registration
  await section('slash commands', async () => {
    const sent = await registration;
    const appInfo = await discord.rest.get('/oauth2/applications/@me');
    const globals = await discord.rest.get(`/applications/${appInfo.id}/commands`);
    const guild = await discord.rest.get(`/applications/${appInfo.id}/guilds/${env.E2E_DISCORD_GUILD}/commands`);
    const text = JSON.stringify([...globals, ...guild].map((c) => ({ n: c.name, d: c.description, o: c.options })));
    check(
      'slash commands registered in English with new keys',
      !!sent &&
        covers(
          globals.find((c) => c.name === sent.name),
          sent,
        ) &&
        ['edits', 'deletes', 'embeds', 'reactions', 'bots'].every((k) => text.includes(`"${k}"`)) &&
        !/[äöüÄÖÜß]/.test(text),
      sent ? '' : 'this run registered nothing',
    );
  });
  await section('outbox restart and ambiguous POST recovery', async () => {
    await app.stop();
    const seeded = new Store(cfg.dbPath);
    const cases = [];
    try {
      for (const [from, to, origin, fromCh, toCh, webhook] of [
        [discord, fluxer, dSim, DCH, FCH, fw],
        [fluxer, discord, fSim, FCH, DCH, dw],
      ]) {
        for (const ambiguous of [false, true]) {
          const content = `${tag} outbox ${from.name} ${ambiguous ? 'adopt' : 'restart'}`;
          const source = await origin.post({ content, username: 'Outbox source' }, [{ name: 'pixel.png', data: png }]);
          const job = need(seeded.queueOutbox(link.id, from.name, source.id, 'create'), 'outbox admission failed');
          let existing;
          if (ambiguous) {
            const message = need(
              await from.messages.get(from.name, fromCh, source.id, link.sides[from.name].guildId),
              'source REST normalization failed',
            );
            existing = await to.webhooks.execute(webhook, {
              content,
              username: 'Outbox source',
              files: [{ name: 'pixel.png', data: png, contentType: 'image/png' }],
            });
            seeded.setSendMarker(job.id, {
              part: 0,
              webhookId: webhook.id,
              time: Date.now() - 31_000,
              contentHash: renderedHash(content),
              sourceHash: sourceHash(message),
              uploadKeys: ['attachment:' + source.attachments[0].id],
              quoted: false,
              replacement: false,
            });
          }
          cases.push({ from, to, toCh, webhook, content, source, existing });
        }
      }
    } finally {
      seeded.close();
    }

    app = createApp(cfg, (line) => logs.push(line));
    await app.start();
    for (const test of cases) {
      const match = (m) => m.webhook_id === test.webhook.id && m.content === test.content;
      for (
        let attempt = 0;
        attempt < 15 && app.store.outboxSource(link.id, test.from.name, test.source.id);
        attempt++
      ) {
        await sleep(1000);
      }
      const copy = await findBy(test.to, test.toCh, match);
      const mapped = app.store.parts(link.id, test.from.name, test.source.id)[0];
      const count = (await recent(test.to, test.toCh)).filter(match).length;
      check(
        `outbox ${test.existing ? 'adopts existing copy' : 'restores via REST'} from ${test.from.name}`,
        !!copy &&
          mapped?.id === copy.id &&
          copy.attachments.length === 1 &&
          count === 1 &&
          (!test.existing || copy.id === test.existing.id) &&
          !app.store.outboxSource(link.id, test.from.name, test.source.id),
      );
    }
  });

  await section('deleted source REST errors', async () => {
    for (const [adapter, origin, channel, guild] of [
      [app.discord, dSim, DCH, env.E2E_DISCORD_GUILD],
      [app.fluxer, fSim, FCH, env.E2E_FLUXER_GUILD],
    ]) {
      const source = await origin.post({ content: tag + ' outbox deleted source', username: 'Outbox source' });
      await adapter.webhooks.remove(origin.ref, source.id, () => true);
      const error = await adapter.messages.get(adapter.name, channel, source.id, guild).then(
        () => undefined,
        (failure) => failure,
      );
      check(`source REST returns Unknown Message on ${adapter.name}`, isUnknownMessage(error), errMessage(error));
    }
  });

  check('logs carry no message text', !logs.some((l) => l.replaceAll(`${tag}-synthetic`, '').includes(tag)));
  check('no relay errors logged (phase 3)', errorLines().length === 0, errorLines().slice(0, 5).join(' | '));
} catch (e) {
  check('e2e setup', false, errMessage(e));
} finally {
  // remove the test messages (best effort), then the webhooks
  const ours = new Set(created.map((c) => c.ref.id));
  for (const [adapter, ch, path] of [
    [app.discord, DCH, (id) => Routes.channelMessage(DCH, id)],
    [app.fluxer, FCH, (id) => `/channels/${FCH}/messages/${id}`],
  ]) {
    try {
      for (const m of (await recent(adapter, ch)).filter((m) => ours.has(m.webhook_id)))
        await adapter.rest.delete(path(m.id)).catch(() => {});
    } catch {}
  }
  for (const c of created) await c.adapter.deleteWebhook(c.ref).catch(() => {});
  await app.stop().catch(() => {});
  console.log(`${results.filter(Boolean).length}/${results.length} checks passed`);
  process.exit(results.every(Boolean) && results.length > 0 ? 0 : 1);
}
