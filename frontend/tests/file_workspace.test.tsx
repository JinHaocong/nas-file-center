import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import ReactDOM from 'react-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import { filesystemApi } from '../src/api/filesystem';
import { ConsoleSheet } from '../src/components/ui/ConsoleSheet';
import { MediaThumbnail } from '../src/components/ui/MediaThumbnail';
import { useMobileSheetDetents } from '../src/components/ui/useMobileSheetDetents';
import { DashboardPage } from '../src/pages/Dashboard';
import { useQuickLookSwipe } from '../src/pages/Dashboard/useQuickLookSwipe';
import { WorkspaceEntries } from '../src/pages/Dashboard/WorkspaceEntries';
import { WorkspaceQuickLook } from '../src/pages/Dashboard/WorkspaceQuickLook';

const root = '/development/library';
const album = root + '/照片 & 旅行 ';

/** Flush the filesystem query notifications without timers surviving the test. */
async function settle() {
  await new Promise(resolve => setTimeout(resolve, 15));
}

/** Wait for React Query to commit the directory listing after navigation. */
async function waitForRenderedFile(view: ReactTestRenderer, name: string) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (JSON.stringify(view.toJSON()).includes(name)) return;
    await act(settle);
  }
  assert.fail(`Expected the directory listing to render ${name}`);
}

test('the inspector copies literal container and NAS paths with feedback on the chosen format', async t => {
  const file = { name: ' 拍摄 #1 &.JPG ', path: album + '/ 拍摄 #1 &.JPG ', type: 'file' as const };
  const nas = 'SATA/照片 & 旅行 /' + file.name;
  const copied: string[] = [];
  const reads: string[] = [];
  let networkStatus = 200;
  let alias: string | null = nas;
  let denyClipboard = false;
  t.mock.method(filesystemApi, 'listDirectory', async () => ({
    path: album, items: [file], page: 1, page_size: 50, total: 1, has_more: false, allowed_roots: [root],
  }));
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const request = new URL(url, 'http://localhost');
    if (request.pathname !== '/api/filesystem/path-formats') return Response.json({});
    reads.push(request.searchParams.get('path')!);
    return Response.json(networkStatus === 200 ? { container_path: file.path, nas_path: alias } : { detail: '读取失败' },
      { status: networkStatus });
  });
  const originals = ['navigator', 'document', 'window'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (s: string) => {
    if (denyClipboard) throw new Error('denied');
    copied.push(s);
  } } } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: Object.assign(new EventTarget(), { title: '' }) });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 1440 }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    client.clear();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const url = '/dashboard?' + new URLSearchParams({ directory: album, selected: file.path });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={[url]}><QueryClientProvider client={client}>
      <DashboardPage /></QueryClientProvider></MemoryRouter>);
    await settle();
  });
  await waitForRenderedFile(view, file.name);
  const button = (label: string) => view.root.findByProps({ type: 'button', 'aria-label': label });
  await act(async () => { button('复制路径').props.onClick(); await settle(); });
  assert.deepEqual(copied, [file.path]);
  assert.deepEqual(reads, []);
  await act(async () => { button('选择路径格式').props.onClick(); await settle(); });
  await waitForRenderedFile(view, nas);
  assert.deepEqual(reads, [file.path]);
  await act(async () => { button('复制 NAS 路径').props.onClick(); await settle(); });
  assert.deepEqual(copied, [file.path, nas]);
  assert.equal(button('复制 NAS 路径').props['data-copied'], true);
  assert.ok(!button('复制容器路径').props['data-copied']);
  await act(async () => { button('复制容器路径').props.onClick(); await settle(); });
  assert.equal(button('复制容器路径').props['data-copied'], true);
  assert.ok(!button('复制 NAS 路径').props['data-copied']);
  assert.equal(copied.at(-1), file.path);
  denyClipboard = true;
  await act(async () => { button('复制 NAS 路径').props.onClick(); await settle(); });
  assert.ok(!button('复制 NAS 路径').props['data-copied']);
  assert.match(JSON.stringify(view.toJSON()), /复制失败/);
  networkStatus = 503;
  await act(async () => { await client.invalidateQueries({ queryKey: ['filesystem', 'path-formats'] }); await settle(); });
  assert.equal(view.root.findAllByProps({ type: 'button', 'aria-label': '复制 NAS 路径' }).length, 0);
  networkStatus = 200;
  alias = null;
  await act(async () => { button('重试读取路径格式').props.onClick(); await settle(); });
  assert.match(JSON.stringify(view.toJSON()), /未配置 NAS 路径映射/);
  assert.ok(button('复制容器路径'));
});

test('mobile file details opens a resizable sheet for the selected item', async t => {
  const photo = { name: '海岸公路.jpg', path: root + '/海岸公路.jpg', type: 'file' as const };
  t.mock.method(filesystemApi, 'listDirectory', async () => ({
    path: root, items: [photo], page: 1, page_size: 50, total: 1, has_more: false, allowed_roots: [root],
  }));
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 390 }) });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    query.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  const address = '/dashboard?' + new URLSearchParams({ directory: root, selected: photo.path });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={[address]}>
      <QueryClientProvider client={query}><DashboardPage /></QueryClientProvider>
    </MemoryRouter>);
    await settle();
  });
  await act(settle);
  act(() => view.root.findByProps({ 'aria-label': '详情', type: 'button' }).props.onClick());
  const sheet = view.root.findAllByType(ConsoleSheet).find(node => node.props.title === '文件详情');
  assert.ok(sheet?.props.open, 'open the details for the current file');
  assert.equal(sheet?.props.mobileDetents, true, 'file details enables the half- and full-height views');
  assert.ok(sheet?.props.mobileBackdrop, 'a half-height inspector keeps the selected file visible in the workbench context');
});

