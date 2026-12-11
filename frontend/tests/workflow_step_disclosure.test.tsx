import test from 'node:test';
import assert from 'node:assert/strict';
import React, { useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import { authApi } from '../src/api/auth';
import { indexesApi } from '../src/api/domain';
import { tasksApi } from '../src/api/tasks';
import { workflowApi } from '../src/api/workflows';
import { ConsoleToastProvider } from '../src/components/ui/ConsoleToast';
import { RevisionDrawer } from '../src/components/workflows/RevisionDrawer';
import { StepList } from '../src/components/workflows/StepList';
import { useWorkflowRunActivity, WorkflowRunActivityProvider } from '../src/components/workflows/WorkflowRunActivity';
import { WorkflowRunReceiptBody } from '../src/components/workflows/WorkflowRunReceipt';
import { WorkflowQuickRunSheet } from '../src/components/workflows/WorkflowQuickRunSheet';
import { AuthProvider } from '../src/contexts/AuthContext';
import { WorkflowBuilderPage } from '../src/pages/Workflows/WorkflowBuilder';

import type { TaskDetail } from '../src/types/task';
import type { WorkflowListItem, WorkflowQuickRunResult, WorkflowRevisionResponse, WorkflowStep } from '../src/types/workflow';

test('quick run indexes the reviewed scope, restores its receipt and waits for approval of the new preview', async t => {
  const directory = '/data/Download/摄影素材';
  const indexDirectory = '/data/Download';
  const id = '9007199254740994';
  const digest = 'a'.repeat(64);
  const workflow: WorkflowListItem = { id: 3, name: '刷新时间戳', description: '', mode: 'file',
    current_revision: 9, is_builtin: false, created_by_user_id: 1, archived_at: null, created_at: '', updated_at: '' };
  let status: TaskDetail['status'] = 'running';
  const requests: Array<{ endpoint: string; body: unknown }> = [];
  t.mock.method(authApi, 'getMe', async () => ({ id: 14, username: 'demo', role: 'admin' }));
  const sheets = require('../src/components/ui/ConsoleSheet') as typeof import('../src/components/ui/ConsoleSheet');
  t.mock.method(sheets, 'ConsoleSheet', ({ open, children, footer }: React.ComponentProps<typeof sheets.ConsoleSheet>) =>
    open ? <section>{children}<footer>{footer}</footer></section> : null);
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (input === '/api/settings') return Response.json({ allow_mutation: true });
    if (input === '/api/tasks/' + id) return Response.json({ id, job_type: 'index-root', status,
      progress: { current: 820, total: 0, percent: null, message: null }, payload: { root: indexDirectory },
      error: status === 'failed' ? '目录不可读取' : null });
    requests.push({ endpoint: input, body: JSON.parse(String(init?.body)) });
    if (input.endsWith('/preview')) {
      return status === 'completed' ? Response.json({ workflow_id: '3', workflow_revision: 9,
        workflow_mode: 'file', compile_digest: digest, planned_operations_count: 38,
        file_summary: { directory, operation_counts: { touch: 38 } }, items: [], total_pages: 1 })
        : Response.json({ error: { code: 'WORKFLOW_DIRECTORY_NOT_INDEXED', message: '请先建立文件索引',
          details: { directory, index_directory: indexDirectory } } }, { status: 422 });
    }
    if (input.endsWith('/quick-run/index')) return Response.json({ job_id: id, index_directory: indexDirectory });
    if (input.endsWith('/quick-run')) return Response.json({ job_id: '9007199254740995' });
    throw new Error('Unexpected endpoint: ' + input);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {} });
  let update!: (open: boolean) => void;
  function Driver() {
    const [open, setOpen] = useState(true);
    update = setOpen;
    return <WorkflowQuickRunSheet open={open} onClose={() => setOpen(false)}
      directory={open ? directory : undefined} workflow={open ? workflow : undefined} />;
  }
  let view!: ReactTestRenderer;
  t.after(() => { act(() => view?.unmount()); client.clear(); Reflect.deleteProperty(globalThis, 'document'); });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter><QueryClientProvider client={client}>
      <ConsoleToastProvider><AuthProvider><Driver /></AuthProvider></ConsoleToastProvider>
    </QueryClientProvider></MemoryRouter>);
  });
  const button = (label: string) => view.root.findAllByType('button').find(node => node.findAllByType('span')
    .some(child => child.props.className === 'nfc-console-button-label' && child.children.join('') === label));
  /** Flush query notifications until the drawer advances to the expected stage. */
  async function findButton(label: string, requireEnabled = false) {
    for (let attempt = 0; attempt < 50 && (!button(label) || (requireEnabled && button(label)?.props.disabled)); attempt++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    }
    assert.ok(button(label), label);
    return button(label)!;
  }
  const start = await findButton('建立索引并预览');
  assert.deepEqual(requests.map(item => item.endpoint), ['/api/workflows/3/preview']);
  assert.match(JSON.stringify(view.toJSON()), /索引范围.*\/data\/Download/);
  await act(async () => { start.props.onClick(); start.props.onClick(); });
  await findButton('正在建立索引');
  assert.deepEqual(requests.filter(item => item.endpoint.endsWith('/index')), [
    { endpoint: '/api/workflows/3/quick-run/index', body: { revision: 9, directory, index_directory: indexDirectory } },
  ]);
  act(() => button('收起')!.props.onClick());
  act(() => update(true));
  await findButton('正在建立索引');
  status = 'failed';
  await act(async () => { await client.refetchQueries({ queryKey: ['workflow-quick-run-index-task'] }); });
  const retry = await findButton('重试索引');
  assert.match(JSON.stringify(view.toJSON()), /目录不可读取/);
  status = 'running';
  await act(async () => { retry.props.onClick(); });
  await findButton('正在建立索引');
  status = 'completed';
  await act(async () => { await client.refetchQueries({ queryKey: ['workflow-quick-run-index-task'] }); });
  const confirm = await findButton('确认执行', true);
  assert.equal(confirm.props.disabled, false);
  assert.match(JSON.stringify(view.toJSON()), /索引已完成/);
  assert.equal(requests.filter(item => item.endpoint.endsWith('/quick-run')).length, 0);
  await act(async () => { confirm.props.onClick(); });
  const confirmation = requests.find(item => item.endpoint.endsWith('/quick-run'));
  assert.ok(confirmation);
  assert.equal((confirmation.body as { expected_compile_digest: string }).expected_compile_digest, digest);
});

