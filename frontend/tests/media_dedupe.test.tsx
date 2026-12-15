import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import type { Decision, Entry, Group, MediaPair, Plan, ScanJob } from '../src/api/mediaDedupe';
import { taskSourceLink } from '../src/components/tasks/taskRecordLinks';
import * as toast from '../src/components/ui/ConsoleToast';
import * as responsive from '../src/hooks/useResponsive';
import * as dialogs from '../src/pages/MediaDedupe/MediaDialog';
import { Compare } from '../src/pages/MediaDedupe/Compare';
import { PlanDialog, useCurrentPlan } from '../src/pages/MediaDedupe/PlanDialog';
import { ResultsWorkspace } from '../src/pages/MediaDedupe/ResultsWorkspace';
import { difference, projection } from '../src/pages/MediaDedupe/difference';
import { chooseKeeper, directMatches, initialChoice, planSummary, validChoice } from '../src/pages/MediaDedupe/reviewModel';
import { SingleVideo, VideoPreview, stamp, timeline } from '../src/pages/MediaDedupe/VideoPreview';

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
  for (const level of ['high', 'possible', 'similar', 'upgrade'] as const) {
    assert.deepEqual(initialChoice({ ...g, level }).selected_ids, []);
  }
});

function directGroup(): Group {
  const versions = [file('9007199254740992'), file('9007199254740993'), file('other')];
  const [a, b, c] = versions;
  const pair = (left: Entry, right: Entry, visual: number, offset: number): MediaPair => ({
    left_id: left.id, right_id: right.id, level: 'similar', visual, audio: null, offset, evidence: left.name + right.name,
  });
  return { ...group(), level: 'similar', versions, recommended_id: b.id, pairs: [
    pair(a, b, .786, 0), pair(c, b, .854, -.3),
  ] };
}

test('review and plan decisions use the keeper’s own direct evidence and stable IDs', () => {
  const g = directGroup();
  const [a, b, c] = g.versions;
  const indirect = { keep_id: a.id, selected_ids: [c.id] };
  assert.equal(validChoice(g, indirect), false);
  assert.equal(validChoice(g, { keep_id: b.id, selected_ids: [a.id, c.id] }), true);
  g.decision = { ...indirect, type: 'plan' };
  assert.equal(planSummary({ items: [g], count: 1, bytes: c.size }).valid, false);
  const copy = { ...file('copy'), match_id: b.id };
  g.versions.push(copy);
  assert.equal(validChoice(g, { keep_id: copy.id, selected_ids: [a.id, b.id, c.id] }), true);
  assert.equal(directMatches(g)(b, c)?.offset, .3);
  assert.equal(directMatches(g)(b, copy)?.level, 'exact');
  copy.byte_id = copy.id;
  assert.equal(directMatches(g)(b, copy)?.level, 'high');
  const sameImage = { ...g, versions: [b, copy], level: 'high' as const };
  assert.deepEqual(initialChoice(sameImage).selected_ids, []);
  delete g.pairs;
  assert.equal(validChoice(g, { keep_id: b.id, selected_ids: [c.id] }), false);
  assert.equal(validChoice(g, { keep_id: a.id, selected_ids: [c.id] }), true);
});

test('a non-transitive trio offers manual review, never selects an unmatched pair and resets on keeper change', t => {
  const g = directGroup();
  const [a, b, c] = g.versions;
  const changes: unknown[] = [];
  let view!: ReactTestRenderer;
  act(() => {
    view = TestRenderer.create(<Compare group={g} busy={false} onChange={next => changes.push(next)}
      onReview={() => assert.fail('Unexpected submission')} />);
  });
  t.after(() => act(() => view.unmount()));
  const click = (name: string) => act(() => view.root.findByProps({ 'aria-label': name }).props.onClick());
  const submitBlocked = () => view.root.findByProps({ 'data-action': 'add' }).props.disabled;
  assert.equal(submitBlocked(), true);
  click('A 对比 C');
  assert.equal(view.root.findAllByProps({ role: 'checkbox' }).length, 0);
  assert.equal(submitBlocked(), true);
  click('B 对比 C');
  assert.deepEqual(view.root.findAllByProps({ className: 'md-frame-tag' }).map(node => node.children[0]), ['B', 'C']);
  click('选择回收 ' + c.name);
  assert.deepEqual(changes.at(-1), { keep_id: b.id, selected_ids: [c.id] });
  assert.equal(submitBlocked(), false);
  click('设为保留 A');
  assert.deepEqual(changes.at(-1), { keep_id: a.id, selected_ids: [] });
  assert.equal(submitBlocked(), true);
  assert.equal(view.root.findAllByProps({ 'aria-label': '选择回收 ' + c.name }).length, 0);
});

