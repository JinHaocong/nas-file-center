import assert from 'node:assert/strict';
import test from 'node:test';

import TestRenderer, { act } from 'react-test-renderer';
import ReactDOM from 'react-dom';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { cloudFilesApi, type CloudTransfer } from '../src/api/cloudFiles';
import { TaskNotice, type Notice } from '../src/components/layout/TaskNotice';
import { useTaskTransfers } from '../src/components/layout/useTaskTransfers';
import type { QueueOutcome } from '../src/utils/taskReceipts';

import { ConsoleButton } from '../src/components/ui/ConsoleButton';
import { ProgressMotionTrack } from '../src/components/ui/ProgressMotionTrack';

test('loading replaces the icon in the same slot and keeps the button label', () => {
  const render = (loading: boolean) => <ConsoleButton loading={loading} leadingIcon={<span>+</span>}>添加</ConsoleButton>;
  const view = TestRenderer.create(render(false));
  const slot = view.root.findByProps({ className: 'nfc-console-button-icon' });
  act(() => view.update(render(true)));
  const button = view.root.findByType('button');
  assert.equal(view.root.findByProps({ className: 'nfc-console-button-icon' }), slot);
  assert.equal(button.props.disabled, true);
  assert.equal(button.props['aria-busy'], true);
  assert.equal(view.root.findByProps({ className: 'nfc-console-button-label' }).children.join(''), '添加');
  view.unmount();
});

test('text-only loading retains the label and uses an out-of-flow indicator', () => {
  const view = TestRenderer.create(<ConsoleButton loading>保存</ConsoleButton>);
  const indicator = view.root.findByProps({ className: 'nfc-console-button-busy-overlay' });
  assert.equal(indicator.props['aria-hidden'], 'true');
  assert.equal(view.root.findByProps({ className: 'nfc-console-button-label' }).children.join(''), '保存');
  view.unmount();
});

test('animated progress reuses the visible fill and reports the updated native value immediately', () => {
  const render = (value: number) => <ProgressMotionTrack value={value}>
    <progress value={value} max={100} aria-label="任务进度" />
  </ProgressMotionTrack>;
  const view = TestRenderer.create(render(27));
  const fill = view.root.findByProps({ className: 'nfc-progress-motion-fill' });
  act(() => view.update(render(71)));
  assert.equal(view.root.findByProps({ className: 'nfc-progress-motion-fill' }), fill);
  assert.equal(fill.props['aria-hidden'], 'true');
  assert.equal(view.root.findByType('progress').props.value, 71);
  assert.equal(view.root.findByProps({ className: 'nfc-progress-motion' }).props.style['--nfc-progress-fraction'], .71);
  view.unmount();
});

test('a task notice retains an expanded list and copies only a confirmed exact directory', async t => {
  const originals = ['document', 'navigator'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const writes: string[] = [];
  let reading = false;
  let view: ReturnType<typeof TestRenderer.create>;
  t.after(() => {
    act(() => view?.unmount());
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  t.mock.method(ReactDOM, 'createPortal', (content: unknown) => content);
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { body: {}, getElementById: () => null } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    clipboard: { writeText: async (text: string) => { writes.push(text); } },
  } });
  const path = '/data/ # 旅行 & 照片 ';
  const lead: Notice = { id: '2', mode: 'scan', stage: 0, title: '扫描', meta: '任务 #2', detail: '已扫描 10 个单元',
    href: '/tasks?task=2', label: '任务记录' };
  const extra: Notice = { ...lead, id: '3', mode: 'success', href: '/tasks?task=3', title: '完成' };
  const observe = (active: boolean) => { reading = active; };
  let finishRetry!: () => void;
  const reconnect = () => new Promise<void>(resolve => { finishRetry = resolve; });
  const render = (notice: Notice) => <MemoryRouter><TaskNotice notice={notice} extra={[extra]} autoFold={false}
    dismiss={() => {}} acknowledge={() => {}} reconnect={reconnect} reading={observe} /></MemoryRouter>;
  const offline: Notice = { ...lead, id: undefined, mode: 'offline', stage: undefined, detail: '离线', label: '重新连接' };
  act(() => { view = TestRenderer.create(render(offline)); });
  act(() => view.root.findByProps({ className: 'paper-report-action' }).props.onClick());
  act(() => view.update(render(lead)));
  await act(async () => { finishRetry(); });
  assert.equal(view.root.findByProps({ className: 'paper-report-sub' }).children[0], lead.detail);
  act(() => view.update(render(offline)));
  assert.equal(view.root.findByProps({ className: 'paper-report-sub' }).children[0], offline.detail);
  act(() => view.update(render(lead)));
  const current = () => view.root.findByProps({ 'aria-current': 'step' }).children.at(-1);
  assert.equal(current(), '准备');
  act(() => view.update(render({ ...lead, stage: 1 })));
  assert.equal(current(), '扫描');
  assert.equal(view.root.findAllByType('progress').length, 0);
  act(() => view.update(render({ ...lead, stage: 2 })));
  assert.equal(current(), '写入报告');
  act(() => view.root.findByProps({ className: 'paper-report-more' }).props.onClick());
  const region = () => view.root.findByProps({ 'aria-label': '任务动态' });
  act(() => region().props.onPointerLeave());
  assert.equal(reading, true);
  act(() => view.update(render({ ...lead, stage: undefined, mode: 'conflict', destination: path })));
  assert.equal(view.root.findByProps({ className: 'paper-report-more' }).props['aria-expanded'], true);
  assert.equal(view.root.findAllByProps({ className: 'paper-report-copy' }).length, 0);
  act(() => view.update(render({ ...lead, stage: undefined, mode: 'success', destination: path })));
  const href = view.root.findAllByType('a').find((link: { props: { href: string } }) => link.props.href.startsWith('/dashboard')).props.href;
  assert.equal(new URL(href, 'https://nas.invalid').searchParams.get('directory'), path);
  await act(async () => { view.root.findByProps({ className: 'paper-report-copy' }).props.onClick(); });
  assert.deepEqual(writes, [path]);
  act(() => view.root.findByProps({ 'aria-label': '收起为状态胶囊' }).props.onClick());
  assert.equal(reading, false);
  act(() => view.root.findByProps({ 'aria-label': '展开任务动态' }).props.onClick());
  assert.equal(reading, true);
});