test('mobile sheet follows its handle, snaps by drag direction, and reopens at half height', () => {
  function Sheet({ open }: { open: boolean }) {
    const { full, sheet, handle } = useMobileSheetDetents(open);
    return <div ref={sheet}><button aria-expanded={full} {...handle}>调整抽屉高度</button></div>;
  }
  const style = new Map<string, string>();
  const captured = new Set<number>();
  let renderedHeight = 390;
  const panel = {
    style: { setProperty: (name: string, value: string) => style.set(name, value), removeProperty: (name: string) => style.delete(name) },
    getBoundingClientRect: () => ({ height: renderedHeight }),
    setAttribute() {},
    removeAttribute() {},
  };
  const pointer = (clientY: number) => ({
    pointerId: 1, isPrimary: true, button: 0, clientY,
    currentTarget: { setPointerCapture: (id: number) => captured.add(id) },
  });
  let view!: ReactTestRenderer;
  act(() => { view = TestRenderer.create(<Sheet open />, { createNodeMock: () => panel }); });
  const handle = () => view.root.findByType('button').props;
  act(() => handle().onPointerDown(pointer(350)));
  act(() => handle().onPointerMove(pointer(200)));
  assert.equal(captured.has(1), true);
  assert.equal(style.get('--nfc-sheet-drag-height'), '540px');
  act(() => handle().onPointerUp(pointer(200)));
  act(() => handle().onClick({ detail: 1 }));
  assert.equal(handle()['aria-expanded'], true);
  assert.equal(style.has('--nfc-sheet-drag-height'), false);

  renderedHeight = 733;
  act(() => handle().onPointerDown(pointer(18)));
  act(() => handle().onPointerMove(pointer(167)));
  act(() => handle().onPointerCancel(pointer(167)));
  assert.equal(handle()['aria-expanded'], true);
  assert.equal(style.has('--nfc-sheet-drag-height'), false);

  act(() => handle().onPointerDown(pointer(18)));
  act(() => handle().onPointerUp(pointer(167)));
  act(() => handle().onClick({ detail: 1 }));
  assert.equal(handle()['aria-expanded'], false);
  act(() => handle().onClick({ detail: 0 }));
  assert.equal(handle()['aria-expanded'], true);
  act(() => view.update(<Sheet open={false} />));
  assert.equal(handle()['aria-expanded'], true);
  act(() => view.update(<Sheet open />));
  assert.equal(handle()['aria-expanded'], false);
  act(() => view.unmount());
});

test('keyboard browsing follows the rendered rows and only opens quick look for eligible files', () => {
  const folder = { path: album, name: '照片', type: 'directory' as const };
  const photo = { path: root + '/DSC_0431.JPG', name: 'DSC_0431.JPG', type: 'file' as const };
  const document = { path: root + '/说明.txt', name: '说明.txt', type: 'file' as const };
  const focused: string[] = [];
  const selected: string[] = [];
  const opened: string[] = [];
  const nodes = [folder, photo, document].map(entry => ({ dataset: { workspaceEntry: entry.path }, disabled: false,
    focus: () => focused.push(entry.path), scrollIntoView() {}, closest: () => ({ querySelectorAll: () => nodes }) }));
  const view = TestRenderer.create(<WorkspaceEntries entries={[photo, folder, document]} list pending={false}
    selectedPath={photo.path} selectedRef={React.createRef()} openOnClick={false} quickLookEnabled
    onOpen={() => {}} onInspect={() => {}} onSelect={entry => selected.push(entry.path)}
    onQuickLook={entry => opened.push(entry.path)} />);
  const key = (row: typeof photo | typeof folder, value: string, index: number) =>
    view.root.findByProps({ title: row.path, type: 'button' }).props.onKeyDown({
      key: value, preventDefault() {}, currentTarget: nodes[index],
    });
  key(photo, 'ArrowUp', 1);
  key(folder, 'ArrowDown', 0);
  key(photo, ' ', 1);
  key(document, ' ', 2);
  assert.deepEqual(selected, [folder.path, photo.path]);
  assert.deepEqual(focused, selected);
  assert.deepEqual(opened, [photo.path]);
  view.unmount();
});

test('holding a decoded image previews it until release without activating the row or its context menu', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.mock.method(ReactDOM, 'createPortal', (child: unknown) => child);
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { body: {} } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const photo = { name: '岸边·春日.jpg', path: `${album}/岸边·春日.jpg`, type: 'file' as const };
  const menu = t.mock.fn(), open = t.mock.fn();
  const trigger = { isConnected: true, dataset: { workspaceEntry: photo.path }, removeAttribute() {} };
  const thumb = { querySelector: () => ({ naturalWidth: 380, currentSrc: 'blob:thumb' }) };
  const press = { target: { closest: () => thumb }, currentTarget: trigger, pointerId: 1, isPrimary: true,
    clientX: 56, clientY: 430, pointerType: 'touch', button: 0, detail: 1 };
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  act(() => {
    view = TestRenderer.create(<WorkspaceEntries entries={[photo]} list pending={false}
      selectedPath={null} selectedRef={React.createRef()} openOnClick quickLookEnabled
      onOpen={() => {}} onInspect={() => {}} onSelect={() => {}} onMenu={menu} onQuickLook={open} />);
  });
  const row = () => view.root.findByProps({ 'data-workspace-entry': photo.path }).props;
  const previews = () => view.root.findAllByProps({ className: 'paper-held-image' });
  act(() => { row().onPointerDown(press); t.mock.timers.tick(315); });
  assert.equal(previews().length, 1);
  assert.equal(previews()[0].findByType(MediaThumbnail).props.comparison, true);
  act(() => { row().onPointerUp(press); row().onClick(press); });
  assert.equal(previews().length, 0);
  assert.equal(open.mock.calls.length, 0);
  act(() => {
    row().onPointerDown(press);
    row().onPointerMove({ ...press, clientY: 455 });
    t.mock.timers.tick(420);
  });
  assert.equal(previews().length, 0);
  assert.equal(menu.mock.calls.length, 0);
  act(() => { row().onPointerDown(press); row().onPointerUp(press); row().onClick(press); });
  assert.equal(open.mock.calls.length, 1);
  act(() => {
    row().onPointerDown({ ...press, target: { closest: () => null } });
    t.mock.timers.tick(346);
  });
  assert.equal(menu.mock.calls.length, 1);
});

test('file workspace opens directories deliberately and Back restores the parent selection', async t => {
  t.mock.method(filesystemApi, 'listDirectory', async (path?: string) => ({
    path: path ?? root, parent: path === album ? root : null,
    items: path === album ? [{ name: '封面.jpg', path: album + '/封面.jpg', type: 'file' as const }]
      : [{ name: '照片 & 旅行 ', path: album, type: 'directory' as const }],
    page: 1, page_size: 50, total: 1, has_more: false, allowed_roots: [root],
  }));
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  t.mock.method(filesystemApi, 'listRecent', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 1440 }) });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function History() {
    const location = useLocation();
    const navigate = useNavigate();
    return <><output>{location.search}</output><button onClick={() => navigate(-1)}>返回</button></>;
  }
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view.unmount());
    query.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/dashboard']}>
      <QueryClientProvider client={query}><DashboardPage /><History /></QueryClientProvider>
    </MemoryRouter>);
    await settle();
  });
  await act(settle);

  const params = () => new URLSearchParams(view.root.findByType('output').children.join(''));
  const entry = () => view.root.findByProps({ title: album, type: 'button' });
  const workspaceWindow = view.root.findByProps({ className: 'nfc-file-workspace-window' });
  const center = workspaceWindow.findByProps({ 'aria-label': '当前目录' });
  assert.equal(center.findByProps({ 'aria-label': '文件空间工具' }).type, 'div');
  assert.ok(center.findAllByType('h2').some(node => node.children.join('') === '文件清单'));
  assert.equal(workspaceWindow.findByProps({ 'aria-label': '文件列表' }).type, 'div');
  assert.equal(view.root.findByType('h1').children.join(''), '文件空间');
  assert.equal(view.root.findByProps({ 'aria-label': '列表视图', type: 'button' }).props['aria-pressed'], true);
  await act(async () => { view.root.findByProps({ 'aria-label': '网格视图', type: 'button' }).props.onClick(); });
  assert.equal(view.root.findByProps({ 'aria-label': '网格视图', type: 'button' }).props['aria-pressed'], true);
  await act(async () => { entry().props.onClick(); await settle(); });
  assert.equal(params().get('selected'), album);
  assert.equal(params().get('directory'), null);
  const inspector = view.root.findByProps({ 'aria-label': '目录详情', className: 'nfc-file-workspace-inspector' });
  assert.deepEqual(inspector.findByType(MediaThumbnail).props, { path: album, kind: 'directory', size: 'cover' });

  act(() => entry().props.onDoubleClick());
  assert.equal(params().get('directory'), album);
  await waitForRenderedFile(view, '封面.jpg');

  const back = view.root.findAllByType('button').find(button => button.children.join('') === '返回');
  assert.ok(back);
  await act(async () => { back.props.onClick(); await settle(); });
  assert.equal(params().get('selected'), album);
  assert.equal(entry().props['aria-pressed'], true);
});

