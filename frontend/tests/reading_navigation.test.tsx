import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router-dom';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import { tasksApi } from '../src/api/tasks';
import { filesystemApi, type IndexHit } from '../src/api/filesystem';
import { GlobalSearch } from '../src/components/layout/GlobalSearch';
import { authApi } from '../src/api/auth';
import { TaskLogTable } from '../src/components/tasks/TaskLogTable';
import { TaskDetailDrawer } from '../src/components/tasks/TaskDetailDrawer';
import { TaskDeleteButton } from '../src/components/tasks/TaskDeleteButton';
import { TaskHistoryCleanupModal } from '../src/components/tasks/TaskHistoryCleanupModal';
import { CodePath } from '../src/components/ui/CodePath';
import { ConsolePagination } from '../src/components/ui/ConsolePagination';
import { ConsoleConfirmDialog } from '../src/components/ui/ConsoleConfirmDialog';
import { ConsoleSheet } from '../src/components/ui/ConsoleSheet';
import { ConsoleToastProvider } from '../src/components/ui/ConsoleToast';
import * as toast from '../src/components/ui/ConsoleToast';
import * as auth from '../src/contexts/AuthContext';
import * as sheets from '../src/components/ui/ConsoleSheet';
import * as responsive from '../src/hooks/useResponsive';
import { AuthProvider } from '../src/contexts/AuthContext';
import { TasksPage } from '../src/pages/Tasks';
import { ScanProgress, ScanSummary } from '../src/pages/MediaDedupe/ScanProgress';
import type { ScanJob } from '../src/api/mediaDedupe';
import type { TaskEvent, TaskItem } from '../src/types/task';

test('clipped paths disclose in place, exact copying confirms, and short paths stay selectable text', async t => {
  const sizes = { scrollWidth: 80, clientWidth: 80, scrollHeight: 20, clientHeight: 20 };
  const copied: string[] = [];
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const previousObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, value: { clipboard: { writeText: async (text: string) => { copied.push(text); } } },
  });
  let measure = () => {};
  class Observer {
    constructor(callback: () => void) { measure = callback; }
    observe() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: Observer });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view.unmount());
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
    else Reflect.deleteProperty(globalThis, 'navigator');
    if (previousObserver) Object.defineProperty(globalThis, 'ResizeObserver', previousObserver);
    else Reflect.deleteProperty(globalThis, 'ResizeObserver');
  });
  act(() => {
    view = TestRenderer.create(<CodePath value="/data/a" />, { createNodeMock: item => item.type === 'code' ? sizes : null });
  });
  assert.equal(view.root.findAllByProps({ 'aria-label': '展开完整路径' }).length, 0);
  const value = '/data/ 目录 & 原图 /' + '照片文件'.repeat(12) + '.JPEG';
  act(() => { sizes.scrollWidth = 410; view.update(<CodePath value={value} />); });
  const opener = view.root.findByProps({ 'aria-label': '展开完整路径' });
  assert.equal(opener.props['aria-controls'], view.root.findByType('code').props.id);
  act(() => opener.props.onClick());
  assert.equal(view.root.findByProps({ 'aria-label': '收起完整路径' }).props['aria-expanded'], true);
  assert.equal(view.root.findByType('code').children.join(''), value);
  await act(async () => { view.root.findByProps({ 'aria-label': '复制完整路径' }).props.onClick(); });
  assert.deepEqual(copied, [value]);
  assert.equal(view.root.findByProps({ role: 'status' }).children.join(''), '已复制');
  assert.equal(view.root.findByProps({ 'aria-label': '复制完整路径' }).props['data-copied'], true);
  act(() => view.root.findByProps({ 'aria-label': '收起完整路径' }).props.onClick());
  act(() => { sizes.clientWidth = 500; measure(); });
  assert.equal(view.root.findAllByProps({ 'aria-label': '展开完整路径' }).length, 0);
  act(() => view.update(<CodePath value={null} />));
  assert.equal(view.root.findAllByType('button').length, 0);
});

test('pagination validates jumps on Enter within forms and synchronizes size and shrinking totals', t => {
  const calls: Array<[number, number]> = [];
  const onChange = (next: number, size: number) => { calls.push([next, size]); };
  let view!: ReactTestRenderer;
  const render = (page: number, pageSize: number, total: number) => (
    <ConsolePagination page={page} pageSize={pageSize} total={total} onChange={onChange} />
  );
  act(() => { view = TestRenderer.create(render(1, 20, 247)); });
  t.after(() => { act(() => view.unmount()); });
  const input = () => view.root.findByProps({ 'aria-label': '跳转页码' });
  const type = (text: string) => act(() => input().props.onChange({ target: { value: text } }));
  for (const invalid of ['0', '14', '2.5', '1e1', '']) {
    type(invalid);
    let prevented = false;
    let stopped = false;
    act(() => input().props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false },
      preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } }));
    assert.ok(prevented && stopped, 'Enter must not submit a containing operation form');
    assert.equal(input().props['aria-invalid'], true);
    assert.equal(input().props['aria-describedby'], view.root.findByProps({ role: 'alert' }).props.id);
    assert.equal(calls.length, 0);
  }
  type('9');
  act(() => view.root.findByProps({ 'aria-label': '转到输入页码' }).props.onClick());
  assert.deepEqual(calls, [[9, 20]]);
  act(() => view.update(render(9, 20, 247)));
  assert.equal(input().props.value, '9');
  type('12');
  act(() => view.root.findByProps({ 'aria-label': '每页记录数' }).props.onChange({ target: { value: '50' } }));
  assert.deepEqual(calls.at(-1), [1, 50]);
  act(() => view.update(render(1, 50, 247)));
  assert.equal(input().props.value, '1');
  assert.equal(input().props['aria-invalid'], undefined);
  act(() => view.update(render(5, 50, 0)));
  assert.deepEqual(calls, [[9, 20], [1, 50]], 'loading totals must not initiate a page change');
  act(() => view.update(render(5, 50, 76)));
  assert.deepEqual(calls.at(-1), [2, 50]);
  act(() => view.update(render(2, 50, 76)));
  assert.equal(input().props.value, '2');
  assert.equal(view.root.findByProps({ 'aria-label': '下一页' }).props.disabled, true);
});

