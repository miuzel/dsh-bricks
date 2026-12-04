#!/usr/bin/env node
/**
 * `scripts/probe-http-registration.mjs` — the g-014 probes, re-runnable.
 *
 * Every claim in `docs/g-014-http-registration-evidence.md` comes from one of these modes. They run
 * against the **real** primitives of the running DSH installation (cordis + the host webserver), not
 * against mocks, because the whole defect is a property of how cordis publishes a service:
 *
 * - `fresh`    — a plugin applied in the same tick as the row that provides `webServer` sees
 *                `undefined`; the service appears one macrotask later (root cause).
 * - `inject`   — `ctx.inject(['webServer'], cb)` fires when the service activates later (mechanism).
 * - `ordering` — the inject callback runs *before* a pre-armed `setTimeout(0)` poll tick.
 * - `inject-headless` — with no provider the inject callback never fires and nothing reports it.
 * - `race`     — the real `WebServer` (async init) + a retry loop + a real HTTP round trip.
 * - `exit`     — an `unref()`ed timer chain lets the process exit; a referenced one does not.
 *
 * Usage: node scripts/probe-http-registration.mjs <mode>
 * The DSH installation directory is found from `dsh --version`'s executable, or set `DSH_NODE_MODULES`.
 */
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';

const mode = process.argv[2] ?? 'fresh';
const t0 = Date.now();
const log = (m) => process.stdout.write(`${String(Date.now() - t0).padStart(5)}ms ${m}\n`);

/** Resolve `<dsh installation>/node_modules` (the tree that carries cordis + the host packages). */
function dshNodeModules() {
  if (process.env.DSH_NODE_MODULES) return process.env.DSH_NODE_MODULES;
  const bin = execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim();
  // <prefix>/bin/dsh → <prefix>/lib/node_modules/@deepseek-ai/dsh/node_modules
  return join(dirname(dirname(bin)), 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules');
}

const root = dshNodeModules();
const require = createRequire(join(root, 'noop.cjs'));
const { Context } = require('@deepseek-ai/cordis');
const WebServer = (await import(join(root, '@deepseek-ai/dsh-host-webserver', 'lib', 'index.js'))).default;

if (mode === 'fresh') {
  const ctx = new Context();
  ctx.plugin({ name: 'probe', apply(c) { log(`apply: get('webServer')=${typeof c.get('webServer')}`); } });
  log('applied plugin row');
  ctx.plugin(WebServer, { port: 0, host: '127.0.0.1' });
  log(`after providing WebServer in the SAME tick: get('webServer')=${typeof ctx.get('webServer')}`);
  setTimeout(() => {
    log(`after a macrotask: get('webServer')=${typeof ctx.get('webServer')}`);
    process.exit(0);
  }, 50);
} else if (mode === 'inject' || mode === 'inject-headless') {
  const ctx = new Context();
  ctx.plugin({
    name: 'probe',
    apply(c) {
      log(`apply(): ctx.get('webServer') = ${typeof c.get('webServer')}`);
      c.inject(['webServer'], (scope) => {
        log(`ctx.inject(['webServer']) CALLBACK FIRED; scope.webServer=${typeof scope.webServer}`);
      });
    },
  });
  if (mode === 'inject') {
    setTimeout(() => {
      log('providing a real WebServer on a child fiber (simulates the web-app row activating)');
      ctx.plugin(WebServer, { port: 0, host: '127.0.0.1' });
    }, 120);
  }
  setTimeout(() => {
    log('exiting');
    process.exit(0);
  }, 400);
} else if (mode === 'ordering') {
  const ctx = new Context();
  const order = [];
  ctx.plugin(WebServer, { port: 0, host: '127.0.0.1', auth: 'anonymous' });
  ctx.plugin({
    name: 'probe',
    apply(c) {
      c.inject(['webServer'], () => order.push('inject-callback'));
      const tick = () => (c.get('webServer') ? order.push('poll-tick-0ms') : setTimeout(tick, 0).unref?.());
      setTimeout(tick, 0);
    },
  });
  setTimeout(() => {
    order.push(`server-port=${String(ctx.get('webServer')?.port)}`);
    process.stdout.write(`order: ${order.join(' → ')}\n`);
    process.exit(0);
  }, 300);
} else if (mode === 'race') {
  const ctx = new Context();
  const done = await new Promise((resolve) => {
    ctx.plugin(WebServer, { port: 0, host: '127.0.0.1' });
    ctx.plugin({
      name: 'probe',
      apply(c) {
        log(`apply(): ctx.get('webServer') = ${typeof c.get('webServer')} (row present, not yet ACTIVE)`);
        let ticks = 0;
        const poll = () => {
          ticks += 1;
          const ws = c.get('webServer');
          if (!ws) {
            const timer = setTimeout(poll, 100);
            timer.unref?.();
            return;
          }
          const dispose = ws.register({
            kind: 'prefix',
            path: '/probe',
            auth: 'anonymous',
            handler(_q, s) { s.statusCode = 200; s.end('ok'); },
          });
          log(`registered on retry #${ticks}`);
          resolve(() => { dispose(); ws.stop?.(); });
        };
        poll();
      },
    });
  });
  const server = ctx.get('webServer');
  log(`webServer.listen port: ${server.port}`);
  const res = await fetch(`http://127.0.0.1:${server.port}/probe`);
  log(`GET /probe → ${res.status}`);
  done();
  process.exit(0);
} else if (mode === 'exit') {
  let ticks = 0;
  const tick = () => {
    ticks += 1;
    const timer = setTimeout(tick, 100);
    if (process.env.G014_TIMER === 'unref') timer.unref?.();
  };
  tick();
  if (process.env.G014_TIMER === 'unref') {
    process.on('exit', () => process.stdout.write(`unref: exited after ${Date.now() - t0}ms (ticks=${ticks})\n`));
  } else {
    setTimeout(() => {
      process.stdout.write(`ref: still running after ${Date.now() - t0}ms (ticks=${ticks}) ⇒ holds the loop open\n`);
      process.exit(0);
    }, 1000);
  }
} else {
  process.stderr.write(`unknown mode ${mode}\n`);
  process.exit(2);
}
