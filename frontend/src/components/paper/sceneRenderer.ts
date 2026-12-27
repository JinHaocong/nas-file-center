import {
  WIDTH,
  HEIGHT,
  TAU,
  CYCLE,
  createSurfaces,
  pigments,
  ring,
  dot,
  clamp,
  smooth,
  type Frame,
  type PaperVariant,
} from './sceneCanvas';
import { createLandscape } from './sceneLandscape';
import { createSkiff } from './sceneSkiff';
import { RIPPLE_DURATION, RIPPLE_EXTENT } from './seaPhysics';
import type { PaperPhase } from '../../utils/paper';

/** The backdrop uses a layer behind the boat, so only crossing fish and touch-rings paint over the hull. */
export function createRenderer(
  canvas: HTMLCanvasElement,
  phase: PaperPhase,
  variant: PaperVariant,
  frame: Frame,
  scale: number,
) {
  const buffers = createSurfaces(scale);
  const moored = variant === 'empty';
  const colors = pigments(phase);
  try {
    const main = buffers.make(WIDTH, HEIGHT, canvas);
    const brushes = { main, scale, colors, frame, buf: buffers.make };
    const shore = createLandscape(brushes);
    const boat = createSkiff(brushes, moored);
    return {
      phase,
      scale,
      release: buffers.release,
      paint() {
        const t = ((frame.seconds % CYCLE) * TAU) / CYCLE;
        const pose = boat.position(t);
        const eclipse = shore.backdrop(t, pose, moored);
        boat.draw(t, pose, eclipse);
        shore.jumpingFish(frame.seconds);
        if (frame.drops.length) {
          main.save();
          main.beginPath();
          main.rect(0, 94, WIDTH, HEIGHT - 94);
          main.clip();
          for (const { x, y, age, power = 1 } of frame.drops) {
            const ink = power * (1 - frame.focus * 0.7);
            ring(main, colors.ink, x, y, age / RIPPLE_DURATION, ink, RIPPLE_EXTENT);
            ring(main, colors.glow, x, y, (age - 0.055) / 2.1, 0.72 * ink, 133);
            ring(main, colors.steel, x, y, (age - 0.18) / 1.93, 0.92 * ink, 110);
            ring(main, colors.ink, x, y, (age - 0.32) / 1.51, 0.68 * ink, 79);
            if (power > 0.6 && age < 0.52) for (let j = 0; j < 9; j++) {
              const q = clamp(age * (1.93 + 0.48 * Math.sin(j)));
              dot(main, x + Math.cos(j * 2.4) * q * 23, y - (7 + j) * Math.sin(Math.PI * q),
                0.69 + 0.3 * Math.cos(j), j % 3 ? colors.ink : colors.glow, (1 - smooth(q)) * ink);
            }
          }
          main.restore();
        }
        main.globalAlpha = 1;
        return pose;
      },
    };
  } catch {
    // Some in-app viewers can expose HTMLCanvasElement but return a null context.
    buffers.release();
    return null;
  }
}