/** Mount the real reading components with a fresh query cache and desktop layout. */
function mountTaskReader(t: TestContext, content: React.ReactNode, initialUrl = '/tasks',
  mockNode?: (node: React.ReactElement<any>) => unknown) {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const pane = Object.assign(new EventTarget(), { scrollTop: 0 });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: Object.assign(new EventTarget(), { title: '' }) });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), {
    innerWidth: 1440, setTimeout, clearTimeout,
    scrollY: 0,
    scrollTo({ top }: ScrollToOptions) { this.scrollY = top ?? 0; },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0),
    cancelAnimationFrame: clearTimeout,
  }) });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = (children: React.ReactNode) => <MemoryRouter initialEntries={[initialUrl]}>
    <QueryClientProvider client={query}><ConsoleToastProvider>{children}</ConsoleToastProvider></QueryClientProvider>
  </MemoryRouter>;
  let view!: ReactTestRenderer;
  act(() => { view = TestRenderer.create(wrapper(content), {
    createNodeMock: node => node.props.className?.includes('nfc-record-workspace') ? { closest: () => pane } : mockNode?.(node) ?? null,
  }); });
  t.after(() => {
    act(() => view.unmount());
    query.clear();
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  return { view, pane, query, update: (children: React.ReactNode) => act(() => view.update(wrapper(children))) };
}

/** Wait for the observed render across React Query notification batches. */
async function waitForReader(condition: () => boolean, description: string) {
  const deadline = performance.now() + 2000;
  while (!condition()) {
    assert.ok(performance.now() < deadline, `Timed out waiting for ${description}`);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  }
}

/** Release delayed responses during the test or during teardown after an assertion fails. */
function pauseTaskResponse(t: TestContext) {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  return { wait, release };
}

const taskItem: TaskItem = {
  id: '90071992547409931', job_type: 'media-analysis', status: 'completed',
  capabilities: { supports_pause: false, supports_resume: false, supports_cancel: false, supports_retry: false },
  progress: { current: 1, total: 1, message: null, percent: 100 },
  created_at: null, started_at: null, finished_at: null, heartbeat_at: null,
  error: null, error_code: null, retry_of: null,
};
const taskLog: TaskEvent = {
  id: 1, timestamp: '2026-11-26T14:00:00Z', level: 'info', event_type: 'sample',
  message: '第一页日志', context: { count: 3 },
};

test('task paging preserves the paginator without leaving the preceding page actionable', async t => {
  const firstPage = pauseTaskResponse(t);
  const secondPage = pauseTaskResponse(t);
  const filteredPage = pauseTaskResponse(t);
  const nextId = '90071992547409932';
  t.mock.method(tasksApi, 'getWorkerStatus', async () => ({ status: 'offline' }));
  t.mock.method(tasksApi, 'listTasks', async ({ page = 1, pageSize = 50, status }) => {
    if (page === 2) await secondPage.wait;
    if (status === 'failed') await filteredPage.wait;
    if (page === 1 && !status) await firstPage.wait;
    const items = status === 'failed' ? [] : [page === 1 ? taskItem : { ...taskItem, id: nextId }];
    return { items, page, page_size: pageSize, total: status === 'failed' ? 0 : 210 };
  });
  const { view } = mountTaskReader(t, <TasksPage />);
  const deleteButtons = (id: string) => view.root.findAllByProps({ 'aria-label': '删除任务 #' + id });
  assert.equal(view.root.findAllByProps({ 'aria-label': '列表分页' }).length, 0);
  firstPage.release();
  await waitForReader(() => deleteButtons(String(taskItem.id)).length > 0, 'first task page');
  const paginator = view.root.findByProps({ 'aria-label': '列表分页' });
  assert.ok(deleteButtons(String(taskItem.id)).length > 0);

  act(() => paginator.findByProps({ 'aria-label': '下一页' }).props.onClick());
  await waitForReader(() => JSON.stringify(view.toJSON()).includes('正在加载任务列表'), 'page loading');
  assert.equal(view.root.findByProps({ 'aria-label': '列表分页' }), paginator);
  assert.equal(paginator.findByProps({ 'aria-label': '跳转页码' }).props.value, '2');
  assert.equal(deleteButtons(String(taskItem.id)).length, 0);
  assert.match(JSON.stringify(view.toJSON()), /正在加载任务列表/);

  secondPage.release();
  await waitForReader(() => deleteButtons(nextId).length > 0, 'second task page');
  assert.equal(view.root.findByProps({ 'aria-label': '列表分页' }), paginator);
  assert.ok(deleteButtons(nextId).length > 0);

  act(() => view.root.findByProps({ 'aria-label': '状态' }).props.onChange({ currentTarget: { value: 'failed' } }));
  await waitForReader(() => JSON.stringify(view.toJSON()).includes('正在加载任务列表'), 'filtered page loading');
  assert.equal(view.root.findAllByProps({ 'aria-label': '列表分页' }).length, 0);
  assert.equal(deleteButtons(nextId).length, 0);
});

test('task list keeps the same rows through a failed refresh and reports recovery after the next response', async t => {
  const nextResponse = pauseTaskResponse(t);
  const running = { ...taskItem, id: '90071992547409932', status: 'running' as const,
    progress: { ...taskItem.progress!, current: 88, total: 90, percent: 98 } };
  let stage: 'working' | 'interrupted' | 'restored' = 'working';
  let retries = 0;
  t.mock.method(tasksApi, 'getWorkerStatus', async () => ({ status: 'online' }));
  t.mock.method(tasksApi, 'listTasks', async () => {
    if (stage === 'interrupted') throw { status: 503, message: '暂时无法连接' };
    if (stage === 'restored') {
      retries++;
      await nextResponse.wait;
    }
    const current = stage === 'restored' ? { ...running, progress: { ...running.progress, current: 89, percent: 99 } } : running;
    return { items: [current, taskItem], page: 1, page_size: 50, total: 2 };
  });
  const { view, pane, query } = mountTaskReader(t, <TasksPage />);
  const row = () => view.root.findByProps({ 'data-task-row': running.id });
  const content = () => JSON.stringify(view.toJSON());
  await waitForReader(() => view.root.findAllByProps({ 'data-task-row': running.id }).length > 0, 'running task');
  const original = row();
  pane.scrollTop = 240;

  stage = 'interrupted';
  await act(async () => { await query.invalidateQueries({ queryKey: ['tasksList'] }); });
  await waitForReader(() => content().includes('连接中断，显示上次记录'), 'interrupted snapshot');
  assert.equal(row(), original);
  assert.equal(pane.scrollTop, 240);
  assert.equal(row().findByType('progress').props.value, 98);
  assert.doesNotMatch(content(), /暂时无法显示任务/);
  const deletionButton = () => view.root.findAllByType('button').find(button =>
    button.props['aria-label'] === '删除任务 #' + taskItem.id);
  assert.equal(deletionButton()?.props.disabled, true);

  stage = 'restored';
  const retry = view.root.findByProps({ 'data-task-connection': 'reconnecting' }).findByType('button');
  act(() => { retry.props.onClick({ currentTarget: {} }); retry.props.onClick({ currentTarget: {} }); });
  await waitForReader(() => retry.props['aria-busy'] === true, 'explicit retry feedback');
  assert.equal(retries, 1);
  assert.equal(row(), original);
  nextResponse.release();
  await waitForReader(() => content().includes('已重新连接'), 'recovered task list');
  assert.equal(row(), original);
  assert.equal(row().findByType('progress').props.value, 99);
  assert.equal(deletionButton()?.props.disabled, false);
});

test('an open deletion confirmation blocks the request when its task snapshot becomes stale', async t => {
  const remove = t.mock.method(tasksApi, 'deleteTask', async () => ({ deleted: true, id: taskItem.id }));
  const { view, update } = mountTaskReader(t, <TaskDeleteButton task={taskItem} />);
  const confirm = () => view.root.findByType(ConsoleConfirmDialog);
  act(() => view.root.findByType('button').props.onClick({ currentTarget: { focus() {} } }));
  assert.equal(confirm().props.open, true);

  update(<TaskDeleteButton task={taskItem} disabled />);
  assert.equal(confirm().props.disabled, true);
  await act(async () => { confirm().props.onConfirm(); });
  assert.equal(remove.mock.callCount(), 0);
  act(() => confirm().props.onOpenChange(false));
  assert.equal(confirm().props.open, false);
});

test('media task confirmation covers the entire scan, guards role changes and keeps the exact execution ID', async t => {
  let role = 'admin';
  const messages: string[] = [];
  const remove = t.mock.method(tasksApi, 'deleteTask', async (id: string) => ({
    id, deleted: true, media_cleanup: { scan_count: 1, job_count: 2, fingerprint_count: 3, skipped_count: 0 },
  }));
  t.mock.method(auth, 'useAuth', () => ({ user: { role } }));
  t.mock.method(toast, 'useConsoleToast', () => ({ success: (msg: string) => messages.push(msg) }));
  const execution = { ...taskItem, job_type: 'media-dedupe-execute' };
  const render = () => <TaskDeleteButton task={execution} record />;
  const { view, update, query } = mountTaskReader(t, render());
  query.setQueryData(['mediaDedupe', 'admin', 'history'], { items: [{ id: '90071992547409930' }] });
  const confirm = () => view.root.findByType(ConsoleConfirmDialog).props;
  act(() => view.root.findByType('button').props.onClick({ currentTarget: { focus() {} } }));
  assert.equal(confirm().title, '清理本次媒体扫描？');
  assert.equal(confirm().confirmText, '清理本次扫描');
  const description = renderToStaticMarkup(confirm().description);
  assert.match(description, /关联任务.*复核选择.*计划.*日志/);
  assert.match(description, /清理扫描缓存.*默认保留指纹和比对结果.*清理忽略记录.*默认保留/);
  assert.doesNotMatch(description, /checked=""/);
  assert.match(description, /隔离区.*回收站.*还原/);
  role = 'member';
  update(render());
  assert.equal(confirm().disabled, true);
  await act(async () => { confirm().onConfirm(); });
  assert.equal(remove.mock.callCount(), 0);
  role = 'admin';
  update(render());
  await act(async () => { confirm().onConfirm(); confirm().onConfirm(); });
  assert.equal(remove.mock.callCount(), 1);
  assert.equal(remove.mock.calls[0].arguments[0], execution.id);
  assert.deepEqual(remove.mock.calls[0].arguments.slice(1), [{}]);
  assert.equal(query.getQueryData(['mediaDedupe', 'admin', 'history']), undefined);
  assert.equal(confirm().open, false);
  assert.match(messages[0], /2 个任务.*3 条指纹/);
});

test('scan progress uses each phase’s own counters and never invents legacy matching totals', () => {
  const scan: ScanJob = {
    id: '90071992547409921', status: 'running', name: '旅行', incoming: '/data/旅行', library: '',
    mode: 'within', kind: 'all', skipped: 3, error: null, execution_enabled: true, created_at: '',
    progress: { phase: 'matching', current: 18, total: 18, cached: 15, message: '',
      pair_current: 33, pair_total: 44, pair_cached: 27, unpaired: 2, unreadable: 1, shared_decodes: 2 },
  };
  const status = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>
    <ScanProgress scan={scan} onChange={() => {}} />
  </QueryClientProvider>);
  assert.match(status, /逐对比对进度" max="100" value="75"/);
  assert.match(status, /已比对 <b>33<\/b> \/ 44 对候选/);
  assert.match(status, /新分析 <b>2<\/b>.*跳过 <b>1<\/b>/);
  assert.match(status, /复用 <b>27<\/b>.*新比对 <b>6<\/b>/);
  const summary = renderToStaticMarkup(<ScanSummary scan={{ ...scan, status: 'completed' }} />);
  assert.match(summary, /2 个文件的实况配对待确认，1 个文件无法读取或已变更/);
  assert.match(summary, /2 个视频复用了解码结果/);
  const legacy = { ...scan, progress: { phase: 'completed', current: 18, total: 18, cached: 11, message: '' } };
  const older = renderToStaticMarkup(<ScanSummary scan={legacy} />);
  assert.match(older, /候选比对.*未记录/);
  assert.doesNotMatch(older, /NaN|个文件无法读取|新比对/);
});

test('completed organizer detail promotes the result link above the log action', async t => {
  const id = String(taskItem.id);
  t.mock.method(tasksApi, 'getTaskDetail', async () => ({ ...taskItem, job_type: 'media-organizer-batch' }));
  const { view } = mountTaskReader(t, <TaskDetailDrawer taskId={id} open onClose={() => {}} />);
  const sheet = () => view.root.findByType(ConsoleSheet);
  await waitForReader(() => sheet().props.titleAside?.type === React.Fragment, 'completed task detail');
  const footer: React.ReactElement[] = React.Children.toArray(sheet().props.footer.props.children)
    .filter(React.isValidElement) as React.ReactElement[];
  const result = footer.find(element => element.props.to === '/batch?operation=media-organize&batch=' + id);
  const logs = footer.find(element => element.props.children === '查看任务日志');
  assert.ok(result?.props.className.includes('nfc-console-button-primary'));
  assert.equal(logs?.props.variant, 'secondary');
});

test('mobile history cleanup dismisses the underlying filters only after success', async t => {
  t.mock.method(responsive, 'useResponsive', () => ({ isMobile: true, isDesktop: false, isTablet: false }));
  t.mock.method(sheets, 'ConsoleSheet', (props: React.ComponentProps<typeof ConsoleSheet>) =>
    props.open ? <section aria-label={props.title}>{props.children}</section> : null);
  t.mock.method(tasksApi, 'getWorkerStatus', async () => ({ status: 'offline' }));
  t.mock.method(tasksApi, 'listTasks', async () => ({ items: [], total: 0, page: 1, page_size: 50 }));
  const { view } = mountTaskReader(t, <TasksPage />);
  const launcher = () => view.root.findAllByType('button').find(button =>
    button.props['aria-label'] === '任务筛选与更多操作')!;
  act(() => launcher().props.onClick());
  assert.equal(launcher().props['aria-expanded'], true);
  const cleanup = view.root.findByType(TaskHistoryCleanupModal);
  assert.equal(cleanup.props.compact, true);
  act(() => cleanup.props.onCleaned());
  assert.equal(launcher().props['aria-expanded'], false);
  assert.equal(view.root.findAllByType(TaskHistoryCleanupModal).length, 0);
});

test('the task toolbar debounces filtered history requests and keeps the header while loading', async t => {
  const response = pauseTaskResponse(t);
  const matched = { ...taskItem, id: '90071992547409932', job_type: 'media-organizer-batch',
    history_scopes: ['/data/照片/海岸公路'] };
  const requests: URL[] = [];
  t.mock.method(tasksApi, 'getWorkerStatus', async () => ({ status: 'online' }));
  t.mock.method(globalThis, 'fetch', async (request: string) => {
    const url = new URL(request, 'https://task-test.invalid');
    requests.push(url);
    const searching = url.searchParams.get('q') === '海岸';
    if (searching) await response.wait;
    return Response.json({ items: [searching ? matched : taskItem], total: searching ? 51 : 120,
      page: searching ? 1 : 2, page_size: 50 });
  });
  const { view } = mountTaskReader(t, <TasksPage />, '/tasks?page=2&status=completed&job_type=media-organizer-batch');
  await waitForReader(() => view.root.findAllByProps({ 'data-task-row': taskItem.id }).length > 0, 'unsearched task page');
  const search = view.root.findByProps({ 'aria-label': '搜索全部任务历史' });
  const header = view.root.findByType('thead');
  const type = (value: string) => act(() => search.props.onChange({ currentTarget: { value } }));
  type('海');
  type('海岸');
  assert.equal(requests.length, 1);
  await waitForReader(() => requests.length >= 2, 'debounced history request');
  assert.deepEqual(requests.at(-1)?.searchParams.get('q'), '海岸');
  assert.equal(requests.at(-1)?.searchParams.get('page'), '1');
  assert.equal(requests.at(-1)?.searchParams.get('status'), 'completed');
  assert.equal(requests.at(-1)?.searchParams.get('job_type'), 'media-organizer-batch');
  assert.equal(requests.length, 2);
  assert.equal(view.root.findByType('thead'), header);
  assert.equal(view.root.findAllByProps({ 'data-task-row': String(taskItem.id) }).length, 0);

  response.release();
  await waitForReader(() => view.root.findAllByProps({ 'data-task-row': matched.id }).length > 0, 'history search result');
  const row = view.root.findByProps({ 'data-task-row': matched.id });
  assert.ok(row.findAllByType('mark').some(mark => mark.children.join('') === '海岸'));
  assert.match(view.root.findByProps({ className: 'nfc-task-search-count' }).findByType('strong').children.join(''), /51/);
  assert.match(view.root.findByProps({ className: 'nfc-console-page-summary' }).children.join(''), /51/);
});

test('a task keeps its exact identity and list position when returning from another route or closing the detail', async t => {
  const exactId = String(taskItem.id);
  const matched = { ...taskItem, history_scopes: ['/data/海岸'] };
  let navigate!: NavigateFunction;
  const TaskLocation = () => { navigate = useNavigate(); return null; };
  t.mock.method(tasksApi, 'getWorkerStatus', async () => ({ status: 'online' }));
  t.mock.method(tasksApi, 'listTasks', async () => ({ items: [matched], total: 51, page: 2, page_size: 50 }));
  t.mock.method(tasksApi, 'getTaskDetail', async (id: string) => {
    assert.equal(id, exactId);
    return { ...matched, id: 90_071_992_547_409_936, checkpoint: {}, payload: {} };
  });
  const { view, pane } = mountTaskReader(t, <><TaskLocation /><Routes>
    <Route path="/tasks" element={<TasksPage />} />
    <Route path="/plans/:id" element={<h1>执行计划</h1>} />
  </Routes></>,
    '/tasks?q=海岸&page=2&status=completed&job_type=media-analysis');
  const drawer = () => view.root.findByType(TaskDetailDrawer);
  const row = () => view.root.findByProps({ 'data-task-row': exactId });
  const checkFilters = () => {
    assert.equal(view.root.findByProps({ 'aria-label': '搜索全部任务历史' }).props.value, '海岸');
    assert.equal(view.root.findByProps({ 'aria-label': '状态' }).props.value, 'completed');
    assert.equal(view.root.findByProps({ 'aria-label': '任务类型' }).props.value, 'media-analysis');
    assert.equal(view.root.findByProps({ 'aria-label': '跳转页码' }).props.value, '2');
  };

  await waitForReader(() => view.root.findAllByProps({ 'data-task-row': exactId }).length > 0, 'filtered second page');
  pane.scrollTop = 240;
  window.scrollTo({ top: 70 });
  const link = row().findAllByType('button').find(node => node.props.className?.includes('nfc-v2-task-id'))!;
  act(() => link.props.onClick({ currentTarget: { focus() {} } }));
  const sheet = () => drawer().findByType(ConsoleSheet);
  await waitForReader(() => sheet().props.titleAside?.type === React.Fragment, 'task detail metadata');
  assert.equal(drawer().props.taskId, exactId);
  assert.equal(sheet().props.titleAside.props.children[0].props.children.join(''), '#' + exactId);

  act(() => navigate('/plans/85'));
  assert.equal(view.root.findAllByType(TasksPage).length, 0);
  pane.scrollTop = 0;
  window.scrollTo({ top: 0 });
  act(() => navigate(-1));
  await waitForReader(() => pane.scrollTop === 240 && window.scrollY === 70, 'restored list position after leaving the page');
  checkFilters();
  assert.equal(drawer().props.taskId, exactId);

  pane.scrollTop = 0;
  act(() => drawer().props.onClose());
  await waitForReader(() => pane.scrollTop === 240, 'restored list position after closing the detail');
  checkFilters();
  assert.equal(drawer().props.open, false);
  assert.match(row().props.className, /nfc-record-selected/);

  act(() => navigate(1));
  checkFilters();
  assert.equal(drawer().props.taskId, exactId);
});

test('task-row pause keeps feedback local, retries a failed request and waits for the Worker', async t => {
  const failed = pauseTaskResponse(t);
  const accepted = pauseTaskResponse(t);
  const actionId = '90071992547409933';
  const other = { ...taskItem, id: '90071992547409934' };
  let current: TaskItem = { ...taskItem, id: actionId, status: 'running',
    capabilities: { ...taskItem.capabilities, supports_pause: true, supports_resume: true } };
  const calls: Array<string | number> = [];
  t.mock.method(tasksApi, 'getWorkerStatus', async () => ({ status: 'online' }));
  t.mock.method(tasksApi, 'listTasks', async () => ({ items: [current, other], total: 2, page: 1, page_size: 50 }));
  t.mock.method(tasksApi, 'pauseTask', async (id: string | number) => {
    calls.push(id);
    if (calls.length === 1) {
      await failed.wait;
      throw { status: 0, message: '暂停请求超时' };
    }
    await accepted.wait;
    current = Object.assign({ ...current }, { pause_requested: true });
    return current;
  });
  const { view } = mountTaskReader(t, <TasksPage />);
  await waitForReader(() => view.root.findAllByProps({ 'data-task-row': actionId }).length > 0, 'actionable task row');
  const firstRow = () => view.root.findByProps({ 'data-task-row': actionId });
  const command = () => firstRow().findAllByType('button').find(node => node.props['data-task-inline-action'] === 'pause')!;
  const trigger = command();
  await act(async () => { trigger.props.onClick(); trigger.props.onClick(); });
  assert.deepEqual(calls, [actionId]);
  assert.match(JSON.stringify(view.toJSON()), /正在请求暂停/);
  assert.equal(command().props['aria-busy'], true);

  failed.release();
  await waitForReader(() => JSON.stringify(view.toJSON()).includes('暂停请求超时'), 'inline action failure');
  assert.equal(view.root.findByProps({ 'data-task-feedback': actionId }).findByProps({ role: 'alert' }).children.join(''),
    '暂停请求超时');
  assert.equal(view.root.findAllByProps({ 'data-task-feedback': other.id }).length, 0);
  act(() => view.root.findAllByType('button').find(node => node.props['data-task-inline-retry'] === actionId)!.props.onClick());
  accepted.release();
  await waitForReader(() => JSON.stringify(view.toJSON()).includes('等待 Worker 暂停'), 'accepted pause request');
  assert.deepEqual(calls, [actionId, actionId]);
  assert.match(JSON.stringify(view.toJSON()), /等待 Worker 暂停/);
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /暂停请求超时/);
});

