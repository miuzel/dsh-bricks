#!/usr/bin/env node
/**
 * `scripts/probe-real-session.mjs` — audit a **real** supervisor session file produced by a live run.
 *
 * A unit test can only prove the mock host behaves; it cannot prove the real deployment does. This
 * script reads the `session.vN.jsonl.zstd` a real `brick_bind_supervisor` → `brick_dispatch_directive`
 * run wrote, and checks the three things the goal actually cares about, using host code:
 *
 *   1. **the turn ran and did not die** — the log contains `turn/start` and no `turn/end` whose reason
 *      is an error (the original defect ended turn 1 with `has no provider/model`);
 *   2. **the directive arrived** — an `agent/inbox/spliced` carrying a `dsh-bricks-directive` message
 *      with a usable id;
 *   3. **the message replays** — the host's own `assertReleasedPayloadSemantics` accepts every inbox
 *      splice at the profile's *current* generation, and rejects the same events with the id removed
 *      or a fifth member added (the negative control that proves the check is real).
 *
 * Usage: node scripts/probe-real-session.mjs <session.vN.jsonl.zstd> [<dsh node_modules>]
 */
import { spawnSync } from 'node:child_process';

const sessionFile = process.argv[2];
if (sessionFile === undefined) {
  console.error('usage: probe-real-session.mjs <session.vN.jsonl.zstd> [<dsh-node_modules>]');
  process.exit(2);
}
const DSH_NM =
  process.argv[3] ??
  '/home/miuzel/.local/share/fnm/node-versions/v26.13.1/installation/lib/node_modules/@deepseek-ai/dsh/node_modules';

const decoder = await import(`${DSH_NM}/@deepseek-ai/dsh-session-format-v0-to-v1/lib/index.js`);
const catalog = await import(`${DSH_NM}/@deepseek-ai/dsh-session-format-catalog/lib/index.js`);
const current = catalog.sessionFormatCatalog.currentVersion;

const raw = spawnSync('zstd', ['-dc', sessionFile], { maxBuffer: 64 * 1024 * 1024 });
if (raw.status !== 0) {
  console.error(`zstd -dc failed for ${sessionFile}`);
  process.exit(2);
}
const lines = raw.stdout
  .toString('utf8')
  .split('\n')
  .filter((line) => line.trim().length > 0)
  .map((line) => JSON.parse(line));
const header = lines.find((line) => line.type === 'session');
const events = lines.filter((line) => line.type !== 'session');

let failures = 0;
const report = (ok, label, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail === '' ? '' : ` — ${detail}`}`);
  if (!ok) failures += 1;
};

console.log(`session ${header?.id ?? '<no header>'}  file=${sessionFile}`);
console.log(`events=${events.length}  host sessionFormatCatalog.currentVersion=${current}`);

// 1. the turn ran and did not die.
const turnStarts = events.filter((event) => event.type === 'turn/start');
const errorEnds = events.filter(
  (event) => event.type === 'turn/end' && event.data?.reason?.kind === 'error',
);
report(turnStarts.length > 0, '1a. the session started a turn', `turn/start count=${turnStarts.length}`);
report(
  errorEnds.length === 0,
  '1b. no turn ended in an error',
  errorEnds.length === 0
    ? 'no turn/end with reason.kind="error"'
    : `${errorEnds.length} error turn(s): ${JSON.stringify(errorEnds[0].data?.reason).slice(0, 160)}`,
);

// 2. the directive arrived, with an id.
const splices = events.filter((event) => event.type === 'agent/inbox/spliced');
const directiveMessages = splices.flatMap((event) =>
  (event.data?.inserted ?? []).filter((message) => message?.source?.kind === 'dsh-bricks-directive'),
);
report(directiveMessages.length > 0, '2. the directive reached the session', `${directiveMessages.length} directive message(s)`);
for (const message of directiveMessages) {
  const id = message.id;
  report(
    typeof id === 'string' && id.length > 0 && id.includes(String(header?.id)),
    '2b. the directive message carries a session-namespaced id',
    `id=${String(id)}`,
  );
}

// 3. replay through the host validator, with negative controls.
function firstRejection(list) {
  for (const event of list) {
    // Only the inbox family is walked through `assertReleasedPayloadSemantics`: other event types
    // have their own dispositions, and none of them is what this goal changed.
    if (event.type !== 'agent/inbox/spliced') continue;
    try {
      decoder.assertReleasedPayloadSemantics(event, current);
    } catch (error) {
      return `seq=${event.seq}: ${String(error.message).slice(0, 140)}`;
    }
  }
  return null;
}
const stripIds = (list) =>
  list.map((event) =>
    event.type !== 'agent/inbox/spliced'
      ? event
      : {
          ...event,
          data: {
            ...event.data,
            inserted: (event.data.inserted ?? []).map(({ id: _dropped, ...rest }) => rest),
          },
        },
  );
const addMember = (list) =>
  list.map((event) =>
    event.type !== 'agent/inbox/spliced'
      ? event
      : {
          ...event,
          data: { ...event.data, inserted: (event.data.inserted ?? []).map((m) => ({ ...m, injected: true })) },
        },
  );

const real = firstRejection(events);
report(real === null, `3a. every inbox splice replays at v${current}`, real ?? 'accepted');
const noId = firstRejection(stripIds(events));
report(noId !== null, '3b. negative control: removing the id is rejected', noId ?? 'accepted — the check is not real');
const extra = firstRejection(addMember(events));
report(extra !== null, '3c. negative control: a fifth member is rejected', extra ?? 'accepted — the check is not real');

console.log(failures === 0 ? '\nPASS — this real session ran a turn, received the directive, and replays' : `\nFAIL — ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
