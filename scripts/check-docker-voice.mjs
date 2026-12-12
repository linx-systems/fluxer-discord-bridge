import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';

for (const dependency of ['@discordjs/voice', '@evan/opus', '@livekit/rtc-node', '@snazzah/davey']) {
  await import(dependency);
  console.log(`Loaded ${dependency}`);
}

const media = fork('./dist/voice/media.js', [], { execArgv: [] });
const exited = once(media, 'exit');
const deadline = setTimeout(() => media.kill('SIGKILL'), 10_000);
try {
  const reply = Promise.race([
    once(media, 'message').then(([message]) => message),
    exited.then(([code, signal]) => {
      throw new Error(`Voice worker exited: ${code ?? signal}`);
    }),
  ]);
  media.send({ type: 'configure', revision: 1 });
  assert.deepEqual(await reply, { type: 'ready', revision: 1, ready: true });
  media.disconnect();
  assert.deepEqual(await exited, [0, null]);
  console.log('Voice worker answered over IPC and exited cleanly');
} finally {
  clearTimeout(deadline);
  media.kill('SIGKILL');
}
