import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useNavigate, type NavigateFunction } from 'react-router-dom';

import { DirectoryPickerModal } from '../src/components/DirectoryPicker';
import { usePastedDirectory } from '../src/components/DirectoryPicker/PastedDirectory';
import { filesystemApi } from '../src/api/filesystem';
import { ConsoleButton } from '../src/components/ui/ConsoleButton';
import { ConsoleConfirmDialog } from '../src/components/ui/ConsoleConfirmDialog';
import { ConsoleToastProvider } from '../src/components/ui/ConsoleToast';
import { AuthProvider } from '../src/contexts/AuthContext';
import { DirectoryDiffPage } from '../src/pages/DirectoryDiff';
import { AdvancedRenameEditor } from '../src/pages/Rename/AdvancedRenameEditor';
import { SettingsPage } from '../src/pages/Settings';

import { authApi } from '../src/api/auth';
import { pikpakApi, type PikLimits } from '../src/api/pikpak';
import { auditApi, batchApi, dataLifecycleApi, directoryDiffApi } from '../src/api/domain';

import type { AuditRetentionPreview } from '../src/types';

test('selected rename shows literal affixes immediately and previews only on request', async t => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    innerWidth: 1440, setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {},
  } });
  const paths = ['/data/DSC_0431.JPG', '/data/.hidden', '/data/archive.tar.gz', '/data/end.'];
  const request = t.mock.method(batchApi, 'previewRename', async () => ({
    items: paths.map(source => ({ source, target: '/data/新-' + source.slice(6), conflict: false, selected_file_revision: 'r' })),
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    client.clear();
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  act(() => {
    view = TestRenderer.create(<MemoryRouter><QueryClientProvider client={client}><ConsoleToastProvider>
      <AdvancedRenameEditor selection={{ directory: '/data', paths }} />
    </ConsoleToastProvider></QueryClientProvider></MemoryRouter>);
  });
  const after = () => view.root.findByProps({ 'aria-label': '样例的新文件名' });
  const set = (field: string, value: string) => act(() =>
    view.root.findByProps({ name: field }).props.onChange({ target: { value } }));
  const next = () => act(() => view.root.findByProps({ 'aria-label': '下一个样例', type: 'button' }).props.onClick());
  set('prefix', '新-');
  set('suffix', '-精选');
  assert.deepEqual(after().findAllByType('mark').map(mark => mark.children.join('')), ['新-', '-精选']);
  assert.equal(after().props.title, '新-DSC_0431-精选.JPG');
  next();
  assert.equal(after().props.title, '新-.hidden-精选');
  next();
  assert.equal(after().props.title, '新-archive.tar-精选.gz');
  next();
  assert.equal(after().props.title, '新-end.-精选');
  const preview = () => view.root.findByProps({ 'aria-label': '预览全部 4 项', type: 'button' });
  set('prefix', '/');
  assert.equal(preview().props.disabled, true);
  set('prefix', '新-');
  set('suffix', '');
  assert.equal(request.mock.callCount(), 0);
  await act(async () => { await preview().props.onClick(); await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(request.mock.calls[0].arguments[0].paths, paths);
  assert.ok(view.root.findAllByType('h2').some(node => node.children.includes('批量重命名预览')));
  set('prefix', '另-');
  assert.ok(!view.root.findAllByType('h2').some(node => node.children.includes('批量重命名预览')));
});

test('reversing comparison directories discards the directional result and uses the swapped paths next', async t => {
  const descriptors = ['window', 'document'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    innerWidth: 1440, setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {},
  } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  const requests: Array<{ root_a: string; root_b: string }> = [];
  const previousPreview = directoryDiffApi.preview;
  directoryDiffApi.preview = async input => {
    requests.push(input);
    return { ...input, entries_a: 0, entries_b: 0, skipped_symlinks_a: 0, skipped_symlinks_b: 0,
      counts: {}, total: 0, items: [] };
  };
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  let page!: ReactTestRenderer;
  t.after(() => {
    if (page) act(() => page.unmount());
    directoryDiffApi.preview = previousPreview;
    client.clear();
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  act(() => {
    page = TestRenderer.create(<QueryClientProvider client={client}>
      <ConsoleToastProvider><DirectoryDiffPage /></ConsoleToastProvider>
    </QueryClientProvider>);
  });
  const inputs = () => page.root.findAllByType('input').filter(input => input.props['aria-label'] === '目录路径');
  const preview = () => page.root.findAllByType('button')
    .find(button => button.findAllByType('span').some(span => span.children.includes('生成只读差异')))!;
  act(() => {
    inputs()[0].props.onChange({ target: { value: '/data/A' } });
    inputs()[1].props.onChange({ target: { value: '/data/B' } });
  });
  await act(async () => { preview().props.onClick(); });
  assert.ok(page.root.findAllByType('h2').some(heading => heading.children.includes('目录差异结果')));
  const swap = page.root.findAllByType('button').find(button => button.props['aria-label'] === '交换目录 A 和 B');
  assert.ok(swap, 'comparison has a keyboard-accessible swap button');
  act(() => swap.props.onClick());
  assert.deepEqual(inputs().map(input => input.props.value), ['/data/B', '/data/A']);
  assert.ok(!page.root.findAllByType('h2').some(heading => heading.children.includes('目录差异结果')));
  await act(async () => { preview().props.onClick(); });
  assert.deepEqual(requests, [{ root_a: '/data/A', root_b: '/data/B' }, { root_a: '/data/B', root_b: '/data/A' }]);
});

test('directory differences group the whole snapshot and paginate inside each real parent', async t => {
  const browser = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const doc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { innerWidth: 390, setTimeout, clearTimeout,
    addEventListener() {}, removeEventListener() {} } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  const snapshot = [
    ...Array.from({ length: 38 }, (_, i) => ({ relative_path: `海岸/原图/${i + 1}.jpg`, kind_a: 'file' as const,
      kind_b: null, size_a: 0, size_b: null, status: 'only_a' as const })),
    { relative_path: '海岸/成片/frame.jpg', kind_a: null, kind_b: 'file' as const, size_a: null, size_b: 4096, status: 'only_b' as const },
    { relative_path: '根文件.jpg', kind_a: 'file' as const, kind_b: 'file' as const, size_a: 101, size_b: 101, status: 'same_size_unverified' as const },
  ];
  const call = t.mock.method(directoryDiffApi, 'preview', async input => ({ ...input, entries_a: 39, entries_b: 2,
    skipped_symlinks_a: 0, skipped_symlinks_b: 0, counts: {}, total: 40, items: snapshot }));
  const verify = t.mock.method(directoryDiffApi, 'verify', async input => ({ relative_path: input.relative_path,
    sha256_a: 'a'.repeat(64), sha256_b: 'b'.repeat(64), same_content: false }));
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount()); client.clear();
    if (browser) Object.defineProperty(globalThis, 'window', browser); else Reflect.deleteProperty(globalThis, 'window');
    if (doc) Object.defineProperty(globalThis, 'document', doc); else Reflect.deleteProperty(globalThis, 'document');
  });
  act(() => { view = TestRenderer.create(<QueryClientProvider client={client}><ConsoleToastProvider>
    <DirectoryDiffPage /></ConsoleToastProvider></QueryClientProvider>); });
  const roots = view.root.findAllByProps({ 'aria-label': '目录路径' }).filter(node => node.type === 'input');
  act(() => { roots[0].props.onChange({ target: { value: '/data/A' } }); roots[1].props.onChange({ target: { value: '/data/B' } }); });
  await act(async () => { view.root.findAllByType(ConsoleButton).find(node => node.props.children === '生成只读差异')!.props.onClick(); });
  const fold = (path: string) => view.root.findByProps({ 'data-diff-folder': path });
  const rows = () => view.root.findAll(node => node.type === 'tr' && node.props['data-diff-path'] !== undefined)
    .map(node => node.props['data-diff-path']);
  assert.equal(fold('海岸/原图').props['aria-expanded'], true);
  assert.equal(fold('海岸/成片').props['aria-expanded'], false);
  assert.deepEqual(rows(), ['海岸/原图/1.jpg', '海岸/原图/2.jpg', '海岸/原图/3.jpg']);
  act(() => view.root.findByProps({ 'aria-label': '海岸/原图下一页' }).props.onClick());
  assert.deepEqual(rows(), ['海岸/原图/4.jpg', '海岸/原图/5.jpg', '海岸/原图/6.jpg']);
  act(() => fold('海岸/原图').props.onClick());
  assert.deepEqual(rows(), []);
  act(() => fold('海岸/原图').props.onClick());
  assert.equal(rows()[0], '海岸/原图/4.jpg');
  act(() => view.root.findByProps({ 'data-diff-filter': 'only_b' }).props.onClick());
  assert.deepEqual(rows(), ['海岸/成片/frame.jpg']);
  act(() => view.root.findByProps({ 'aria-label': '其他筛选' }).props.onChange({ target: { value: 'unverified' } }));
  assert.equal(fold('').props['aria-expanded'], true);
  await act(async () => { view.root.findAllByType('button').find(node => node.props['aria-label'] === 'SHA256 校验 根文件.jpg')!.props.onClick({ currentTarget: null }); });
  assert.deepEqual(verify.mock.calls[0].arguments[0], { root_a: '/data/A', root_b: '/data/B', relative_path: '根文件.jpg' });
  assert.equal(fold('').props['aria-expanded'], true);
  assert.deepEqual(rows(), ['根文件.jpg']);
  assert.match(JSON.stringify(view.toJSON()), /本次已校验 1 项/);
  assert.match(JSON.stringify(view.toJSON()), /SHA256 不同/);
  assert.equal(view.root.findAllByType('button').filter(node => node.props['aria-label'] === 'SHA256 校验 根文件.jpg').length, 0);
  act(() => view.root.findByProps({ 'data-diff-filter': 'differences' }).props.onClick());
  assert.ok(fold(''));
  act(() => view.root.findByProps({ 'aria-label': '其他筛选' }).props.onChange({ target: { value: 'unverified' } }));
  assert.deepEqual(rows(), []);
  assert.equal(call.mock.callCount(), 1);
});

/** Use the actual settings route and seed its read-only server responses. */
async function openSettings(t: TestContext, path: string, pikpak = false, role = 'admin') {
  t.mock.method(authApi, 'getMe', async () => ({ id: 1, username: 'demo', role }));
  const documentBefore = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  client.setQueryData(['settings'], { allowed_roots: [] });
  client.setQueryData(['cloud-files', 'configuration'], { pikpak: { enabled: pikpak } });
  client.setQueryData(['dataLifecyclePolicy'], { audit_retention_days: 30, updated_at: null });
  client.setQueryData(['auditRetentionPreview'], previewWithCount(1));
  client.setQueryData(['quarantineRetentionPolicy'], { quarantine_retention_days: 90 });
  client.setQueryData(['resourcePolicy'], {
    id: 1, scan_threads: 2, hash_threads: 2, io_limit: 'normal', job_priority: 'normal',
    active_window_enabled: true, active_window_start: '01:00', active_window_end: '07:00',
    active_window_timezone: 'Asia/Seoul', outside_window_mode: 'limited', revision: 1, updated_at: null,
    effective_now: { profile: 'full', resource_jobs_admitted: true, effective_thread_cap: 2 },
  });
  client.setQueryData(['activeSessions'], { sessions: [] });
  t.mock.method(dataLifecycleApi, 'getPolicy', async () => ({ audit_retention_days: 30, updated_at: null }));
  let navigate!: NavigateFunction;
  /** Expose browser history operations while preserving the real settings component. */
  function HistoryProbe() {
    navigate = useNavigate();
    return null;
  }
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    client.clear();
    if (documentBefore) Object.defineProperty(globalThis, 'document', documentBefore);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/settings', path]}>
      <QueryClientProvider client={client}><ConsoleToastProvider><AuthProvider>
        <HistoryProbe /><SettingsPage />
      </AuthProvider></ConsoleToastProvider></QueryClientProvider>
    </MemoryRouter>);
  });
  return { view, client, goBack: () => act(() => navigate(-1)) };
}

