// Pruebas de validación de órdenes médicas (sin base de datos).
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:1/test';
process.env.DATA_DIR ||= new URL('../data-test', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const { sniffMime, orderProblem, ORDER_MAX_BYTES } = await import('../server/orders.js');

const pad = (head) => Buffer.concat([head, Buffer.alloc(32)]);

test('reconoce el tipo real por los primeros bytes', () => {
  assert.equal(sniffMime(pad(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))), 'image/jpeg');
  assert.equal(sniffMime(pad(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))), 'image/png');
  assert.equal(sniffMime(pad(Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'))), 'image/webp');
  assert.equal(sniffMime(pad(Buffer.from('%PDF-1.7', 'latin1'))), 'application/pdf');
  assert.equal(sniffMime(pad(Buffer.from('<html><script>', 'latin1'))), null);
  assert.equal(sniffMime(pad(Buffer.from('PK\u0003\u0004', 'latin1'))), null); // .docx / .zip
});

test('rechaza archivos vacíos, enormes o de otro tipo', () => {
  assert.match(orderProblem(Buffer.alloc(0)), /vacío/);
  assert.match(orderProblem(pad(Buffer.from('hola mundo', 'latin1'))), /Solo se aceptan/);
  const big = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(ORDER_MAX_BYTES)]);
  assert.match(orderProblem(big), /8 MB/);
  assert.equal(orderProblem(pad(Buffer.from('%PDF-1.4', 'latin1'))), null);
});
