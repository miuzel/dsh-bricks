#!/usr/bin/env node
/**
 * `scripts/probe-stub-llm.mjs` — a tiny OpenAI-completions server for real-machine probes.
 *
 * Purpose: let a **real** DSH profile run a genuine turn (prompt in, model reply out, tool steps)
 * without network, API keys or a paid provider. It is the model backend only: DSH's own agent loop,
 * session store, projection and the dsh-bricks plugin are all the real ones.
 *
 * It records every request to the log file given as argv[2], so a probe can *prove* the turn reached
 * the model rather than inferring it from a green test.
 *
 * Usage: node scripts/probe-stub-llm.mjs <port> <request-log-path>
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? 0);
const logPath = process.argv[3] ?? '/dev/null';
/** Optional script: a JSON array of `{ tool, arguments }` steps the probe should drive in order. */
const scriptPath = process.argv[4];

/**
 * Text the driver's task must contain for this stub to run the script.
 *
 * The driver is the only session that follows the script; a supervisor session created by the
 * plugin must answer in plain text, or the harness (not the product) decides what it does.
 */
const DRIVER_MARKER = 'g015 probe stage';

const record = (entry) => appendFileSync(logPath, `${JSON.stringify(entry)}\n`);

/**
 * Which script step the driver is on.
 *
 * Counting messages is not reliable: measured on a real run, the host folds tool results into extra
 * `user` messages that then stop growing at the point a tool is repeated, so a counter stalls
 * mid-script. What *is* reliable is the tool names the conversation has already produced — the
 * script is an ordered list of distinct tools, so "the first script tool not yet present in the
 * history" is the next step. Repeating a tool would break that, so scripts keep names distinct.
 */
function stepIndex(messages, steps) {
  const seen = new Set();
  for (const message of messages) {
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) if (call?.function?.name) seen.add(call.function.name);
    }
  }
  const index = steps.findIndex((step) => typeof step?.tool === 'string' && !seen.has(step.tool));
  return index === -1 ? steps.length : index;
}

function loadScript() {
  if (scriptPath === undefined) return [];
  try {
    const parsed = JSON.parse(readFileSync(scriptPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * One reply. `content` is plain text; when the prompt asks for a tool call we honour a tiny
 * convention so probe flows can exercise tool steps deterministically.
 */
function reply(messages) {
  // The marker must be looked for across the WHOLE history, not just the latest user message: once
  // a tool has run, the latest user message is the tool result and the driver's original task has
  // moved earlier in the list (measured: the driver dropped to plain text after its first call).
  const text = messages
    .filter((m) => m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')))
    .join('\n');
  const last = messages.filter((m) => m.role === 'user').at(-1);
  // A scripted probe drives real tool calls in order; when it runs out of steps it answers in text
  // so the turn terminates instead of looping.
  //
  // **Only the driver runs the script.** The probe's whole point is that a *separately created
  // supervisor session* runs afterwards; that session shares this stateless stub but must NOT
  // receive the driver's tool script. Without this guard the supervisor replayed the driver's
  // remaining steps — including `brick_dispatch_directive` on itself — and the run ended in
  // `turn/end {reason: "resolve aborted"}` when the driver process exited, which read like a
  // product defect and was purely a harness artefact (measured, g-015 att-003).
  const isDriver = text.includes(DRIVER_MARKER);
  const lastText = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
  const steps = isDriver ? loadScript() : [];
  const step = isDriver && steps.length > 0 ? (steps[stepIndex(messages, steps)] ?? null) : null;
  if (step !== null && typeof step.tool === 'string') {
    return { kind: 'tool', name: step.tool, arguments: JSON.stringify(step.arguments ?? {}) };
  }
  if (lastText.includes('[CALL_TOOL]')) {
    return { kind: 'tool', name: 'brick_read_blueprint', arguments: '{}' };
  }
  return { kind: 'text', content: `stub-llm: received ${text.length} chars` };
}

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url?.includes('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-model', object: 'model' }] }));
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(404).end();
    return;
  }
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    let payload = {};
    try {
      payload = JSON.parse(body);
    } catch {
      /* reported below */
    }
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const hasTools = Array.isArray(payload.tools) && payload.tools.length > 0;
    const out = reply(messages);
    const driverText = messages
      .filter((m) => m.role === 'user')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')))
      .join('\n');
    const scriptSteps = driverText.includes(DRIVER_MARKER) ? loadScript() : [];
    record({
      at: new Date().toISOString(),
      url: req.url,
      model: payload.model ?? null,
      stream: payload.stream === true,
      messageCount: messages.length,
      toolCount: Array.isArray(payload.tools) ? payload.tools.length : 0,
      step: scriptSteps.length === 0 ? null : stepIndex(messages, scriptSteps),
      calls: out.kind === 'tool' ? out.name : null,
      answered: out.kind,
    });

    const id = `chatcmpl-stub-${Date.now()}`;
    const toolCall =
      out.kind === 'tool' && hasTools
        ? [
            {
              id: `call_stub_${stepIndex(messages, scriptSteps)}`,
              type: 'function',
              function: { name: out.name, arguments: out.arguments },
            },
          ]
        : undefined;
    const message = toolCall
      ? { role: 'assistant', content: null, tool_calls: toolCall }
      : { role: 'assistant', content: out.content };
    const finish = toolCall ? 'tool_calls' : 'stop';

    if (payload.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: payload.model ?? 'stub-model',
          choices: [{ index: 0, message, finish_reason: finish }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }

    // Streaming: emit the same content as one delta chunk, then the terminator.
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const chunk = (delta, finishReason = null) =>
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: payload.model ?? 'stub-model',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`;
    res.write(chunk({ role: 'assistant' }));
    if (toolCall) {
      res.write(chunk({ tool_calls: toolCall.map((c) => ({ index: 0, ...c })) }));
    } else {
      res.write(chunk({ content: out.content }));
    }
    res.write(chunk({}, finish));
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

server.listen(port, '127.0.0.1', () => {
  const actual = server.address().port;
  record({ at: new Date().toISOString(), event: 'listening', port: actual });
  // The launcher reads this line to learn the chosen port.
  process.stdout.write(`stub-llm listening on ${actual}\n`);
});