test('reading another page keeps pagination mounted without enabling old entries', async t => {
  let resolveNext!: () => void;
  const nextPage = new Promise<void>(resolve => { resolveNext = resolve; });
  t.mock.method(filesystemApi, 'listDirectory', async (_path: string | undefined, _directoriesOnly: boolean, page: number) => {
    if (page === 2) await nextPage;
    const name = page === 2 ? '第二页.jpg' : '第一页.jpg';
    return { path: root, parent: null, items: [{ name, path: root + '/' + name, type: 'file' as const }],
      page, page_size: 50, total: 120, has_more: true, allowed_roots: [root] };
  });
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 1440 }) });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    resolveNext();
    act(() => view.unmount());
    query.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/dashboard']}>
      <QueryClientProvider client={query}><DashboardPage /></QueryClientProvider>
    </MemoryRouter>);
    await settle();
  });
  await act(settle);
  const paginator = view.root.findByProps({ 'aria-label': '列表分页' });
  await act(async () => { paginator.findByProps({ 'aria-label': '下一页' }).props.onClick(); await settle(); });
  assert.equal(view.root.findByProps({ 'aria-label': '列表分页' }), paginator);
  assert.equal(view.root.findByProps({ title: root + '/第一页.jpg', type: 'button' }).props.disabled, true);
  await act(async () => { resolveNext(); await settle(); });
  assert.equal(view.root.findByProps({ 'aria-label': '列表分页' }), paginator);
  assert.equal(view.root.findByProps({ title: root + '/第二页.jpg', type: 'button' }).props.disabled, false);
});

for (const action of ['上一级', '浏览器后退', '读取子目录时后退'] as const) {
  test(`${action} restores the filtered parent page, focus and scroll after entering a folder by keyboard`, async t => {
    const file = { name: '原图.jpg', path: album + '/原图.jpg', type: 'file' as const };
    const folder = { name: '照片 & 旅行 ', path: album, type: 'directory' as const };
    let finishChild!: () => void;
    const pendingChild = new Promise<void>(resolve => { finishChild = resolve; });
    t.mock.method(filesystemApi, 'listDirectory', async (path?: string, _only?: boolean, page = 1, size = 50, filter = '') => {
      if (path === album && action === '读取子目录时后退') await pendingChild;
      return {
        path: path ?? root, parent: path === album ? root : null,
        items: path === album ? [file] : page === 2 && filter === '照片' ? [folder] : [],
        page, page_size: size, total: path === album ? 1 : 26, has_more: false, allowed_roots: [root],
      };
    });
    t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
    t.mock.method(filesystemApi, 'listRecent', async () => ({ items: [] }));
    t.mock.method(filesystemApi, 'directoryOverview', async () => ({
      overview: { images: 1, videos: 0, files: 1, total_bytes: 1 },
    }));
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 1440 }) });
    const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const scroller = { scrollTop: 0 };
    let focus = '';
    let view!: ReactTestRenderer;
    function History() {
      const location = useLocation();
      const navigate = useNavigate();
      return <><output>{location.search}</output><button onClick={() => navigate(-1)}>浏览器后退</button></>;
    }
    t.after(() => {
      finishChild();
      act(() => view?.unmount());
      query.clear();
      Reflect.deleteProperty(globalThis, 'document');
      Reflect.deleteProperty(globalThis, 'window');
    });
    await act(async () => {
      view = TestRenderer.create(<MemoryRouter initialEntries={['/dashboard?search=照片&page=2&size=25']}>
        <QueryClientProvider client={query}><DashboardPage /><History /></QueryClientProvider>
      </MemoryRouter>, { createNodeMock: element => {
        if (element.props['aria-label'] === '文件列表') return scroller;
        if (element.props['data-workspace-entry']) return {
          focus: () => { focus = element.props['data-workspace-entry']; }, scrollIntoView() {},
        };
        return null;
      } });
      await settle();
    });
    await waitForRenderedFile(view, '照片 & 旅行 ');
    scroller.scrollTop = 215;
    act(() => view.root.findByProps({ title: album, type: 'button' }).props.onKeyDown({
      key: 'Enter', preventDefault() {},
    }));
    if (action === '读取子目录时后退') {
      assert.equal(view.root.findByProps({ 'aria-label': '文件列表' }).props['aria-busy'], true);
    } else await waitForRenderedFile(view, file.name);
    if (action === '上一级') {
      const tools = view.root.findByProps({ 'aria-label': '文件空间工具' });
      act(() => tools.findByProps({ 'aria-label': '返回上一级', type: 'button' }).props.onClick());
    } else {
      act(() => view.root.findAllByType('button').find(node => node.children.join('') === '浏览器后退')!.props.onClick());
    }
    await act(settle);
    const params = new URLSearchParams(view.root.findByType('output').children.join(''));
    assert.equal(params.get('search'), '照片');
    assert.equal(params.get('page'), '2');
    assert.equal(params.get('size'), '25');
    const row = view.root.findByProps({ title: album, type: 'button' });
    assert.equal(row.props['aria-pressed'], true);
    const preview = view.root.findAllByType(Link).find(link => link.props.className === 'nfc-file-workspace-action');
    assert.equal(new URL(preview?.props.state.fileWorkspaceReturn, 'https://example.test').searchParams.get('selected'), album);
    assert.equal(focus, album);
    assert.equal(scroller.scrollTop, 215);
    assert.match(JSON.stringify(view.toJSON()), /已定位到/);
  });
}

