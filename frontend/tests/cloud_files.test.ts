import assert from 'node:assert/strict';
import test from 'node:test';

import { cloudFilesApi, type CloudTransfer, type CloudTransferFile } from '../src/api/cloudFiles';
import { getStructuredApiError } from '../src/api/errors';
import { activationUrl, pikpakApi } from '../src/api/pikpak';
import { chooseCloudProvider, cloudSubmissionRejected, displaySpeed, estimateOpenListSpeed, formatCloudSubmission, latestTransferSnapshot,
  nativeTransferPage, observeCloudReceipt, presentCloudReceipt, providerLabel } from '../src/pages/CloudFiles/presentation';

import { observeTransferDetailSpeed, observeTransferSpeeds, transferSpeedWindow } from '../src/pages/CloudFiles/transferSpeedHistory';

const jobId = 'rclone.example-instance.90071992547409933';

test('QR and same-device authorization accept only the official read-only activation page', () => {
  const valid = 'https://mypikpak.com/drive/activate?client_id=example&scope=files%3Aread';
  assert.equal(activationUrl(valid), valid);
  for (const url of [valid.replace('https:', 'http:'), valid.replace('read', 'manage'),
    valid.replace('mypikpak.com', 'mypikpak.com.example.invalid'), valid + '&scope=files:read',
    valid + '&redirect=https://example.invalid', valid + '#personal', 'javascript:void(0)']) {
    assert.equal(activationUrl(url), '');
  }
});

test('authorization uses private POST bodies for flow and connection references', async t => {
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push([url, init.method, init.body && JSON.parse(String(init.body))]);
    return Response.json({ status: 'start', proxy: 'WARP' });
  });
  await pikpakApi.status();
  await pikpakApi.begin();
  await pikpakApi.poll('flow');
  await pikpakApi.cancel('flow');
  await pikpakApi.disconnect('connection');
  const base = '/api/cloud-files/pikpak/authorization';
  assert.deepEqual(calls, [
    [base, 'GET', undefined], [base + '/start', 'POST', undefined],
    [base + '/poll', 'POST', { flow_id: 'flow' }], [base + '/cancel', 'POST', { flow_id: 'flow' }],
    [base + '/disconnect', 'POST', { connection_id: 'connection' }],
  ]);
});
const cloudTransfer: CloudTransfer = {
  id: jobId, provider: 'rclone', remote: 'PikPak', path: '相册', destination: '/data/Download',
  names: ['片段 01.mp4', '片段 02.mp4'], status: 'queued', progress: null, speed: null,
  error: null, created_at: '', native_ids: ['90071992547409933', '90071992547409934'], files: [],
  can_cancel: true, can_delete: false,
};

test('PikPak is a separate enabled source and a removed preference falls back to a configured source', () => {
  const configured = { openlist: { enabled: true }, rclone: { enabled: true }, enabled: true, writable: true, local_root: '/data' };
  assert.equal(chooseCloudProvider(configured, 'pikpak'), 'openlist');
  const all = { ...configured, pikpak: { enabled: true } };
  assert.equal(chooseCloudProvider(all, null), 'pikpak');
  assert.equal(chooseCloudProvider(all, 'rclone'), 'rclone');
  assert.equal(chooseCloudProvider({ ...all, pikpak: { enabled: false } }, 'pikpak'), 'openlist');
  assert.equal(chooseCloudProvider({ ...all, openlist: { enabled: false } }, 'openlist'), 'pikpak');
  assert.equal(providerLabel.pikpak, 'PikPak');
  assert.equal(nativeTransferPage('pikpak', 'https://nas.invalid/'), undefined);
});

test('PikPak binds listing and copying to the current connection and retry only addresses a transfer', async t => {
  const calls: { url: URL; method?: string; body?: unknown }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    calls.push({ url: new URL(input, 'https://nas.invalid'), method: init?.method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    return Response.json({ id: 'pikpak.90071992547409939' });
  });
  const batch = { provider: 'pikpak' as const, path: '相册/影像 + 备份', connection_id: '90071992547409935',
    names: ['第一集.mp4', '第二集.mp4'], destination: '/data/下载' };
  await cloudFilesApi.entries('pikpak', undefined, batch.path, batch.connection_id);
  await cloudFilesApi.start(batch);
  await cloudFilesApi.retry('pikpak.90071992547409937');
  assert.equal(calls[0].url.searchParams.get('provider'), 'pikpak');
  assert.equal(calls[0].url.searchParams.get('path'), batch.path);
  assert.equal(calls[0].url.searchParams.get('connection_id'), batch.connection_id);
  assert.equal(calls[0].url.searchParams.has('remote'), false);
  assert.deepEqual(calls[1].body, batch);
  assert.equal(calls[2].url.pathname, '/api/cloud-files/transfers/pikpak.90071992547409937/retry');
  assert.equal(calls[2].body, undefined);
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST', 'POST']);
});