const normalPik: PikLimits = { tasks: 2, files: 4, streams: 2, auto: true, revision: 1 };
const pikKey = ['pikpak', 'limits'] as const;

async function waitForPik(check: () => boolean) {
  for (let i = 0; i < 50 && !check(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  assert.ok(check());
}

async function openPik(t: TestContext, read: () => Promise<PikLimits>) {
  t.mock.method(pikpakApi, 'limits', read);
  const { view, client } = await openSettings(t, '/settings#pikpak', true);
  await waitForPik(() => view.root.findAllByProps({ 'aria-label': '增加同时下载的文件' }).length > 0);
  const input = (label: string) => view.root.findAllByType('input').find(node => node.props['aria-label'] === label)!;
  const button = (label: string) => view.root.findAllByType(ConsoleButton).find(node => node.props.children === label);
  const text = () => JSON.stringify(view.toJSON());
  return { view, client, input, button, text };
}

test('non-admins never see PikPak limits or request them, even on a direct link', async t => {
  const limits = t.mock.method(pikpakApi, 'limits', async () => normalPik);
  const { view } = await openSettings(t, '/settings#pikpak', true, 'member');
  assert.equal(view.root.findAllByProps({ id: 'settings-tab-pikpak' }).length, 0);
  assert.equal(limits.mock.callCount(), 0);
});

test('an unconfigured provider has no download controls or limits query', async t => {
  const limits = t.mock.method(pikpakApi, 'limits', async () => normalPik);
  const { view } = await openSettings(t, '/settings#pikpak');
  assert.equal(view.root.findAllByProps({ id: 'settings-tab-pikpak' }).length, 0);
  assert.equal(limits.mock.callCount(), 0);
});

test('switching settings tabs and refreshing the policy preserve dirty inputs', async t => {
  const { view, input, button, client } = await openPik(t, async () => normalPik);
  const select = (tab: string) => act(() => view.root.findByProps({ id: 'settings-tab-' + tab }).props.onClick());
  act(() => input('同时下载的文件').props.onChange({ target: { value: '6' } }));
  select('resources');
  client.setQueryData(pikKey, { ...normalPik, files: 5, revision: 2 });
  select('pikpak');
  assert.equal(input('同时下载的文件').props.value, '6');
  assert.equal(button('保存设置')?.props.disabled, true);
  act(() => button('取消修改')!.props.onClick());
  assert.equal(input('同时下载的文件').props.value, '5');
});

test('PikPak bounds, defaults and changed files are saved once and invalidate the transfer list', async t => {
  let current = { ...normalPik };
  const save = t.mock.method(pikpakApi, 'saveLimits', async (next: PikLimits) => {
    current = { ...next, revision: next.revision + 1 };
    return current;
  });
  const { view, client, input, button, text } = await openPik(t, async () => current);
  assert.equal(view.root.findByProps({ id: 'settings-tab-pikpak' }).props['aria-selected'], true);
  const set = (label: string, value: string) => act(() => input(label).props.onChange({ target: { value } }));
  assert.equal(button('保存设置')?.props.disabled, true);
  for (const [label, value] of [['同时下载的任务', '9'], ['同时下载的文件', '17'], ['单个文件的连接数', '9'],
    ['同时下载的文件', '0'], ['单个文件的连接数', '1.5'], ['同时下载的任务', '']]) {
    set(label, value);
    assert.equal(input(label).props['aria-invalid'], true);
    assert.equal(button('保存设置')?.props.disabled, true);
    act(() => button('取消修改')!.props.onClick());
  }
  set('同时下载的任务', '6');
  assert.match(text(), /受文件上限限制/);
  act(() => view.root.findAllByType('button').find(node => node.props.className === 'parallel-back')!.props.onClick());
  assert.equal(input('同时下载的任务').props.value, '2');
  const plus = () => act(() => view.root.findByProps({ 'aria-label': '增加同时下载的文件' }).props.onClick());
  plus(); plus();
  act(() => input('自动降低并发').props.onChange({ target: { checked: false } }));
  assert.equal(view.root.findByProps({ className: 'parallel-cap' }).findByType('strong').children.join(''), '理论上限 12 条');
  assert.equal(save.mock.callCount(), 0);
  client.setQueryData(['cloud-files', 'transfers'], { items: [] });
  const click = button('保存设置')!.props.onClick;
  await act(async () => { click(); click(); });
  await waitForPik(() => text().includes('下载设置已保存'));
  assert.equal(save.mock.callCount(), 1);
  assert.deepEqual(save.mock.calls[0].arguments[0], { ...normalPik, files: 6, auto: false });
  assert.deepEqual(client.getQueryData(pikKey), current);
  assert.equal(client.getQueryState(['cloud-files', 'transfers'])?.isInvalidated, true);
});

test('failed saves and stale revisions keep the PikPak draft until the user reconciles it', async t => {
  let current = { ...normalPik };
  const save = t.mock.method(pikpakApi, 'saveLimits', async () => {
    if (current.revision === 1) throw { status: 502, message: '网络错误' };
    throw { status: 409, message: '设置已更改' };
  });
  const { input, button, text, client } = await openPik(t, async () => current);
  act(() => input('同时下载的文件').props.onChange({ target: { value: '6' } }));
  await act(async () => { button('保存设置')!.props.onClick(); });
  await waitForPik(() => text().includes('网络错误'));
  current = { ...current, files: 5, revision: 2 };
  await act(async () => { button('保存设置')!.props.onClick(); });
  await waitForPik(() => !!button('保留输入并继续') && !button('保留输入并继续')!.props.disabled);
  assert.equal(save.mock.callCount(), 2);
  assert.deepEqual(client.getQueryData(pikKey), current);
  assert.equal(input('同时下载的文件').props.value, '6');
  assert.equal(button('保存设置')?.props.disabled, true);
  act(() => button('保留输入并继续')!.props.onClick());
  assert.equal(button('保存设置')?.props.disabled, false);
  act(() => button('取消修改')!.props.onClick());
  assert.equal(input('同时下载的文件').props.value, '5');
});

/** Use different server counts to distinguish an obsolete result from the latest one. */
function previewWithCount(deleteCount: number): AuditRetentionPreview {
  return { retention_days: 30, enabled: true, cutoff: null, total_count: 10, delete_count: deleteCount,
    keep_count: 10 - deleteCount, oldest_timestamp: null, newest_timestamp: null };
}

test('leaving retention via browser Back discards the outstanding cleanup confirmation', async t => {
  let complete!: (preview: AuditRetentionPreview) => void;
  t.mock.method(auditApi, 'getRetentionPreview', () => new Promise<AuditRetentionPreview>(resolve => { complete = resolve; }));
  const { view, goBack } = await openSettings(t, '/settings#retention');
  const apply = () => view.root.findAllByType(ConsoleButton).find(button => button.props.children === '查看清理预览')!;
  let pending!: Promise<void>;
  act(() => { pending = apply().props.onClick(); });
  assert.equal(apply().props.loading, true);
  goBack();
  await act(async () => { complete(previewWithCount(1)); await pending; });
  assert.equal(view.root.findByType(ConsoleConfirmDialog).props.open, false);
});

test('the safety tab offers ZSpace authorization to an administrator', async t => {
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    assert.equal(String(input), '/api/settings/zspace-authorization');
    return Response.json({ status: 'needs_login' });
  });
  const { view } = await openSettings(t, '/settings#safety');
  const buttons = () => view.root.findAllByType(ConsoleButton);
  for (let attempt = 0; attempt < 30 && !buttons().some(button => button.props.children === '连接极空间'); attempt++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  }
  assert.ok(buttons().some(button => button.props.children === '连接极空间'));
});