test('file space confirms selected utility candidates with one scoped quick-run request', async t => {
  const directory = '/data/下载归档/海岸线素材';
  const workflowId = '9007199254740996';
  const digest = 'a'.repeat(64);
  const ready = 'b'.repeat(64);
  const omitted = 'c'.repeat(64);
  const conflict = 'd'.repeat(64);
  const requests: { endpoint: string; body: Record<string, unknown> }[] = [];
  t.mock.method(authApi, 'getMe', async () => ({ id: 14, username: 'demo', role: 'admin' }));
  const sheets = require('../src/components/ui/ConsoleSheet') as typeof import('../src/components/ui/ConsoleSheet');
  t.mock.method(sheets, 'ConsoleSheet', ({ open, children, footer }: React.ComponentProps<typeof sheets.ConsoleSheet>) =>
    open ? <section>{children}<footer>{footer}</footer></section> : null);
  t.mock.method(globalThis, 'fetch', async (endpoint: string, init?: RequestInit) => {
    if (endpoint === '/api/settings') return Response.json({ allow_mutation: true });
    if (endpoint.startsWith('/api/workflows?')) return Response.json([
      { id: workflowId, name: '单子目录壳折叠', mode: 'utility', current_revision: 4 },
    ]);
    requests.push({ endpoint, body: JSON.parse(String(init?.body)) });
    if (endpoint.endsWith('/preview')) {
      return Response.json({
        workflow_id: workflowId, workflow_revision: 4, workflow_mode: 'utility', compile_digest: digest,
        utility_summary: {
          utility_action: 'single_child_wrapper_collapse', scope_path: directory, candidate_count: 3, ready_count: 2,
          selected_candidate_ids: [ready, omitted, conflict],
          candidates: [
            { candidate_id: ready, wrapper_path: directory + '/相机导出', child_path: directory + '/相机导出/冲印原图',
              target_path: directory + '/冲印原图', state: 'READY', selectable: true, selected: true },
            { candidate_id: omitted, wrapper_path: directory + '/备份目录', child_path: directory + '/备份目录/视频',
              target_path: directory + '/视频', state: 'READY', selectable: true, selected: true },
            { candidate_id: conflict, wrapper_path: directory + '/网盘下载', child_path: directory + '/网盘下载/原片包',
              target_path: directory + '/原片包', state: 'TARGET_EXISTS', selectable: false, selected: false },
          ],
        },
      });
    }
    if (endpoint.endsWith('/quick-run')) return Response.json({ job_id: '9007199254740997' });
    throw new Error('Unexpected endpoint: ' + endpoint);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {} });
  let view!: ReactTestRenderer;
  t.after(() => { act(() => view?.unmount()); client.clear(); Reflect.deleteProperty(globalThis, 'document'); });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter><QueryClientProvider client={client}>
      <ConsoleToastProvider><AuthProvider>
        <WorkflowQuickRunSheet open onClose={() => {}} directory={directory} />
      </AuthProvider></ConsoleToastProvider>
    </QueryClientProvider></MemoryRouter>);
  });
  const button = (label: string) => view.root.findAllByType('button').find(node => node.findAllByType('span')
    .some(child => child.props.className === 'nfc-console-button-label' && child.children.join('') === label));
  /** Wait until the asynchronous view exposes the requested control. */
  async function awaitControl<T>(find: () => T | undefined) {
    for (let attempt = 0; attempt < 50 && !find(); attempt++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    }
    const control = find();
    assert.ok(control);
    return control;
  }
  const select = await awaitControl(() => view.root.findAllByType('select').find(node =>
    node.findAllByType('option').some(option => option.props.value === workflowId)));
  await act(async () => { select.props.onChange({ currentTarget: { value: workflowId } }); });
  assert.deepEqual(requests, []);
  assert.match(JSON.stringify(view.toJSON()), /本次预览目录.*海岸线素材/);
  const previewButton = await awaitControl(() => button('生成预览'));
  await act(async () => { previewButton.props.onClick(); });
  const confirm = await awaitControl(() => {
    const control = button('确认执行');
    return control && !control.props.disabled ? control : undefined;
  });
  assert.match(JSON.stringify(view.toJSON()), /目标已存在/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].endpoint, '/api/workflows/' + workflowId + '/preview');
  assert.deepEqual(requests[0].body,
    { revision: 4, utility_directory: directory, page: 1, page_size: 8, only_changed: true });
  const checkboxes = view.root.findAllByType('input').filter(input => input.props.type === 'checkbox');
  assert.equal(checkboxes.length, 2);
  act(() => checkboxes[1].props.onChange({ currentTarget: { checked: false } }));
  const confirmClick = confirm.props.onClick;
  await act(async () => { confirmClick(); confirmClick(); });
  const submissions = requests.filter(request => request.endpoint.endsWith('/quick-run'));
  assert.equal(submissions.length, 1);
  assert.ok(requests.every(request => !request.endpoint.endsWith('/quick-run/index')));
  const request = submissions[0];
  assert.equal(request.endpoint, '/api/workflows/' + workflowId + '/quick-run');
  assert.deepEqual({ ...request.body, request_id: undefined }, {
    revision: 4, directory, expected_compile_digest: digest, selected_candidate_ids: [ready], request_id: undefined,
  });
  assert.match(String(request.body.request_id), /^[a-f0-9-]{36}$/);
});

