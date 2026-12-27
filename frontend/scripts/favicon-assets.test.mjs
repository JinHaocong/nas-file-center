import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const asset = name => readFileSync(resolve(process.cwd(), 'public', name));

test('browser icon keeps the paper boat and contrasting sun visible at tab size', () => {
  const svg = asset('favicon.svg').toString('utf8');
  assert.match(svg, /viewBox="0 0 32 32"/);
  assert.match(svg, /<rect [^>]*fill="#202120"/);
  assert.match(svg, /<circle [^>]*fill="#FF7849"/);
  assert.ok((svg.match(/<path /g) || []).length >= 4, 'folds, hull and wake');
  assert.match(svg, /fill="#FFFDF4"/);
  assert.doesNotMatch(svg, /<script|href=|filter=/i);
});

test('legacy ICO contains crisp 16px and 32px PNG fallbacks', () => {
  const ico = asset('favicon.ico');
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  const count = ico.readUInt16LE(4);
  assert.equal(count, 7);
  const sizes = [];
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16;
    const side = ico[entry] || 256;
    sizes.push(side);
    assert.equal(ico[entry + 1] || 256, side);
    const bytes = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    assert.ok(offset + bytes <= ico.length);
    assert.equal(ico.readUInt32BE(offset + 16), side);
    assert.equal(ico.readUInt32BE(offset + 20), side);
    assert.equal(ico.subarray(offset, offset + 8).toString('hex'), '89504e470d0a1a0a');
  }
  assert.deepEqual(sizes, [16, 24, 32, 48, 64, 128, 256]);
});

test('Apple touch icon is a 180px PNG and browser icon URLs use new cache keys', () => {
  const png = asset('apple-touch-icon.png');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 180);
  assert.equal(png.readUInt32BE(20), 180);
  const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
  for (const name of ['favicon.svg', 'favicon.ico', 'apple-touch-icon.png']) {
    assert.ok(html.includes(`/${name}?v=paper4`), name + ' cache key');
  }
});