test('completed organizer rows link to the exact conflicts report from its counts', async t => {
  const task = { ...taskItem, job_type: 'media-organizer-batch', organizer_result: {
    success_count: 38, conflict_count: 2, skipped_count: 0, failed_count: 0, conflicts_available: true,
  } };
  t.mock.method(tasksApi, 'getWorkerStatus', async () => ({ status: 'online' }));
  t.mock.method(tasksApi, 'listTasks', async () => ({ items: [task], total: 1, page: 1, page_size: 50 }));
  t.mock.method(authApi, 'getMe', async () => ({ id: 1, username: 'demo-admin', role: 'admin' }));
  const { view } = mountTaskReader(t, <AuthProvider><TasksPage /></AuthProvider>);
  await waitForReader(() => view.root.findAllByProps({ 'data-task-feedback': String(task.id) }).length > 0, 'organizer result');
  const receipt = view.root.findByProps({ 'data-task-feedback': String(task.id) });
  assert.ok(receipt.findByProps({ role: 'status' }));
  assert.match(JSON.stringify(view.toJSON()), /38/);
  assert.equal(receipt.findByType('a').props.href, '/batch?operation=media-organize&batch=' + task.id + '&result=conflict');
});

test('event log paging keeps navigation and drops placeholder data across filters or tasks', async t => {
  const secondPage = pauseTaskResponse(t);
  const otherQuery = pauseTaskResponse(t);
  const taskId = String(taskItem.id);
  const nextId = '90071992547409932';
  t.mock.method(tasksApi, 'getTaskLogs', async (id, { page = 1, pageSize = 50, level }) => {
    if (id !== taskId || level === 'error') await otherQuery.wait;
    if (page === 2) await secondPage.wait;
    const items = page === 1 ? [taskLog] : [{ ...taskLog, id: 2, message: '第二页日志' }];
    return { items, page, page_size: pageSize, total: 150 };
  });
  const { view, update } = mountTaskReader(t, <TaskLogTable taskId={taskId} />);
  const content = () => JSON.stringify(view.toJSON());
  await waitForReader(() => content().includes('第一页日志'), 'first page of task logs');
  const paginator = view.root.findByProps({ 'aria-label': '列表分页' });

  act(() => paginator.findByProps({ 'aria-label': '下一页' }).props.onClick());
  await waitForReader(() => content().includes('正在加载事件日志'), 'second log page loading');
  assert.equal(view.root.findByProps({ 'aria-label': '列表分页' }), paginator);
  assert.equal(paginator.findByProps({ 'aria-label': '跳转页码' }).props.value, '2');
  assert.match(content(), /正在加载事件日志/);
  assert.doesNotMatch(content(), /第一页日志/);

  secondPage.release();
  await waitForReader(() => content().includes('第二页日志'), 'second log page');
  assert.equal(view.root.findByProps({ 'aria-label': '列表分页' }), paginator);
  assert.match(content(), /第二页日志/);

  update(<TaskLogTable taskId={nextId} />);
  await waitForReader(() => content().includes('正在加载事件日志'), 'other task logs loading');
  assert.equal(view.root.findAllByProps({ 'aria-label': '列表分页' }).length, 0);
  assert.doesNotMatch(content(), /第二页日志/);
  update(<TaskLogTable taskId={taskId} />);
  await waitForReader(() => content().includes('第二页日志'), 'cached previous task logs');
  assert.match(content(), /第二页日志/);

  act(() => view.root.findByProps({ 'aria-label': '级别' }).props.onChange({ currentTarget: { value: 'error' } }));
  await waitForReader(() => content().includes('正在加载事件日志'), 'filtered log page loading');
  assert.equal(view.root.findAllByProps({ 'aria-label': '列表分页' }).length, 0);
  assert.doesNotMatch(content(), /第二页日志/);
});

