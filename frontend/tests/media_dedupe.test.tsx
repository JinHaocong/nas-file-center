import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import type { Decision, Entry, Group, Plan, ScanJob } from '../src/api/mediaDedupe';
import { taskSourceLink } from '../src/components/tasks/taskRecordLinks';
import * as toast from '../src/components/ui/ConsoleToast';
import * as responsive from '../src/hooks/useResponsive';
import * as dialogs from '../src/pages/MediaDedupe/MediaDialog';
import { Compare } from '../src/pages/MediaDedupe/Compare';
import { ResultsWorkspace } from '../src/pages/MediaDedupe/ResultsWorkspace';
import { difference, projection } from '../src/pages/MediaDedupe/difference';
import { chooseKeeper, initialChoice, planSummary, validChoice } from '../src/pages/MediaDedupe/reviewModel';
import { VideoPreview, stamp, timeline } from '../src/pages/MediaDedupe/VideoPreview';

const scanId = '9223372036854775806';
const base = '/api/media-dedupe/scans/' + scanId;
const scan: ScanJob = {
  id: scanId, name: '备份复核', kind: 'all', mode: 'compare', incoming: '/incoming', library: '/library',
  created_at: '2026-12-14T13:00:00Z', error: null, status: 'completed', execution_enabled: true, skipped: 0,
  progress: { current: 3, total: 3, cached: 0, phase: 'complete', message: '' },
};
function file(id: string, protectedFile = false): Entry {
  const folder = protectedFile ? '/library' : '/incoming';
  return { id, name: id + '.jpg', folder, path: folder + '/' + id + '.jpg', protected: protectedFile,
    size: 1024, dimensions: '128 × 128', detail: 'JPEG', note: '', duration: null, offset: 0,
    visual: null, audio: null, motion_name: null, motion_url: null,
    preview_url: '/preview/' + id, thumbnail_url: '/thumb/' + id };
}

function group(): Group {
  const first = file('9007199254740992', true);
  return { id: '9007199254740998', label: '照片', versions: [first, file('9007199254740993')],
    kind: 'image', recommended_id: first.id, decision: null, evidence: '完全相同', recommendation: '', level: 'exact' };
}

test('task links preserve the scan ID, including the worker that executes its plan', () => {
  for (const source of [
    { job_type: 'media-dedupe-scan', id: scanId, payload: {} },
    { job_type: 'media-dedupe-execute', id: '124', payload: { scan_id: scanId } },
  ]) assert.equal(taskSourceLink(source)?.href, '/media-dedupe?scan=' + scanId);
  assert.equal(taskSourceLink({ job_type: 'media-dedupe-execute', id: '123', payload: {} }), null);
});

test('a protected version is never selected, even when it is not first or a different keeper is chosen', () => {
  const g = group();
  const [a, b] = g.versions;
  g.versions = [b, a];
  const choice = initialChoice(g);
  assert.deepEqual(choice, { keep_id: a.id, selected_ids: [b.id] });
  assert.deepEqual(chooseKeeper(g, choice, b), { keep_id: b.id, selected_ids: [] });
  assert.equal(validChoice(g, { keep_id: b.id, selected_ids: [a.id] }), false);
  assert.equal(validChoice(g, { keep_id: a.id, selected_ids: [b.id, b.id] }), false);
  assert.equal(validChoice(g, { keep_id: 'missing', selected_ids: [b.id] }), false);
  a.protected = false;
  assert.deepEqual(chooseKeeper(g, choice, b), { keep_id: b.id, selected_ids: [a.id] });
  for (const level of ['possible', 'similar', 'upgrade'] as const) {
    assert.deepEqual(initialChoice({ ...g, level }).selected_ids, []);
  }
});

test('a Live Photo is selected as one pair, counted as two files and checked against the recorded bytes', () => {
  const g = group();
  g.kind = 'live';
  g.versions.forEach(entry => { entry.motion_name = entry.id + '.MOV'; });
  g.decision = { ...initialChoice(g), type: 'plan' };
  const selection = { items: [g], count: 2, bytes: 1024 };
  assert.equal(planSummary(selection).valid, true);
  assert.equal(planSummary({ ...selection, count: 1 }).valid, false);
  assert.equal(planSummary({ ...selection, bytes: 2048 }).valid, false);
  g.versions[1].motion_name = null;
  assert.equal(planSummary(selection).valid, false);
});

