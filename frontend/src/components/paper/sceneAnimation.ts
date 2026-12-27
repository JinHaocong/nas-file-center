import {
  HEIGHT,
  WIDTH,
  HORIZON,
  clamp,
  type Frame,
  type PaperVariant,
  type Pose,
  type SceneInputs,
} from './sceneCanvas';
import { sceneStage } from './sceneStage';
import { createTimeline } from './sceneTimeline';
import { applyHelm, createWakeHistory, glide, neutral, pointerTarget } from './seaPhysics';

const settle = (value: number, target: number, speed: number, elapsed: number) =>
  Math.abs(value - target) < 0.001 ? target : value + (target - value) * (1 - Math.exp(-speed * elapsed));

/** A browser-owned clock drives every layer. Changing a preference does not restart the loop. */
export function connectScene(canvas: HTMLCanvasElement, variant: PaperVariant) {
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const history = createWakeHistory();
  const frame: Frame = {
    seconds: 0,
    energy: 1,
    approach: variant === 'login' ? 0 : 1,
    resultAge: -1,
    conflict: false,
    fog: 0,
    recovery: -1,
    scan: 0,
    scanAge: 0,
    transport: 0,
    transportAge: 0,
    focus: 0,
    steering: 0,
    bank: 0,
    wake: history.read,
    panX: 0,
    panY: 0,
    tiltAge: -1,
    tiltSide: 1,
    drops: [],
  };
  const timeline = createTimeline(variant, frame);
  const stage = sceneStage(canvas, frame, variant);
  let inputs: SceneInputs | undefined;
  let pose: Pose | undefined;
  let inView = typeof IntersectionObserver === 'undefined';
  let suspended = false,
    disposed = false,
    failed = false;
  let pending = 0,
    previous = 0,
    nextCheck = 0,
    restlessUntil = 0,
    slowFrames = 0;
  let helm = neutral();
  let aim = neutral();
  let lastWake = -Infinity;
  let focusing = false;
  let scale = 2;
  const visible = () => !disposed && !failed && inView && !suspended && !document.hidden;
  const animate = () => !reduced?.matches && inputs?.motion !== 'off';
  const intensity = () => (inputs?.motion === 'soft' ? 0.4 : clamp(inputs?.intensity ?? 0.82));

  function fromPointer(event: PointerEvent) {
    if (!pose || !visible() || !animate()) return;
    if (event.isPrimary === false || (event.type === 'pointerdown' && event.button !== 0)) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = ((event.clientX - rect.left) * WIDTH) / rect.width;
    const y = ((event.clientY - rect.top) * HEIGHT) / rect.height;
    const u = (x - pose.x) / pose.scale,
      v = (y - pose.y) / pose.scale;
    const onHull = v > -76 && v < 6 && ((v > -46 && Math.abs(u) < 48 - v * 0.87) || Math.abs(u) < 0.73 * (v + 77));
    aim = pointerTarget(x, y, pose.x);
    const now = performance.now(),
      press = event.type === 'pointerdown';
    if (press && onHull && frame.resultAge < 0) {
      frame.tiltAge = 0;
      frame.tiltSide = (u < 0 ? -1 : 1) * (0.64 + 0.36 * clamp(Math.abs(u) / 52));
      lastWake = now;
    } else if (press || (y > HORIZON && now - lastWake > 420)) {
      if (frame.drops.length >= 4) frame.drops.shift();
      frame.drops.push({ x, y: Math.max(97, Math.min(137, y)), age: 0, power: press ? 1 : 0.36 });
      lastWake = now;
    }
  }
  function releasePointer(event?: PointerEvent) {
    if (event?.isPrimary === false) return;
    aim = neutral();
  }
  function onUp(event: PointerEvent) {
    if (event.pointerType !== 'mouse') releasePointer(event);
  }
  function clearInteraction() {
    releasePointer();
    helm = neutral();
    frame.panX = frame.panY = frame.steering = frame.bank = 0;
    history.reset();
    frame.drops.length = 0;
    frame.tiltAge = frame.resultAge = -1;
  }
  function soften() {
    restlessUntil = performance.now() + 920;
  }
  function keyDown(event: KeyboardEvent) {
    if (
      event.repeat ||
      event.key.startsWith('Arrow') ||
      (event.target instanceof Element && event.target.matches('input, textarea'))
    )
      soften();
  }
  function advance(dt: number, quiet: boolean) {
    frame.focus = settle(frame.focus, quiet ? 1 : 0, 4.2, dt);
    frame.energy = settle(frame.energy, intensity() * (quiet ? 0.18 : 1), quiet ? 8 : 2.6, dt);
    helm = glide(helm, aim, dt);
    applyHelm(frame, helm);
    history.tick(dt, frame);
    frame.approach = Math.min(1, frame.approach + dt / 2.6);
    if (frame.tiltAge >= 0 && (frame.tiltAge += dt) > 2.8) frame.tiltAge = -1;
    for (const drop of frame.drops) drop.age += dt;
    while (frame.drops[0]?.age > 2.25) frame.drops.shift();
  }

  function schedule() {
    if (!pending && visible() && inputs) pending = window.requestAnimationFrame(tick);
  }
  function cancel() {
    if (pending) window.cancelAnimationFrame(pending);
    previous = pending = 0;
  }
  function tick(ms: number) {
    pending = 0;
    if (!inputs || !visible()) return;
    const moving = animate();
    if (moving && inputs.quiet && ms >= nextCheck) {
      // A visible sheet or multiselect takes priority. Avoid querying the DOM every frame.
      nextCheck = ms + 240;
      focusing = !!document.querySelector(
        '[role="dialog"]:not([data-state="closed"]), [role="alertdialog"][data-state="open"], ' +
        '[data-multi-select="true"], input:focus, textarea:focus, [contenteditable="true"]:focus',
      );
    }
    const quiet = inputs.quiet && (focusing || ms < restlessUntil);
    const fps = quiet ? 16 : slowFrames > 12 || inputs.motion === 'soft' ? 30 : 60;
    const elapsed = previous ? ms - previous : 0;
    if (moving && previous && elapsed < 1000 / fps - 1.4) {
      schedule();
      return;
    }
    previous = ms;
    const dt = Math.min(elapsed, 250) / 1000;
    if (moving) advance(dt, quiet);
    else {
      clearInteraction();
      frame.approach = 1;
      frame.focus = 0;
      frame.energy = intensity();
    }
    const intro = timeline(ms, dt, inputs, moving);
    const start = performance.now();
    try {
      pose = stage.paint(inputs.phase, scale, ms, moving, intro);
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
      pose = undefined;
    }
    if (!pose) {
      // A constrained device can reject a backing canvas. Retry at native scale only once.
      stage.release();
      clearInteraction();
      if (scale > 1) {
        scale = 1;
        schedule();
      } else failed = true;
      return;
    }
    slowFrames = performance.now() - start > 11 ? Math.min(18, slowFrames + 1) : Math.max(0, slowFrames - 0.38);
    if (moving) schedule();
  }

  function visibility() {
    if (visible()) schedule();
    else {
      cancel();
      clearInteraction();
    }
  }
  const intersect =
    typeof IntersectionObserver === 'undefined'
      ? null
      : new IntersectionObserver(entries => {
          inView = entries[entries.length - 1]?.isIntersecting ?? false;
          visibility();
        });
  intersect?.observe(canvas);
  function resize() {
    // The larger sign-in illustration can exceed the header resolution at Retina scale.
    const next = variant === 'login' && canvas.clientWidth > 1000 ? 3 : 2;
    if (next !== scale) {
      scale = next;
      schedule();
    }
  }
  if (variant === 'login') resize();
  const resizer = variant === 'login' && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
  resizer?.observe(canvas);
  function pageHide() {
    suspended = true;
    visibility();
  }
  function pageShow() {
    suspended = false;
    visibility();
  }
  function lost(event: Event) {
    event.preventDefault();
    failed = true;
    pose = undefined;
    cancel();
    clearInteraction();
    stage.release();
  }
  function restored() {
    failed = false;
    resize();
    schedule();
  }
  const passive = { passive: true };
  const captureScroll = { capture: true, passive: true };
  canvas.addEventListener('pointerdown', fromPointer, passive);
  canvas.addEventListener('pointermove', fromPointer, passive);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointerleave', releasePointer);
  canvas.addEventListener('pointercancel', releasePointer);
  canvas.addEventListener('contextlost', lost);
  canvas.addEventListener('contextrestored', restored);
  document.addEventListener('scroll', soften, captureScroll);
  document.addEventListener('keydown', keyDown, passive);
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', pageHide);
  window.addEventListener('pageshow', pageShow);
  reduced?.addEventListener?.('change', schedule);

  return {
    update(next: SceneInputs) {
      const old = inputs;
      inputs = next;
      if (!old || !visible()) frame.energy = intensity();
      if (
        old &&
        next.completion > old.completion &&
        animate() &&
        visible() &&
        !next.disconnected &&
        variant !== 'login'
      ) {
        frame.conflict = next.outcome === 'conflict';
        frame.resultAge = 0;
      }
      schedule();
    },
    dispose() {
      disposed = true;
      cancel();
      intersect?.disconnect();
      resizer?.disconnect();
      canvas.removeEventListener('pointerdown', fromPointer);
      canvas.removeEventListener('pointermove', fromPointer);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointerleave', releasePointer);
      canvas.removeEventListener('pointercancel', releasePointer);
      canvas.removeEventListener('contextlost', lost);
      canvas.removeEventListener('contextrestored', restored);
      document.removeEventListener('scroll', soften, captureScroll);
      document.removeEventListener('keydown', keyDown);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', pageHide);
      window.removeEventListener('pageshow', pageShow);
      reduced?.removeEventListener?.('change', schedule);
      stage.release();
    },
  };
}
