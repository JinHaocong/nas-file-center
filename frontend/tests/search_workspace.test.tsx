import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';

import { GlobalSearch } from '../src/components/layout/GlobalSearch';
import { dividerPercent } from '../src/components/layout/SearchImageCompare';
import { SearchSheetHandle } from '../src/components/layout/SearchSheetHandle';
import {
  SearchReturnProvider,
  useSearchBridge,
  useRememberSearch,
  useFileSearchReturn,
  useExpandSearch,
  type SearchStart,
} from '../src/components/layout/searchReturn';
import { MediaThumbnail } from '../src/components/ui/MediaThumbnail';
import * as preferences from '../src/contexts/DisplayPreferencesContext';
import { filesystemApi } from '../src/api/filesystem';

const selected = '/data/项目 & 归档/IMG_01.jpg';
const target = '/dashboard?' + new URLSearchParams({ directory: '/data/项目 & 归档', selected });
const search: SearchStart = {
  term: 'IMG_01',
  scope: 'files',
  fileType: 'image',
  sheet: 'half',
  selected: target,
  scrollTop: 74,
};

test('search return is tied to the exact account, file, directory and this visit only', (t) => {
  let view!: ReactTestRenderer;
  let current!: ReturnType<typeof useFileSearchReturn>;
  let expand!: ReturnType<typeof useExpandSearch>;
  let remember!: ReturnType<typeof useRememberSearch>;
  let navigate!: ReturnType<typeof useNavigate>;
  let location!: ReturnType<typeof useLocation>;
  const opened: SearchStart[] = [];
  function Controls() {
    current = useFileSearchReturn();
    expand = useExpandSearch();
    remember = useRememberSearch();
    navigate = useNavigate();
    location = useLocation();
    return null;
  }
  function Shell({ owner }: { owner: string }) {
    const bridge = useSearchBridge(owner, (snapshot) => opened.push(snapshot));
    return (
      <SearchReturnProvider value={bridge}>
        <Controls />
      </SearchReturnProvider>
    );
  }
  const app = (owner?: string) => <MemoryRouter>{owner ? <Shell owner={owner} /> : <Controls />}</MemoryRouter>;
  act(() => {
    view = create(app());
  });
  t.after(() => act(() => view.unmount()));
  assert.equal(current, null);
  act(() => view.update(app('accountA')));
  act(() => expand('清单'));
  assert.deepEqual(opened[0], { scope: 'files', term: '清单', fileType: 'any', sheet: 'half' });
  function land() {
    act(() => {
      void navigate(target, { state: { fileSearchVisit: remember(selected, search), fromIndexSearch: true } });
    });
  }
  const read = () => current;
  land();
  assert.equal(read()?.term, search.term);
  assert.equal(JSON.stringify(location.state).includes('IMG_01'), false);
  const state = { fileSearchVisit: location.state.fileSearchVisit };
  act(() => {
    void navigate(target + '&search=IMG_01.jpg', { replace: true, state });
  });
  act(() => read()?.restore());
  assert.deepEqual(opened[1], search);
  act(() => read()?.dismiss());
  assert.equal(read(), null);
  act(() => {
    void navigate(target, { state });
  });
  assert.equal(read(), null);
  land();
  act(() => {
    void navigate('/dashboard?directory=/data', { state: location.state });
  });
  assert.equal(read(), null);
  act(() => {
    void navigate(-1);
  });
  assert.equal(read(), null);
  land();
  act(() => view.update(app('accountB')));
  assert.equal(read(), null);
  act(() => view.update(app('accountA')));
  assert.equal(read(), null);
});

test('sheet handle snaps between half and full, ignores cancellation and closes on a second pull', (t) => {
  let view!: ReactTestRenderer;
  let height: 'half' | 'full' = 'half';
  let closed = 0;
  function render() {
    return (
      <SearchSheetHandle
        sheet={height}
        close={() => closed++}
        resize={(next) => {
          height = next;
        }}
      />
    );
  }
  act(() => {
    view = create(render());
  });
  t.after(() => act(() => view.unmount()));
  const handle = () => view.root.findByType('button');
  const panel = {
    getBoundingClientRect: () => ({ height: height === 'half' ? 450 : 820 }),
    removeAttribute() {},
    style: { removeProperty() {} },
  };
  const e = {
    isPrimary: true,
    button: 0,
    pointerId: 1,
    currentTarget: { closest: () => panel, setPointerCapture() {} },
    clientY: 200,
  };
  function move(delta: number, cancel = false) {
    act(() => {
      handle().props.onPointerDown(e);
      const end = { ...e, clientY: e.clientY + delta, type: cancel ? 'pointercancel' : 'pointerup' };
      if (cancel) handle().props.onPointerCancel(end);
      else handle().props.onPointerUp(end);
      view.update(render());
    });
  }
  move(-110);
  assert.equal(height, 'full');
  move(130, true);
  assert.equal(height, 'full');
  move(130);
  assert.equal(height, 'half');
  assert.equal(closed, 0);
  move(120);
  assert.equal(closed, 1);
});