test('utility quick run restores scoped index recovery and waits for explicit execution confirmation', async t => {
  const directory = '/data/Download/海岸线素材';
  const workflowId = '9007199254740999';
  const indexJobId = '9007199254741000';
  const digest = 'a'.repeat(64);
  const candidate = 'b'.repeat(64);
  let status: TaskDetail['status'] = 'running';
  let finishScopedPreview!: () => void;
  const scopedPreviewReady = new Promise<void>(resolve => { finishScopedPreview = resolve; });
  const calls: { endpoint: string; body: Record<string, unknown> }[] = [];
  t.mock.method(authApi, 'getMe', async () => ({ id: 15, username: 'demo', role: 'admin' }));
  const sheets = require('../src/components/ui/ConsoleSheet') as typeof import('../src/components/ui/ConsoleSheet');
  t.mock.method(sheets, 'ConsoleSheet', ({ open, children, footer }: React.ComponentProps<typeof sheets.ConsoleSheet>) =>
    open ? <section>{children}<footer>{footer}</footer></section> : null);
  t.mock.method(globalThis, 'fetch', async (endpoint: string, init?: RequestInit) => {
    if (endpoint === '/api/settings') return Response.json({ allow_mutation: true });
    if (endpoint.startsWith('/api/workflows?')) return Response.json([
      { id: workflowId, name: '单子目录壳折叠', mode: 'utility', current_revision: 37 },
    ]);
    if (endpoint === '/api/tasks/' + indexJobId) return Response.json({
      id: indexJobId, job_type: 'index-root', status,
      progress: { current: 126, total: 0, percent: null, message: null }, payload: { root: directory },
      error: status === 'failed' ? '目录暂时不可读取' : null,
    });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ endpoint, body });
    if (endpoint.endsWith('/preview') && status === 'completed' && body.utility_index_job_id === indexJobId) {
      await scopedPreviewReady;
      return Response.json({
        workflow_id: workflowId, workflow_revision: 37, workflow_mode: 'utility', compile_digest: digest,
        utility_summary: {
          utility_action: 'single_child_wrapper_collapse', scope_path: directory, candidate_count: 1, ready_count: 1,
          selected_candidate_ids: [candidate], candidates: [
            { candidate_id: candidate, wrapper_path: directory + '/相机导出',
              child_path: directory + '/相机导出/冲印原图', target_path: directory + '/冲印原图',
              state: 'READY', selectable: true, selected: true },
          ],
        },
      });
    }
    if (endpoint.endsWith('/preview')) return Response.json({
      error: { code: 'WORKFLOW_UTILITY_INDEX_REQUIRED', message: '原索引根已失效',
        details: { directory, index_directory: directory } },
    }, { status: 422 });
    if (endpoint.endsWith('/quick-run/index')) return Response.json({ job_id: indexJobId, index_directory: directory });
    if (endpoint.endsWith('/quick-run')) return Response.json({ job_id: '9007199254741001' });
    throw new Error('Unexpected endpoint: ' + endpoint);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {} });
  let reopen!: () => void;
  function Driver() {
    const [open, setOpen] = useState(true);
    reopen = () => setOpen(true);
    return <WorkflowQuickRunSheet open={open} directory={open ? directory : undefined} onClose={() => setOpen(false)} />;
  }
  let view!: ReactTestRenderer;
  t.after(() => { act(() => view?.unmount()); client.clear(); Reflect.deleteProperty(globalThis, 'document'); });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter><QueryClientProvider client={client}>
      <ConsoleToastProvider><AuthProvider><Driver /></AuthProvider></ConsoleToastProvider>
    </QueryClientProvider></MemoryRouter>);
  });
  /** Wait until the rendered drawer and query state expose the requested control. */
  async function waitFor<T>(find: () => T | undefined, label: string) {
    for (let attempt = 0; attempt < 50 && !find(); attempt++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    }
    const control = find();
    assert.ok(control, label);
    return control;
  }
  const button = (label: string) => view.root.findAllByType('button').find(node => node.findAllByType('span')
    .some(child => child.props.className === 'nfc-console-button-label' && child.children.join('') === label));
  const waitButton = (label: string) => waitFor(() => button(label), label);
  const select = await waitFor(() => view.root.findAllByType('select').find(node =>
    node.findAllByType('option').some(option => option.props.value === workflowId)), '工作流已加载');
  await act(async () => select.props.onChange({ currentTarget: { value: workflowId } }));
  await act(async () => (await waitButton('生成预览')).props.onClick());
  const prepare = await waitButton('建立索引并预览');
  assert.match(JSON.stringify(view.toJSON()), /原索引根已失效.*索引范围.*海岸线素材/);
  assert.equal(calls.length, 1);
  await act(async () => { prepare.props.onClick(); prepare.props.onClick(); });
  await waitButton('正在建立索引');
  assert.deepEqual(calls.filter(call => call.endpoint.endsWith('/index')), [{
    endpoint: '/api/workflows/' + workflowId + '/quick-run/index',
    body: { revision: 37, directory, index_directory: directory, utility_recovery: true },
  }]);
  const hide = await waitButton('收起');
  act(() => hide.props.onClick());
  act(reopen);
  await waitButton('正在建立索引');

  status = 'failed';
  await act(async () => { await client.refetchQueries({ queryKey: ['workflow-quick-run-index-task'] }); });
  const retry = await waitButton('重试索引');
  assert.match(JSON.stringify(view.toJSON()), /目录暂时不可读取/);
  status = 'running';
  await act(async () => retry.props.onClick());
  await waitButton('正在建立索引');
  status = 'completed';
  await act(async () => { await client.refetchQueries({ queryKey: ['workflow-quick-run-index-task'] }); });
  const preparingConfirmation = await waitButton('确认执行');
  assert.equal(preparingConfirmation.props.disabled, true);
  await act(async () => finishScopedPreview());
  const confirm = await waitFor(() => {
    const control = button('确认执行');
    return control && !control.props.disabled ? control : undefined;
  }, '补索引后的预览已就绪，可以确认执行');
  assert.match(JSON.stringify(view.toJSON()), /索引已完成.*已自动生成本次目录的折叠预览.*相机导出/);
  assert.equal(calls.filter(call => call.endpoint.endsWith('/quick-run')).length, 0);
  assert.deepEqual(calls.at(-1)?.body, {
    revision: 37, utility_directory: directory, utility_index_job_id: indexJobId,
    page: 1, page_size: 8, only_changed: true,
  });
  await act(async () => confirm.props.onClick());
  const submission = calls.find(call => call.endpoint.endsWith('/quick-run'));
  assert.deepEqual({ ...submission?.body, request_id: undefined }, {
    revision: 37, directory, expected_compile_digest: digest, request_id: undefined,
    utility_index_job_id: indexJobId, selected_candidate_ids: [candidate],
  });
});