test('refreshing ZSpace status checks the actual connection and keeps reauthorization available', async t => {
  const requests: string[] = [];
  const replies = ['authorization_failed', 'unreachable', 'connected'];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push((init?.method ?? 'GET') + ' ' + url);
    if (url.endsWith('/check')) return Response.json({ status: replies.shift() });
    return Response.json({ status: 'authorized' });
  });
  const { view } = await openSettings(t, '/settings#safety');
  const buttons = () => view.root.findAllByType(ConsoleButton);
  for (let attempt = 0; attempt < 30 && !buttons().some(button => button.props.children === '重新授权'); attempt++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  }
  assert.deepEqual(requests, ['GET /api/settings/zspace-authorization']);
  for (const label of ['授权验证失败', '暂时无法连接', '连接正常']) {
    const refresh = buttons().find(button => button.props.children === '刷新状态')!;
    await act(async () => { await refresh.props.onClick(); });
    assert.match(JSON.stringify(view.toJSON()), new RegExp(label));
    assert.ok(buttons().some(button => button.props.children === '重新授权'));
  }
  assert.deepEqual(requests.slice(1), Array(3).fill('POST /api/settings/zspace-authorization/check'));
});

test('a discarded cleanup preview cannot clear the pending state of a later request', async t => {
  const queries: Array<(preview: AuditRetentionPreview) => void> = [];
  t.mock.method(auditApi, 'getRetentionPreview', () => new Promise<AuditRetentionPreview>(resolve => { queries.push(resolve); }));
  const { view } = await openSettings(t, '/settings#retention');
  const apply = () => view.root.findAllByType(ConsoleButton).find(button => button.props.children === '查看清理预览')!;
  const auditDialog = () => view.root.findAllByType(ConsoleConfirmDialog).find(dialog => dialog.props.danger)!;
  const switchTo = (tab: string) => act(() => view.root.findByProps({ id: 'settings-tab-' + tab }).props.onClick());
  act(() => { apply().props.onClick(); });
  switchTo('appearance');
  switchTo('retention');
  assert.equal(apply().props.loading, false);
  act(() => { apply().props.onClick(); });
  assert.equal(queries.length, 2);
  await act(async () => { queries[0](previewWithCount(1)); });
  assert.equal(apply().props.loading, true);
  assert.equal(auditDialog().props.open, false);
  await act(async () => { queries[1](previewWithCount(2)); });
  assert.equal(apply().props.loading, false);
  assert.equal(auditDialog().props.open, true);
  assert.match(renderToStaticMarkup(auditDialog().props.description), /预计清理 <strong[^>]*>2<\/strong>/);
});

