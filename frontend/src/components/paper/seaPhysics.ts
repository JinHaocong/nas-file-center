import { clamp, smooth, type Frame, type WakeSample } from './sceneCanvas';

interface Helm {
  yaw: number;
  velocity: number;
  x: number;
  y: number;
}
export const neutral = (): Helm => ({ yaw: 0, velocity: 0, x: 0, y: 0 });
const signed = (n: number) => Math.min(1, Math.max(-1, n));
export const RIPPLE_DURATION = 2.2;
export const RIPPLE_EXTENT = 137;
const maxReach = 2 + RIPPLE_EXTENT + 35;

/** The hull responds to nearby movement. A distant pointer only pans the shore. */
export function pointerTarget(x: number, y: number, center: number): Helm {
  const u = x - center;
  return {
    yaw: Math.tanh(u / 65) * Math.exp(-((u / 259) ** 2)),
    velocity: 0,
    x: signed((x - 432) / 252),
    y: signed((y - 78) / 69),
  };
}

/** Exact damped spring integration keeps the same heading at different frame rates. */
export function glide(start: Helm, aim: Helm, dt: number): Helm {
  if (start === aim) return aim;
  const d = start.yaw - aim.yaw, k = 4.95, w = 6.5;
  if (Math.abs(d) + Math.abs(start.velocity) + Math.abs(start.x - aim.x) + Math.abs(start.y - aim.y) < 1e-8)
    return aim;
  const decay = Math.exp(-k * dt), sn = Math.sin(w * dt), cs = Math.cos(w * dt);
  const y = (start.velocity + d * k) / w;
  const offset = (d * cs + y * sn) * decay;
  return {
    yaw: aim.yaw + offset,
    velocity: decay * w * (y * cs - d * sn) - k * offset,
    x: aim.x + (start.x - aim.x) * Math.exp(-4.8 * dt),
    y: aim.y + (start.y - aim.y) * Math.exp(-4.3 * dt),
  };
}

export function applyHelm(frame: Frame, h: Helm) {
  const gain = (1 - frame.focus * 0.85) * (0.55 + 0.55 * frame.energy);
  frame.steering = h.yaw * gain;
  frame.bank = signed(h.velocity / 4.1) * gain;
  frame.panX = h.x * gain;
  frame.panY = h.y * gain;
}

/** Keep the wake behind the hull during a turn. Sample by elapsed time across 16/30/60 fps. */
export function createWakeHistory() {
  const calm: WakeSample = { steering: 0, bank: 0, panX: 0, panY: 0 };
  // Enough space for 2.25 seconds at the frame cap, including RAF timing tolerance.
  const capacity = 152;
  const samples: (WakeSample & { at: number })[] = [];
  let first = 0, count = 0, time = 0, lastMotion = 0;

  function reset() {
    first = count = time = lastMotion = 0;
  }

  function store(at: number, sample: WakeSample) {
    const index = (first + count) % capacity;
    const row = samples[index] ??= { at, ...calm };
    row.at = at;
    row.steering = sample.steering;
    row.bank = sample.bank;
    row.panX = sample.panX;
    row.panY = sample.panY;
    if (count < capacity) count++;
    else first = (first + 1) % capacity;
  }

  function tick(dt: number, sample: WakeSample) {
    if (dt <= 0) return;
    const moving = sample.steering || sample.bank || sample.panX || sample.panY;
    if (!moving && !count) return;
    if (!count) store(time, calm);
    time += dt;
    if (moving) lastMotion = time;
    else if (time - lastMotion >= 2.25) return reset();
    store(time, sample);
  }

  function read(lag: number): WakeSample {
    const when = time - lag;
    if (!count || lag > 2.25 || when < samples[first].at) return calm;
    let low = 0, high = count - 1;
    while (high - low > 1) {
      const mid = (low + high) >>> 1;
      if (samples[(first + mid) % capacity].at < when) low = mid;
      else high = mid;
    }
    const a = samples[(first + low) % capacity];
    const b = samples[(first + high) % capacity];
    const u = clamp((when - a.at) / (b.at - a.at));
    return {
      steering: a.steering + (b.steering - a.steering) * u,
      bank: a.bank + (b.bank - a.bank) * u,
      panX: a.panX + (b.panX - a.panX) * u,
      panY: a.panY + (b.panY - a.panY) * u,
    };
  }

  return { read, tick, reset };
}

/** Slow the hull during a warning and catch up while the paper reforms. */
export function warningBrake(age: number, conflict: boolean) {
  if (!conflict || age <= 0) return 0;
  return smooth(clamp(age / 1.17)) * smooth(clamp((3.05 - age) / 1.8));
}

/** One short lantern sweep, dimmed while the user is concentrating on a task. */
export function warningBeam(age: number, conflict: boolean, focus: number) {
  if (!conflict || age <= 0) return 0;
  return smooth(clamp(age / 0.28)) * smooth(clamp((1.86 - age) / 0.55)) * (1 - 0.52 * focus);
}

/** The wind catches the centre fold first. A smaller lift cushions the returning hull. */
export function raisedSail(age: number, conflict: boolean) {
  if (age < 0 || conflict) return 0;
  const fill = smooth(clamp(age / 0.44)) * (1 - smooth(clamp((age - 0.55) / 0.43)));
  return fill + 0.58 * smooth(clamp((age - 2.17) / 0.42)) * smooth(clamp((3.05 - age) / 0.46));
}

/** Sample the same propagating crest as the visible ring, projected into lake coordinates. */
export function swellAt(frame: Pick<Frame, 'drops'>, x: number, y: number, lag = 0) {
  if (!frame.drops.length) return 0;
  let height = 0;
  for (const drop of frame.drops) {
    const age = drop.age - lag;
    if (age <= 0 || age >= RIPPLE_DURATION) continue;
    // Skip distant samples before evaluating powers and ellipse distance for each reflection row.
    if (Math.abs(drop.x - x) > maxReach || Math.abs(drop.y - y) > maxReach * 0.157) continue;
    const f = age / RIPPLE_DURATION;
    const radius = 2 + RIPPLE_EXTENT * Math.pow(f, 0.68);
    const distance = Math.hypot(drop.x - x, (drop.y - y) / (0.125 + f * 0.032));
    const offset = radius - distance;
    if (offset < -35 || offset > 90) continue;
    // Horizontal and vertical samples on the same crest can straddle zero by a rounding error.
    const delta = Math.abs(offset) < 1e-10 ? 0 : offset;
    const crest = Math.cos(delta * 0.18) * Math.exp(-(((delta - 7) / (delta < 0 ? 18 : 34)) ** 2));
    height += crest * (drop.power ?? 1) * smooth(clamp(age / 0.1)) * (1 - f) ** 1.3;
  }
  return Math.tanh(height * 1.4);
}