test('workflow steps open individually and follow a step through reordering', t => {
  const scan: WorkflowStep = { id: 'scan', type: 'scan', root_ids: [1] };
  const rename: WorkflowStep = { id: 'first', type: 'rename', pattern: 'IMG', replacement: '相册' };
  const touch: WorkflowStep = { id: 'second', type: 'touch', touch_now: true, mtime_ns: null };
  const client = new QueryClient();
  const focused: string[] = [];

  function Draft() {
    const [steps, setSteps] = useState<WorkflowStep[]>([scan, rename, touch]);
    return <QueryClientProvider client={client}><StepList mode="file" steps={steps} onChange={setSteps} /></QueryClientProvider>;
  }

  const view = TestRenderer.create(<Draft />, {
    createNodeMock: element => element.props.className === 'nfc-workflow-step-list'
      ? { querySelectorAll: () => ['scan', 'first', 'second'].map(id => ({
        dataset: { stepId: id }, focus: () => focused.push(id),
      })) }
      : null,
  });
  t.after(() => { act(() => view.unmount()); client.clear(); });

  const toggles = () => view.root.findAllByType('button').filter(node =>
    node.props.className?.includes('nfc-v2-step-toggle'));
  const open = () => toggles().map(node => node.props['aria-expanded']);
  const action = (label: string) => view.root.findAllByType('button')
    .find(node => node.props['aria-label'] === label);

  assert.deepEqual(open(), [false, false, false]);
  act(() => toggles()[1].props.onClick());
  assert.deepEqual(open(), [false, true, false]);
  act(() => toggles()[2].props.onClick());
  assert.deepEqual(open(), [false, false, true]);
  act(() => action('上移步骤')!.props.onClick());
  assert.deepEqual(open(), [false, true, false]);
  assert.equal(focused.at(-1), 'second');
  act(() => action('删除步骤')!.props.onClick());
  assert.deepEqual(open(), [false, false]);
  assert.equal(focused.at(-1), 'first');
});