test('stable letters and signed video alignment survive a smaller review group', t => {
  const g = directGroup();
  g.kind = 'video';
  const [a, b, c] = g.versions;
  for (const entry of g.versions) entry.duration = 5;
  let view!: ReactTestRenderer;
  act(() => {
    view = TestRenderer.create(<Compare group={g} busy={false} onChange={() => {}} onReview={() => {}} />);
  });
  t.after(() => act(() => view.unmount()));
  act(() => view.root.findByProps({ 'aria-label': 'B 对比 C' }).props.onClick());
  assert.equal(view.root.findByProps({ className: 'md-playbar' }).findByType('input').props.min, .3);
  const left = { ...b, letter: 'B' };
  const right = { ...c, letter: 'C', offset: .3, evidence: '幸存版本比对' };
  const rest: Group = { ...g, id: 'remaining', versions: [left, right], pairs: g.pairs!.slice(1) };
  act(() => view.update(<Compare key={rest.id} group={rest} busy={false} onChange={() => {}} onReview={() => {}} />));
  assert.deepEqual(view.root.findAllByProps({ className: 'md-frame-tag' }).map(node => node.children[0]), ['B', 'C']);
  assert.equal(view.root.findAllByProps({ 'aria-label': '选择回收 ' + a.name }).length, 0);
  assert.ok(view.root.findByProps({ className: 'md-explain' }).findAllByType('span')[0].children.join('').includes('B / C'));
});

test('unmatched aliases and library-only evidence cannot authorize a new direct selection', () => {
  const g = directGroup();
  const [a, b, c] = g.versions;
  a.protected = true;
  g.pairs![1] = { ...g.pairs![1], left_id: a.id, right_id: c.id };
  assert.equal(validChoice(g, { keep_id: b.id, selected_ids: [c.id] }), false);
  assert.equal(validChoice(g, { keep_id: c.id, selected_ids: [a.id] }), false);
  assert.equal(validChoice(g, { keep_id: a.id, selected_ids: [b.id, c.id] }), true);
  b.match_id = c.match_id = 'missing';
  assert.equal(validChoice(g, { keep_id: b.id, selected_ids: [c.id] }), false);
});

test('large groups use two bounded selectors and preserve the chosen version ID exactly', t => {
  const g = directGroup();
  const [a, b] = g.versions;
  for (let index = 0; index < 64; index++) g.versions.push({ ...file('alias-' + index), match_id: a.id });
  let view!: ReactTestRenderer;
  act(() => {
    view = TestRenderer.create(<Compare group={g} busy={false} onChange={() => {}} onReview={() => {}} />);
  });
  t.after(() => act(() => view.unmount()));
  const selectors = view.root.findAllByType('select');
  assert.equal(selectors.length, 2);
  assert.equal(view.root.findAllByProps({ className: 'pair-item' }).length, 0);
  assert.equal(selectors[1].props.value, b.id);
  act(() => selectors[0].props.onChange({ target: { value: 'alias-63' } }));
  assert.equal(selectors[0].props.value, 'alias-63');
  assert.equal(view.root.findByProps({ 'aria-label': '选择回收 alias-63.jpg' }).props['aria-checked'], false);
});