test('follow only observed admin transfers off the cloud page and deduplicate their terminal snapshots', async t => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });
  const id = '9007199254740993';
  const task: CloudTransfer = { id: `rclone.instance.${id}`, provider: 'rclone', native_ids: [id], names: ['项目'],
    path: '', destination: '/data', status: 'running', remote: null, progress: null, speed: null, error: null,
    files: [], can_cancel: true, can_delete: false, created_at: '' };
  const done: CloudTransfer = { ...task, status: 'completed', destination_directory: '/data/项目' };
  const history = { ...done, id: 'openlist.999', provider: 'openlist' as const };
  const received: QueueOutcome[] = [];
  const removed: (string | undefined)[] = [];
  const announce = (outcomes: QueueOutcome[]) => { received.push(...outcomes); };
  const invalidate = (key?: string) => { removed.push(key); };
  const list = t.mock.method(cloudFilesApi, 'list', async () => ({ items: [done, history] }));
  function Probe({ admin, ledger }: { admin: boolean; ledger: boolean }) {
    const rows = useTaskTransfers(admin ? 'admin-id' : undefined, ledger, announce, invalidate);
    return <output>{rows.length}</output>;
  }
  const render = (admin: boolean, ledger: boolean) => <QueryClientProvider client={client}><Probe admin={admin} ledger={ledger} /></QueryClientProvider>;
  let view: ReturnType<typeof TestRenderer.create>;
  t.after(() => { act(() => view?.unmount()); client.clear(); });
  act(() => { view = TestRenderer.create(render(true, true)); });
  const key = ['cloud-files', 'transfers'];
  act(() => { client.setQueryData(key, { items: [task, history] }); });
  assert.equal(view.root.findByType('output').children[0], '1');
  assert.equal(received.length, 0);
  assert.equal(list.mock.calls.length, 0);
  await act(async () => { view.update(render(true, false)); await new Promise(resolve => setTimeout(resolve, 20)); });
  assert.equal(list.mock.calls.length, 1);
  assert.deepEqual(received.map(item => item.id), [done.id]);
  act(() => { client.setQueryData([...key, done.id], done); });
  assert.equal(received.length, 1);
  act(() => { client.setQueryData(key, { items: [{ ...done, destination_directory: undefined }] }); });
  assert.deepEqual(removed, [done.id]);
  act(() => view.update(render(true, true)));
  const next = { ...task, id: 'rclone.instance.9007199254740994', native_ids: ['9007199254740994'] };
  act(() => { client.setQueryData(key, { items: [next] }); });
  act(() => { client.setQueryData(key, { items: [{ ...next, status: 'completed', destination_directory: '/data/已完成' }] }); });
  assert.deepEqual(received.map(item => item.id), [done.id, next.id]);
  act(() => { client.removeQueries({ queryKey: [...key, next.id], exact: true }); });
  assert.deepEqual(removed, [done.id], 'detail cache eviction alone does not discard a completed receipt');
  act(() => { client.setQueryData(key, { items: [] }); });
  assert.deepEqual(removed, [done.id, next.id], 'a confirmed ledger deletion clears only that receipt');
  act(() => view.update(render(false, false)));
  act(() => { client.setQueryData(key, { items: [task] }); });
  assert.equal(view.root.findByType('output').children[0], '0');
  assert.equal(list.mock.calls.length, 1);
});