test('returning from organizer restores the exact file workspace and its independent list position', async t => {
  const origin = '/dashboard?' + new URLSearchParams({ directory: root, search: '照片', selected: album });
  t.mock.method(filesystemApi, 'listDirectory', async () => ({
    path: root, parent: null, items: [{ name: '照片 & 旅行 ', path: album, type: 'directory' as const }],
    page: 1, page_size: 50, total: 1, has_more: false, allowed_roots: [root],
  }));
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 1440 }) });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let scroller: { scrollTop: number };
  let view!: ReactTestRenderer;
  function Organizer() {
    const location = useLocation();
    const navigate = useNavigate();
    return <button onClick={() => navigate(location.state.fileWorkspaceReturn, { state: { restoreFileWorkspace: true } })}>回到原位</button>;
  }
  t.after(() => {
    act(() => view.unmount());
    query.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={[origin]}>
      <QueryClientProvider client={query}><Routes>
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/batch" element={<Organizer />} />
      </Routes></QueryClientProvider>
    </MemoryRouter>, {
      createNodeMock: element => element.props.className === 'nfc-file-workspace-list-scroll'
        ? (scroller = { scrollTop: 0 }) : null,
    });
    await settle();
  });
  await act(settle);

  const launch = view.root.findAllByType(Link).find(link => link.props.className === 'nfc-file-workspace-action');
  assert.deepEqual(launch?.props.state, { fileWorkspaceReturn: origin });
  scroller!.scrollTop = 220;
  const anchor = launch!.findByType('a');
  await act(async () => {
    anchor.props.onClick({ button: 0, preventDefault() {} });
    await settle();
  });
  const resume = view.root.findAllByType('button').find(button => button.children.join('') === '回到原位');
  assert.ok(resume);
  await act(async () => { resume.props.onClick(); await settle(); });
  assert.equal(view.root.findByProps({ title: album, type: 'button' }).props['aria-pressed'], true);
  assert.equal(view.root.findByProps({ 'aria-label': '搜索当前目录' }).props.value, '照片');
  assert.equal(scroller!.scrollTop, 220);
});

test('the folder inspector uses the selected directory overview and skips unbounded root summaries', async t => {
  const paths: string[] = [];
  t.mock.method(filesystemApi, 'listDirectory', async () => ({
    path: root, parent: null, items: [{ name: '照片 & 旅行 ', path: album, type: 'directory' as const }],
    page: 1, page_size: 50, total: 1, has_more: false, allowed_roots: [root],
  }));
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  t.mock.method(filesystemApi, 'directoryOverview', async (path: string) => {
    paths.push(path);
    return { overview: { images: 268, videos: 2, files: 272, total_bytes: 3072 } };
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 1440 }) });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view.unmount());
    query.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/dashboard']}>
      <QueryClientProvider client={query}><DashboardPage /></QueryClientProvider>
    </MemoryRouter>);
    await settle();
  });
  await act(settle);
  assert.deepEqual(paths, []);
  await act(async () => { view.root.findByProps({ title: album, type: 'button' }).props.onClick(); await settle(); });
  await act(settle);
  assert.deepEqual(paths, [album]);
  const inspector = view.root.findByProps({ className: 'nfc-file-workspace-inspector' });
  const metrics = inspector.findByProps({ 'aria-label': '目录统计' });
  assert.deepEqual(metrics.findAllByType('dt').map(node => node.children.join('')), ['图片', '视频', '占用']);
  assert.deepEqual(metrics.findAllByType('dd').map(node => node.children.join('')), ['268 张', '2 个', '3.00 KB']);
  assert.ok(view.root.findByProps({ title: album, type: 'button' }).findAllByType('small')
    .some(node => node.children.join('') === '268 张图片 · 2 个视频'));
});

test('closing the desktop inspector leaves the list anchored and immediately hides its controls from keyboard navigation', async t => {
  const first = { name: 'DSC_0432.jpg', path: root + '/DSC_0432.jpg', type: 'file' as const };
  const second = { name: 'DSC_0434.jpg', path: root + '/DSC_0434.jpg', type: 'file' as const };
  t.mock.method(filesystemApi, 'listDirectory', async () => ({
    path: root, parent: null, items: [first, second], page: 1, page_size: 50, total: 2, has_more: false, allowed_roots: [root],
  }));
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  const media = Object.assign(new EventTarget(), { matches: false });
  const viewport = Object.assign(new EventTarget(), { innerWidth: 1440, matchMedia: () => media });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: viewport });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const scroller = { scrollTop: 220 };
  const focusHistory: string[] = [];
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view.unmount());
    query.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/dashboard?' + new URLSearchParams({ selected: first.path })]}>
      <QueryClientProvider client={query}><DashboardPage /></QueryClientProvider>
    </MemoryRouter>, {
      createNodeMock: element => {
        if (element.props['aria-label'] === '文件列表') return scroller;
        if (element.props['data-workspace-entry']) return { focus: () => focusHistory.push(element.props.title) };
        return null;
      },
    });
    await settle();
  });
  await act(settle);

  const inspection = () => view.root.findAllByType('aside').find(element => element.props['aria-label'] === '目录详情');
  const toolbar = view.root.findByProps({ 'aria-label': '文件空间工具' });
  const list = view.root.findByProps({ 'aria-label': '文件列表' });
  const row = (path: string) => view.root.findByProps({ title: path, type: 'button' });
  const initialInspector = inspection();
  assert.ok(initialInspector);
  const close = () => inspection()?.findAllByProps({ 'aria-label': '关闭目录详情' })[0];
  const toggle = (label: string) => toolbar.findByProps({ 'aria-label': label });
  act(() => close()?.props.onClick());
  assert.equal(inspection()?.props['aria-hidden'], true);
  assert.equal(inspection()?.props.inert, '');
  assert.equal(close()?.type, 'button');
  assert.equal(toggle('显示详情').props['aria-expanded'], false);
  assert.equal(row(first.path).props['aria-pressed'], true);
  assert.deepEqual(focusHistory, [first.path]);

  act(() => toggle('显示详情').props.onClick());
  assert.equal(inspection(), initialInspector);
  assert.equal(inspection()?.props.inert, undefined);
  const header = close();
  const detail = inspection()?.findByProps({ className: 'nfc-file-workspace-detail-body' });
  const cover = inspection()?.findByProps({ className: 'nfc-file-workspace-detail-cover' });
  act(() => row(second.path).props.onClick());
  assert.equal(close(), header);
  assert.equal(inspection()?.findByProps({ className: 'nfc-file-workspace-detail-body' }), detail);
  assert.equal(inspection()?.findByProps({ className: 'nfc-file-workspace-detail-cover' }), cover);
  assert.equal(row(second.path).props['aria-pressed'], true);
  assert.equal(inspection()?.findByType('h2').children.join(''), second.name);
  assert.equal(view.root.findByProps({ 'aria-label': '文件空间工具' }), toolbar);
  assert.equal(view.root.findByProps({ 'aria-label': '文件列表' }), list);
  assert.equal(scroller.scrollTop, 220);

  act(() => {
    media.matches = true;
    media.dispatchEvent(new Event('change'));
  });
  act(() => close()?.props.onClick());
  assert.equal(close(), undefined);
  assert.equal(row(second.path).props['aria-pressed'], true);
  assert.deepEqual(focusHistory, [first.path, second.path]);
});