test('event context disclosure only references a mounted target', async t => {
  t.mock.method(tasksApi, 'getTaskLogs', async () => ({ items: [taskLog], page: 1, page_size: 50, total: 1 }));
  const { view } = mountTaskReader(t, <TaskLogTable taskId={taskItem.id} />);
  await waitForReader(() => view.root.findAllByProps({ className: 'nfc-v2-log-expand' }).length > 0, 'event context');
  const trigger = view.root.findByProps({ className: 'nfc-v2-log-expand' });
  assert.equal(trigger.props['aria-controls'], undefined);
  act(() => trigger.props.onClick());
  assert.equal(trigger.props['aria-expanded'], true);
  assert.ok(view.root.findByProps({ id: trigger.props['aria-controls'] }).findByType('pre'));
  act(() => trigger.props.onClick());
  assert.equal(trigger.props['aria-controls'], undefined);
});

test('live log links preserve the exact task ID and close back into the filtered ledger', async t => {
  const id = String(taskItem.id);
  const requested: string[] = [];
  t.mock.method(sheets, 'ConsoleSheet', (props: React.ComponentProps<typeof ConsoleSheet>) =>
    props.open ? <section aria-label={props.title}>{props.children}</section> : null);
  t.mock.method(tasksApi, 'listTasks', async () => ({ items: [taskItem], total: 1, page: 1, page_size: 50 }));
  t.mock.method(tasksApi, 'getWorkerStatus', async () => ({ status: 'online' }));
  t.mock.method(tasksApi, 'getTaskDetail', async () => ({ ...taskItem, id: 90_071_992_547_409_936, checkpoint: {}, payload: {} }));
  t.mock.method(tasksApi, 'getTaskLogs', async taskId => {
    requested.push(taskId);
    return { items: [taskLog], page: 1, page_size: 50, total: 1 };
  });
  const { view } = mountTaskReader(t, <TasksPage />, `/tasks?task=${id}&view=logs&q=海岸`);
  const reader = () => view.root.findByType(TaskDetailDrawer);
  await waitForReader(() => view.root.findAllByProps({ 'aria-label': '任务事件' }).length > 0, 'direct task log link');
  assert.equal(reader().props.logsOnly, true);
  assert.equal(reader().findByType(TaskLogTable).props.taskId, id);
  assert.deepEqual(requested, [id]);
  act(() => reader().props.onClose());
  assert.equal(reader().props.open, false);
  assert.equal(view.root.findByProps({ 'aria-label': '搜索全部任务历史' }).props.value, '海岸');
  act(() => view.root.findByProps({ className: 'nfc-paper-log-launch' }).props.onClick({ currentTarget: { focus() {} } }));
  assert.equal(reader().props.taskId, id);
  assert.equal(reader().props.logsOnly, true);
  act(() => reader().props.onClose());
  assert.equal(reader().props.open, false);
});