test('side and slide compare preserve the protected thumbnail pair, return point, and display policy', async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { setTimeout, clearTimeout, matchMedia: () => ({ matches: false }) },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view.unmount());
    client.clear();
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  let showThumbnails = true;
  t.mock.method(preferences, 'useDisplayPreferences', () => ({ showThumbnails, setShowThumbnails() {} }));
  const other = '/data/另一目录/IMG_01.jpg';
  const file = (path: string) => ({ name: path.split('/').pop(), path, size: 16400, type: 'file' });
  t.mock.method(filesystemApi, 'searchIndex', async () => ({
    items: [file(other), file(selected), file('/data/IMG_01.heic')],
    truncated: false,
  }));
  t.mock.method(filesystemApi, 'listRecent', async () => ({ items: [] }));
  const list = {
    scrollTop: 0,
    scrollTo() {},
    querySelector() {
      return null;
    },
  };
  const compareBack: { current: (() => void) | undefined } = { current: undefined };
  const origin = { isConnected: true, focus: t.mock.fn() };
  const app = () => (
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <Dialog.Root open>
          <GlobalSearch close={() => {}} compareBack={compareBack} initial={{ ...search, order: [target] }} />
        </Dialog.Root>
      </QueryClientProvider>
    </MemoryRouter>
  );
  act(() => {
    view = create(app(), { createNodeMock: (node) => (node.props.className === 'finder-results' ? list : null) });
  });
  const controls = () => view.root.findAllByProps({ className: 'finder-pin' });
  const until = Date.now() + 2200;
  while (!controls().length && Date.now() < until)
    await act(async () => {
      await new Promise((done) => setTimeout(done, 10));
    });
  assert.equal(controls().length, 2, 'unsupported images cannot start comparisons');
  assert.equal(list.scrollTop, 74);
  assert.ok(controls()[0].props['aria-label'].includes(selected));
  const trigger = (index: number) => act(() => controls()[index].props.onClick({ currentTarget: origin }));
  trigger(0);
  trigger(1);
  const frames = () => view.root.findAllByProps({ className: 'finder-plate' });
  const thumbnails = () => frames().map((frame) => frame.findByType(MediaThumbnail));
  const pair = thumbnails();
  assert.deepEqual(
    pair.map((photo) => photo.props.path),
    [selected, other],
  );
  assert.ok(pair.every((photo) => photo.props.comparison === true && photo.props.inspectorCover === true));
  const mode = () => view.root.findByProps({ className: 'finder-modes' }).findAllByType('button')[1];
  assert.ok(mode().props.disabled);
  act(() => frames().forEach((frame) => frame.props.onLoadCapture()));
  assert.equal(mode().props.disabled, false);
  act(() => mode().props.onClick());
  const slider = () => view.root.findByProps({ role: 'slider' });
  act(() => slider().props.onKeyDown({ key: 'ArrowRight', preventDefault() {} }));
  assert.equal(slider().props['aria-valuenow'], 51);
  assert.equal(dividerPercent(48.3, true), 50);
  assert.equal(dividerPercent(-2), 2);
  assert.equal(dividerPercent(101), 98);
  act(() => view.root.findByProps({ className: 'finder-swap' }).props.onClick());
  assert.equal(thumbnails()[0], pair[1]);
  assert.equal(thumbnails()[1], pair[0]);
  act(() => frames()[0].props.onErrorCapture());
  assert.equal(mode().props.disabled, true);
  list.scrollTop = 0;
  act(() => compareBack.current?.());
  assert.equal(frames().length, 0);
  assert.equal(list.scrollTop, 74);
  assert.equal(origin.focus.mock.calls.length, 1);
  assert.equal(view.root.findByType('input').props.value, search.term);
  trigger(1);
  showThumbnails = false;
  act(() => view.update(app()));
  assert.equal(frames().length, 0);
  assert.equal(controls().length, 0);
  assert.equal(view.root.findAllByProps({ className: 'finder-reference' }).length, 0);
});