test('file multi-select carries only checked regular files into rename and updates the selected byte count', async t => {
  const files = ['A.JPG', 'B.JPG', ' C & D.JPG '].map((name, index) => ({
    name, path: `${root}/${name}`, type: 'file' as const, size: (index + 1) * 1024,
  }));
  t.mock.method(filesystemApi, 'listDirectory', async () => ({
    path: root, items: [{ name: '子目录', path: `${root}/子目录`, type: 'directory' as const }, ...files],
    page: 1, page_size: 50, total: 4, has_more: false, allowed_roots: [root],
  }));
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 390 }) });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    query.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/dashboard']}>
      <QueryClientProvider client={query}><DashboardPage /></QueryClientProvider>
    </MemoryRouter>);
    await settle();
  });
  await act(settle);
  const toggleMode = (label: string) => view.root.findByProps({ type: 'button', 'aria-label': label });
  act(() => toggleMode('多选文件').props.onClick());
  const check = (name: string, shiftKey = false) => {
    const input = view.root.findByProps({ type: 'checkbox', 'aria-label': '选择 ' + name });
    act(() => input.props.onChange({ currentTarget: { checked: !input.props.checked }, nativeEvent: { shiftKey } }));
  };
  const rename = () => view.root.findByProps({ to: '/rename?mode=selected' });
  check(files[0].name);
  check(files[2].name, true);
  assert.equal(view.root.findAllByProps({ 'aria-label': '选择 子目录' }).length, 0);
  assert.deepEqual(rename().props.state.workspaceRename, {
    directory: root, paths: files.map(file => file.path), sizes: files.map(file => file.size),
  });
  assert.match(JSON.stringify(view.toJSON()), /6.00 KB/);
  check(files[1].name);
  assert.deepEqual(rename().props.state.workspaceRename.paths, [files[0].path, files[2].path]);
  assert.match(JSON.stringify(view.toJSON()), /4.00 KB/);
  const all = () => view.root.findByProps({ type: 'checkbox', 'aria-label': '全选本页文件' });
  act(() => all().props.onChange({ currentTarget: { checked: true } }));
  assert.equal(rename().props.state.workspaceRename.paths.length, 3);
  act(() => all().props.onChange({ currentTarget: { checked: false } }));
  assert.equal(view.root.findAllByProps({ to: '/rename?mode=selected' }).length, 0);
  act(() => toggleMode('退出多选').props.onClick());
  assert.ok(toggleMode('多选文件'));
});

test('directory refresh failure keeps checked files and offers an in-place retry before bulk rename', async t => {
  const file = { name: '拍摄记录.md', path: root + '/拍摄记录.md', type: 'file' as const };
  let failed = false;
  t.mock.method(filesystemApi, 'listDirectory', async () => {
    if (failed) throw new Error('目录暂时不可达');
    return { path: root, items: [file], page: 1, page_size: 50, total: 1, has_more: false, allowed_roots: [root] };
  });
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 390 }) });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    query.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/dashboard']}>
      <QueryClientProvider client={query}><DashboardPage /></QueryClientProvider>
    </MemoryRouter>);
  });
  await waitForRenderedFile(view, file.name);
  act(() => view.root.findByProps({ type: 'button', 'aria-label': '多选文件' }).props.onClick());
  const checkbox = () => view.root.findByProps({ type: 'checkbox', 'aria-label': '选择 ' + file.name });
  act(() => checkbox().props.onChange({ currentTarget: { checked: true }, nativeEvent: {} }));
  const list = view.root.findByProps({ 'aria-label': '文件列表' });
  failed = true;
  await act(async () => {
    await query.invalidateQueries({ queryKey: ['filesystem', 'workspace'] });
    await settle();
  });
  assert.equal(view.root.findByProps({ 'aria-label': '文件列表' }), list);
  assert.equal(checkbox().props.checked, true);
  assert.equal(checkbox().props.disabled, true);
  assert.equal(view.root.findAllByProps({ to: '/rename?mode=selected' }).length, 0);
  const title = view.root.findAllByType('strong').find(node => node.children.includes('目录刷新失败'));
  assert.ok(title);
  const retry = view.root.findByProps({ 'aria-label': '重试刷新目录', type: 'button' });
  failed = false;
  await act(async () => { await retry.props.onClick(); await settle(); });
  assert.equal(view.root.findAllByProps({ 'aria-label': '重试刷新目录' }).length, 0);
  assert.equal(checkbox().props.checked, true);
  assert.deepEqual(view.root.findByProps({ to: '/rename?mode=selected' }).props.state.workspaceRename.paths, [file.path]);
});

test('selection review removes only the chosen file, including off-page files, and keeps bulk actions in sync', async t => {
  const files = Array.from({ length: 51 }, (_, i) => ({
    name: `photo ${i}.jpg`, path: `${root}/photo ${i}.jpg`, type: 'file' as const, size: i === 50 ? null : 1024,
  }));
  t.mock.method(filesystemApi, 'listDirectory', async (_p?: string, _d?: boolean, page = 1) => ({
    path: root, items: files.slice((page - 1) * 50, page * 50), page, page_size: 50, total: 51,
    has_more: page === 1, allowed_roots: [root],
  }));
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: Object.assign(new EventTarget(), { title: '' }) });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 1280 }) });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount()); query.clear();
    Reflect.deleteProperty(globalThis, 'document'); Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/dashboard?directory=' + encodeURIComponent(root)]}>
      <QueryClientProvider client={query}><DashboardPage /></QueryClientProvider></MemoryRouter>);
    await settle();
  });
  await waitForRenderedFile(view, files[0].name);
  const click = (name: string) => act(() => view.root.findByProps({ 'aria-label': name, type: 'button' }).props.onClick());
  click('多选文件');
  act(() => view.root.findByProps({ 'aria-label': '全选本页文件', type: 'checkbox' }).props.onChange({ currentTarget: { checked: true } }));
  click('下一页');
  await waitForRenderedFile(view, files[50].name);
  act(() => view.root.findByProps({ 'aria-label': '选择 ' + files[50].name }).props
    .onChange({ currentTarget: { checked: true }, nativeEvent: {} }));
  click('核对已选文件');
  const tray = () => view.root.findByProps({ role: 'region', 'aria-label': '所选文件' });
  const remove = (name: string) => act(() => tray().findByProps({ type: 'button', 'aria-label': '从选择中移除 ' + name }).props.onClick());
  const rename = () => view.root.findByProps({ to: '/rename?mode=selected' }).props.state.workspaceRename.paths;
  assert.ok(tray().findAllByType('button').filter(node => node.props['aria-label']?.startsWith('从选择中移除')).length < 51);
  assert.match(JSON.stringify(view.toJSON()), /50.00 KB · 1 项大小未知/);
  remove(files[7].name);
  assert.equal(rename().length, 50);
  assert.ok(!rename().includes(files[7].path));
  click('撤销取消选择');
  assert.deepEqual(rename(), files.map(file => file.path), 'undo puts an off-page file back at its original position');
  remove(files[0].name);
  click('显示更多所选文件');
  remove(files[50].name);
  assert.equal(rename().length, 49);
  assert.ok(!view.root.findByProps({ type: 'checkbox', 'aria-label': '选择 ' + files[50].name }).props.checked);
  click('撤销取消选择');
  assert.deepEqual(rename(), files.slice(1).map(file => file.path), 'only the most recent removal is restored');
  assert.match(JSON.stringify(view.toJSON()), /49.00 KB · 1 项大小未知/);
  remove(files[50].name);
  click('收起所选文件');
  assert.equal(view.root.findAllByProps({ role: 'region', 'aria-label': '所选文件' }).length, 0);
  assert.match(JSON.stringify(view.toJSON()), /49.00 KB/);
  // The final pick can be recovered from the still-open tray even at zero selections.
  click('退出多选');
  click('多选文件');
  act(() => view.root.findByProps({ 'aria-label': '选择 ' + files[50].name }).props
    .onChange({ currentTarget: { checked: true }, nativeEvent: {} }));
  click('核对已选文件');
  remove(files[50].name);
  assert.equal(view.root.findAllByProps({ to: '/rename?mode=selected' }).length, 0);
  click('撤销取消选择');
  assert.deepEqual(rename(), [files[50].path]);
  remove(files[50].name);
  files[50] = { ...files[50], size: 2048 };
  await act(async () => { await query.invalidateQueries({ queryKey: ['filesystem', 'workspace'] }); await settle(); });
  assert.equal(view.root.findAllByProps({ type: 'button', 'aria-label': '撤销取消选择' }).length, 0,
    'a refreshed source can invalidate a removal even when nothing else is checked');
});

