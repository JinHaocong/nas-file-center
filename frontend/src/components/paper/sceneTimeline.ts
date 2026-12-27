import { CYCLE, clamp, smooth, type Frame, type PaperVariant, type SceneInputs } from './sceneCanvas';

// Only the shared lake and its initial reveal outlive a page. Job signals belong to the visible view.
let lastFrame = -1;
let seconds = 0;
const revealed = new Set<PaperVariant>();

/** A single RAF timestamp can reach several renderers. Advance the lake only once. */
function waterTime(ms: number, speed: number) {
  if (lastFrame >= 0 && ms > lastFrame) {
    const dt = Math.min(250, ms - lastFrame) / 1000;
    seconds = (seconds + speed * dt) % CYCLE;
  }
  lastFrame = Math.max(ms, lastFrame);
  return seconds;
}

/** Start each change from the last visible level, including interrupted transitions. */
function envelope(rise: number, fall: number) {
  let active: boolean | undefined;
  let start = 0;
  let from = 0;
  let value = 0;
  return (on: boolean, ms: number, moving: boolean) => {
    const target = on ? 1 : 0;
    if (!moving || active === undefined) {
      from = value = target;
      start = ms;
    } else if (on !== active) {
      from = value;
      start = ms;
    }
    active = on;
    const age = Math.max(0, ms - start) / 1000;
    value = from + (target - from) * smooth(clamp(age / (on ? rise : fall)));
    return { value, age, from };
  };
}

/** Keep work, connectivity and boat movement on independent clocks. A new task never resets the lake. */
export function createTimeline(variant: PaperVariant, frame: Frame) {
  const scan = envelope(0.28, 0.55);
  const wake = envelope(0.45, 0.64);
  const mist = envelope(1.65, 1.85);
  let start: number | undefined;
  return (ms: number, dt: number, inputs: SceneInputs, moving: boolean) => {
    const speed = (0.28 + 0.72 * frame.energy) * (1 - frame.focus * 0.47);
    frame.seconds = waterTime(ms, moving ? speed : 0);
    const haze = mist(inputs.disconnected, ms, moving);
    frame.fog = haze.value;
    frame.recovery = !inputs.disconnected && haze.from > 0.05 && haze.age < 2.25 ? haze.age : -1;

    if (inputs.disconnected || !moving) frame.resultAge = -1;
    else if (frame.resultAge >= 0) {
      frame.resultAge += dt;
      if (frame.resultAge > 3.05) frame.resultAge = -1;
    }
    const active = !inputs.disconnected && frame.resultAge < 0 && variant !== 'login';
    const scanning = active && inputs.activity === 'scan';
    const transferring = active && inputs.activity === 'transfer';
    const pulse = scan(scanning, ms, moving);
    const trail = wake(transferring, ms, moving);
    frame.scan = pulse.value;
    frame.transport = trail.value;
    // A stationary scene should still show the sounding rings and the wake in their settled poses.
    frame.scanAge = moving ? (scanning ? pulse.age : frame.scanAge + dt) : 1.35;
    frame.transportAge = moving ? (transferring ? trail.age : frame.transportAge + dt) : 1.35;

    if (revealed.has(variant)) return 1;
    start ??= ms;
    const intro = moving ? clamp((ms - start) / 680) : 1;
    if (intro === 1) revealed.add(variant);
    return intro;
  };
}
