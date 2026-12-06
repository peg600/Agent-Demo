import { createServer } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { createBusinessProvider } from '../e2e/support/business-provider.mjs';

// A deterministic I/O wait per operation. Reuse the same protocol checks and
// evidence/answers as the business E2E fixture; there is no hosted inference.
const delayMs = {
  '/api/v1/retrieval': 450,
  '/rerank': 30,
  '/responses': 750,
};
const fixture = createBusinessProvider();
createServer(async (request, response) => {
  if (request.url === '/health') {
    response.writeHead(200).end('ok');
    return;
  }
  if (!Object.hasOwn(delayMs, request.url)) {
    response.writeHead(404).end();
    return;
  }
  await setTimeout(delayMs[request.url]);
  fixture.emit('request', request, response);
}).listen(3102, '127.0.0.1');