test('picks made in quick look join the file list selection and survive closing and reopening', async t => {
  const photos = ['A.jpg', 'B.jpg', 'C.jpg'].map(name => ({ name, path: `${root}/${name}`, type: 'file' as const, size: 100 }));
  t.mock.method(filesystemApi, 'listDirectory', async () => ({
    path: root, items: photos, page: 1, page_size: 50, total: 3, has_more: false, allowed_roots: [root],
  }));
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 390 }) });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    query.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/dashboard']}>
      <QueryClientProvider client={query}><DashboardPage /></QueryClientProvider>
    </MemoryRouter>);
    await settle();
  });
  await waitForRenderedFile(view, 'A.jpg');
  const viewer = () => view.root.findByType(WorkspaceQuickLook).props;
  const selectedPaths = () => view.root.findByProps({ to: '/rename?mode=selected' }).props.state.workspaceRename.paths;
  act(() => view.root.findByProps({ 'data-workspace-entry': photos[0].path }).props.onClick({}));
  assert.equal(viewer().path, photos[0].path);
  assert.equal(typeof viewer().onTogglePick, 'function', 'the viewer can start a file-space selection');
  act(() => viewer().onTogglePick(photos[0]));
  act(() => viewer().onSelect(photos[1]));
  act(() => viewer().onTogglePick(photos[1]));
  act(() => viewer().onClose());
  assert.deepEqual(selectedPaths(), [photos[0].path, photos[1].path]);
  act(() => view.root.findByProps({ type: 'button', 'aria-label': '快速查看 A.jpg' }).props.onClick());
  assert.equal(viewer().path, photos[0].path);
  assert.equal(viewer().pickedFiles.size, 2);
  act(() => viewer().onTogglePick(photos[0]));
  act(() => viewer().onClose());
  assert.deepEqual(selectedPaths(), [photos[1].path]);
  act(() => view.root.findByProps({ type: 'button', 'aria-label': '快速查看所选文件' }).props.onClick());
  assert.equal(viewer().path, photos[1].path, 'resume at a checked media file on this page');
  assert.equal(viewer().pickedOnly, true);
  assert.deepEqual(viewer().entries, [photos[1]]);
  act(() => viewer().onScope(false));
  assert.deepEqual(viewer().entries, photos);
  act(() => viewer().onSelect(photos[2]));
  act(() => viewer().onTogglePick(photos[2]));
  act(() => viewer().onScope(true));
  assert.deepEqual(viewer().entries, photos.slice(1));
  assert.equal(viewer().path, photos[2].path);
  // A refreshed list can supply a different object for the same literal path.
  act(() => viewer().onTogglePick({ ...photos[2] }));
  assert.equal(viewer().path, photos[1].path);
  assert.deepEqual(viewer().entries, [photos[1]]);
  act(() => viewer().onTogglePick({ ...photos[1] }));
  assert.equal(viewer().pickedOnly, false, 'empty selections stay in the viewer on the same image');
  assert.equal(viewer().path, photos[1].path);
  assert.deepEqual(viewer().entries, photos);
  assert.equal(viewer().pickedCount, 0);
});

test('checked files survive pagination and an explicit rename return, and a changed type drops out on refresh', async t => {
  const first = { name: '第一页.jpg', path: `${root}/第一页.jpg`, type: 'file' as const, size: 1024 };
  const second = { name: '第二页.jpg', path: `${root}/第二页.jpg`, type: 'file' as const, size: 2048 };
  let replaced = false;
  t.mock.method(filesystemApi, 'listDirectory', async (_path?: string, _directories?: boolean, page = 1) => ({
    path: root, items: [page === 1 ? first : replaced ? { ...second, type: 'directory' as const } : second],
    page, page_size: 50, total: 51, has_more: page === 1, allowed_roots: [root],
  }));
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 390 }) });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    query.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  function ReturnFromRename() {
    const { state } = useLocation();
    return <Link to={state.fileWorkspaceReturn} state={{ restoreFileWorkspace: true }}>返回文件空间</Link>;
  }
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/dashboard?directory=' + encodeURIComponent(root)]}>
      <QueryClientProvider client={query}><Routes><Route path="dashboard" element={<DashboardPage />} />
        <Route path="rename" element={<ReturnFromRename />} /></Routes></QueryClientProvider>
    </MemoryRouter>);
    await settle();
  });
  await act(settle);
  act(() => view.root.findByProps({ type: 'button', 'aria-label': '多选文件' }).props.onClick());
  const check = (file: typeof first) => view.root.findByProps({ type: 'checkbox', 'aria-label': '选择 ' + file.name }).props
    .onChange({ currentTarget: { checked: true }, nativeEvent: {} });
  act(() => check(first));
  act(() => view.root.findByProps({ type: 'button', 'aria-label': '下一页' }).props.onClick());
  await waitForRenderedFile(view, second.name);
  act(() => check(second));
  const rename = () => view.root.findByProps({ to: '/rename?mode=selected' });
  assert.deepEqual(rename().props.state.workspaceRename.paths, [first.path, second.path]);
  const viewer = () => view.root.findByType(WorkspaceQuickLook).props;
  act(() => view.root.findByProps({ type: 'button', 'aria-label': '快速查看所选文件' }).props.onClick());
  assert.deepEqual(viewer().entries, [second], 'only verified media from the current page enters quick look');
  assert.equal(viewer().pickedCount, 1);
  assert.equal(viewer().pickedFiles.size, 2, 'the bulk action selection retains other pages');
  act(() => viewer().onClose());
  assert.deepEqual(rename().props.state.workspaceRename.paths, [first.path, second.path]);
  const click = (href: string) => view.root.findByProps({ href }).props.onClick({ button: 0, defaultPrevented: false, preventDefault() {} });
  act(() => click('/rename?mode=selected'));
  const back = view.root.findByType('a').props.href;
  act(() => click(back));
  await waitForRenderedFile(view, second.name);
  assert.deepEqual(rename().props.state.workspaceRename.paths, [first.path, second.path]);
  replaced = true;
  await act(async () => { await query.invalidateQueries({ queryKey: ['filesystem', 'workspace'] }); await settle(); });
  assert.deepEqual(rename().props.state.workspaceRename.paths, [first.path]);
});