test('pixel comparison locates the actual changed area, rejects noise and retains it when cropped', () => {
  const left = new Uint8ClampedArray(200 * 160 * 4);
  const right = left.slice();
  assert.equal(difference(left, right, 200, 160).identical, true);
  right[16] = 255;
  assert.equal(difference(left, right, 200, 160).region, null);
  for (let y = 130; y < 140; y++) {
    for (let x = 156; x < 188; x++) right[(y * 200 + x) * 4] = 120;
  }
  const result = difference(left, right, 200, 160);
  assert.equal(result.identical, false);
  const r = result.region!;
  assert.ok(r.x > 135 && r.x <= 156 && r.width >= 32);
  assert.ok(r.y > 110 && r.y <= 130 && r.height >= 10);
  const projected = projection(result, 800, 300, false);
  assert.ok(projected.top + r.y * 4 > 0 && projected.top + (r.y + r.height) * 4 <= 300);
});

test('video alignment supports offsets in either direction and keeps long clips legible', () => {
  assert.equal(timeline(5, 4, .1).start, .1);
  assert.equal(timeline(5, 4, .1).end, 4.1);
  assert.equal(timeline(5, 4, -.1).clamp(15), 3.9);
  assert.equal(timeline(5, 4, -.1).clamp(-2), 0);
  assert.equal(stamp(3603.08), '1:00:03.08');
  assert.equal(stamp(59.999), '01:00.00');
});

test('switching videos shows evidence for the visible pair without mixing in a weaker match', t => {
  const g = group();
  g.kind = 'video';
  g.level = 'possible';
  g.evidence = '整组摘要';
  g.versions[1].evidence = '音频相似度 51.0%。';
  g.versions.push({ ...file('C'), offset: .1, evidence: '画面相似度 99.2%。' });
  let view!: ReactTestRenderer;
  act(() => {
    view = TestRenderer.create(<Compare group={g} busy={false} onChange={() => {}} onReview={() => {}} />);
  });
  t.after(() => act(() => view.unmount()));
  const evidence = () => view.root.findByProps({ className: 'md-explain' }).findAllByType('span')[0].children.join('');
  assert.equal(evidence(), 'A / C 片头相差 0.10 秒。画面相似度 99.2%。');
  act(() => view.root.findByProps({ title: '对比版本 B' }).props.onClick());
  assert.equal(evidence(), 'A / B 时长一致。音频相似度 51.0%。');
  assert.equal(view.root.findByProps({ 'data-action': 'add' }).props.disabled, true);
});

test('dragging and toggling alignment seeks both actual video elements', t => {
  const g = group();
  g.kind = 'video';
  g.versions.push({ ...file('C'), offset: .4, duration: 3 });
  const players = new Map<string, { currentTime: number; readyState: number; pause: () => void }>();
  let view!: ReactTestRenderer;
  act(() => {
    view = TestRenderer.create(<VideoPreview group={g} focus={2} setFocus={() => {}} />, {
      createNodeMock(node) {
        if (node.type !== 'video') return null;
        const key = node.props.src;
        if (!players.has(key)) players.set(key, { currentTime: 0, readyState: 1, pause() {} });
        return players.get(key);
      },
    });
  });
  t.after(() => act(() => view.unmount()));
  act(() => {
    view.root.findAllByType('video').forEach((video, index) =>
      video.props.onLoadedMetadata({ currentTarget: { duration: index === 0 ? 5 : 3 } }));
  });
  const range = view.root.findByType('input');
  assert.equal(range.props.max, 3.4);
  act(() => range.props.onChange({ target: { valueAsNumber: 2.4 } }));
  assert.deepEqual([...players.values()].map(track => track.currentTime), [2.4, 2]);
  act(() => view.root.findByProps({ className: 'md-align' }).props.onClick());
  assert.deepEqual([...players.values()].map(track => track.currentTime), [2.4, 2.4]);
});