test('PikPak preparation, failure and skips remain visible even when file rows arrive later', () => {
  const receipt = { ...cloudTransfer, provider: 'pikpak' as const, remote: null, id: 'pikpak.304',
    native_ids: ['304'], submitted_count: 1, skipped_names: ['同名.txt'] };
  const queued = presentCloudReceipt(receipt, new Map(), receipt.destination);
  assert.equal(queued.title, '正在获取下载链接');
  assert.match(queued.description!, /PikPak/);
  assert.equal(queued.skipped, '已跳过 1 个已有文件');
  const completed = { ...receipt, status: 'completed' as const, skipped_names: ['同名.txt', '相册/同名.jpg'],
    completion_statistics: { files: 3, bytes: 4096 }, destination_directory: receipt.destination };
  const current = (transfer: CloudTransfer) => presentCloudReceipt(receipt,
    observeCloudReceipt(receipt, new Map(), [{ transfer, at: 1000 }]), receipt.destination);
  assert.equal(current(completed).skipped, '已跳过 2 个已有文件');
  assert.equal(current(completed).description, '已复制 3 个文件 · 4.00 KB');
  const failed = { ...receipt, status: 'failed' as const, error: '获取下载链接超时', can_retry: true };
  assert.equal(current(failed).description, '获取下载链接超时');
});

test('the native file API preserves a multi-select with provider names and task IDs intact', async context => {
  const calls: { url: URL; method: string | undefined; body: unknown }[] = [];
  context.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    calls.push({ url: new URL(input, 'https://nas.invalid'), method: init?.method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    return Response.json({ id: jobId });
  });
  const batch = {
    provider: 'rclone' as const, remote: 'PikPak WebDAV', path: '共享 & 视频/片段 + 动画',
    names: ['说明.pdf', '项目文件'], destination: '/data/Download/新项目',
  };
  await cloudFilesApi.entries(batch.provider, batch.remote, batch.path);
  const accepted = await cloudFilesApi.start(batch);
  assert.ok('id' in accepted);
  await cloudFilesApi.cancel(accepted.id);
  await cloudFilesApi.remove(accepted.id);
  assert.equal(calls[0].url.pathname, '/api/cloud-files/entries');
  assert.equal(calls[0].url.searchParams.get('remote'), 'PikPak WebDAV');
  assert.equal(calls[0].url.searchParams.get('path'), batch.path);
  assert.deepEqual(calls[1].body, batch);
  assert.equal(accepted.id, jobId);
  assert.equal(calls[2].url.pathname, '/api/cloud-files/transfers/' + jobId + '/cancel');
  assert.equal(calls[3].url.pathname, '/api/cloud-files/transfers/' + jobId);
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST', 'POST', 'DELETE']);
});

test('a selection made entirely of existing files returns a skip receipt without a task ID', async context => {
  const skipped = { native_ids: [], submitted_count: 0, skipped_names: ['说明.pdf'] };
  context.mock.method(globalThis, 'fetch', async () => Response.json(skipped, { status: 202 }));
  const receipt = await cloudFilesApi.start({
    provider: 'rclone', remote: 'PikPak', path: '', names: skipped.skipped_names, destination: '/data/Download',
  });
  assert.equal('id' in receipt, false);
  assert.deepEqual(receipt, skipped);
});

test('copy result text separates confirmed submit counts, skipped existing files and uncertainty', () => {
  assert.equal(formatCloudSubmission({ ...cloudTransfer, submitted_count: 2, skipped_names: ['封面.jpg'] }),
    '已提交 2 项，已跳过 1 个已有文件');
  assert.equal(formatCloudSubmission({ ...cloudTransfer, error: '部分提交结果未确认', submitted_count: 1 }),
    '已确认提交 1 项，部分提交结果待确认');
  assert.equal(formatCloudSubmission({ native_ids: [], submitted_count: 0, skipped_names: ['封面.jpg'] }),
    '已跳过 1 个已有文件');
  assert.equal(formatCloudSubmission(cloudTransfer), '复制任务已提交');
});