test('following reaches the last page, preserves disclosures while reading and counts events across page boundaries', async t => {
  const id = String(taskItem.id);
  let total = 99;
  t.mock.method(tasksApi, 'getTaskLogs', async (_, { page, pageSize }) => ({
    items: [{ ...taskLog, id: page, message: `日志页 ${page}`, level: 'warning',
      context: { source: 'DSC_0198.jpg', nested: [{ api_key: 'must-not-display' }] } }], page, page_size: pageSize, total,
  }));
  const { view, query } = mountTaskReader(t, <TaskLogTable taskId={id} status="running" timeline />);
  const output = () => JSON.stringify(view.toJSON());
  const panel = () => view.root.findByProps({ 'aria-label': '任务事件' });
  const refresh = async () => { await act(async () => { await query.invalidateQueries({ queryKey: ['taskLogs', id] }); }); };
  await waitForReader(() => output().includes('日志页 2'), 'most recent log page');
  act(() => panel().findByProps({ 'aria-expanded': false }).props.onClick());
  assert.match(output(), /REDACTED/);
  assert.doesNotMatch(output(), /must-not-display/);
  total = 102;
  await refresh();
  await waitForReader(() => output().includes('新增 3 条 · 回到最新'), 'indicator of unread events');
  assert.match(output(), /日志页 2/);
  assert.match(output(), /DSC_0198/);
  act(() => view.root.findByProps({ className: 'nfc-paper-log-return' }).props.onClick());
  await waitForReader(() => output().includes('日志页 3'), 'return to last page');
  assert.doesNotMatch(output(), /DSC_0198/);
  act(() => panel().props.onScroll({ currentTarget: { scrollHeight: 1000, clientHeight: 400, scrollTop: 210 } }));
  total++;
  await refresh();
  await waitForReader(() => output().includes('新增 1 条 · 回到最新'), 'manual scroll suspension');
  act(() => view.root.findByProps({ className: 'nfc-paper-log-return' }).props.onClick());
  total = 151;
  await refresh();
  await waitForReader(() => output().includes('日志页 4'), 'follow across page rollover');
});

