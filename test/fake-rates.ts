// A stand-in for the exchange rate service, on this computer. It starts with a real answer from 2026-12-23.
import { readFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';

export const ratesAnswer = (): any => JSON.parse(readFileSync(new URL('./rates-answer.json', import.meta.url), 'utf8'));

export async function startFakeRates() {
  const fake = { answer: ratesAnswer() as unknown, handler: null as RequestListener | null, calls: 0, url: '', close: () => {} };
  const server = createServer((req, res) => {
    fake.calls++;
    if (fake.handler) return fake.handler(req, res);
    res.setHeader('Content-Type', 'application/json').end(typeof fake.answer === 'string' ? fake.answer : JSON.stringify(fake.answer));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/latest`;
  fake.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return fake;
}