test('the copy receipt follows native outcomes and only links to a confirmed NAS directory', () => {
  const receipt = { ...cloudTransfer, native_ids: ['90071992547409933'], submitted_count: 1, skipped_names: ['封面.jpg'] };
  const running = { ...cloudTransfer, status: 'running' as const };
  const completed = { ...cloudTransfer, status: 'completed' as const,
    destination_directory: '/data/Download/照片 #1', completion_statistics: { files: 12, bytes: 1024 } };
  const present = (transfer: CloudTransfer) => presentCloudReceipt(receipt,
    observeCloudReceipt(receipt, new Map(), [{ transfer, at: 1000 }]), receipt.destination);
  assert.equal(presentCloudReceipt(receipt, new Map(), receipt.destination).title, '已提交，等待开始');
  assert.equal(present(running).title, '正在复制');
  const outcome = present(completed);
  assert.equal(outcome.title, '复制完成');
  assert.equal(outcome.directory, completed.destination_directory);
  assert.equal(outcome.description, '已复制 12 个文件 · 1.00 KB');
  assert.equal(outcome.skipped, '已跳过 1 个已有文件');
  assert.equal(present({ ...completed, destination_directory: undefined }).directory, undefined);
  const failed = present({ ...running, status: 'failed', error: '读取超时' });
  assert.deepEqual([failed.title, failed.tone, failed.description], ['复制未完成', 'error', '读取超时']);
  const copied: CloudTransferFile = { name: '片段 02.mp4', status: 'completed', progress: 100, bytes: 1024, total_bytes: 1024, speed: null };
  assert.equal(present({ ...running, status: 'failed', error: '读取超时', files: [copied] }).description,
    '读取超时 · 已复制的文件仍在 NAS');
  const skipped = presentCloudReceipt({ native_ids: [], submitted_count: 0, skipped_names: ['封面.jpg'] }, new Map(), receipt.destination);
  assert.equal(skipped.title, '已跳过 1 个已有文件');
  assert.equal(skipped.directory, undefined);
  const observedCompletion = observeCloudReceipt(receipt, new Map(), [{ transfer: completed, at: 1000 }]);
  const lostDirectory = observeCloudReceipt(receipt, observedCompletion, [{ transfer: { ...completed, destination_directory: undefined }, at: 2000 }]);
  assert.equal(presentCloudReceipt(receipt, lostDirectory, receipt.destination).directory, undefined);
  assert.equal(presentCloudReceipt({ ...receipt, error: '部分不确定' }, observedCompletion, receipt.destination).tone, 'warning');
  assert.equal(latestTransferSnapshot(running, receipt), running);
  assert.equal(latestTransferSnapshot(completed, running), completed);
  assert.equal(latestTransferSnapshot(completed, { ...completed, destination_directory: undefined }, 1000, 2000).destination_directory, undefined);
  assert.equal(latestTransferSnapshot(completed, { ...completed, destination_directory: undefined }, 2000, 1000), completed);
  assert.equal(latestTransferSnapshot(completed, { ...completed, status: 'unknown' }, 1000, 2000).status, 'unknown');
  assert.equal(latestTransferSnapshot(running, { ...completed, id: 'other' }), running);
});

