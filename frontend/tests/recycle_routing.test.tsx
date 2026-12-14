import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import * as toasts from '../src/components/ui/ConsoleToast';
import { RecyclePlanDescription } from '../src/components/recycle/RecyclePlanDescription';
import { TaskRecyclePanel } from '../src/components/recycle/TaskRecyclePanel';
import { PlanDetailPage } from '../src/pages/Plans/PlanDetail';
import type { TaskRecycleState } from '../src/types/recycle';

test('only the authorized native route promises dispatch by original path', t => {
  const panel = (status: 'available' | 'unavailable') => <RecyclePlanDescription name="清理" preflight={{
    status, count: 2, directory_count: 1,
  }} />;
  let view!: ReactTestRenderer;
  act(() => { view = TestRenderer.create(panel('available')); });
  t.after(() => { act(() => view.unmount()); });
  assert.match(JSON.stringify(view.toJSON()), /按原路径向极空间提交回收请求/);
  act(() => view.update(panel('unavailable')));
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /按原路径向极空间提交回收请求/);
  assert.match(JSON.stringify(view.toJSON()), /请选择本次处理方式/);
});

test('a failed authorization check requires an explicit quarantine choice before enqueue', async t => {
  const planId = '9007199254740993';
  const requests: Array<{ path: string; body?: unknown }> = [];
  let resolveProbe!: (response: Response) => void;
  const probe = new Promise<Response>(resolve => { resolveProbe = resolve; });
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    requests.push({ path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (path === '/api/settings') return Response.json({ allow_mutation: true });
    if (path.endsWith('/operation-journal?page=1&page_size=1')) return Response.json({ items: [], total: 0 });
    if (path === '/api/plans/' + planId + '/recycle-preflight') return (await probe).clone();
    if (path === '/api/plans/' + planId + '/execute') {
      return Response.json({ plan_id: planId, work_job_id: '9007199254740994', status: 'queued' });
    }
    if (path.startsWith('/api/plans/' + planId + '?')) return Response.json({
      id: planId, name: '清理重复文件', kind: 'dedupe', status: 'ready', expected_changes: 24,
      expected_reclaim_bytes: 120, total_items: 24, page: 1, page_size: 50, active_work_job_id: null,
      items: [], created_at: '', frozen_at: '', metadata: {},
    });
    throw new Error('Unexpected endpoint: ' + path);
  });
  const dialogs = require('../src/components/ui/ConsoleConfirmDialog') as typeof import('../src/components/ui/ConsoleConfirmDialog');
  t.mock.method(toasts, 'useConsoleToast', () => ({ success() {}, error() {}, info() {}, dismiss() {} }));
  t.mock.method(dialogs, 'ConsoleConfirmDialog', (props: React.ComponentProps<typeof dialogs.ConsoleConfirmDialog>) =>
    props.open ? <section aria-label={props.title}>{props.description}{props.actionFeedback}
      <button onClick={() => props.onOpenChange(false)}>{props.cancelText ?? '取消'}</button>
      <button disabled={props.disabled || props.busy} onClick={props.onConfirm}>{props.confirmText}</button>
    </section> : null);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {} });
  let view!: ReactTestRenderer;
  t.after(() => { act(() => view?.unmount()); client.clear(); Reflect.deleteProperty(globalThis, 'document'); });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/plans/' + planId]}>
      <QueryClientProvider client={client}><Routes>
        <Route path="/plans/:id" element={<PlanDetailPage />} />
        <Route path="/tasks" element={<p>任务中心</p>} />
      </Routes></QueryClientProvider>
    </MemoryRouter>);
  });
  const button = (label: string) => view.root.findAllByType('button').find(node =>
    node.children.includes(label) || node.findAllByType('span').some(item => item.children.includes(label)));
  async function waitForButton(label: string, enabled = false) {
    for (let attempt = 0; attempt < 50 && (!button(label) || (enabled && button(label)?.props.disabled)); attempt++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    }
    assert.ok(button(label), label);
    return button(label)!;
  }
  const launch = await waitForButton('执行计划 (Execute)');
  await act(async () => { launch.props.onClick(); });
  assert.ok(requests.some(request => request.path.endsWith('/recycle-preflight')));
  assert.equal((await waitForButton('确认执行')).props.disabled, true);
  await act(async () => { resolveProbe(Response.json({ status: 'unavailable', count: 24, directory_count: 0 })); });
  assert.equal((await waitForButton('本次改用隔离区')).props.disabled, false);
  await act(async () => { button('终止本次')!.props.onClick(); });
  assert.equal(requests.some(request => request.path.endsWith('/execute')), false);
  await act(async () => { button('执行计划 (Execute)')!.props.onClick(); });
  const fallback = await waitForButton('本次改用隔离区', true);
  await act(async () => { fallback.props.onClick(); });
  assert.deepEqual(requests.filter(request => request.path.endsWith('/execute')), [{
    path: '/api/plans/' + planId + '/execute', body: { recycle_destination: 'quarantine' },
  }]);
});