test('a changed keeper blocks the frozen action and offers a rescan of the current scope', async t => {
  const g = directGroup();
  const [a, b] = g.versions;
  g.decision = { type: 'plan', keep_id: b.id, selected_ids: [a.id] };
  const plan: Plan = { id: 'plan', status: 'draft', count: 1, bytes: a.size, zspace_available: true,
    destination: null, error: null, job_id: null };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  let rescans = 0;
  let closed = false;
  const posts: string[] = [];
  t.mock.method(dialogs, 'MediaDialog', (props: React.ComponentProps<typeof dialogs.MediaDialog>) =>
    props.open ? <section aria-label={props.title}>{props.children}</section> : null);
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    if (init?.method === 'GET') {
      if (path.endsWith('/selection')) return Response.json({ items: [g], count: 1, bytes: a.size });
      return Response.json(plan);
    }
    posts.push(path);
    return Response.json({ error: { code: 'MEDIA_DEDUPE_STALE', message: '保留版本已变化' } }, { status: 409 });
  });
  function PlanReview() {
    const state = useCurrentPlan(scan.id, true);
    return <PlanDialog scan={scan} state={state} open resetting={false} reopen={() => {}}
      onClose={() => { closed = true; }} onRescan={() => { rescans++; }} />;
  }
  let view!: ReactTestRenderer;
  await act(async () => {
    view = TestRenderer.create(<QueryClientProvider client={client}><PlanReview /></QueryClientProvider>);
  });
  t.after(() => {
    act(() => view.unmount());
    client.clear();
  });
  function button(label: string) {
    return view.root.findAllByType('button').find(node =>
      node.findAllByType('span').some(span => span.children.includes(label)));
  }
  async function click(label: string) {
    for (let i = 0; i < 80 && (!button(label) || button(label)!.props.disabled); i++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    }
    assert.ok(button(label) && !button(label)!.props.disabled, label);
    await act(async () => button(label)!.props.onClick());
  }
  await click('冻结并校验');
  await click('重新扫描');
  assert.equal(closed, true);
  assert.equal(rescans, 1);
  assert.deepEqual(posts, [base + '/plan/freeze']);
  assert.equal(button('确认执行'), undefined);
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

