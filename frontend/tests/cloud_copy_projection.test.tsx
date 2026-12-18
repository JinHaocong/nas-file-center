import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { MemoryRouter } from 'react-router-dom';

import { cloudFilesApi, type CloudEntry, type CloudTransfer } from '../src/api/cloudFiles';
import type { PikParallel } from '../src/api/pikpak';
import { entryTransfers, pikGroups, pikTab } from '../src/pages/CloudFiles/parallelPresentation';
import { observePikSpeed } from '../src/pages/CloudFiles/transferSpeedHistory';
import { cloudSubmissionRejected, presentCloudReceipt } from '../src/pages/CloudFiles/presentation';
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

const pik: PikParallel = {
  stage: 'normal', reason: null, auto: true, files: 4, tasks: 2, streams: 2, revision: 1, proxy: 'WARP',
  effective_files: 4, active_files: 4, active_tasks: 2,
};
function row(id: string, name: string, speed = 512): CloudTransfer {
  return {
    id: 'pikpak.' + id, native_ids: [id], provider: 'pikpak', remote: null, names: [name], path: '',
    destination: '/data/下载', is_directory: true, connection_id: 'same', status: 'running', can_cancel: true,
    can_delete: false, progress: 25, speed, speed_estimated: true, created_at: '2026-12-16T01:00:00Z',
    error: null, proxy: 'WARP', total_files: 6, completed_files: 1, files: [], queue_position: null,
    running_files: ['a', 'b'].map(file => ({ name: name + '/' + file + '.mov', status: 'running',
      progress: 40, bytes: 4, total_bytes: 10, speed: speed / 2 })),
  };
}

test('PikPak speed excludes other sources and distinguishes actual zero from missing polls', () => {
  const one = row('1', 'one', 0);
  const other = { ...row('2', 'other'), provider: 'rclone' as const };
  const primary = observePikSpeed([], { items: [one, other], pikpak: pik }, 1000);
  assert.equal(primary[0].speed, 0);
  const two = observePikSpeed(primary, { items: [one, row('3', 'two', 700)], pikpak: pik }, 4000);
  assert.equal(two[1].speed, 700);
  assert.equal(observePikSpeed(two, null, 7000)[2].speed, null);
  assert.equal(observePikSpeed(two, { items: [other], errors: { pikpak: 'offline' } }, 7000)[2].speed, null);
  assert.equal(observePikSpeed(two, { items: [other] }, 7000).length, 0);
});

test('PikPak queue positions separate waiting from preparation and only the current connection and path have badges', () => {
  const first = { ...row('9007199254740999', 'same'), status: 'queued' as const, queue_position: 1 };
  const second = { ...row('2', 'same'), status: 'queued' as const, queue_position: 2, connection_id: 'old' };
  const third = { ...row('3', 'same'), path: 'elsewhere' };
  const preparing = { ...row('4', 'folder'), status: 'queued' as const };
  const waiting = pikGroups([second, third, first, preparing]).queue;
  assert.deepEqual(waiting.map(item => item.id), [first.id, second.id]);
  assert.equal(pikTab(preparing), 'active');
  assert.equal(entryTransfers([first, second, third], 'same', '').get('same')?.id, first.id);
  assert.equal(entryTransfers([first, second, third], 'third', '').size, 0);
  assert.equal(presentCloudReceipt(first, new Map(), first.destination).title, '已加入下载队列');
  assert.equal(presentCloudReceipt(preparing, new Map(), preparing.destination).title, '正在获取下载链接');
  assert.ok(cloudSubmissionRejected({ code: 'PIKPAK_TIMEOUT', message: 'timeout' }));
});

test('parallel pane reveals jobs and individual downloads, queue handoff, low concurrency and other providers', async t => {
  const one = row('900719925474099399', '户外');
  const two = row('2', '视频');
  const wait = { ...row('3', '摄影'), status: 'queued' as const, speed: null, running_files: [], queue_position: 1 };
  const legacy = { ...row('4', '另一来源'), provider: 'rclone' as const };
  const config = { enabled: true, writable: true, local_root: '/data', openlist: { enabled: false },
    rclone: { enabled: true }, pikpak: { enabled: true } };
  const noop = () => {};
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const initial = { items: [one, two, wait, legacy], pikpak: pik };
  client.setQueryData(cloudTransfersKey, initial);
  t.mock.method(cloudFilesApi, 'list', async () => initial);
  t.mock.method(cloudFilesApi, 'detail', async () => ({ ...one, files: one.running_files }));
  function Pane() {
    const [openId, onOpen] = React.useState<string | null>(null);
    const activity = useCloudTransferList(true, []);
    const taskDetail = useCloudTransferDetail(openId, activity.transfers.find(item => item.id === openId));
    return <TransferLedger showParallel activity={activity} taskDetail={taskDetail} configuration={config}
      openId={openId} onOpen={onOpen} onInteract={noop} onCollapse={noop} onDismissReceipt={noop} focusRequest={null} />;
  }
  let view!: ReactTestRenderer;
  t.after(() => { act(() => view?.unmount()); client.clear(); });
  await act(async () => { view = TestRenderer.create(<MemoryRouter><QueryClientProvider client={client}>
    <Pane />
  </QueryClientProvider></MemoryRouter>); });
  const all = () => JSON.stringify(view.toJSON());
  const click = (name: string) => {
    const button = view.root.findAllByType('button').find(item => item.props['aria-label'] === name ||
      item.children.some(c => c === name));
    assert.ok(button, name);
    act(() => button.props.onClick());
  };
  await until(() => all().includes('户外/a.mov'));
  assert.equal(view.root.findAllByProps({ className: 'pc-file' }).length, 4);
  assert.equal(view.root.findByProps({ title: '户外/a.mov' }).children.join(''), 'a.mov');
  assert.match(all(), /512 B\/s/);
  assert.ok(view.root.findAllByType('a').some(a => a.props.href === '/settings#pikpak'));
  click('查看户外的下载详情');
  await until(() => all().includes('任务详情'));
  click('返回传输任务');
  click('排队中');
  await until(() => all().includes('取消排队'));
  assert.match(all(), /摄影/);
  const complete = { ...one, status: 'completed', running_files: [], can_cancel: false,
    can_delete: true, destination_directory: '/data/下载/户外' };
  await act(async () => {
    client.setQueryData(cloudTransfersKey, { items: [complete, two, row('3', '摄影'), legacy], pikpak: pik });
  });
  await until(() => all().includes('下一项已开始下载'));
  assert.match(all(), /摄影\/a.mov/);
  await act(async () => { client.setQueryData(cloudTransfersKey, {
    items: [complete, two, legacy], pikpak: { ...pik, stage: 'limited', reason: 'timeout', effective_files: 2 }
  }); });
  await until(() => all().includes('连续连接超时'));
  click('已结束');
  assert.ok(view.root.findAllByType('a').some(a => a.props.href?.startsWith('/dashboard?directory=')));
  // A finished task can be removed from the list itself, without opening its details first.
  const removals = view.root.findAll(node => node.type === 'button' &&
    String(node.props.className ?? '').includes('pc-remove'));
  assert.equal(removals.length, 1);
  assert.equal(removals[0].props.disabled, false);
  click('全部来源');
  await until(() => all().includes('另一来源'));
});
