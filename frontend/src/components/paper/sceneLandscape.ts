import {
  WIDTH as W,
  HEIGHT as H,
  HORIZON as horizon,
  TAU as tau,
  clamp,
  smooth,
  edge,
  dash,
  dot,
  halo,
  poly,
  ring,
  type Brushes,
  type Pose,
} from './sceneCanvas';
import { printLayers } from './scenePrint';
import { swellAt, warningBeam } from './seaPhysics';

const { abs, sin, cos, PI } = Math;

/** Paint the mountain silhouettes, grain and lattice once. Only reflections, weather and wildlife move. */
export function createLandscape(brushes: Brushes) {
  const { main: c, scale: S, colors, frame: env } = brushes;
  const { ink, steel, paper, glow, white, warm, night, dawn, dusk } = colors;
  const { sky, light, sx: baseX, sy: baseY, layers, land, lake, tower, stars, ripples, glitter, wisp, veil, rain, cargo } =
    printLayers(brushes);
  let sx = baseX, sy = baseY,
    towerX = 0,
    towerY = 0,
    panX = 0,
    panY = 0,
    eclipse = 0,
    wildlife = 1;
  const beam = c.createLinearGradient(0, 0, 182, 0);
  beam.addColorStop(0, '#fff5cf');
  beam.addColorStop(0.33, '#ffd494db');
  beam.addColorStop(0.76, '#ffcf955a');
  beam.addColorStop(1, '#ffdc9400');
  const alertBeam = c.createLinearGradient(0, 0, 274, 0);
  alertBeam.addColorStop(0, night ? '#fff2b6' : '#e79023');
  alertBeam.addColorStop(0.53, night ? '#ffc474e0' : '#df8524d7');
  alertBeam.addColorStop(1, '#f7973200');
  let alertStrength = 0;

  /** A pending decision briefly swings the lantern across the water toward the hull. */
  function signalSweep(t: number, pose: Pose) {
    const strength = alertStrength;
    if (!strength) return;
    const x = tower + towerX,
      y = 62 + towerY;
    const u = smooth(clamp(env.resultAge / 1.74));
    const angle = -0.17 + 0.46 * u;
    const reach = clamp((x - pose.x + 26) / 274);
    c.save();
    c.translate(x, y);
    c.scale(-1, 1);
    c.rotate(angle);
    c.scale(0.73 + 0.31 * reach, 1);
    for (let i = 0; i < 7; i++) {
      const spread = 4.2 + i * 2.65;
      poly(
        c,
        [
          [0, -0.85],
          [274, -spread],
          [274, spread],
          [0, 0.85],
        ],
        alertBeam,
        strength * (night ? 0.072 : 0.084) * (1 - 0.065 * i),
      );
    }
    c.restore();
    halo(c, x, y, 19, night ? '#ffcf84' : '#ffac32', strength * 0.83);
    dot(c, x, y, 2.36, night ? '#fff3c0' : '#c77419', strength);
    dot(c, x, y, 1.22, '#fff7d3', strength);
    const sweep = sin(PI * clamp((u - 0.48) / 0.52));
    for (let i = 0; i < 13; i++) {
      const depth = i / 13;
      const xx = x - (88 + 60 * depth) * (1.5 - u) + 7 * cos(19 * t + 0.9 * i);
      dash(
        c,
        xx,
        96 + depth * 17,
        8 + 3 * sin(7 * t + i),
        1.02,
        night ? '#ffd07e' : '#df7924',
        strength * sweep * (1 - depth) * 0.76,
      );
    }
  }

  function beacon(t: number) {
    const angle = 3 * t - 0.5;
    const sweep = cos(angle), near = sin(angle);
    const toward = Math.max(0, near) ** 16;
    const rotation = 1 - alertStrength;
    const x = tower + towerX, y = 62 + towerY;
    c.save();
    c.translate(x, y);
    c.scale(sweep, 1);
    for (let i = 0; i < 8; i++) {
      const width = 5 + 2.3 * i, pitch = near * 9 - 5;
      poly(c, [[0, -0.9], [183, pitch - width], [183, pitch + width], [0, 0.9]], beam,
        (0.047 + 0.019 * near) * (1 - 0.42 * env.focus) * rotation);
    }
    c.restore();
    halo(c, x, y, 18 + 12 * toward, '#ffe6b2', 0.13 + 0.52 * toward * rotation);
    if (toward > 0.01) {
      dash(c, x - 12, y - 0.39, 24, 0.78, '#ffecc3', toward * 0.63);
      dash(c, x - 0.39, y - 6, 0.78, 12, '#ffecc3', toward * 0.47);
    }
  }
  /** Wing tips trail the elbows. Birds glide during the rest interval between wing beats. */
  function ecology(t: number, pose: Pose) {
    if (night) {
      for (const [x, y, a, r] of stars) {
        const s = 0.52 + 0.28 * sin(3 * t + a) + 0.18 * cos(5 * t - a);
        dot(c, x, y, r, ink, edge(x) * s);
        if (r > 0.75) {
          dash(c, x - 0.27, y - 1.98, 0.54, 3.96, ink, 0.6 * s);
          dash(c, x - 1.85, y - 0.27, 3.7, 0.54, ink, 0.6 * s);
        }
      }
      beacon(t);
      const q = (t / tau + 0.24) % 1;
      if (q < 0.054) {
        const u = q / 0.054;
        let x = 630 - 105 * u,
          y = 6 + 38 * u;
        poly(
          c,
          [
            [x + 19, y - 6.85],
            [x, y],
          ],
          ink,
          0.57 * sin(PI * u),
          0.76,
        );
        dot(c, x, y, 1.1, white, 0.8 * sin(PI * u));
      }
    } else {
      for (let i = 0; i < 23; i++) {
        const x = (600 + i * 164 + 18 * sin(i * 3.3) + (t / tau) * 864) % 864,
          y = 22 + ((i * 37) % 40);
        dash(c, x, y, 8 + ((i * 13) % 58), 0.6, steel, 0.14 * edge(x));
        dash(c, x + 13, y - 2, 6 + ((i * 7) % 23), 0.62, steel, 0.09 * edge(x));
      }
      for (let i = 0; i < 6; i++) {
        const east = i < 4,
          u = ((t / tau) * (east ? 1 : -1) + [0.267, 0.292, 0.323, 0.35, 0.745, 0.77][i] + 1) % 1,
          x = W * u - panX * (east ? 8.7 : 4.5);
        const altitude = [38, 28, 34, 43, 26, 20][i] + sin(2 * t + i * 0.39) * 4 + 3 * cos(t * 3 + i * 0.77);
        const y = altitude - Math.max(0, 1 - abs(x - pose.x) / 110) * 18,
          z = t * (east ? 40 : 48) + i * 1.22;
        const flap = smooth(clamp(0.76 + 0.99 * cos(6 * t + i * 1.9))),
          tilt = sin(z) * flap;
        const size = [0.41, 0.69, 0.56, 0.35, 0.37, 0.49][i],
          elbow = -2.6 - tilt * 3.1,
          tip = -3.1 - flap * 6.6 * sin(z - 0.7),
          wing = 10.5 - 1.4 * abs(tilt);
        c.save();
        c.translate(x, y - 0.4 * tilt - panY * (east ? 3.2 : 1.3));
        c.rotate(0.27 * sin(t * 4 + i * 1.4));
        c.scale(size, size);
        c.globalAlpha = edge(x) * 0.94 * wildlife;
        c.fillStyle = ink;
        c.beginPath();
        c.moveTo(-wing, tip);
        c.quadraticCurveTo(-5, elbow - 1.7, 0, -0.2);
        c.quadraticCurveTo(4.3, elbow - 1.3, wing, tip - 1.3);
        c.quadraticCurveTo(4, elbow + 0.7, 1.3, 1.6);
        c.lineTo(0, 2.9);
        c.lineTo(-1.3, 1.6);
        c.quadraticCurveTo(-4.6, elbow + 0.2, -wing, tip);
        c.fill();
        c.restore();
      }
    }
  }
  function fish(sec: number, x: number, y: number, dir: number, scale: number) {
    const u = sec / 0.91;
    if (sec > -0.32 && sec < 0.6)
      ring(c, steel, x, y, (sec + 0.32) / 0.92, 0.53 * wildlife, 22);
    if (u > 0 && u < 1) {
      const altitude = 4 * 25 * u * (1 - u);
      const flight = x + dir * 91 * u;
      for (let i = 0; i < 4; i++) {
        const shift = 1.5 * sin(i * 1.6 + u * 20);
        dash(c, flight - 5 + shift, y + altitude * 0.42 + i * 1.28, (12 - i * 2) * scale,
          0.77, ink, (0.33 - 0.058 * i) * wildlife * sin(u * PI));
      }
      c.save();
      c.beginPath();
      c.rect(x - 120, 0, 240, y + 0.4);
      c.clip();
      const a = sin(u * PI * 4);
      c.translate(flight, y - altitude);
      c.scale(dir * scale, scale);
      c.rotate(Math.atan2((2 * u - 1) * 100, 91));
      c.fillStyle = ink;
      c.globalAlpha = 0.89 * wildlife;
      c.beginPath();
      c.moveTo(11, 0);
      c.quadraticCurveTo(5, -5, 1, -3.5);
      c.lineTo(-3, -6);
      c.lineTo(-2, -3.2);
      c.quadraticCurveTo(-5, -2.1, -8, -0.7);
      c.lineTo(-13, a * 2 - 4.2);
      c.lineTo(-12, a * 2);
      c.lineTo(-13, a * 2 + 3.5);
      c.lineTo(-8, 0.9);
      c.quadraticCurveTo(3, 5.8, 11, 0);
      c.fill();
      poly(
        c,
        [
          [-6, 0.6],
          [8, 0.3],
          [2, 2],
        ],
        paper,
        0.75 * wildlife,
      );
      dot(c, 7, -0.8, 0.57, paper, wildlife);
      c.restore();
    }
    for (const i of [0, 1]) {
      const v = sec - i * 0.91;
      if (v < 0 || v > 2) continue;
      const px = x + i * dir * 91;
      ring(c, ink, px, y, v / 1.74, 0.87 * wildlife);
      ring(c, ink, px, y, (v - 0.15) / 1.36, 0.68 * wildlife);
      if (v < 0.69) {
        for (let j = 1; j < 12; j++) {
          const p = v * (1.6 + 0.43 * cos(j * 2));
          if (p <= 1)
            dot(
              c,
              px + cos(j * 4.18) * p * 21,
              y - 4 * (5 + 9 * abs(sin(j * 1.6))) * p * (1 - p),
              (0.73 + 0.42 * sin(j)) * scale,
              ink,
              (1 - p) * 0.83 * wildlife,
            );
        }
      }
    }
  }
  function distantSkiff(t: number, moored: boolean) {
    if (night || moored) return;
    const x = 104 + (545 * t) / tau,
      y = 98 + 0.52 * sin(12 * t),
      a = 0.87 * wildlife * (1 - env.transport) * smooth(clamp((x - 104) / 90)) * smooth(clamp((648 - x) / 101));
    poly(
      c,
      [
        [x - 13, y - 4],
        [x + 11, y - 3],
        [x + 6, y],
        [x - 8, y],
      ],
      ink,
      a,
    );
    poly(
      c,
      [
        [x - 0.2, y - 20],
        [x - 9, y - 5],
        [x - 1, y - 5],
      ],
      steel,
      a,
    );
    poly(
      c,
      [
        [x + 1, y - 19],
        [x + 1, y - 5],
        [x + 8, y - 6],
      ],
      ink,
      a * 0.78,
    );
    dash(c, x, y - 21, 0.6, 18, ink, a);
    for (let j = 0; j < 8; j++)
      dash(c, x - 6 + j * 0.35 + 1.5 * cos(j * 2 + 8 * t), y + j + 1, 11 - j, 0.63, ink, a * 0.34 * (1 - j / 8));
    dash(c, x - 37, y, 27, 0.65, steel, 0.6 * a);
  }
  function drift(texture: HTMLCanvasElement, x: number, y: number, w: number, h: number, a: number) {
    if (a < 0.003) return;
    c.globalAlpha = clamp(a);
    c.drawImage(texture, x - w / 2, y - h / 2, w, h);
  }
  function clouds(t: number) {
    const x = sx + 127 * sin(t - 1.32) - 13 * cos(t * 2 - 0.45) - panX * 2;
    const y = sy + 7 + 3.4 * sin(2 * t + 0.26) - panY * 1.7;
    eclipse = clamp(0.95 - abs(x - sx) / 82) * smooth(0.8 + 0.15 * sin(t - 0.5));
    drift(veil, x, y, 185, 26, night ? 0.22 : 0.74);
    drift(veil, x - 38, y + 4, 159, 10, night ? 0.18 : 0.65);
    drift(veil, 249 + 48 * sin(t - 0.4) - panX * 4, 32 + 2 * cos(t), 172, 21, night ? 0.11 : warm ? 0.71 : 0.47);
    drift(veil, 210 + 43 * sin(t + 0.28) - panX * 4, 25 + 2 * cos(t), 100, 15, night ? 0.09 : warm ? 0.41 : 0.26);
    if (env.fog > 0.002) drift(rain, sx + 55 * sin(2 * t), sy + 9, 329, 87, env.fog * 0.93);
  }
  function mountainRange(t: number) {
    const haze = env.fog,
      wash = warm ? 0.88 : night ? 0.29 : 0.74;
    const x0 = -panX * 3.2,
      y0 = -panY * 0.77,
      x1 = -panX * 8.8,
      y1 = -panY * 1.55;
    // Horizontal parallax grows toward the front. A slower vertical shift keeps the shoreline low.
    drift(layers[0].canvas, W / 2 + x0, H / 2 + y0, W, H, 1 - haze * 0.6);
    drift(wisp, 265 + 42 * sin(t - 0.61) + x0, 63 + 2.6 * cos(2 * t) + y0, 352, 51, wash * 0.9);
    drift(wisp, 551 + 39 * sin(t + 0.4) + x0, 68 + 3 * sin(2 * t) + y0, 288, 41, wash * 0.76);
    if (dawn) {
      drift(veil, 307 + 51 * cos(t + .84) + x0, 67 + 4 * sin(2 * t), 384, 46, .68);
      drift(wisp, 566 + x0 - 77 * sin(t), 71 + 3 * sin(t - .68), 364, 33, .87);
    }
    if (dusk) {
      c.save(); c.translate(sx, sy + 7); c.scale(1, .38);
      halo(c, 0, 0, 128, '#ffab55', .54 * (1 - eclipse * .68));
      c.restore();
    }
    drift(layers[1].canvas, W / 2 + x1, H / 2 + y1, W, H, 1 - haze * 0.5);
    drift(wisp, 188 + 31 * cos(t + 0.2) + x1, 75 + 2.5 * sin(2 * t) + y1, 260, 28, wash);
    drift(wisp, 355 + 54 * sin(t - 0.92) + x1, 80 + 3.1 * cos(t + 0.35) + y1, 232, 35, wash * 0.77);
    drift(wisp, 669 + 26 * cos(t * 2 + 0.4) + x1, 70 + 1.8 * sin(2 * t) + y1, 264, 37, wash * 0.87);
    if (dawn) drift(wisp, 534 + x1 + 74 * sin(2 * t + 1.1), 85 + 2 * cos(2 * t), 435, 29, .9);
    drift(land.canvas, W / 2 + towerX, H / 2 + towerY, W, H, 1 - haze * 0.24);
    if (haze > 0.003) {
      for (let i = 0; i < 4; i++) {
        const x = 154 + 180 * i + 30 * sin(t + i),
          y = 68 + 8 * sin(t * 2 + i);
        drift(rain, x, y, 367, 109, haze * 0.94);
        drift(wisp, x + 17 * cos(t + i), y + 12, 271, 32, haze * (night ? 0.36 : 0.85));
      }
    }
    c.globalAlpha = 1;
    c.drawImage(lake.canvas, 0, 0, W, H);
    if (night || haze > 0.002) {
      const pulse = Math.max(0, sin(3 * t - 0.5)) ** 12;
      const a = night ? 0.42 + 0.4 * pulse : 0.68 * haze;
      const x = tower + towerX, y = 62 + towerY;
      if (haze > 0.002) {
        // The light scatters through the near fog while the headland itself disappears.
        c.save();
        c.translate(x, y);
        c.scale(cos(3 * t - 0.5), 1);
        poly(c, [[0, -1], [144, -19], [144, 11], [0, 1]], beam, haze * (night ? 0.39 : 0.28));
        c.restore();
        halo(c, x, y, 23, '#ffcb72', haze * (0.23 + pulse * 0.29));
      }
      halo(c, x, y, 11, glow, a);
      dot(c, x, y, 1.75, '#fff1b9', night ? 0.96 : haze);
    }
    for (let j = 1; j < 33; j++) {
      const s = sin(0.92 * j + t * 7) + 0.5 * cos(j * 2.1 - 9 * t),
        d = 1.8 + 0.67 * s;
      c.globalAlpha = 0.31 * (1 - j / 34) ** 2 * (1 - haze * 0.66);
      c.drawImage(
        land.canvas,
        0,
        (horizon - j * 1.34) * S,
        W * S,
        S * 1.26,
        towerX + 4 * s,
        horizon + j,
        W,
        0.57 + d * 0.24,
      );
    }
  }
  function transport(t: number) {
    if (env.transport <= 0.001) return;
    const p = (t / tau + 0.087) % 1,
      x = 80 + 703 * p + towerX * 0.8,
      y = 98 + 1.2 * sin(t * 2) + 0.39 * sin(10 * t);
    const a = env.transport * edge(x) * (1 - 0.55 * env.fog) * smooth(clamp(Math.min(p, 1 - p) * 18));
    if (a < 0.003) return;
    c.save();
    c.translate(x, y);
    c.rotate(0.018 * sin(t * 9) + 0.009 * sin(t * 13));
    c.globalAlpha = a;
    c.drawImage(cargo, -31, -19.5, 60, 24);
    c.restore();
    for (let k = 0; k < 11; k++) {
      const s = sin(k * 0.9 - 9 * t),
        r = 1 - k / 11;
      c.globalAlpha = a * 0.48 * r;
      c.drawImage(cargo, 0, (24 - k * 1.75) * S, 80 * S, 1.6 * S, x - 31 + s * 1.6, y + 1 + k * 0.88, 59, 0.69);
      dash(c, x - 17 - k * 3 + s, y + 1 + k * 0.3, 10 + r * 9, 0.48, steel, a * 0.72 * r);
      dash(c, x + 16 + s * 2, y + 0.84 + k * 0.25, 12, 0.47, steel, a * 0.37 * r);
    }
    if (night) halo(c, x - 20.5, y - 17.3, 4, '#ffd0a5', a * (0.46 + 0.43 * cos(12 * t)));
  }

  function weather(t: number, pose: Pose) {
    if (env.fog > 0.003) {
      // Wisps below the shoreline drift apart before the more distant hills come back into focus.
      const retreat = env.recovery < 0 ? 0 : smooth(clamp(env.recovery / 1.75));
      for (const side of [-1, 1]) {
        const x = pose.x + side * (91 + 165 * retreat) + 34 * sin(2 * t + side);
        drift(rain, x, 93 + side * 6, 438, 92, env.fog * 0.91);
        drift(wisp, x + side * 67, 106 + 6 * sin(t * 4 + side), 267, 23, env.fog * (night ? 0.33 : 0.72));
      }
    }
    if (env.recovery >= 0) {
      const u = env.recovery / 2.25;
      const flash = sin(PI * u) ** 2;
      const origin = tower + towerX;
      halo(c, origin, 62 + towerY, 14, night ? glow : '#ffca74', flash * 0.75);
      ring(c, glow, origin, 99, u, 0.67, 55);
      // A single reflected glint crosses the lake as the view reconnects.
      for (let i = 0; i < 17; i++) {
        const q = u * 1.48 - i * 0.024;
        if (q <= 0 || q >= 1) continue;
        const x = origin + (pose.x - origin) * q;
        const y = 98 + q * 15 + sin(q * PI) * 8;
        dash(c, x, y + cos(i * 3.7), 7 - i * 0.28, 1.04, glow, (1 - i / 17) * sin(PI * q) * 0.82);
      }
    }
  }

  /** Shallow ripples split the source into short, differently moving bars. Sample incoming touch
   * waves and the near bow's pressure at the same depth, so the reflected path actually bends. */
  function brokenLight(t: number, pose: Pose, shine: number) {
    const strength = shine * (night ? 0.89 : dusk ? 0.96 : dawn ? 0.66 : 0.32) * (1 - 0.38 * env.focus);
    if (strength < 0.02) return;
    const cool = night ? '#83a8d7' : dusk ? '#e56834' : dawn ? '#da9877' : '#e38a5e';
    const bright = night ? '#e1efff' : dusk ? '#fff0b3' : dawn ? '#fff7df' : '#fffefa';
    const sourceWidth = night ? 10 : dusk ? 18 : 14;
    const separation = Math.max(0, sx - pose.x - 56);
    const boatEnergy =
      Math.exp(-separation / 111) *
      (0.46 + 0.61 * abs(env.bank) + 0.25 * env.transport + (env.tiltAge < 0 ? 0 : Math.exp(-env.tiltAge * 1.7)));
    for (let i = 0; i < 34; i++) {
      const u = (i + 0.5) / 34,
        d = 0.34 * u + 0.66 * u * u;
      const phase = i * 1.792 + 9 * t;
      const y = 94.6 + 53 * d - panY * d * 4.1 + 0.55 * sin(phase);
      const slope = sin(32 * d - 7 * t) + 0.56 * cos(73 * d + 11 * t);
      const bend = swellAt(env, sx, y);
      const bow = boatEnergy * sin(0.12 * separation + d * 24 - 16 * t);
      const centre = sx - 10 * panX * d + slope * (2.5 + 6 * d) + 15 * bend + bow * 7;
      const half = (sourceWidth + 20 * d) * (0.68 + 0.28 * cos(phase - 3 * t)) * (1 + 0.35 * abs(bend));
      const alpha = strength * (1 - d) ** 1.08 * (0.5 + 0.39 * sin(phase + 3 * t));
      const crest = y + 0.62 * bend + 0.45 * bow;
      dash(c, centre - half, crest, 2 * half, 0.61 + 0.47 * d, cool, alpha * 0.55);
      for (let j = 0; j < 3; j++) {
        const wave = phase + j * 4.31 + 5 * t;
        const lens = 0.52 + 0.48 * sin(wave);
        const w = (2.3 + (4 + 9 * d) * lens) * (1 + 0.4 * abs(bend));
        const x = centre + half * ((j - 1) * 0.86 + 0.38 * cos(wave - 2 * t)) - w / 2;
        const a = strength * (1 - d) * (0.3 + 0.67 * lens);
        dash(c, x, crest + 0.84 * sin(wave), w, 0.63 + 0.57 * lens, j === 1 ? bright : cool, a);
        if (j === 1 && i % 6 === 1) {
          const spark = Math.max(0, cos(phase - 4 * t)) ** 6;
          dash(c, x + w * 0.52, crest - 2.3, 0.82, 4.7, bright, a * spark);
          if (spark > 0.35) halo(c, x + w * 0.52, crest, 5.6, bright, 0.42 * a * spark);
        }
      }
    }
  }

  function backdrop(t: number, pose: Pose, moored: boolean) {
    const { energy } = env;
    alertStrength = warningBeam(env.resultAge, env.conflict, env.focus);
    sx = env.sun?.[0] ?? baseX;
    sy = env.sun?.[1] ?? baseY;
    panX = env.panX;
    panY = env.panY;
    sx -= panX * 1.4;
    sy -= panY * .62;
    wildlife = (0.08 + 0.92 * energy) * (1 - env.fog * 0.82) * (1 - env.focus * 0.61);
    towerX = -panX * 15.2;
    towerY = -panY * 3.05;
    c.globalAlpha = 1;
    c.clearRect(0, 0, W, H);
    c.drawImage(sky.canvas, 0, 0, W, H);
    c.drawImage(light.canvas, sx - 56, sy - 56, 112, 112);
    clouds(t);
    ecology(t, pose);
    if (warm) {
      for (let i = 0; i < 20; i++) {
        const x = (i * 127.8 + 74 * cos(i * 17) + (t / tau) * W + W) % W,
          y = 27 + 35 * (0.5 + 0.5 * cos(i * 9));
        dash(c, x, y, 15 + 33 * abs(sin(i)), 0.56, white, 0.54 * edge(x));
        dash(c, x + 10, y + 2, 7 + 18 * abs(sin(i)), 0.56, white, 0.37 * edge(x));
      }
    }
    mountainRange(t);
    if (dawn) drift(veil, 270 - panX * 14 + 68 * sin(2 * t + 0.1), 94, 317, 18, 0.56);
    if (warm || night) {
      c.save();
      c.translate(sx, 101); c.scale(1, 0.32);
      halo(c, 0, 0, dusk ? 102 : 76, dusk ? '#ffb258' : dawn ? '#ffdfaa' : '#c0d2f2',
        (night ? .13 : dusk ? .40 : .28) * (1 - eclipse * .65) * (1 - env.fog * .81));
      c.restore();
    }
    for (const [x, d, p, len] of ripples) {
      let a = 6 * t + 11 * d - x * 0.07;
      const sway = sin(a) + 0.39 * sin(8 * t + x * 0.044 + 28 * d + p);
      dash(
        c,
        x + sway * (1 + d * 5) - panX * (10 + d * 14),
        horizon + 1 + d * 58 + cos(a) * (0.3 + d) - panY * d * 4.1,
        1 + (9 + 10 * d) * len ** 2 * (1 + 0.38 * sin(p + t * 5)),
        0.42 + 0.48 * len,
        steel,
        edge(x) * (0.34 + 0.28 * cos(t * 7 - p + 18 * d)) * (1 - d) ** 1.26,
      );
    }
    const shine = (1 - eclipse * 0.56) * (1 - env.fog * 0.78);
    brokenLight(t, pose, shine);
    for (const [x, d, p, l] of glitter) {
      let dx = x * (23 + d * 63) + sin(p + t * 8 + d * 28) * 3;
      const y = 95 + d * 51 + cos(7 * t + p) * 1.3 - panY * d * 4.1;
      dx += swellAt(env, sx + dx, y) * 9 - panX * d * 10;
      if (dusk && l > .38) {
        dash(c, sx + dx * .78 - 3, y + 1.44, 4 + 13 * l, .74, '#fff3cc',
          (1 - d) * shine * (.39 + .38 * sin(9 * t + p + d * 11)));
      }
      dash(
        c,
        sx + dx,
        y,
        2 + 6 * l,
        0.42 + 0.44 * l,
        night ? '#bbd6f3' : glow,
        (1 - d) ** 1.34 * (0.46 + 0.43 * sin(7 * t + p + d * 13)) * shine * (warm || night ? .65 : .89),
      );
      if (night)
        dash(
          c,
          tower + towerX + 0.58 * dx,
          94 + d * 24,
          1 + 4 * l,
          0.56,
          glow,
          0.46 * (1 - d) * (0.42 + 0.58 * Math.max(0, sin(3 * t - 0.5)) ** 12),
        );
    }
    distantSkiff(t, moored);
    transport(t);
    weather(t, pose);
    signalSweep(t, pose);
    return eclipse;
  }
  function jumpingFish(seconds: number) {
    wildlife *= 1 - Math.max(env.transport, env.scan, env.fog);
    if (wildlife > 0.024 && env.resultAge < 0 && env.recovery < 0) {
      fish(seconds - 5.8, 208, 112, 1, 0.83);
      fish(seconds - 6.17, 191, 110, 1, 0.55);
      fish(seconds - 15.65, 629, 113, -1, 0.76);
    }
  }
  return { backdrop, jumpingFish };
}