class MockVideo {
  src = '';
  preloads = 0;
  plays = 0;
  paused = true;
  readyState = 0;
  duration = 0;
  time = 0;
  seeks: number[] = [];
  get currentTime() { return this.time; }
  set currentTime(time: number) { this.time = time; this.seeks.push(time); }
  hasAttribute(key: string) { return key === 'src' && Boolean(this.src); }
  removeAttribute(key: string) { if (key === 'src') this.src = ''; }
  load() { this.preloads++; this.readyState = 0; }
  play() { this.plays++; this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}

function videoPair(t: test.TestContext) {
  const g = group();
  g.kind = 'video';
  g.versions[0].duration = 5;
  g.versions[1].duration = 4;
  g.versions.push({ ...file('C'), offset: .4, duration: 3 });
  const players: MockVideo[] = [];
  let view!: ReactTestRenderer;
  function render(focus: number) {
    const content = <VideoPreview group={g} focus={focus} setFocus={() => {}} />;
    act(() => {
      if (view) return view.update(content);
      view = TestRenderer.create(content, {
        createNodeMock(node) {
          if (node.type !== 'video') return null;
          const player = new MockVideo();
          player.src = node.props.src ?? '';
          players.push(player);
          return player;
        },
      });
    });
  }
  render(2);
  t.after(() => act(() => view.unmount()));
  const play = () => act(() => { view.root.findByProps({ 'aria-label': '同步播放' }).props.onClick(); });
  const metadata = () => act(() => {
    view.root.findAllByType('video').forEach((video, i) => {
      const player = players.slice(-2)[i];
      player.duration = i === 0 ? 5 : 3;
      player.readyState = 3;
      video.props.onLoadedMetadata({ currentTarget: player });
    });
  });
  return { g, players, view, render, play, metadata };
}

test('mounting and rapidly changing groups and versions only renders posters until the first gesture', t => {
  const { g, players, view, render, play, metadata } = videoPair(t);
  for (const i of [1, 2, 1, 2]) render(i);
  assert.ok(players.every(p => !p.src && !p.preloads && p.plays === 0 && !p.seeks.length));
  assert.ok(view.root.findAllByType('video').every(node => node.props.preload === 'none' && node.props.poster));
  assert.equal(view.root.findByProps({ 'aria-label': '同步播放' }).props.disabled, false);
  play();
  const pair = players.slice(-2);
  assert.deepEqual(pair.map(p => p.plays), [1, 1]);
  assert.deepEqual(pair.map(p => p.src), [g.versions[0].preview_url, g.versions[2].preview_url]);
  metadata();
  assert.deepEqual(pair.map(p => +p.time.toFixed(2)), [1.6, 1.2]);
  render(1);
  assert.ok(pair.every(p => !p.src && p.paused && p.preloads > 0));
  assert.ok(players.slice(-2).every(p => !p.src));
});

test('each lane keeps its own cover until a presented frame, restoring on release and ignoring old callbacks', t => {
  const { players, view, play, metadata, render } = videoPair(t);
  const video = (i: number) => view.root.findAllByType('video')[i].props;
  const covers = () => view.root.findAllByProps({ className: 'md-video-cover' }).length;
  const callbacks: Array<() => void> = [];
  for (const player of players) Object.assign(player, {
    requestVideoFrameCallback(callback: () => void) { callbacks.push(callback); return callbacks.length; },
    cancelVideoFrameCallback() {},
  });
  assert.equal(covers(), 2);
  play();
  metadata();
  act(() => { video(0).onLoadedData(); video(1).onLoadedData(); });
  assert.equal(covers(), 2, 'metadata and decoding alone do not replace the poster');
  act(() => callbacks[0]());
  assert.equal(covers(), 1);
  act(() => video(1).onError({ currentTarget: players[1] }));
  assert.equal(covers(), 2);
  play();
  metadata();
  act(() => callbacks[1]());
  assert.equal(covers(), 2);
  render(1);
  assert.equal(covers(), 2);
  assert.ok(players.every(p => !p.src));
});

test('legacy players remove the cover only after the selected frame is available', t => {
  const { view, play, metadata, players } = videoPair(t);
  const coverCount = () => view.root.findAllByProps({ className: 'md-video-cover' }).length;
  play();
  const left = () => view.root.findAllByType('video')[0].props;
  act(() => left().onLoadedData());
  assert.equal(coverCount(), 2);
  metadata();
  Object.assign(players[0], { seeking: true });
  act(() => left().onLoadedData());
  assert.equal(coverCount(), 2);
  Object.assign(players[0], { seeking: false });
  act(() => left().onSeeked());
  assert.equal(coverCount(), 1);
});

test('a throttled frame callback falls back only after non-dropped frames are reported', t => {
  const { view, play, metadata, players } = videoPair(t);
  const quality = { totalVideoFrames: 1, droppedVideoFrames: 1 };
  const left = () => view.root.findAllByType('video')[0].props;
  Object.assign(players[0], {
    requestVideoFrameCallback() { return 1; },
    getVideoPlaybackQuality() { return quality; },
  });
  play();
  metadata();
  act(() => { left().onLoadedData(); left().onTimeUpdate(); });
  assert.equal(view.root.findAllByProps({ className: 'md-video-cover' }).length, 2);
  quality.totalVideoFrames++;
  act(() => left().onTimeUpdate());
  assert.equal(view.root.findAllByProps({ className: 'md-video-cover' }).length, 1);
});

test('slider changes coalesce and alignment moves only the affected track', t => {
  const { players, view, metadata } = videoPair(t);
  const range = view.root.findByType('input');
  assert.equal(range.props.max, 3.4);
  act(() => {
    for (const valueAsNumber of [1.1, 1.8, 2.2, 2.4])
      range.props.onChange({ target: { valueAsNumber } });
  });
  assert.ok(players.every(p => !p.src));
  act(() => range.props.onPointerUp());
  metadata();
  assert.deepEqual(players.map(p => p.seeks), [[2.4], [2]]);
  act(() => view.root.findByProps({ className: 'md-align' }).props.onClick());
  assert.deepEqual(players.map(p => p.seeks), [[2.4], [2, 2.4]]);
  const [first, second] = players;
  act(() => view.unmount());
  assert.ok(!first.src && !second.src);
});

test('backgrounding an active Live Photo cancels both requests, with no autoplay on return', t => {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));
  const { g, players, render, play } = videoPair(t);
  g.kind = 'live';
  g.versions.forEach(v => { v.motion_url = '/motion/' + v.id; });
  render(1);
  play();
  const pair = players.slice(-2);
  assert.deepEqual(pair.map(p => p.src), g.versions.slice(0, 2).map(v => v.motion_url));
  act(() => { doc.hidden = true; doc.dispatchEvent(new Event('visibilitychange')); });
  assert.ok(pair.every(p => p.paused && !p.src));
  act(() => { doc.hidden = false; doc.dispatchEvent(new Event('visibilitychange')); });
  assert.ok(players.every(p => !p.src));
  play();
  assert.ok(players.slice(-2).every(p => p.plays > 0));
});