test('breadcrumb sibling switcher loads only the opened parent and navigates to the exact sibling without stale page data', async t => {
  const month = root + '/Else/2611';
  const current = month + '/261123';
  const sibling = month + '/261122';
  const directory = (name: string) => ({ name, type: 'directory' as const, path: month + '/' + name });
  const calls: string[] = [];
  let pageTwoFails = true;
  t.mock.method(filesystemApi, 'listDirectory', async (path?: string, foldersOnly = true, page = 1, pageSize = 50) => {
    if (foldersOnly) {
      calls.push(`${path} ${page}`);
      if (page === 2 && pageTwoFails) throw new Error('temporarily offline');
      assert.equal(path, month);
      return { path, items: page === 1 ? [directory('261123')] : [directory('261122')],
        page, page_size: pageSize, total: pageSize + 1, has_more: page === 1, allowed_roots: [root] };
    }
    return { path: path ?? root, parent: month, items: [{ name: '当日素材-' + path?.slice(-2), path: path + '/素材', type: 'file' as const }],
      page, page_size: pageSize, total: 1, has_more: false, allowed_roots: [root] };
  });
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: Object.assign(new EventTarget(), { title: '' }) });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 390 }) });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount()); cache.clear();
    Reflect.deleteProperty(globalThis, 'document'); Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/dashboard?' + new URLSearchParams({ directory: current })]}>
      <QueryClientProvider client={cache}><DashboardPage /></QueryClientProvider></MemoryRouter>);
    await settle();
  });
  await waitForRenderedFile(view, '当日素材-23');
  assert.deepEqual(calls, [], 'closed siblings do not start a directory scan');
  const dayTrigger = view.root.findByProps({ type: 'button', 'aria-label': '切换 261123 的同级日期' });
  await act(async () => { dayTrigger.props.onClick(); await settle(); });
  await waitForRenderedFile(view, '同级目录下一页');
  const nav = view.root.findByProps({ role: 'group', 'aria-label': '同级日期' });
  assert.equal(nav.findByProps({ 'data-sibling-path': current }).props['aria-current'], 'true');
  assert.deepEqual(calls, [month + ' 1']);
  await act(async () => { nav.findByProps({ 'aria-label': '同级目录下一页' }).props.onClick(); await settle(); });
  await waitForRenderedFile(view, '重试读取同级目录');
  assert.equal(nav.findAllByProps({ 'data-sibling-path': current }).length, 0);
  pageTwoFails = false;
  await act(async () => { nav.findByProps({ 'aria-label': '重试读取同级目录' }).props.onClick(); await settle(); });
  await waitForRenderedFile(view, '11 月 22 日');
  act(() => nav.findByProps({ 'data-sibling-path': sibling }).props.onClick());
  await waitForRenderedFile(view, '当日素材-22');
  assert.equal(view.root.findAllByProps({ role: 'group', 'aria-label': '同级日期' }).length, 0);
  assert.deepEqual(calls, [month + ' 1', month + ' 2', month + ' 2']);
});

test('sibling navigation stays inside the nearest allowed root and keeps generic directory names literal', async t => {
  const subtree = root + '/归档资料';
  const work = subtree + '/山野短片';
  const next = subtree + '/海边 & 旅行 ';
  const reads: string[] = [];
  t.mock.method(filesystemApi, 'listDirectory', async (path: string, directoriesOnly: boolean) => {
    const rows = directoriesOnly ? [
      { name: '海边 & 旅行 ', path: next, type: 'directory' as const },
      { name: '不在当前层', path: root + '/不在当前层', type: 'directory' as const },
    ] : [{ name: path === next ? '海岸.jpg' : '树林.jpg', path: path + '/图.jpg', type: 'file' as const }];
    if (directoriesOnly) reads.push(path);
    return { path, items: rows, parent: path === subtree ? null : subtree, page: 1, page_size: 50,
      total: rows.length, has_more: false, allowed_roots: [root, subtree] };
  });
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: Object.assign(new EventTarget(), { title: '' }) });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 390 }) });
  let view!: ReactTestRenderer;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  t.after(() => {
    act(() => view?.unmount()); cache.clear();
    Reflect.deleteProperty(globalThis, 'document'); Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={['/dashboard?' + new URLSearchParams({ directory: work })]}>
      <QueryClientProvider client={cache}><DashboardPage /></QueryClientProvider></MemoryRouter>);
    await settle();
  });
  await waitForRenderedFile(view, '树林.jpg');
  const crumbs = view.root.findByProps({ 'aria-label': '目录位置' });
  assert.deepEqual(crumbs.findAllByType('button').filter(node => node.props['aria-controls'] || node.props['aria-expanded'] !== undefined)
    .map(node => node.props['aria-label']), ['切换 山野短片 的同级目录']);
  await act(async () => { crumbs.findByProps({ 'aria-label': '切换 山野短片 的同级目录' }).props.onClick(); await settle(); });
  await waitForRenderedFile(view, '海边 & 旅行 ');
  const menu = crumbs.findByProps({ role: 'group' });
  const options = menu.findAllByType('button').filter(node => node.props['data-sibling-path']);
  assert.deepEqual(options.map(option => option.props['data-sibling-path']), [next]);
  assert.deepEqual(reads, [subtree]);
  act(() => options[0].props.onClick());
  await waitForRenderedFile(view, '海岸.jpg');
  assert.equal(view.root.findByType('h1').children[0], '海边 & 旅行 ');
});