test('database maintenance previews space and refreshes after a confirmed archive', async t => {
  const requests: string[] = [];
  let journalRows = 12;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(`${init?.method ?? 'GET'} ${input}`);
    if (String(input).endsWith('/archive')) {
      assert.deepEqual(JSON.parse(String(init?.body)), { kind: 'operation_journal' });
      journalRows = 0;
      return Response.json({ rows: 12, files: ['operation-journal-example.json.gz'] });
    }
    return Response.json({
      database: {
        database_bytes: 8000000, wal_bytes: 4000000, reusable_bytes: 1000000,
        estimated_reclaimable_bytes: 5000000, wal_retained_limit_bytes: 67108864, active_jobs: 0,
      },
      task_events: { jobs: 0, rows: 0 },
      operation_journal: { rows: journalRows },
      policy: { automatic: false, task_event_retention_days: 30, operation_journal_retention_days: 90 },
    });
  });
  const { view } = await openSettings(t, '/settings#database');
  const tabs = view.root.findAllByProps({ role: 'tab' });
  assert.deepEqual(tabs.map(tab => tab.props.id), [
    'settings-tab-appearance', 'settings-tab-safety', 'settings-tab-retention',
    'settings-tab-database', 'settings-tab-resources', 'settings-tab-sessions',
  ]);
  assert.equal(view.root.findByProps({ id: 'settings-tab-database' }).props['aria-selected'], true);
  assert.equal(view.root.findAllByProps({ id: 'retention' }).length, 0);
  const archiveButton = () => view.root.findAllByType(ConsoleButton)
    .find(button => button.props['aria-label'] === '归档一批操作流水');
  for (let attempt = 0; attempt < 30 && !archiveButton(); attempt++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  }
  assert.equal(archiveButton()?.props.disabled, false);
  act(() => archiveButton()!.props.onClick());
  const dialog = view.root.findAllByType(ConsoleConfirmDialog).find(candidate => !candidate.props.danger)!;
  assert.equal(dialog.props.open, true);
  assert.deepEqual(requests, ['GET /api/database-maintenance']);
  await act(async () => { dialog.props.onConfirm(); });
  for (let attempt = 0; attempt < 30 && !archiveButton()?.props.disabled; attempt++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  }
  assert.deepEqual(requests, [
    'GET /api/database-maintenance',
    'POST /api/database-maintenance/archive',
    'GET /api/database-maintenance',
  ]);
  assert.equal(archiveButton()?.props.disabled, true);
});