test('stalled or failed previews release both sources and remain retryable', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { players, view, play } = videoPair(t);
  play();
  act(() => t.mock.timers.tick(30_000));
  assert.ok(players.every(p => p.paused && !p.src));
  assert.ok(view.root.findByProps({ role: 'alert' }));
  play();
  act(() => view.root.findAllByType('video')[0].props.onError({ currentTarget: players.at(-2) }));
  assert.ok(players.every(p => p.paused && !p.src));
  assert.ok(view.root.findByProps({ role: 'alert' }));
  play();
  assert.ok(players.slice(-2).every(p => p.src && !p.paused));
});

test('a progressing video cannot keep a frozen partner alive after both started playing', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { players, view, play, metadata } = videoPair(t);
  play();
  metadata();
  act(() => {
    view.root.findAllByType('video').forEach(video => video.props.onPlaying());
    players[0].time += 1;
    t.mock.timers.tick(15_000);
  });
  assert.ok(players.every(p => p.paused && !p.src));
  assert.ok(view.root.findByProps({ role: 'alert' }));
});

test('a late play rejection and a queued seek cannot affect a replacement pair', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { players, view, render, play } = videoPair(t);
  let reject!: () => void;
  players[0].play = () => new Promise<void>((_, fail) => { reject = () => fail(new Error('replaced')); });
  play();
  const stale = view.root.findAllByType('video')[0].props;
  act(() => view.root.findByType('input').props.onChange({ target: { valueAsNumber: 2 } }));
  render(1);
  play();
  await act(async () => {
    reject();
    stale.onError({ currentTarget: players[0] });
    t.mock.timers.tick(500);
  });
  assert.ok(players.slice(0, 2).every(p => !p.src));
  assert.ok(players.slice(-2).every(p => p.src && !p.paused && p.seeks.length === 0));
  assert.equal(view.root.findAllByProps({ role: 'alert' }).length, 0);
});

test('new file details use native controls without preloading and release on close or timeout', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const player = new MockVideo();
  let view!: ReactTestRenderer;
  act(() => {
    view = TestRenderer.create(<SingleVideo url="/preview/video" entry={file('video')} />, {
      createNodeMock: node => node.type === 'video' ? player : null,
    });
  });
  const video = view.root.findByType('video');
  assert.equal(video.props.preload, 'none');
  assert.equal(video.props.controls, true);
  assert.equal(player.plays, 0);
  assert.equal(player.src, '');
  act(() => { view.root.findByProps({ 'aria-label': '播放视频' }).props.onClick(); });
  assert.equal(player.plays, 1);
  assert.ok(view.root.findByProps({ className: 'md-video-cover' }));
  act(() => { video.props.onPlay(); t.mock.timers.tick(30_000); });
  assert.equal(player.src, '');
  act(() => { view.root.findByType('button').props.onClick(); });
  assert.equal(player.src, '/preview/video');
  player.readyState = 2;
  act(() => video.props.onLoadedData());
  assert.equal(view.root.findAllByProps({ className: 'md-video-cover' }).length, 0);
  act(() => view.unmount());
  assert.equal(player.src, '');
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
    if (route === '/plan/freeze') plan = { ...plan, status: 'frozen', zspace_available: false };
    if (route === '/plan/recheck') plan = { ...plan, id: 'plan-B', zspace_available: true };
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
  assert.equal(ack().props.disabled, true);
  await click('重新校验', true);
  await waitFor(() => !ack().props.disabled, 'new authorization');
  assert.equal(ack().props.checked, false);
  assert.equal(button('确认执行').props.disabled, true);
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
    { path: '/plan/recheck', body: { plan_id: 'plan-A' } },
    { path: '/plan/execute', body: { plan_id: 'plan-B', destination: 'quarantine', confirm: true } },
  ]);
  g.decision!.type = 'done';
  plan.status = 'completed';
  await act(async () => { await client.invalidateQueries({ queryKey: ['mediaDedupe', undefined, 'plan'] }); });
  await waitFor(() => Boolean(button('查看处理记录')), 'receipt');
});
