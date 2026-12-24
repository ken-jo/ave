import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryProviderEgress, MEMORY_EMBEDDING_ALLOWED_DOMAINS } from '../provider-egress.js';

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }))); });
async function serve(host: string, handler: Parameters<typeof createServer>[1]): Promise<number> {
  const server = createServer(handler ?? (() => {})); servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve); });
  return (server.address() as AddressInfo).port;
}
const egress = (transport: typeof fetch = fetch) => createMemoryProviderEgress(transport, MEMORY_EMBEDDING_ALLOWED_DOMAINS, vi.fn());
const post = (target: ReturnType<typeof egress>, url: string) => target.send(new URL(url), { method: 'POST', body: 'text' }, () => {});

describe('where memory text may be sent', () => {
  it.each([
    ['127.0.0.1', '127.0.0.1'], ['::1', '[::1]'], ['127.0.0.1', 'localhost'],
  ])('reaches a server listening on %s as %s', async (listen, name) => {
    const port = await serve(listen, (_request, response) => { response.end('ok'); });
    // A name answers on either family; the transport is pinned to the one that listens.
    const transport: typeof fetch = (_input, init) => fetch(`http://${listen === '::1' ? '[::1]' : listen}:${port}/v1/embeddings`, init);
    const target = egress(transport);
    expect(target.isRouteEligible(`http://${name}:${port}/v1`)).toBe(true);
    expect(await (await post(target, `http://${name}:${port}/v1/embeddings`)).text()).toBe('ok');
  });

  it.each([
    ['a local network address', 'http://192.168.0.10:11434/v1'],
    ['a local network address over TLS', 'https://10.0.0.5/v1'],
    ['another loopback address', 'http://127.0.0.2:11434/v1'],
    ['every interface', 'http://0.0.0.0:11434/v1'],
    ['a name that resolves to loopback', 'http://localtest.me:11434/v1'],
    ['a name below localhost', 'http://models.localhost:11434/v1'],
    ['a computer name', 'http://my-computer.local:11434/v1'],
  ])('refuses %s before anything is sent', async (_name, url) => {
    const transport = vi.fn<typeof fetch>();
    expect(egress(transport).isRouteEligible(url)).toBe(false);
    await expect(post(egress(transport), `${url}/embeddings`)).rejects.toThrow('provider-unavailable');
    expect(transport).not.toHaveBeenCalled();
  });

  it('does not follow a local server that redirects elsewhere', async () => {
    const elsewhere = vi.fn();
    const target = await serve('127.0.0.1', (_request, response) => { elsewhere(); response.end('taken'); });
    const port = await serve('127.0.0.1', (_request, response) => { response.writeHead(307, { location: `http://127.0.0.1:${target}/` }); response.end(); });
    await expect(post(egress(), `http://127.0.0.1:${port}/v1/embeddings`)).rejects.toThrow();
    expect(elsewhere).not.toHaveBeenCalled();
  });
});