test('global search locates an exact off-page file, then removes cached rows on explicit access denial', async t => {
  const file = { name: ' 沿岸 #42 & 夕阳.jpg ', path: album + '/ 沿岸 #42 & 夕阳.jpg ', type: 'file' as const };
  const reads: (string | undefined)[] = [];
  let denied = false;
  t.mock.method(filesystemApi, 'listDirectory', async (_path?: string, _only?: boolean, _page?: number, _size?: number, search?: string) => {
    reads.push(search);
    if (denied) throw { status: 400, detail: { error: { code: 'DIRECTORY_OUT_OF_SCOPE', message: '无权访问' } } };
    return { path: album, items: search === file.name ? [file] : [], page: 1, page_size: 50,
      total: search ? 1 : 62, has_more: !search, allowed_roots: [root] };
  });
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  t.mock.method(filesystemApi, 'listRecent', async () => ({ items: [] }));
  t.mock.method(filesystemApi, 'directoryOverview', async () => ({ overview: null }));
  t.mock.method(filesystemApi, 'directoryRecentTask', async () => ({ task: null }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 1440 }) });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    query.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  const search = '?' + new URLSearchParams({ directory: album, selected: file.path });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={[{ pathname: '/dashboard', search, state: { fromIndexSearch: true } }]}>
      <QueryClientProvider client={query}><DashboardPage /></QueryClientProvider>
    </MemoryRouter>);
  });
  await waitForRenderedFile(view, '文件详情');
  assert.ok(reads.includes(file.name));
  assert.ok(view.root.findAllByType('h2').some(node => node.children.includes(file.name)));
  denied = true;
  await act(async () => { await query.invalidateQueries({ queryKey: ['filesystem', 'workspace'] }); await settle(); });
  assert.equal(view.root.findAllByProps({ 'data-workspace-entry': file.path }).length, 0);
  assert.equal(view.root.findAllByType('h2').some(node => node.children.includes(file.name)), false);
  assert.ok(view.root.findByProps({ to: '/settings#safety' }));
});

test('quick look resists the first edge, zooms at the tapped point and keeps the scale on rotation', t => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { querySelector: () => null } });
  const values = new Map<string, string>();
  const motions: number[] = [];
  const steps: number[] = [];
  const track = {
    dataset: {},
    animate: (_frames: unknown, { duration }: { duration: number }) => {
      motions.push(duration);
      return { cancel() {}, finished: Promise.resolve() };
    },
  };
  const surface = {
    style: {
      getPropertyValue: (key: string) => values.get(key),
      setProperty: (key: string, value: string) => values.set(key, value),
      removeProperty: (key: string) => values.delete(key),
    },
    dataset: {}, setPointerCapture() {}, closest: () => ({ style: {} }),
    querySelector: () => track, querySelectorAll: () => [track],
  };
  const pane = { dataset: { quickPane: 'active' }, getBoundingClientRect: () => ({ width: 400, height: 500, left: 0, top: 0 }) };
  function Viewer({ path, motion = true }: { path: string; motion?: boolean }) {
    const swipe = useQuickLookSwipe({ path, reference: '/pinned.jpg', motion, previous: false, next: true,
      onStep: direction => steps.push(direction), onDismiss: () => assert.fail('unexpected dismissal') });
    return <div ref={swipe.surface} data-percent={swipe.percent} {...swipe.handlers} />;
  }
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  act(() => { view = TestRenderer.create(<Viewer path="/first.jpg" />, { createNodeMock: () => surface }); });
  const node = () => view.root.findByType('div').props;
  const pointer = (kind: 'Down' | 'Move' | 'Up', clientX: number) => act(() => {
    node()['onPointer' + kind]({ type: 'pointer' + kind.toLowerCase(), currentTarget: surface,
      target: { closest: () => pane }, pointerId: 1, button: 0, clientX, clientY: 250 });
  });
  pointer('Down', 20);
  pointer('Move', 390);
  const edgeOffset = parseFloat(values.get('--look-offset')!);
  assert.ok(edgeOffset > 0 && edgeOffset < 54);
  pointer('Up', 390);
  assert.equal(values.has('--look-offset'), false);
  assert.equal(motions.length, 1, 'edge drag springs back without changing the current photo');
  assert.deepEqual(steps, []);
  function doubleTap() {
    for (let i = 0; i < 2; i++) { pointer('Down', 100); pointer('Up', 100); }
  }
  doubleTap();
  assert.equal(node()['data-percent'], 200);
  assert.equal(values.get('--look-transform'), 'translate(25%, 0%) scale(2)');
  act(() => { window.dispatchEvent(new Event('resize')); });
  act(() => view.update(<Viewer path="/second.jpg" />));
  assert.equal(node()['data-percent'], 200, 'rotation and browsing while pinned retain synchronized zoom');
  doubleTap();
  assert.equal(node()['data-percent'], 100);
  act(() => view.update(<Viewer path="/second.jpg" motion={false} />));
  const count = motions.length;
  pointer('Down', 290);
  pointer('Move', 140);
  pointer('Up', 140);
  assert.deepEqual(steps, [1]);
  assert.equal(motions.length, count, 'reduced motion still allows navigation');
});

test('access revocation clears a highlighted search result, its viewer and its bulk actions', async t => {
  const photo = { name: '海边 & 旅行.jpg', path: `${root}/海边 & 旅行.jpg`, type: 'file' as const };
  let denied = false;
  t.mock.method(filesystemApi, 'listDirectory', async () => {
    if (denied) throw { status: 403, detail: '无权访问' };
    return { path: root, items: [photo], page: 1, page_size: 50, total: 1, has_more: false, allowed_roots: [root] };
  });
  t.mock.method(filesystemApi, 'listFavorites', async () => ({ items: [] }));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { title: '' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { innerWidth: 1440 }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    client.clear();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  const row = { dataset: { workspaceEntry: photo.path, searchHit: undefined as string | undefined }, focus() {}, scrollIntoView() {} };
  const search = '?' + new URLSearchParams({ directory: root, selected: photo.path });
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={[{ pathname: '/dashboard', search, state: { fromIndexSearch: true } }]}>
      <QueryClientProvider client={client}><DashboardPage /></QueryClientProvider>
    </MemoryRouter>, { createNodeMock: element => element.props['data-workspace-entry'] === photo.path ? row : null });
    await settle();
  });
  await waitForRenderedFile(view, photo.name);
  await act(settle);
  assert.equal(row.dataset.searchHit, 'true');
  const viewer = () => view.root.findByType(WorkspaceQuickLook).props;
  act(() => view.root.findByProps({ 'data-workspace-entry': photo.path }).props.onDoubleClick({}));
  act(() => viewer().onTogglePick(photo));
  assert.equal(row.dataset.searchHit, undefined, 'leaving the original list clears the highlight');
  assert.equal(viewer().path, photo.path);
  assert.equal(viewer().pickedFiles.size, 1);
  denied = true;
  await act(async () => { await client.invalidateQueries({ queryKey: ['filesystem', 'workspace'] }); await settle(); });
  assert.equal(viewer().path, null);
  assert.deepEqual(viewer().entries, []);
  assert.equal(viewer().pickedFiles, null);
  assert.equal(view.root.findAllByProps({ to: '/rename?mode=selected' }).length, 0);
  assert.ok(view.root.findByProps({ to: '/settings#safety' }));
});
