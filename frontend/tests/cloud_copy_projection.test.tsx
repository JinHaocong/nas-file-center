import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { MemoryRouter } from 'react-router-dom';

import { cloudFilesApi, type CloudEntry, type CloudTransfer } from '../src/api/cloudFiles';
import { CloudCopyProjection } from '../src/pages/CloudFiles/CloudCopyProjection';
import { cloudTransfersKey, TransferLedger, useCloudTransferDetail, useCloudTransferList } from '../src/pages/CloudFiles/TransferLedger';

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

test('PikPak preview never reuses a previous connection’s directory or refreshes authorization for a stale response', async t => {
  const calls: unknown[][] = [];
  let refreshes = 0;
  const revoked = { status: 409, detail: { error: { code: 'PIKPAK_REVOKED', message: '授权已失效' } } };
  let rejectOld!: (reason: unknown) => void;
  t.mock.method(cloudFilesApi, 'entries', async (...args: unknown[]) => {
    calls.push(args);
    if (args[3] === 'first') return { items: [photo] };
    if (args[3] === 'second') return new Promise((_, reject) => { rejectOld = reject; });
    throw revoked;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  let view!: ReactTestRenderer;
  const render = (linkKey: string) => <QueryClientProvider client={client}>
    <CloudCopyProjection entries={[album]} provider="pikpak" path="相册" destination="/data/下载"
      pik={{ linkKey, refresh: () => { refreshes++; } }} />
  </QueryClientProvider>;
  t.after(() => { act(() => view?.unmount()); client.clear(); });
  await act(async () => { view = TestRenderer.create(render('first')); });
  await until(() => view.root.findAllByProps({ title: photo.name }).length === 1);
  await act(async () => { view.update(render('second')); });
  await until(() => calls.length === 2);
  assert.equal(view.root.findAllByProps({ title: photo.name }).length, 0);
  await act(async () => { view.update(render('third')); });
  await until(() => refreshes === 1);
  await act(async () => { rejectOld(revoked); });
  assert.equal(refreshes, 1);
  assert.deepEqual(calls, ['first', 'second', 'third'].map(key => ['pikpak', undefined, '相册/' + album.name, key]));
});

test('PikPak keeps file details through a summary poll, identifies skipped files, and retries only eligible transfers', async t => {
  const task: CloudTransfer = {
    id: 'pikpak.90071992547409939', native_ids: ['90071992547409939'], provider: 'pikpak', remote: null,
    names: ['外景'], path: '', destination: '/data/下载', status: 'queued', can_cancel: true, can_delete: false,
    proxy: '代理', progress: null, speed: null, created_at: '', error: null, files: [],
  };
  const config = { enabled: true, writable: true, local_root: '/data', openlist: { enabled: false },
    rclone: { enabled: false }, pikpak: { enabled: true } };
  const noop = () => {};
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const retried: string[] = [];
  t.mock.method(cloudFilesApi, 'list', async () => ({ items: [task] }));
  t.mock.method(cloudFilesApi, 'detail', async () => task);
  function Pane() {
    const activity = useCloudTransferList(true, []);
    const taskDetail = useCloudTransferDetail(task.id, activity.transfers[0]);
    return <TransferLedger activity={activity} taskDetail={taskDetail} configuration={config} openId={task.id}
      onRetry={item => retried.push(item.id)} onOpen={noop} onInteract={noop} onCollapse={noop}
      onDismissReceipt={noop} focusRequest={null} />;
  }
  let view!: ReactTestRenderer;
  const text = () => JSON.stringify(view.toJSON());
  t.after(() => { act(() => view?.unmount()); client.clear(); });
  await act(async () => { view = TestRenderer.create(<MemoryRouter><QueryClientProvider client={client}>
    <Pane />
  </QueryClientProvider></MemoryRouter>); });
  await until(() => text().includes('正在获取下载链接'));
  assert.match(text(), /PikPak · 代理/);
  assert.doesNotMatch(text(), /未提供单文件进度|重试未完成项/);
  const failed: CloudTransfer = { ...task, status: 'failed', error: '获取下载链接超时', can_retry: true,
    can_cancel: false, can_delete: true, skipped_names: ['外景/已存在.jpg'], files: [
      { name: '外景/已存在.jpg', skipped: true, status: 'completed', progress: 100, bytes: 1024, total_bytes: 1024, speed: null },
      { name: '外景/未完成.mov', status: 'failed', progress: null, bytes: 0, total_bytes: 512, speed: null, error: '文件下载超时' },
    ] };
  await act(async () => { client.setQueryData([...cloudTransfersKey, task.id], failed); });
  await until(() => text().includes('未完成.mov'));
  const newSummary = { ...failed, files: [], proxy: '直连' };
  await act(async () => { client.setQueryData(cloudTransfersKey, { items: [newSummary] }); });
  await until(() => text().includes('PikPak · 直连'));
  assert.match(text(), /未完成.mov/);
  assert.match(text(), /NAS 已有同名文件/);
  assert.match(text(), /文件下载超时/);
  assert.doesNotMatch(text(), /已存在.jpg复制进度/);
  const retry = view.root.findAllByType('button').find(node =>
    node.findAllByType('span').some(label => label.children.includes('重试未完成项')));
  assert.ok(retry);
  await act(async () => { retry.props.onClick(); });
  assert.deepEqual(retried, [task.id]);
  await act(async () => { client.setQueryData(cloudTransfersKey, { items: [{ ...newSummary, can_retry: false }] }); });
  await until(() => !text().includes('重试未完成项'));
});
