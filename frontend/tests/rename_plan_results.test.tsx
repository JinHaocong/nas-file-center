import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import { ConsoleToastProvider } from '../src/components/ui/ConsoleToast';
import { PlanDetailPage } from '../src/pages/Plans/PlanDetail';

const planId = '9007199254740801';
const goodId = '9007199254740993';
const failedId = '9007199254740994';
const otherId = '9007199254740995';
const taskId = '9007199254740997';
const scope = '/data/Photos/2026/11/海岸公路 · 外景';
const success = { id: goodId, source: scope + '/DSC_0432.jpg', target: scope + '/004.jpg', state: 'completed', reason: null, occupied_path: null };
const failed = { id: failedId, source: scope + '/DSC_0434.jpg', target: scope + '/005.jpg', state: 'failed',
  reason: 'target already exists', occupied_path: scope + '/005.jpg' };
const other = { id: otherId, source: scope + '/DSC_0435.jpg', target: scope + '/006.jpg', state: 'failed',
  reason: 'permission denied', occupied_path: null };
const result = {
  scope, summary: { completed: 1, failed: 2, skipped: 0, stale: 0, pending: 0 }, task_id: taskId,
  items: [success, failed, other], total: 3,
};

const settle = () => new Promise(resolve => setTimeout(resolve, 15));

/** Keep each assertion scoped to the API response the route has already rendered. */
async function waitForRender(view: ReactTestRenderer, value: string) {
  const deadline = Date.now() + 2500;
  while (!JSON.stringify(view.toJSON()).includes(value) && Date.now() < deadline) await act(settle);
  assert.ok(JSON.stringify(view.toJSON()).includes(value), `missing UI text: ${value}`);
}

test('rename execution shows committed outcomes, verifies navigation and rechecks only selected failed IDs', async t => {
  const writes: { path: string; body: unknown }[] = [];
  const reportFilters: string[] = [];
  let view!: ReactTestRenderer;
  let currentTaskId = taskId;
  let running = false;
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: Object.assign(new EventTarget(), { title: '' }) });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 1440 }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  t.after(() => {
    act(() => view?.unmount());
    client.clear();
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  t.mock.method(globalThis, 'fetch', async (raw: string, init?: RequestInit) => {
    const url = new URL(raw, 'http://localhost');
    if (url.pathname.endsWith('/rename-results/recheck')) {
      writes.push({ path: url.pathname, body: JSON.parse(String(init?.body)) });
      return Response.json({ items: [{ id: failedId, source: failed.source, target: failed.target,
        status: 'ready', reason: null, occupied_path: null }] });
    }
    if (url.pathname.endsWith('/rename-results')) {
      const filter = url.searchParams.get('outcome') ?? '';
      reportFilters.push(filter);
      return Response.json({ ...(filter === 'attention' ? { ...result, total: 2, items: [failed, other] } : result), task_id: currentTaskId });
    }
    if (url.pathname.endsWith('/operation-journal')) return Response.json({ items: [], total: 0 });
    if (url.pathname === '/api/settings') return Response.json({ allow_mutation: false });
    return Response.json({
      id: planId, name: '海岸公路 · 批量重命名', kind: 'rename', status: running ? 'executing' : 'partial', active_work_job_id: running ? currentTaskId : null,
      expected_changes: 3, total_items: 3, expected_reclaim_bytes: 0, created_at: '2026-11-28T12:00:00Z',
      items: result.items.map((item, i) => ({ ...item, sequence: i + 1, operation: 'rename', expected_size: 0 })),
    });
  });
  await act(async () => {
    view = TestRenderer.create(
      <MemoryRouter initialEntries={[`/plans/${planId}`]}>
        <QueryClientProvider client={client}>
          <ConsoleToastProvider><Routes><Route path="/plans/:id" element={<PlanDetailPage />} /></Routes></ConsoleToastProvider>
        </QueryClientProvider>
      </MemoryRouter>);
  });

  await waitForRender(view, '执行结果');
  await waitForRender(view, '目标文件名已被占用');
  const disabledSuccessSelection = view.root.findAllByType('input')
    .filter(input => input.props['aria-label'] === '选择 DSC_0432.jpg');
  assert.equal(disabledSuccessSelection.length, 0);
  const rowSelection = () => view.root.findByProps({ 'aria-label': '选择 DSC_0434.jpg' });
  assert.equal(rowSelection().props.checked, true);
  const itemLink = view.root.findAllByType('a').find(link => link.children.includes('查看占用文件'));
  assert.equal(new URL(itemLink?.props.href, 'http://localhost').searchParams.get('selected'), failed.target);
  assert.ok(view.root.findAllByType('a').some(link => link.props.href === '/tasks?task=' + taskId));

  const filterButton = view.root.findAllByType('button').find(button => button.props['aria-label'] === '仅看失败');
  assert.ok(filterButton);
  act(() => filterButton.props.onClick());
  const deadline = Date.now() + 2500;
  while (!reportFilters.includes('attention') && Date.now() < deadline) await act(settle);
  assert.ok(reportFilters.includes('attention'));
  const otherDetails = view.root.findAllByType('button')
    .find(button => button.props['aria-label'] === '查看 DSC_0435.jpg 的结果明细');
  assert.ok(otherDetails);
  act(() => otherDetails.props.onClick());
  await waitForRender(view, 'permission denied');
  assert.equal(rowSelection().props.checked, true);
  const previewButton = view.root.findAllByType('button').find(button => button.findAllByType('span')
    .some(span => span.children.includes('重新预览所选')));
  assert.ok(previewButton);
  act(() => previewButton.props.onClick());
  await waitForRender(view, '当前未发现目标占用');
  assert.deepEqual(writes, [{ path: `/api/plans/${planId}/rename-results/recheck`, body: { item_ids: [failedId] } }]);
  assert.equal(rowSelection().props.checked, true);
  assert.ok(view.root.findAllByType('a').every(link => !link.children.includes('查看占用文件')));

  running = true;
  currentTaskId = '9007199254740998';
  const refresh = () => view.root.findAllByType('button').find(button => button.findAllByType('span')
    .some(span => span.children.includes('刷新')))!;
  act(() => refresh().props.onClick());
  await waitForRender(view, currentTaskId);
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /当前未发现目标占用/);
  running = false;
  act(() => refresh().props.onClick());
  await waitForRender(view, '查看占用文件');
  assert.equal(rowSelection().props.checked, true);
});