test('a partial execution keeps its final step distinct and opens its one failed file below the step track', async t => {
  const receipt = { jobId: '9007199254740993', directory: '/data/照片/待归档',
    workflowName: '媒体归档', revision: 4, preview: null };
  const executionId = '9007199254740994';
  const baseTask: TaskDetail = {
    id: receipt.jobId, job_type: 'workflow-quick-run', status: 'completed',
    progress: { current: 4, total: 4, message: null, percent: 100 },
    capabilities: { supports_pause: false, supports_resume: false, supports_cancel: false, supports_retry: false },
    created_at: null, started_at: null, finished_at: null, heartbeat_at: null, error: null, error_code: null, retry_of: null,
    checkpoint: { execution_job_id: executionId, phase: 'queued' }, payload: {},
  };
  const result: WorkflowQuickRunResult = {
    plan_id: '9007199254740995', execution_job_id: executionId, outcome: 'partial',
    moved_count: 18, renamed_count: 0, other_completed_count: 0, skipped_count: 2, failed_count: 1,
    unprocessed_count: 0, failure_reason: 'target already exists', result_directory: '/data/照片/已归档',
    failed_items: [{ id: '9007199254740996', sequence: 21, operation: 'move', source: '/data/照片/待归档/DSC_0434.jpg',
      target: '/data/照片/已归档/DSC_0434.jpg', reason: 'target already exists' }], page: 1, page_size: 25,
  };
  t.mock.method(tasksApi, 'getTaskDetail', async (id: string) => id === executionId
    ? { ...baseTask, id: executionId, job_type: 'batch-plan-execute', checkpoint: {} } : baseTask);
  t.mock.method(workflowApi, 'getQuickRunResult', async () => result);
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });

  function SubmittedReceipt() {
    const remember = useWorkflowRunActivity()!.remember;
    useEffect(() => remember(receipt), [remember]);
    return <WorkflowRunReceiptBody receipt={receipt} />;
  }

  let view!: ReactTestRenderer;
  t.after(() => {
    if (view) act(() => view.unmount());
    client.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<QueryClientProvider client={client}>
      <WorkflowRunActivityProvider account="19"><SubmittedReceipt /></WorkflowRunActivityProvider>
    </QueryClientProvider>);
  });
  for (let retry = 0; retry < 50 && !view.root.findAllByProps({ 'aria-label': '执行结果' }).length; retry++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  }
  const rendered = JSON.stringify(view.toJSON());
  const track = view.root.findByProps({ 'aria-label': '工作流执行步骤' });
  const steps = track.findAllByType('li');
  assert.equal(steps.length, 4);
  assert.equal(steps[3].props['data-attention'], true, '执行节点应表明实际有失败项');
  assert.equal(steps[3].props['aria-current'], undefined);
  assert.ok(rendered.indexOf('工作流执行步骤') < rendered.indexOf('DSC_0434.jpg'));
  assert.ok(view.root.findAllByType('details').some(detail => detail.props.open));
  const source = view.root.findByProps({ className: 'nfc-run-receipt-directory' });
  assert.ok(source.findAllByType('button').some(button => button.props['aria-label'] === '复制完整路径'));
});