test('mobile logs retain a temporary offline snapshot but discard it after permission loss', async t => {
  t.mock.method(responsive, 'useResponsive', () => ({ isMobile: true, isDesktop: false, isTablet: false }));
  let failure = 0;
  t.mock.method(tasksApi, 'getTaskLogs', async () => {
    if (failure) throw Object.assign(new Error('服务异常'), { status: failure });
    return { items: [taskLog], page: 1, page_size: 50, total: 1 };
  });
  const { view, query } = mountTaskReader(t, <TaskLogTable taskId={taskItem.id} status="running" timeline />);
  const text = () => JSON.stringify(view.toJSON());
  await waitForReader(() => text().includes('第一页日志'), 'first log snapshot');
  const refresh = async () => { await act(async () => { await query.invalidateQueries({ queryKey: ['taskLogs'] }); }); };
  failure = 503;
  await refresh();
  await waitForReader(() => text().includes('更新中断'), 'offline message');
  assert.match(text(), /第一页日志/);
  failure = 403;
  await refresh();
  await waitForReader(() => text().includes('加载日志失败'), 'permission failure');
  assert.doesNotMatch(text(), /第一页日志/);
});

test('global search prefers exact filenames, then recent directories, and filters on the server before truncation', async (t) => {
  const hit = (path: string): IndexHit => ({ path, type: 'file', name: path.split('/').pop()!, size: 32 });
  const image = hit('/data/海岸.jpg/01.jpg');
  const recent = hit('/data/最近/海岸.JPG');
  const other = hit('/data/归档/海岸.jpg');
  const requests: string[] = [];
  t.mock.method(filesystemApi, 'listRecent', async () => ({ items: [{ path: '/data/最近', exists: true }] }));
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  t.mock.method(filesystemApi, 'searchIndex', async (q, kind, limit, _signal, type) => {
    assert.ok(limit > 0 && limit <= 24);
    requests.push(`${kind}/${type}/${q}`);
    if (type === 'video') return { items: [hit('/data/海岸.jpg/步道.MOV')], truncated: false };
    return { items: [image, other, recent], truncated: true };
  });
  const list = {
    scrollTop: 0,
    scrollTo: (_x: number, y: number) => {
      list.scrollTop = y;
    },
  };
  let focused = 0;
  const { view } = mountTaskReader(
    t,
    <Dialog.Root open>
      <GlobalSearch close={() => {}} />
    </Dialog.Root>,
    '/dashboard',
    (node) =>
      node.props.className === 'finder-results'
        ? list
        : node.type === 'input'
          ? {
              focus() {
                focused++;
              },
            }
          : null,
  );
  const input = view.root.findByType('input');
  act(() => input.props.onChange({ target: { value: '海岸.jpg' } }));
  const hits = () => view.root.findAllByProps({ role: 'option' });
  await waitForReader(() => requests.includes('all/any/海岸.jpg') && hits().length === 3, 'ranked index matches');
  assert.deepEqual(
    hits().map((row) => row.findByType('small').children[0].props.text),
    ['/data/最近', '/data/归档', '/data/海岸.jpg'],
  );
  const files = view.root
    .findByProps({ 'aria-label': '搜索范围' })
    .findAllByType('button')
    .find((b) => b.children.join('') === '文件')!;
  act(() => files.props.onClick());
  await waitForReader(() => hits().length === 3 && requests.includes('file/any/海岸.jpg'), 'all files');
  const video = view.root.findByProps({ 'data-type': 'video' });
  assert.equal(video.findAllByType('span').length, 0, 'a truncated result must not imply that no videos exist');
  list.scrollTop = 89;
  act(() => video.props.onClick());
  await waitForReader(() => requests.includes('file/video/海岸.jpg') && hits().length === 1, 'remote video filter');
  assert.equal(list.scrollTop, 0);
  assert.match(JSON.stringify(view.toJSON()), /步道.MOV/);
  act(() => view.root.findByProps({ 'data-type': 'any' }).props.onClick());
  await waitForReader(() => list.scrollTop === 89, 'scroll restored after category switch');
  assert.ok(focused >= 4);
});