test('resource policy changes stay in the draft until saving and can be cancelled', async t => {
  const { view } = await openSettings(t, '/settings#resources');
  const cancel = () => view.root.findAllByType(ConsoleButton).find(button => button.props.children === '取消修改');
  const save = () => view.root.findAllByType(ConsoleButton).find(button => button.props.children === '保存资源策略');
  const scan = () => view.root.findAllByType('input').find(input => input.props['aria-label'] === '扫描线程上限');
  assert.equal(scan()?.props.value, 2);
  assert.equal(save()?.props.disabled, true);
  act(() => scan()?.props.onChange({ target: { value: '4' } }));
  assert.equal(scan()?.props.value, 4);
  assert.equal(save()?.props.disabled, false);
  act(() => cancel()?.props.onClick());
  assert.equal(scan()?.props.value, 2);
  assert.equal(save()?.props.disabled, true);
});

test('the enabled resource window renders its saved IANA time zone outside the common list', async t => {
  const { view } = await openSettings(t, '/settings#resources');
  const timeZone = view.root.findAllByType('select').find(select => select.props.value === 'Asia/Seoul');
  assert.ok(timeZone, 'the saved time zone is in the form');
  assert.ok(timeZone.findAllByType('option').some(option => option.props.value === 'Asia/Seoul'),
    'the saved time zone has a corresponding native option');
});


