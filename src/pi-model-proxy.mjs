import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { requireThat } from './contract.mjs';
import { supervisorTools } from './supervisor-tools.mjs';

const modelId = 'codex/gpt-6.2-sol';
const upstream = 'http://127.0.0.1:3425/v1/responses';

async function modelProxy(apiKey, clientKey) {
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/responses') return response.writeHead(404).end();
    if (request.headers.authorization !== 'Bearer ' + clientKey) return response.writeHead(401).end();
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length > 2 * 1024 * 1024) return response.writeHead(413).end();
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks));
      const tools = body?.tools ?? [];
      if (body?.model !== modelId || !Array.isArray(tools) ||
          body.background || body.previous_response_id || body.conversation) return response.writeHead(400).end();
      const declaredTools = tools.filter(tool => tool?.type === 'function' && Object.hasOwn(supervisorTools, tool.name));
      const abort = new AbortController();
      response.once('close', () => abort.abort());
      const result = await fetch(upstream, {
        method: 'POST', redirect: 'error', signal: abort.signal,
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({ ...body, tools: declaredTools, store: false }),
      });
      response.writeHead(result.status, { 'content-type': result.headers.get('content-type') ?? 'application/json' });
      if (result.body) await pipeline(Readable.fromWeb(result.body), response);
      else response.end();
    } catch {
      if (!response.headersSent) response.writeHead(502).end();
      else response.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

export async function startPiModelProxy(state) {
  const { providers } = JSON.parse(await readFile(join(homedir(), '.pi', 'agent', 'models.json'), 'utf8'));
  const { baseUrl, apiKey, models: configured } = providers.magpie;
  requireThat(baseUrl === 'http://127.0.0.1:3425/v1' && typeof apiKey === 'string' && !/^[!$]/u.test(apiKey),
    'PROVIDER_UNAVAILABLE', 'The fixed local Magpie Responses provider must already be configured');
  const model = configured.find(item => item.id === modelId && item.api === 'openai-responses');
  requireThat(model, 'PROVIDER_UNAVAILABLE', 'The fixed Pi workflow model was not found');
  const clientKey = randomUUID();
  const models = await modelProxy(apiKey, clientKey);
  const port = String(models.address().port);
  try {
    await writeFile(join(state, 'models.json'), JSON.stringify({
      providers: {
        'workflow-model': {
          baseUrl: 'http://127.0.0.1:' + port + '/v1', apiKey: clientKey, api: 'openai-responses',
          models: [{
            id: modelId, name: model.name, input: ['text'], reasoning: model.reasoning,
            contextWindow: model.contextWindow, maxTokens: model.maxTokens,
          }],
        },
      },
    }), { mode: 0o600 });
    return {
      port: Number(port), provider: 'workflow-model', model: modelId, clientKey,
      contextWindow: model.contextWindow, maxTokens: model.maxTokens, close,
    };
  } catch (error) {
    close();
    throw error;
  }
  function close() {
    models.close();
    models.closeAllConnections();
  }
}