test('jumping to a historical workflow revision asks before discarding edited fields and steps', async t => {
  const historical: WorkflowRevisionResponse = {
    revision: 1, definition_sha256: 'first', created_at: '2026-01-01', created_by_user_id: 1,
    definition: { schema_version: 1, mode: 'file', steps: [{ id: 'old', type: 'scan', root_ids: [1] }] },
  };
  const current: WorkflowRevisionResponse = {
    ...historical, revision: 2, definition_sha256: 'second',
    definition: { ...historical.definition, steps: [{ id: 'current', type: 'scan', root_ids: [1] }] },
  };
  t.mock.method(authApi, 'getMe', async () => ({ id: 1, username: 'demo', role: 'admin' }));
  t.mock.method(indexesApi, 'listIndexes', async () => ({ items: [], page: 1, page_size: 100, total: 0 }));
  t.mock.method(workflowApi, 'getWorkflow', async () => ({
    id: 1, name: '已保存工作流', description: '', current_revision: 2, is_builtin: false,
    created_by_user_id: 1, archived_at: null, created_at: '2026-01-01', updated_at: '2026-01-01',
    definition: current.definition,
  }));
  t.mock.method(workflowApi, 'listRevisions', async () => [current, historical]);
  const getRevision = t.mock.method(workflowApi, 'getRevision', async () => historical);

  // Keep the real editor and drawer actions mounted without a browser portal.
  const sheets = require('../src/components/ui/ConsoleSheet') as typeof import('../src/components/ui/ConsoleSheet');
  const dialogs = require('../src/components/ui/ConsoleConfirmDialog') as typeof import('../src/components/ui/ConsoleConfirmDialog');
  t.mock.method(sheets, 'ConsoleSheet', ({ open, children, title }: React.ComponentProps<typeof sheets.ConsoleSheet>) =>
    open ? <section aria-label={title}>{children}</section> : null);
  t.mock.method(dialogs, 'ConsoleConfirmDialog', ({ open, title, confirmText, onOpenChange, onConfirm }:
    React.ComponentProps<typeof dialogs.ConsoleConfirmDialog>) => open ? <section role="dialog" aria-label={title}>
      <button onClick={() => onOpenChange(false)}>取消</button><button onClick={onConfirm}>{confirmText}</button>
    </section> : null);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 1440 }) });

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  function CurrentAddress() {
    const { pathname, search } = useLocation();
    return <output>{pathname + search}</output>;
  }
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view.unmount());
    client.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/workflows/1']}>
      <QueryClientProvider client={client}><ConsoleToastProvider><AuthProvider>
        <Routes><Route path="/workflows/:id" element={<WorkflowBuilderPage />} /></Routes><CurrentAddress />
      </AuthProvider></ConsoleToastProvider></QueryClientProvider>
    </MemoryRouter>);
  });

  const address = () => view.root.findByType('output').children.join('');
  const button = (text: string) => view.root.findAllByType('button').find(node =>
    node.children.join('') === text || node.findAllByType('span').some(label =>
      label.props.className === 'nfc-console-button-label' && label.children.join('') === text));
  const name = () => view.root.findAllByType('input').find(input => input.props.id?.endsWith('-name'));
  /** Flush React Query notifications while checking for the expected editor state. */
  async function waitFor(ready: () => boolean) {
    for (let attempt = 0; attempt < 50 && !ready(); attempt++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    }
    assert.ok(ready());
  }

  await waitFor(() => name()?.props.value === '已保存工作流' && !name()?.props.disabled);
  const draftSteps: WorkflowStep[] = [{ id: 'edited', type: 'scan', root_ids: [1] }];
  act(() => {
    name()!.props.onChange({ target: { value: '未保存草稿' } });
    view.root.findByType(StepList).props.onChange(draftSteps);
    button('版本历史')!.props.onClick();
  });
  await waitFor(() => Boolean(button('跳转')));
  act(() => button('跳转')!.props.onClick());
  assert.equal(address(), '/workflows/1', '历史跳转确认前不能切换当前编辑页');
  assert.equal(getRevision.mock.callCount(), 0);
  assert.equal(view.root.findByProps({ role: 'dialog' }).props['aria-label'], '未保存的更改');

  act(() => button('取消')!.props.onClick());
  assert.equal(name()?.props.value, '未保存草稿');
  assert.deepEqual(view.root.findByType(StepList).props.steps, draftSteps);
  assert.ok(button('跳转'), '取消后留在版本历史抽屉');

  act(() => button('跳转')!.props.onClick());
  act(() => button('确认跳转')!.props.onClick());
  await waitFor(() => view.root.findAllByType(StepList)[0]?.props.steps[0]?.id === 'old');
  assert.equal(address(), '/workflows/1?revision=1');
  assert.equal(getRevision.mock.callCount(), 1);
  assert.equal(name()?.props.disabled, true);
  assert.equal(button('跳转'), undefined);

  act(() => button('返回当前最新版')!.props.onClick());
  await waitFor(() => !name()?.props.disabled && view.root.findAllByType(StepList)[0]?.props.steps[0]?.id === 'current');
  assert.equal(address(), '/workflows/1');
  assert.equal(name()?.props.value, '已保存工作流');
});