test('pasting a literal NAS path locates only the explicitly chosen live directory before confirmation', async t => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '', get body() { return this.activeElement; }, activeElement: {} } });
  const paths: string[] = [];
  const recent = t.mock.method(filesystemApi, 'recordRecent', async () => ({ items: [] }));
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  t.mock.method(filesystemApi, 'listRecent', async () => ({ items: [] }));
  t.mock.method(filesystemApi, 'listDirectory', async (path = '/data') => {
    paths.push(path);
    return { path, parent: '/data', allowed_roots: ['/data'], items: [], page: 1, page_size: 100, total: 0, has_more: false };
  });
  const match = (path: string) => ({ path, alias: 'SATA', root: '/data' });
  let finishSlow!: (response: Response) => void;
  let tries = 0;
  const fetches = t.mock.method(globalThis, 'fetch', async (url: string) => {
    const request = new URL(url, 'http://app.test');
    assert.equal(request.pathname, '/api/filesystem/resolve-directory');
    assert.equal(request.searchParams.get('scope'), '/data');
    const name = request.searchParams.get('path');
    if (name === 'old') return await new Promise<Response>(resolve => { finishSlow = resolve; });
    if (name === 'missing') return Response.json({ matches: [] });
    if (name === 'bad') return tries++ ? Response.json({ matches: [match('/data/again')] }) : Response.json({}, { status: 503 });
    return Response.json({ matches: [match('/data/一个'), match('/data/有空格 ')] });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const onConfirm = t.mock.fn();
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    client.clear();
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const inline = { rootPath: '/data' };
  await act(async () => {
    view = TestRenderer.create(<QueryClientProvider client={client}><ConsoleToastProvider>
      <DirectoryPickerModal open inline={inline} selectedValues="/data/old" onCancel={() => {}} onConfirm={onConfirm} />
    </ConsoleToastProvider></QueryClientProvider>);
  });
  const openPaste = () => act(() => view.root.findByProps({ id: 'nfc-directory-tab-paste' }).props.onClick());
  const input = (value: string) => act(() => view.root.findByProps({ 'aria-label': 'NAS 路径' }).props.onChange({ target: { value } }));
  const locate = () => view.root.findAllByType('button').find(button => button.props['aria-label'] === '定位目录')!;
  const wait = async (condition: () => boolean) => {
    const stop = Date.now() + 2200;
    while (!condition() && Date.now() < stop) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    assert.ok(condition());
  };
  openPaste();
  assert.equal(fetches.mock.callCount(), 0);
  input('old');
  await wait(() => Boolean(finishSlow));
  input('Else/有空格 ');
  await wait(() => view.root.findAllByType('input').some(node => node.props.type === 'radio'));
  assert.equal(locate().props.disabled, true);
  assert.equal(new URL(String(fetches.mock.calls.at(-1)!.arguments[0]), 'http://app.test').searchParams.get('path'), 'Else/有空格 ');
  await act(async () => finishSlow(Response.json({ matches: [match('/data/wrong')] })));
  assert.ok(!JSON.stringify(view.toJSON()).includes('/data/wrong'));
  act(() => view.root.findByProps({ type: 'radio', value: '/data/有空格 ' }).props.onChange());
  act(() => locate().props.onClick());
  await wait(() => paths.includes('/data/有空格 '));
  assert.equal(view.root.findByProps({ id: 'nfc-directory-tab-browser' }).props['aria-selected'], true);
  assert.equal(onConfirm.mock.callCount(), 0);
  assert.equal(recent.mock.callCount(), 0);
  openPaste();
  input('missing');
  await wait(() => JSON.stringify(view.toJSON()).includes('没有匹配的目录'));
  assert.equal(locate().props.disabled, true);
  input('bad');
  await wait(() => view.root.findAllByType('button').some(button => button.props['aria-label'] === '重试匹配路径'));
  act(() => view.root.findByProps({ 'aria-label': '重试匹配路径', type: 'button' }).props.onClick());
  await wait(() => locate().props.disabled === false);
  act(() => locate().props.onClick());
  await wait(() => paths.includes('/data/again'));
  assert.equal(onConfirm.mock.callCount(), 0);
  // The picker previously had /data/old selected. Only the user's subsequent confirm accepts the new directory.
  const confirm = () => view.root.findAllByType(ConsoleButton).find(button => button.props.children === '确认选择')!;
  await wait(() => !confirm().props.disabled);
  await act(async () => confirm().props.onClick());
  assert.equal(onConfirm.mock.calls[0].arguments[0], '/data/again');
});


