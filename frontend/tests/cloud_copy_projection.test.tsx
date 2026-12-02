import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import { cloudFilesApi, type CloudEntry } from '../src/api/cloudFiles';
import { CloudCopyProjection } from '../src/pages/CloudFiles/CloudCopyProjection';

const album: CloudEntry = { name: '海岸 素材', kind: 'directory', size: null };
const photo: CloudEntry = { name: 'DSC_0431 #.JPG', kind: 'file', size: 524288 };
const clips: CloudEntry = { name: '花絮 & 视频', kind: 'directory', size: null };

/** Wait for the source listing to reach the rendered branch. */
async function until(test: () => boolean) {
  for (let count = 0; count < 100 && !test(); count++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  assert.ok(test());
}

test('copy projection keeps the literal selected name, fetches only expanded source branches, and marks just the changed destination segments', async t => {
  const calls: unknown[][] = [];
  t.mock.method(cloudFilesApi, 'entries', async (...args: unknown[]) => { calls.push(args); return { items: args[2] === '外景/海岸 素材' ? [clips, photo] : [photo] }; });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  let view!: ReactTestRenderer;
  const render = (destination: string, previousDestination?: string) => <QueryClientProvider client={client}>
    <CloudCopyProjection entries={[album]} provider="rclone" remote="团队素材库" path="外景" destination={destination} previousDestination={previousDestination} />
  </QueryClientProvider>;
  t.after(() => { act(() => view?.unmount()); client.clear(); });
  await act(async () => { view = TestRenderer.create(render('/data/Download/冬季')); });
  await until(() => view.root.findAllByProps({ title: photo.name }).length === 1);
  assert.deepEqual(calls, [['rclone', '团队素材库', '外景/海岸 素材']]);
  assert.ok(view.root.findByProps({ title: '/data/Download/冬季/海岸 素材/' }));
  act(() => view.update(render('/data/摄影归档/冬季', '/data/Download/冬季')));
  assert.deepEqual(view.root.findAllByType('mark').map(el => el.children.join('')), ['/摄影归档']);
  const folder = view.root.findByProps({ 'aria-label': '展开 ' + clips.name });
  act(() => folder.props.onClick());
  await until(() => view.root.findAllByProps({ title: photo.name }).length === 2);
  assert.deepEqual(calls[1], ['rclone', '团队素材库', '外景/海岸 素材/花絮 & 视频']);
  assert.ok(view.root.findByProps({ title: '/data/摄影归档/冬季/海岸 素材/' }));
});

test('OpenList review handles a root destination, mixed selection, failure and empty directory without writing a transfer', async t => {
  const calls: unknown[][] = [];
  t.mock.method(cloudFilesApi, 'entries', async (...args: unknown[]) => { calls.push(args); if (calls.length === 1) throw Error('unavailable'); return { items: [] }; });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  let view!: ReactTestRenderer;
  t.after(() => { act(() => view?.unmount()); client.clear(); });
  await act(async () => { view = TestRenderer.create(<QueryClientProvider client={client}><CloudCopyProjection
    entries={[album, photo]} provider="openlist" path="" destination="/" /></QueryClientProvider>); });
  assert.equal(calls.length, 0);
  assert.ok(view.root.findByProps({ title: '/' + photo.name }));
  act(() => view.root.findByProps({ 'aria-label': '展开 ' + album.name }).props.onClick());
  await until(() => view.root.findAllByProps({ role: 'alert' }).length === 1);
  const allText = () => JSON.stringify(view.toJSON());
  assert.ok(!allText().includes('此目录为空'));
  await act(async () => { await view.root.findByProps({ 'aria-label': '重试读取 ' + album.name }).props.onClick(); });
  await until(() => allText().includes('此目录为空'));
  assert.deepEqual(calls, [['openlist', undefined, album.name], ['openlist', undefined, album.name]]);
});