test('revision cleanup submits the reviewed revisions and requires a fresh confirmation after a conflict', async t => {
  const revision = (number: number): WorkflowRevisionResponse => ({
    revision: number, definition_sha256: String(number), created_at: '2026-01-01', created_by_user_id: 1,
    definition: { schema_version: 1, mode: 'file', steps: [] },
  });
  let revisions = [3, 2, 1];
  let removable = [2, 1];
  let allowDelete = false;
  const cleanupRequests: unknown[] = [];
  t.mock.method(authApi, 'getMe', async () => ({ id: 1, username: 'demo', role: 'admin' }));
  const listRevisions = t.mock.method(workflowApi, 'listRevisions', async () => revisions.map(revision));
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    if (url === '/api/settings') return Response.json({ allow_mutation: true, allow_delete: allowDelete });
    assert.equal(url, '/api/workflows/1/revision-cleanup');
    if (options?.method === 'GET') {
      const retained = [{ revision: 3, reasons: ['current'] }];
      if (!removable.includes(2)) retained.push({ revision: 2, reasons: ['schedule'] });
      return Response.json({ current_revision: 3, retained, removable_revisions: removable });
    }
    assert.equal(options?.method, 'POST');
    cleanupRequests.push(JSON.parse(String(options?.body)));
    if (cleanupRequests.length === 1) {
      removable = [1];
      return Response.json({ detail: '清理范围已经变化' }, { status: 409 });
    }
    revisions = [3, 2];
    removable = [];
    return Response.json({ deleted_revisions: [1] });
  });

  // Mount the actual drawer logic without requiring the Radix DOM portals.
  const sheets = require('../src/components/ui/ConsoleSheet') as typeof import('../src/components/ui/ConsoleSheet');
  const dialogs = require('../src/components/ui/ConsoleConfirmDialog') as typeof import('../src/components/ui/ConsoleConfirmDialog');
  t.mock.method(sheets, 'ConsoleSheet', ({ open, children, footer }: React.ComponentProps<typeof sheets.ConsoleSheet>) =>
    open ? <section>{children}<footer>{footer}</footer></section> : null);
  t.mock.method(dialogs, 'ConsoleConfirmDialog', ({ open, title, description, confirmText, onConfirm, disabled }:
    React.ComponentProps<typeof dialogs.ConsoleConfirmDialog>) => open ? <section role="dialog" aria-label={title}>
      {description}<button disabled={disabled} onClick={onConfirm}>{confirmText}</button>
    </section> : null);
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), {
    innerWidth: 1440, setTimeout, clearTimeout,
  }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  client.setQueryData(['workflowRevisionDetail', 1, 1], revision(1));
  let view!: ReactTestRenderer;
  t.after(() => {
    if (view) act(() => view.unmount());
    client.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter><QueryClientProvider client={client}>
      <ConsoleToastProvider><AuthProvider><RevisionDrawer
        open workflowId={1} currentRevision={3} onClose={() => {}} onRollbackSuccess={() => {}}
      /></AuthProvider></ConsoleToastProvider>
    </QueryClientProvider></MemoryRouter>);
  });

  const rendered = () => JSON.stringify(view.toJSON());
  const launcher = () => view.root.findAllByType('button').find(node => node.findAllByType('span').some(label =>
    label.props.className === 'nfc-console-button-label' && label.children.join('') === '清除历史版本'));
  const confirmButton = () => view.root.findByProps({ role: 'dialog' }).findByType('button');
  /** Wait for React Query to render the newest server response. */
  async function waitFor(ready: () => boolean) {
    for (let attempt = 0; attempt < 50 && !ready(); attempt++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    }
    assert.ok(ready());
  }

  await waitFor(() => Boolean(client.getQueryData(['settings'])));
  assert.equal(launcher(), undefined, '只读部署不显示清理入口');
  allowDelete = true;
  await act(async () => { await client.invalidateQueries({ queryKey: ['settings'] }); });
  await waitFor(() => rendered().includes('2 个旧版本可清除'));
  act(() => launcher()!.props.onClick());
  assert.match(rendered(), /查看待清除版本/);
  assert.equal(confirmButton().children.join(''), '确认清除 2 个版本');
  act(() => {
    confirmButton().props.onClick();
    confirmButton().props.onClick();
  });
  await waitFor(() => rendered().includes('1 个旧版本可清除'));
  assert.match(rendered(), /定时任务引用/);
  assert.match(rendered(), /重新核对/);
  assert.equal(view.root.findAllByProps({ role: 'dialog' }).length, 0);
  assert.ok(listRevisions.mock.callCount() >= 2);
  assert.deepEqual(cleanupRequests, [{ expected_current_revision: 3, expected_revisions: [2, 1] }]);

  act(() => launcher()!.props.onClick());
  assert.equal(confirmButton().children.join(''), '确认清除 1 个版本');
  act(() => confirmButton().props.onClick());
  await waitFor(() => rendered().includes('没有可清除的旧版本'));
  assert.equal(launcher()?.props.disabled, true);
  assert.equal(client.getQueryData(['workflowRevisionDetail', 1, 1]), undefined);
  assert.deepEqual(cleanupRequests[1], { expected_current_revision: 3, expected_revisions: [1] });
});