test('ambiguous path choice must be confirmed again when the picker scope or account changes', async t => {
  const matches = [{ root: '/data/base', alias: 'SATA', path: '/data/base/one' },
    { root: '/data/base', alias: 'SATA', path: '/data/base/two' }];
  t.mock.method(filesystemApi, 'resolveDirectory', async () => ({ matches }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } });
  let current!: ReturnType<typeof usePastedDirectory>;
  function Probe({ scope, account }: { scope: string; account: string }) {
    current = usePastedDirectory(true, scope, account);
    return null;
  }
  const render = (scope: string, account: string) =>
    <QueryClientProvider client={client}><Probe scope={scope} account={account} /></QueryClientProvider>;
  const wait = async () => {
    for (let i = 0; current.matches.length !== 2 && i < 90; i++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    }
    assert.equal(current.matches.length, 2);
  };
  let view!: ReactTestRenderer;
  act(() => { view = TestRenderer.create(render('/data', 'a')); });
  t.after(() => { act(() => view.unmount()); client.clear(); });
  act(() => current.edit('photos'));
  await wait();
  act(() => current.choose(matches[0].path));
  assert.equal(current.match?.path, matches[0].path);
  act(() => view.update(render('/data/base', 'a')));
  await wait();
  assert.equal(current.match, undefined);
  act(() => current.choose(matches[0].path));
  act(() => view.update(render('/data/base', 'b')));
  await wait();
  assert.equal(current.match, undefined);
});