test('a paused task can choose the quarantine destination exactly once', async t => {
  const id = '9007199254740993';
  const requests: Array<{ path: string; body: unknown }> = [];
  let resolveDecision!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { resolveDecision = resolve; });
  t.mock.method(globalThis, 'fetch', (path: string, init?: RequestInit) => {
    requests.push({ path, body: JSON.parse(String(init?.body)) });
    return response;
  });
  const client = new QueryClient({ defaultOptions: { mutations: { gcTime: Infinity } } });
  const state: TaskRecycleState = { status: 'awaiting', recycled_count: 7, remaining_count: 17 };
  let view!: ReactTestRenderer;
  t.after(() => { act(() => view?.unmount()); client.clear(); });
  await act(async () => {
    view = TestRenderer.create(<QueryClientProvider client={client}>
      <TaskRecyclePanel taskId={id} taskStatus="paused" state={state}
        disabled={false} reviewOpen={false} onReviewOpenChange={() => {}} />
    </QueryClientProvider>);
  });
  const button = view.root.findAllByType('button').find(node => node.findAllByType('span')
    .some(item => item.children.includes('剩余移入隔离区')));
  assert.ok(button);
  await act(async () => { button.props.onClick(); button.props.onClick(); });
  assert.deepEqual(requests, [{ path: '/api/tasks/' + id + '/recycle-decision', body: { decision: 'quarantine' } }]);
  await act(async () => { resolveDecision(Response.json({ status: 'queued' })); });
});

test('manual recycle review sends the opaque token for the displayed remote item', async t => {
  const id = '9007199254740993';
  const token = 'review:9007199254740994';
  const remotePath = '/pool4/my/SATA/safe-example';
  const requests: Array<{ path: string; body: unknown }> = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    requests.push({ path, body: JSON.parse(String(init?.body)) });
    return Response.json({ status: 'queued' });
  });
  const dialogs = require('../src/components/ui/ConsoleConfirmDialog') as typeof import('../src/components/ui/ConsoleConfirmDialog');
  t.mock.method(dialogs, 'ConsoleConfirmDialog', (props: React.ComponentProps<typeof dialogs.ConsoleConfirmDialog>) =>
    props.open ? <section>{props.description}<button onClick={props.onConfirm}>{props.confirmText}</button></section> : null);
  const client = new QueryClient({ defaultOptions: { mutations: { gcTime: Infinity } } });
  const state: TaskRecycleState = { status: 'uncertain', recycled_count: 7, remaining_count: 17,
    review_available: true, review_remote_path: remotePath, review_token: token };
  let view!: ReactTestRenderer;
  t.after(() => { act(() => view?.unmount()); client.clear(); });
  await act(async () => {
    view = TestRenderer.create(<QueryClientProvider client={client}>
      <TaskRecyclePanel taskId={id} taskStatus="paused" state={state}
        disabled={false} reviewOpen onReviewOpenChange={() => {}} />
    </QueryClientProvider>);
  });
  assert.equal(view.root.findByType('code').children.join(''), remotePath);
  assert.match(JSON.stringify(view.toJSON()), /请先在极空间回收站核对这次请求的结果/);
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /暂存位置/);
  const button = view.root.findByType('button');
  await act(async () => { button.props.onClick(); });
  assert.deepEqual(requests, [{
    path: '/api/tasks/' + id + '/recycle-decision',
    body: { decision: 'review_recycled', review_token: token },
  }]);
});

test('staging recovery rechecks the held item without certifying a recycle request', async t => {
  const id = '9007199254740993';
  const token = 'review:9007199254740994';
  const remotePath = '/pool4/my/SATA/safe-example';
  const requests: Array<{ path: string; body: unknown }> = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    requests.push({ path, body: JSON.parse(String(init?.body)) });
    return Response.json({ status: 'queued' });
  });
  const dialogs = require('../src/components/ui/ConsoleConfirmDialog') as typeof import('../src/components/ui/ConsoleConfirmDialog');
  t.mock.method(dialogs, 'ConsoleConfirmDialog', (props: React.ComponentProps<typeof dialogs.ConsoleConfirmDialog>) =>
    props.open ? <section>{props.description}<button onClick={props.onConfirm}>{props.confirmText}</button></section> : null);
  const client = new QueryClient({ defaultOptions: { mutations: { gcTime: Infinity } } });
  const state = { status: 'uncertain' as const, recycled_count: 7, remaining_count: 17,
    staging_recovery_available: true, review_remote_path: remotePath, review_token: token };
  let view!: ReactTestRenderer;
  t.after(() => { act(() => view?.unmount()); client.clear(); });
  await act(async () => {
    view = TestRenderer.create(<QueryClientProvider client={client}>
      <TaskRecyclePanel taskId={id} taskStatus="paused" state={state}
        disabled={false} reviewOpen onReviewOpenChange={() => {}} />
    </QueryClientProvider>);
  });
  assert.match(JSON.stringify(view.toJSON()), /回收请求尚未发送/);
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /已发送的回收请求/);
  assert.equal(view.root.findByType('code').children.join(''), remotePath);
  const button = view.root.findByType('button');
  assert.ok(button.children.includes('重新核对'));
  await act(async () => { button.props.onClick(); });
  assert.deepEqual(requests, [{
    path: '/api/tasks/' + id + '/recycle-decision',
    body: { decision: 'recover_staging', review_token: token },
  }]);
});