test('older logs preserve the visible row and disclosure, and copying uses only redacted values', async (t) => {
  const id = String(taskItem.id);
  let insertedHeight = () => 0;
  let copied = '';
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (text: string) => {
          copied = text;
        },
      },
    },
  });
  t.after(() => {
    if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator);
    else Reflect.deleteProperty(globalThis, 'navigator');
  });
  const current = {
    ...taskLog,
    id: 51,
    message: '核对任务 token=hidden-inline',
    context: { session: 'hidden-id', source: '001.jpg', nested: [{ api_key: 'hidden-key' }] },
  };
  const old = Array.from({ length: 50 }, (_, i) => ({ ...taskLog, id: i + 1 }));
  t.mock.method(tasksApi, 'getTaskLogs', async (key, { page, pageSize }) => {
    assert.equal(key, id);
    assert.equal(pageSize, 50);
    return { items: page === 1 ? old : [current], total: 51, page, page_size: pageSize };
  });
  const row = {
    isConnected: true,
    getBoundingClientRect: () => ({ top: insertedHeight() + 50, bottom: insertedHeight() + 100 }),
  };
  const pane = {
    scrollTop: 0,
    scrollHeight: 100,
    getBoundingClientRect: () => ({ top: 0, bottom: 100 }),
    style: { removeProperty() {} },
    querySelectorAll: () => [row],
    querySelector: () => row,
  };
  const { view } = mountTaskReader(t, <TaskLogTable taskId={id} status="completed" timeline />, '/tasks', (node) => {
    return node.props.className === 'nfc-paper-log-timeline' ? pane : null;
  });
  const earlier = () => view.root.findByProps({ className: 'nfc-paper-log-earlier' });
  await waitForReader(() => view.root.findAllByProps({ 'data-event': 51 }).length === 1, 'last log page');
  const open = view.root.findByProps({ 'data-event': 51 }).findByProps({ 'aria-expanded': false });
  act(() => open.props.onClick());
  const copy = view.root.findByProps({ className: 'nfc-paper-log-copy' });
  await act(async () => {
    copy.props.onClick({ currentTarget: {} });
  });
  assert.match(copied, /001.jpg/);
  assert.match(copied, /已脱敏/);
  assert.doesNotMatch(copied, /hidden-(id|key|inline)/);
  assert.equal(copy.props['data-state'], 'copied');
  pane.scrollTop = 0;
  // Mock the same element's offset before and after the React commit.
  insertedHeight = () => (view.root.findAllByType('li').length > 1 ? 1800 : 0);
  await act(async () => {
    earlier().props.onClick();
  });
  assert.equal(view.root.findAllByType('li').length, 51);
  assert.equal(open.props['aria-expanded'], true);
  assert.equal(pane.scrollTop, 1800);
  assert.equal(view.root.findAllByProps({ className: 'nfc-paper-log-earlier' }).length, 0);
});

test('an older-page permission denial clears already visible logs and prevents further copies', async (t) => {
  let first = true;
  t.mock.method(tasksApi, 'getTaskLogs', async (_, { page }) => {
    if (page === 1 && !first) throw Object.assign(new Error('权限已变更'), { status: 403 });
    first = false;
    return { items: [{ ...taskLog, id: page, message: '受保护的记录' }], total: 51, page, page_size: 50 };
  });
  const { view } = mountTaskReader(t, <TaskLogTable taskId={taskItem.id} status="completed" timeline />);
  await waitForReader(() => view.root.findAllByProps({ 'data-event': 2 }).length === 1, 'last log page');
  act(() => view.root.findByProps({ 'data-event': 2 }).findByType('button').props.onClick());
  await act(async () => {
    view.root.findByProps({ className: 'nfc-paper-log-earlier' }).props.onClick();
  });
  assert.match(JSON.stringify(view.toJSON()), /权限已变更/);
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /受保护的记录|复制脱敏详情/);
});