test('the receipt tracks every accepted native task and opens the actual failed task', () => {
  const firstNativeId = '90071992547409933';
  const secondNativeId = '90071992547409934';
  const receipt = { ...cloudTransfer, provider: 'openlist' as const, id: 'openlist.' + firstNativeId,
    native_ids: [firstNativeId, secondNativeId], submitted_count: 2 };
  const first = { ...receipt, native_ids: [firstNativeId], names: ['甲.pdf'], status: 'completed' as const,
    destination_directory: receipt.destination };
  const second = { ...first, id: 'openlist.' + secondNativeId, native_ids: [secondNativeId], names: ['乙.pdf'] };
  let batch = observeCloudReceipt(receipt, new Map(), [{ transfer: first, at: 2000 }]);
  assert.equal(presentCloudReceipt(receipt, batch, receipt.destination).title, '复制状态待确认');
  const failed = { ...second, status: 'failed' as const, error: '读取超时' };
  batch = observeCloudReceipt(receipt, batch, [{ transfer: failed, at: 4000 }]);
  batch = observeCloudReceipt(receipt, batch, [{ transfer: second, at: 3000 }]);
  const outcome = presentCloudReceipt(receipt, batch, receipt.destination);
  assert.equal(outcome.title, '复制未完成');
  assert.equal(outcome.taskId, second.id);
  assert.match(outcome.description ?? '', /乙\.pdf.*读取超时/);
  const allCompleted = observeCloudReceipt(receipt, batch, [{ transfer: second, at: 5000 }]);
  assert.equal(presentCloudReceipt(receipt, allCompleted, receipt.destination).title, '复制完成');
  assert.equal(presentCloudReceipt({ ...receipt, error: '部分未确认' }, allCompleted, receipt.destination).tone, 'warning');

  const rclone = { ...cloudTransfer, submitted_count: 2 };
  const foreign = { ...rclone, id: `rclone.other-instance.${secondNativeId}`, native_ids: [secondNativeId], status: 'completed' as const };
  assert.equal(observeCloudReceipt(rclone, new Map(), [{ transfer: foreign, at: 3000 }]).size, 0);
});

test('only a known pre-submit copy failure permits the same selection to be retried immediately', async context => {
  context.mock.method(globalThis, 'fetch', async () => Response.json({
    error: { code: 'CLOUD_COPY_NOT_SUBMITTED', message: '预检失败' },
  }, { status: 502 }));
  await assert.rejects(cloudFilesApi.start(cloudTransfer), error => cloudSubmissionRejected(getStructuredApiError(error)));
  assert.equal(cloudSubmissionRejected({ status: 409, message: '目标冲突' }), true);
  assert.equal(cloudSubmissionRejected({ status: 502, code: 'PIKPAK_NETWORK', message: '读取来源失败' }), true);
  assert.equal(cloudSubmissionRejected({ status: 502, message: '无法确认' }), false);
  assert.equal(cloudSubmissionRejected({ status: 503, message: '反向代理暂不可用' }), false);
  assert.equal(cloudSubmissionRejected({ status: 0, message: '网络断开' }), false);
});

test('OpenList individual file estimates use byte deltas and preserve missing measurements', () => {
  const receipt: CloudTransfer = {
    id: 'openlist.task-a', provider: 'openlist', remote: null, path: 'source',
    destination: '/data/Download', names: ['目录'], status: 'running',
    progress: null, speed: null, error: null, created_at: '2026-11-28T02:00:00Z',
    native_ids: ['task-a'], files: [], can_cancel: true, can_delete: false,
  };
  const file: CloudTransferFile = {
    name: '目录/相册.png', status: 'running', progress: 25, bytes: 4096, total_bytes: 16384, speed: null,
  };
  const previous = { ...receipt, files: [{ ...file, bytes: 2048 }] };
  const current = { ...receipt, files: [file] };
  const estimated = estimateOpenListSpeed(previous, current, 2000);
  assert.equal(estimated.files[0].speed, 1024);
  assert.equal(displaySpeed(estimated.files[0].speed, estimated.files[0].speed_estimated), '1.00 KB/s（估算）');
  assert.equal(estimated.speed, 1024);
  assert.equal(displaySpeed(null), '—');

  const reset = { ...current, files: [{ ...file, bytes: 1024 }] };
  assert.equal(estimateOpenListSpeed(previous, reset, 2000).files[0].speed, null);
  assert.equal(estimateOpenListSpeed(previous, current, 16_000).files[0].speed, null);
  assert.equal(estimateOpenListSpeed(previous, { ...current, id: 'different' }, 2000).files[0].speed, null);
  assert.equal(estimateOpenListSpeed(previous, { ...current, provider: 'rclone' }, 2000).files[0].speed, null);
});

test('native provider links keep a reverse proxy prefix and omit unsafe addresses', () => {
  assert.equal(nativeTransferPage('openlist', 'https://nas.invalid/list/'), 'https://nas.invalid/list/@manage/tasks/copy');
  assert.equal(nativeTransferPage('rclone', 'https://nas.invalid/clone/'), 'https://nas.invalid/clone/transfers');
  assert.equal(nativeTransferPage('rclone', 'javascript:alert(1)'), undefined);
  assert.equal(nativeTransferPage('openlist', 'https://user:secret@nas.invalid/'), undefined);
});

