import test from 'node:test';
import assert from 'node:assert/strict';
import { createWakeHistory, glide, neutral, pointerTarget, raisedSail, swellAt, warningBeam, warningBrake } from '../src/components/paper/seaPhysics';
import { runningSignal, signalIcon } from '../src/utils/taskSignal';
import { paperChoices, paperPhase, parseChoice, preferredSky } from '../src/utils/paper';

test('local scene transitions are stable across midnight and boundaries', () => {
  const hours = [0, 4, 5, 7, 8, 16, 17, 19, 20, 23];
  assert.deepEqual(hours.map(hour => paperPhase('auto', false, hour)),
    ['night', 'night', 'dawn', 'dawn', 'day', 'day', 'dusk', 'dusk', 'night', 'night']);
  assert.equal(paperPhase('theme', true, 8), 'night');
  assert.equal(paperPhase('theme', false, 23), 'day');
  assert.equal(paperPhase('dawn', true, 20), 'dawn');
});

test('unknown settings fall back safely without storage or browser APIs', () => {
  assert.equal(preferredSky(), 'theme');
  assert.equal(parseChoice('broken', paperChoices.alerts, 'issues'), 'issues');
  assert.equal(parseChoice(null, paperChoices.density, 'normal'), 'normal');
  assert.equal(parseChoice('off', paperChoices.motion, 'full'), 'off');
});

test('pointer steering coasts at the same rate across frame budgets and returns to rest', () => {
  const right = pointerTarget(490, 85, 410);
  const left = pointerTarget(330, 85, 410);
  assert.ok(right.yaw > 0);
  assert.equal(left.yaw, -right.yaw);
  const expected = glide(neutral(), right, 0.5);
  for (const fps of [16, 30, 60]) {
    let helm = neutral();
    for (let i = 0; i < fps / 2; i++) helm = glide(helm, right, 1 / fps);
    assert.ok(Math.abs(helm.yaw - expected.yaw) < 1e-10);
    assert.ok(Math.abs(helm.velocity - expected.velocity) < 1e-10);
    assert.ok(Math.abs(helm.x - expected.x) < 1e-10);
    const resting = glide(helm, neutral(), 4);
    assert.ok(Math.abs(resting.yaw) < 1e-7 && Math.abs(resting.velocity) < 1e-7);
  }
});

test('turns leave a time-based wake at all frame budgets, even after the history buffer wraps', () => {
  for (const fps of [16, 30, 60]) {
    const history = createWakeHistory();
    const sample = { steering: 0, bank: 0, panX: 0, panY: 0 };
    for (let i = 1; i <= fps * 6; i++) {
      sample.steering = i / fps / 6;
      sample.bank = 0.5 - sample.steering;
      sample.panX = -sample.steering;
      sample.panY = sample.steering / 2;
      history.tick(1 / fps, sample);
    }
    const lag = 1.735;
    const wake = history.read(lag);
    const expected = (6 - lag) / 6;
    assert.ok(Math.abs(wake.steering - expected) < 1e-10);
    assert.ok(Math.abs(wake.bank - (0.5 - expected)) < 1e-10);
    assert.ok(Math.abs(wake.panX + expected) < 1e-10);
    assert.ok(Math.abs(wake.panY - expected / 2) < 1e-10);
    assert.equal(history.read(3).steering, 0);
    history.reset();
    assert.equal(history.read(0).steering, 0);
  }
});

test('wake samples do not drift with the pointer and settle to a still lake', () => {
  const history = createWakeHistory();
  const still = { steering: 0, bank: 0, panX: 0, panY: 0 };
  history.tick(0.1, { ...still, steering: -1 });
  history.tick(0.1, { ...still, steering: 1 });
  assert.equal(history.read(0.1).steering, -1);
  assert.ok(Math.abs(history.read(0.05).steering) < 1e-10);
  for (let i = 0; i < 24; i++) history.tick(0.1, still);
  assert.deepEqual(history.read(2.2), still);
});

test('only a warning slows the boat and briefly sweeps the lantern, with less light during focus', () => {
  for (const age of [0, 0.65, 1.2, 1.86, 3.05]) {
    assert.equal(warningBrake(age, false), 0);
    assert.equal(warningBeam(age, false, 0), 0);
  }
  assert.equal(warningBrake(0, true), 0);
  assert.equal(warningBrake(1.2, true), 1);
  assert.equal(warningBrake(3.05, true), 0);
  assert.equal(warningBeam(0.65, true, 0), 1);
  assert.ok(warningBeam(0.65, true, 1) < warningBeam(0.65, true, 0));
  assert.equal(warningBeam(1.86, true, 0), 0);
});

test('the wave reaches the projected reflection with the visible ring and then decays', () => {
  const drop = { x: 500, y: 112, age: 1.1, power: 1 };
  const frame = { drops: [drop] };
  const radius = 2 + 137 * Math.pow(0.5, 0.68);
  const crest = swellAt(frame, 500 - radius, 112);
  assert.ok(crest > 0);
  assert.ok(Math.abs(swellAt(frame, 500, 112 + 0.141 * radius) - crest) < 1e-10);
  assert.equal(swellAt(frame, 500 - radius, 112, drop.age), 0);
  assert.equal(swellAt(frame, 100, 112), 0);
  drop.power = 0.36;
  assert.ok(swellAt(frame, 500 - radius, 112) < crest);
  drop.age = 2.2;
  assert.equal(swellAt(frame, 380, 112), 0);
});

test('only a successful outcome lifts the sail before the signal and cushions its return', () => {
  for (const age of [-1, 0, 1.2, 2.1, 3.05, 9]) assert.equal(raisedSail(age, false), 0);
  assert.equal(raisedSail(0.48, false), 1);
  assert.ok(raisedSail(2.59, false) > 0 && raisedSail(2.59, false) < 1);
  for (const age of [0.48, 1.2, 2.59]) assert.equal(raisedSail(age, true), 0);
});

test('only actual processing jobs signal movement and active transfers keep their task identity', () => {
  const job = { id: '9223372036854775807', job_type: 'cloud-copy', progress: { current: 2, total: 0, percent: null } };
  assert.equal(runningSignal(), 'idle');
  assert.equal(runningSignal({ ...job, status: 'queued' }), 'idle');
  assert.equal(runningSignal({ ...job, status: 'cancel_requested' }), 'idle');
  assert.equal(runningSignal({ ...job, status: 'running' }), 'transfer');
  assert.equal(runningSignal({ ...job, status: 'running', job_type: 'index-root' }), 'scan');
  assert.equal(runningSignal({ ...job, status: 'running', job_type: 'media-organizer-preview' }), 'scan');
});

test('favicon restores the static asset and distinguishes unknown totals, completion and warnings', () => {
  assert.equal(signalIcon('idle', null), null);
  const svg = (mode: Parameters<typeof signalIcon>[0], percent: number | null) => decodeURIComponent(signalIcon(mode, percent)!);
  assert.match(svg('scan', null), /cx="20" cy="34"/);
  assert.match(svg('transfer', 50), /width="16" height="5"/);
  assert.equal(svg('transfer', 140), svg('transfer', 100));
  assert.equal(svg('transfer', -1), svg('transfer', 0));
  assert.match(svg('success', null), /#64e0ad/);
  assert.match(svg('conflict', null), /#ffb541/);
  assert.match(svg('offline', null), /#ff795b/);
});
