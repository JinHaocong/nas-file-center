import type { PaperPhase } from '../../utils/paper';
import { WIDTH, HEIGHT, clamp, smooth, sunPosition, type Frame, type PaperVariant, type Point } from './sceneCanvas';
import { createRenderer } from './sceneRenderer';

type Scene = NonNullable<ReturnType<typeof createRenderer>>;

/** Share the exact pose between both palettes. A premultiplied dissolve keeps the transparent
 * outer shoreline clean, and the moving light source prevents a second sun appearing mid-blend. */
export function sceneStage(canvas: HTMLCanvasElement, frame: Frame, variant: PaperVariant) {
  let current: Scene | null = null;
  let previous: Scene | null = null;
  let copy: CanvasRenderingContext2D | null = null;
  let origin: Point = [0, 0];
  let change = 0;
  function finish() {
    previous?.release();
    previous = null;
    frame.sun = undefined;
    if (copy) copy.canvas.width = copy.canvas.height = 0;
    copy = null;
  }
  function paint(phase: PaperPhase, scale: number, ms: number, moving: boolean, intro: number) {
    if (phase !== current?.phase || scale !== current?.scale) {
      if (current) origin = frame.sun ?? sunPosition(current.phase);
      finish();
      if (current && moving && current.phase !== phase && current.scale === scale) {
        previous = current;
        const temp = document.createElement('canvas');
        temp.width = canvas.width;
        temp.height = canvas.height;
        copy = temp.getContext('2d');
        change = ms;
      } else current?.release();
      current = createRenderer(canvas, phase, variant, frame, scale);
      if (!current) { finish(); return; }
    }
    const mix = moving ? smooth(clamp((ms - change) / 860)) : 1;
    if (previous && (!copy || mix >= 1)) finish();
    if (previous && copy) {
      const to = sunPosition(phase);
      frame.sun = [origin[0] + (to[0] - origin[0]) * mix, origin[1] + (to[1] - origin[1]) * mix];
      previous.paint();
      copy.globalCompositeOperation = 'copy';
      copy.drawImage(canvas, 0, 0);
    }
    const pose = current.paint();
    if (copy || intro < 1) {
      const c = canvas.getContext('2d')!;
      c.save();
      if (copy) {
        c.globalCompositeOperation = 'destination-in';
        c.fillStyle = '#000';
        c.globalAlpha = mix;
        c.fillRect(0, 0, WIDTH, HEIGHT);
        c.globalCompositeOperation = 'lighter';
        c.globalAlpha = 1 - mix;
        c.drawImage(copy.canvas, 0, 0, WIDTH, HEIGHT);
      }
      if (intro < 1) {
        const front = (WIDTH + 132) * (1 - (1 - intro) ** 2.2) - 64;
        const edge = c.createLinearGradient(front - 68, 0, front + 64, 0);
        edge.addColorStop(0, '#000');
        edge.addColorStop(1, '#0000');
        c.globalCompositeOperation = 'destination-in';
        c.globalAlpha = 1;
        c.fillStyle = edge;
        c.fillRect(0, 0, WIDTH, HEIGHT);
      }
      c.restore();
    }
    return pose;
  }
  return { paint, release() { finish(); current?.release(); current = null; } };
}