test('the speed window separates a failed poll from a measured stop and expires old measurements', () => {
  const running = { ...cloudTransfer, status: 'running' as const };
  const other = { ...running, id: 'rclone.instance.90071992547409937', speed: 96 };
  let history = observeTransferSpeeds(new Map(), { items: [{ ...running, speed: 0 }, other] }, 1000);
  history = observeTransferSpeeds(history, null, 4000);
  history = observeTransferSpeeds(history, { items: [{ ...running, speed: 16 }, other] }, 7000);
  const view = transferSpeedWindow(history.get(jobId)!, 7000);
  assert.deepEqual(view.segments.map(segment => segment.map(point => point.speed)), [[0], [16]]);
  assert.equal(view.gaps.length, 1);
  assert.equal(view.current?.speed, 16);
  assert.equal(transferSpeedWindow(history.get(other.id)!, 7000).current?.speed, 96);
  const stale = transferSpeedWindow(history.get(jobId)!, 40000);
  assert.deepEqual(stale.segments, []);
  assert.equal(stale.current, null);
  history = observeTransferSpeeds(history, { items: [{ ...running, status: 'completed' }], errors: { rclone: 'offline' } }, 40000);
  assert.equal(history.has(jobId), false);
});

test('a partial provider outage leaves independent estimates visible and breaks an unobserved interval', () => {
  const rclone = { ...cloudTransfer, status: 'running' as const, speed: 64 };
  const openlist = { ...rclone, provider: 'openlist' as const, id: 'openlist.native', speed: 128, speed_estimated: true };
  let history = observeTransferSpeeds(new Map(), { items: [openlist, rclone] }, 1000);
  history = observeTransferSpeeds(history, { items: [openlist], errors: { rclone: 'offline' } }, 4000);
  assert.equal(transferSpeedWindow(history.get(rclone.id), 4000).current, null);
  assert.equal(transferSpeedWindow(history.get(openlist.id), 4000).current?.estimated, true);
  history = observeTransferSpeeds(history, { items: [openlist, { ...rclone, speed: NaN }] }, 9000);
  assert.equal(transferSpeedWindow(history.get(rclone.id), 9000).current, null);
  history = observeTransferSpeeds(history, { items: [openlist] }, 20000);
  assert.equal(history.has(rclone.id), false);
  const recovered = transferSpeedWindow(history.get(openlist.id), 20000);
  assert.deepEqual(recovered.segments.map(segment => segment.map(sample => sample.at)), [[1000, 4000, 9000], [20000]]);
  assert.equal(recovered.gaps.length, 1);
  history = observeTransferSpeeds(history, { items: [openlist] }, 64000);
  assert.deepEqual(history.get(openlist.id)?.samples.map(sample => sample.at), [64000]);
});

test('fresh detail observations can fill a list gap once without replacing a valid zero sample', () => {
  const running = { ...cloudTransfer, status: 'running' as const };
  let history = observeTransferSpeeds(new Map(), { items: [{ ...running, speed: 0 }] }, 1100);
  history = observeTransferSpeeds(history, null, 1300);
  history = observeTransferSpeeds(history, { items: [running] }, 4100);
  history = observeTransferSpeeds(history, { items: [running] }, 7100);
  const oldDetail = observeTransferDetailSpeed(new Map(), { ...running, speed: 128 }, 1500);
  const detail = observeTransferDetailSpeed(oldDetail, { ...running, speed: 256 }, 4250);
  const result = transferSpeedWindow(history.get(jobId), 7100, detail.get(jobId)?.samples);
  assert.deepEqual(result.points.map(point => [point.at, point.speed]), [[1100, 0], [4250, 256], [7100, null]]);
  assert.equal(result.gaps.length, 1);
  assert.equal(result.current, null);
  const secondId = 'rclone.example-instance.90071992547409934';
  const otherDetail = observeTransferDetailSpeed(detail, { ...running, id: secondId, speed: 512 }, 7150);
  const noSpeed = observeTransferDetailSpeed(otherDetail, { ...running, speed: null }, 7200);
  assert.deepEqual(noSpeed.get(jobId)?.samples.map(sample => sample.speed), [128, 256]);
  assert.equal(noSpeed.get(secondId)?.samples[0].speed, 512);
  assert.equal(observeTransferDetailSpeed(noSpeed, { ...running, status: 'completed' }, 7250).has(jobId), false);
  assert.equal(observeTransferDetailSpeed(noSpeed, { ...running, speed: null }, 50000).size, 0);
});
