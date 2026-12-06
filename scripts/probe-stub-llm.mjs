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

const record = (entry) => appendFileSync(logPath, `${JSON.stringify(entry)}\n`);

/**
 * How many tool calls the conversation has already issued.
 *
 * The OpenAI-compatible request carries the whole message list, so the count of assistant messages
 * that already hold `tool_calls` is the step index — no server-side state, and a restart of this
 * stub cannot desynchronise a running probe.
 */
function stepIndex(messages) {
  return messages.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0).length;
}

function scriptStep(index) {
  if (scriptPath === undefined) return null;
  let steps;
  try {
    steps = JSON.parse(readFileSync(scriptPath, 'utf8'));
  } catch {
    return null;
  }
  return Array.isArray(steps) ? (steps[index] ?? null) : null;
}

/**
 * One reply. `content` is plain text; when the prompt asks for a tool call we honour a tiny
 * convention so probe flows can exercise tool steps deterministically.
 */
function reply(messages) {
  // A scripted probe drives real tool calls in order; when it runs out of steps it answers in text
  // so the turn terminates instead of looping.
  const step = scriptStep(stepIndex(messages));
  if (step !== null && typeof step.tool === 'string') {
    return { kind: 'tool', name: step.tool, arguments: JSON.stringify(step.arguments ?? {}) };
  }
  const last = messages.filter((m) => m.role === 'user').at(-1);
  const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
  if (text.includes('[CALL_TOOL]')) {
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
    record({
      at: new Date().toISOString(),
      url: req.url,
      model: payload.model ?? null,
      stream: payload.stream === true,
      messageCount: messages.length,
      toolCount: Array.isArray(payload.tools) ? payload.tools.length : 0,
      step: stepIndex(messages),
      calls: out.kind === 'tool' ? out.name : null,
      answered: out.kind,
    });

    const id = `chatcmpl-stub-${Date.now()}`;
    const toolCall =
      out.kind === 'tool' && hasTools
        ? [
            {
              id: `call_stub_${stepIndex(messages)}`,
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