test('review, freeze and confirm preserve exact IDs, invalidate consent on destination changes and suppress double submit', async t => {
  const g = group();
  const [a, b] = g.versions;
  const writes: Array<{ path: string; body: unknown }> = [];
  let plan: Plan = { id: '', status: 'none', count: 0, bytes: 0, zspace_available: true,
    destination: null, error: null, job_id: null };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  t.mock.method(responsive, 'useResponsive', () => ({ isMobile: false, isDesktop: true, isTablet: false }));
  t.mock.method(toast, 'useConsoleToast', () => ({ success() {}, error() {}, info() {}, dismiss() {} }));
  t.mock.method(dialogs, 'MediaDialog', (props: React.ComponentProps<typeof dialogs.MediaDialog>) =>
    props.open ? <section aria-label={props.title}>{props.children}</section> : null);
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    const url = new URL(path, 'https://example.invalid');
    assert.ok(url.pathname.startsWith(base));
    const route = url.pathname.slice(base.length);
    const selected = g.decision?.type === 'plan';
    if (init?.method === 'GET') {
      if (route === '/plan') return Response.json(plan);
      if (route === '/selection') return Response.json({ items: selected ? [g] : [], count: +selected, bytes: selected ? 1024 : 0 });
      if (route === '/results') return Response.json({
        items: !g.decision ? [g] : [], total: g.decision ? 0 : 1, page: 1, page_size: 50,
        counts: { check: g.decision ? 0 : 1, new: 0, later: 0, record: g.decision ? 1 : 0 },
        plan_count: +selected, plan_bytes: selected ? 1024 : 0,
      });
    }
    const body = JSON.parse(String(init?.body));
    writes.push({ path: route, body });
    if (route === '/groups/' + g.id + '/decision') {
      g.decision = body as Decision;
      return Response.json({ ok: true });
    }
    if (route === '/plan') plan = { ...plan, id: 'plan-A', status: 'draft', count: 1, bytes: b.size };
    if (route === '/plan/freeze') plan.status = 'frozen';
    if (route === '/plan/execute') {
      plan = { ...plan, status: 'queued', destination: body.destination, job_id: '789' };
    }
    return Response.json(plan);
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { querySelector: () => null } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    client.clear();
    Reflect.deleteProperty(globalThis, 'document');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter><QueryClientProvider client={client}>
      <ResultsWorkspace scan={scan} />
    </QueryClientProvider></MemoryRouter>);
  });
  const button = (label: string) => view.root.findAllByType('button').find(node =>
    node.props['data-action'] === label || node.children.includes(label) ||
      node.findAllByType('span').some(span => span.children.includes(label)));
  async function waitFor(predicate: () => boolean, name: string) {
    for (let n = 0; n < 80 && !predicate(); n++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    assert.ok(predicate(), name);
  }
  async function click(label: string, twice = false) {
    await waitFor(() => Boolean(button(label) && !button(label).props.disabled), label);
    const invoke = button(label).props.onClick;
    await act(async () => { invoke(); if (twice) invoke(); });
  }
  await click('add', true);
  await click('plan');
  await click('生成计划草稿');
  await click('冻结并校验');
  await waitFor(() => Boolean(button('确认执行')), 'confirmation');
  assert.equal(button('确认执行').props.disabled, true);
  const ack = () => view.root.findByProps({ className: 'md-consent' }).findByType('input');
  act(() => ack().props.onChange({ target: { checked: true } }));
  await click('文件隔离区');
  assert.equal(ack().props.checked, false);
  assert.equal(button('确认执行').props.disabled, true);
  act(() => ack().props.onChange({ target: { checked: true } }));
  await click('确认执行', true);
  await waitFor(() => Boolean(view.root.findAllByProps({ 'aria-label': '执行回收' }).length), 'waiting for worker');
  assert.deepEqual(writes, [
    { path: '/groups/' + g.id + '/decision', body: { type: 'plan', keep_id: a.id, selected_ids: [b.id] } },
    { path: '/plan', body: {} },
    { path: '/plan/freeze', body: { plan_id: 'plan-A' } },
    { path: '/plan/execute', body: { plan_id: 'plan-A', destination: 'quarantine', confirm: true } },
  ]);
  g.decision!.type = 'done';
  plan.status = 'completed';
  await act(async () => { await client.invalidateQueries({ queryKey: ['mediaDedupe', undefined, 'plan'] }); });
  await waitFor(() => Boolean(button('查看处理记录')), 'receipt');
});
