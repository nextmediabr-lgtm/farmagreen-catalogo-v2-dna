import assert from 'node:assert/strict';
import test from 'node:test';
import type http from 'node:http';
import { createServer } from 'node:http';
import { handleV69Request } from '../src/server-v69.js';
import { couponContextUrlV69 } from '../scripts/coupon-context-v69.mjs';

async function invoke(path: string, method = 'GET') {
  const headers: Record<string, string> = {};
  const response = { statusCode: 0, setHeader: (name: string, value: string) => { headers[name] = value; }, end: () => {} };
  const url = new URL(path, 'https://farmagreenrosario.com.ar');
  const handled = await handleV69Request(response as unknown as http.ServerResponse, url, url.pathname,
    { V69_ENABLE_PRODUCTION: '1' }, undefined, { method } as http.IncomingMessage);
  return { handled, status: response.statusCode, headers };
}

test('enlace corto conserva catálogo, código y consulta desde producto', async () => {
  for (const code of ['FG-D000000000001', 'FG-D012345ABCDEF']) {
    for (const method of ['GET', 'HEAD']) {
      const result = await invoke('/c/' + code, method);
      assert.equal(result.handled, true);
      assert.equal(result.status, 302);
      const target = new URL(result.headers.Location, 'https://farmagreenrosario.com.ar');
      assert.equal(target.pathname, '/');
      assert.equal(target.origin, 'https://farmagreenrosario.com.ar');
      assert.equal(target.searchParams.get('scope'), 'todo');
      assert.equal(target.searchParams.get('q'), '6551+6338+6614+6317+6512');
      assert.equal(target.searchParams.get('orden'), 'disponibilidad');
      assert.equal(target.searchParams.get('cupon'), code);
      assert.equal(result.headers['Cache-Control'], 'no-store');
      assert.equal(result.headers['Referrer-Policy'], 'no-referrer');
      const product = couponContextUrlV69('/p/fixture', code, target.href);
      assert.equal(new URL(product, target).searchParams.get('cupon'), code);
      const consultation = await invoke('/consulta?cupon=' + code);
      assert.equal(consultation.status, 302);
      const chat = new URL(consultation.headers.Location);
      assert.equal(chat.hostname, 'wa.me');
      assert.equal(chat.pathname.slice(-4), '4000');
      assert.ok(chat.searchParams.get('text')?.includes('Cupón: ' + code));
    }
  }
});

test('enlace corto no acepta destinos, filtros ni códigos alterados', async () => {
  for (const path of ['/c', '/c/', '/c/bad', '/c/fg-d012345abcdef', '/c/FG-D000000000001/extra',
    '/c/FG-D000000000001%0d%0aLocation:evil', '/c/FG-D000000000001?url=https://evil.test',
    '/c/FG-D000000000001?cupon=FG-D000000000002', '/c/FG-D000000000001?q=otro']) {
    const result = await invoke(path);
    assert.equal(result.status, 400, path);
    assert.equal(result.headers.Location, undefined, path);
  }
  const post = await invoke('/c/FG-D000000000001', 'POST');
  assert.equal(post.status, 405);
  assert.equal(post.headers.Allow, 'GET, HEAD');
  assert.equal(post.headers.Location, undefined);
});

test('servidor HTTP devuelve el atajo sin cargar el catálogo', async () => {
  const server = createServer((request, response) => {
    const url = new URL(request.url || '/', 'https://farmagreenrosario.com.ar');
    void handleV69Request(response, url, url.pathname, { V69_ENABLE_PRODUCTION: '1' }, undefined, request)
      .then(handled => { if (!handled) { response.statusCode = 404; response.end(); } })
      .catch(error => { response.statusCode = 500; response.end(String(error)); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = 'http://127.0.0.1:' + address.port;
    const response = await fetch(origin + '/c/FG-D000000000001', { redirect: 'manual' });
    assert.equal(response.status, 302);
    const target = new URL(response.headers.get('location')!, origin);
    assert.equal(target.searchParams.get('cupon'), 'FG-D000000000001');
    assert.equal(target.searchParams.get('q'), '6551+6338+6614+6317+6512');
    const invalid = await fetch(origin + '/c/FG-D000000000001?url=https://evil.test', { redirect: 'manual' });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.headers.get('location'), null);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
