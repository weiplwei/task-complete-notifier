// End-to-end host-side test: import the installed plugin, register a fake SSE
// client through ctx.route, then feed it a failed turn and a completed turn.
// Asserts the reminder packets carry kind 'failure' / default completion text.
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire('file:///' + process.argv[2].replace(/\\/g, '/'));
const mod = await import('file:///' + process.argv[2].replace(/\\/g, '/'));
const { apply, Config } = mod;

const z = require('@deepseek-ai/schemastery');
const config = Config({});

const routes = [];
const handlers = {};
const ctx = {
  on(name, fn) { handlers[name] = fn; },
  route: (def, handler) => { routes.push({ def, handler }); return () => {}; },
  effect: (fn, label) => { fn(); return () => {}; },
  webServer: { register: (def) => { routes.push({ def }); return () => {}; } },
  console,
};

const dispose = apply(ctx, config);

const route = routes[routes.length - 1];
if (!route || !route.def) throw new Error('no SSE route registered');
console.log('route:', route.def.method, route.def.path);

const res = new EventEmitter();
const chunks = [];
res.write = (c) => { chunks.push(c); return true; };
res.flushHeaders = () => {};
res.writeHead = () => {};
const req = new EventEmitter();
const sse = route.def.handler
  ? route.def.handler
  : null;
// webServer.register defs carry the handler on the def itself in this codebase;
// fall back to the standalone route handler shape if present.
(route.handler || route.def.handler)({ headers: { accept: 'text/event-stream' }, once: req.once.bind(req) }, res);

const session = { header: { origin: 'root', id: 'test-session' } };
const turn = (n, reason) => ({ type: 'turn/end', data: { turn: n, reason } });

handlers['session/event'](session, turn(7, { kind: 'error' }));
handlers['session/event'](session, turn(8, { kind: 'completed' }));
handlers['session/event'](session, turn(7, { kind: 'error' })); // dedup same turn
console.log('chunks:', JSON.stringify(chunks));
console.log('config keys:', config && Object.keys(config).join(','));

const events = chunks.filter((c) => c.startsWith('event: reminder'))
  .map((c) => JSON.parse(c.match(/^data: (.*)$/m)[1]));
console.log('packets:', events.length);
for (const p of events) {
  console.log(JSON.stringify({ kind: p.kind, text: p.notificationText, voice: p.voiceAnnouncement, desktop: p.desktopNotification }));
}
const fail = events.find((p) => p.kind === 'failure');
const done = events.find((p) => p.kind !== 'failure');
if (!fail || fail.notificationText !== '任务失败了，快回来看看') throw new Error('failure packet missing/wrong');
if (!done || done.notificationText !== '任务已完成') throw new Error('completion packet missing/wrong');
if (events.length !== 2) throw new Error('dedup failed, got ' + events.length);
console.log('TEST_OK: error turn -> failure announce (deduped), completed turn -> completion announce');
dispose();
process.exit(0);
