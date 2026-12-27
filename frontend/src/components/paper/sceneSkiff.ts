import {
  WIDTH as W,
  HEIGHT as H,
  TAU as tau,
  clamp,
  smooth,
  randomSequence,
  dash,
  dot,
  halo,
  poly,
  ring,
  type Brushes,
  type Point,
  type Pose,
  type Context,
} from './sceneCanvas';
import { raisedSail, swellAt, warningBrake } from './seaPhysics';
const { sin, cos, exp, PI } = Math;

/** The folded skiff, its rippled reflection, and an optional completion signal share one hull geometry. */
export function createSkiff({ main, scale: S, buf, colors, frame }: Brushes, moored: boolean) {
  const { ink, steel, paper, white, glow, dawn, warm, night } = colors;
  const hull = buf(244, 117);
  const rand = randomSequence(3502596309);
  let boatLayer: Context | undefined;
  let c = main;
  // Glyphs are sampled on a fixed lattice. Each paper plane has a separate ink density.
  const patterns = [' ..:·:', '.:;+!=', '/lt+7*', '7%#X$8', '8X@W##'].map(chars => {
    const k = buf(96, 96);
    k.font = 'bold 4.4px Menlo,monospace';
    k.fillStyle = night ? '#dfeaf8' : '#121a20';
    for (let y = 0; y < 96; y += 4)
      for (let x = 0; x < 96; x += 3) {
        k.globalAlpha = 0.67 + 0.32 * rand();
        k.fillText(chars[Math.floor(rand() * chars.length)], x + 0.08, y + 3.5);
      }
    const texture = hull.createPattern(k.canvas, 'repeat');
    if (!texture) return 'transparent';
    if (typeof DOMMatrix !== 'undefined') texture.setTransform?.(new DOMMatrix().scale(1 / S));
    return texture;
  });
  const tones = night
    ? ['#232732', '#373f4d', '#5c6676', '#87909d', '#abb9c7']
    : ['#fffefa', '#e8e8e3', '#c2c6c6', '#6b757c', '#222d35'];
  const gain = night ? [0.24, 0.45, 0.65, 0.83, 0.98] : [0.13, 0.34, 0.57, 0.77, 0.98];
  // Local coordinates use x along the keel, y up and z toward the viewer.
  const origami = [
    [-86, 39, 0],
    [86, 39, 0],
    [-44, -3, 8],
    [44, -3, 8],
    [-44, -3, -8],
    [44, -3, -8],
    [-2, 74, -1],
    [-4, 13, 22],
    [0, 14, -22],
    [-44, 14, 0],
    [42, 14, 0],
    [0, 15, 4],
  ];
  function swell(t: number, x: number) {
    return (
      2.25 * sin(6 * t - 0.023 * x - 0.8) +
      1.22 * sin(9 * t + 0.036 * x + 0.28) +
      0.62 * sin(13 * t - 0.049 * x) +
      0.35 * sin(16 * t + 0.071 * x)
    );
  }
  // A tap displaces one side of the folded hull. Easing to equilibrium also drives the two bow waves.
  function buoyancy(age: number) {
    if (age < 0 || age >= 2.8) return 0;
    const stop = smooth(clamp((2.8 - age) / 0.6));
    return 1.32 * exp(-1.74 * age) * sin(age * 9.45) * stop;
  }
  function position(t: number, lag = 0): Pose {
    const { energy, approach, tiltAge, tiltSide } = frame;
    const sample = lag > 0 ? frame.wake(lag) : frame;
    const age = frame.resultAge - lag;
    const lift = raisedSail(age, frame.conflict);
    // Decelerate only the boat. The illuminated water and the lighthouse keep their own rhythm.
    const brake = warningBrake(age, frame.conflict);
    t -= brake * 0.62 * tau / 24;
    const steer = sample.steering * (1 - brake * .72);
    const bank = sample.bank * (1 - brake * .8);
    const x = moored ? 416 + 2.2 * cos(4 * t) : 395 + 68 * sin(t + 0.39) + 9 * sin(2 * t - 0.15)
      + steer * 13 - bank * 2.9 - sample.panX * 5.5 + lift * 10.5,
      d = moored ? 0.87 : 0.94 + 0.064 * cos(t - 0.64),
      base = moored ? 108 : 104 + 5 * cos(t - 0.64),
      a = swell(t, x - 31) + 4.7 * swellAt(frame, x - 31, base, lag),
      b = swell(t, x + 31) + 4.7 * swellAt(frame, x + 31, base, lag);
    const heave = buoyancy(tiltAge - lag),
      heel = tiltSide * buoyancy(tiltAge - lag - 0.043);
    if (moored)
      return {
        x: x + heel * 1.2,
        y: 108 + 0.23 * (a + b) + heave * 4.1,
        scale: d,
        yaw: 0.28 + 0.05 * cos(4 * t) + 0.18 * steer,
        pitch: -0.21 + 0.02 * cos(5 * t) + heave * 0.07,
        roll: (b - a) / 116 - 0.018 + 0.105 * heel + 0.039 * bank,
      };
    const near = smooth(approach) * exp(-lag * (1 - approach) * 1.8);
    const travel = 1 - near,
      sway = 0.63 + 0.37 * energy;
    return {
      x: x - 116 * travel + sin(PI * near) * 19 + heel * 4,
      y: 94 + near * (10 + 5 * cos(t - 0.64) + (0.25 * (a + b) + 0.5 * swell(t, x)) * sway + heave * 5.3
        + swellAt(frame, x, base, lag) * 2.05 - 2.1 * lift - sample.panY * 1.75),
      scale: d * (0.3 + 0.7 * near),
      yaw: 0.25 + 0.27 * cos(t + 0.46) + 0.052 * sin(4 * t + 0.5) + 0.395 * steer - 0.052 * bank + 0.38 * travel + 0.105 * heel - 0.19 * lift,
      pitch: -0.24 + 0.048 * sin(5 * t + 1.1) * sway + 0.086 * heave + 0.055 * lift,
      roll: ((b - a) / 70 + 0.012 * sin(4 * t)) * sway - 0.027 + 0.027 * steer + 0.143 * heel + 0.075 * bank - 0.09 * lift,
    };
  }
  const beam = warm ? hull.createLinearGradient(2, 62, 225, 32) : null;
  if (beam) {
    beam.addColorStop(0, dawn ? '#5d97bd' : '#b05d4f');
    beam.addColorStop(0.45, dawn ? '#ffeece' : '#ffbe76');
    beam.addColorStop(0.86, dawn ? '#ffab6d' : '#ff8743');
    beam.addColorStop(1, '#ffca83');
  }
  const shine = hull.createLinearGradient(120, 5, 153, 100);
  shine.addColorStop(0, '#fff4de');
  shine.addColorStop(0.57, '#ffeecc00');
  shine.addColorStop(1, dawn ? '#4795a099' : '#ae424578');

  function foldBoat(t: number, pose: Pose, eclipse: number) {
    const { x, y, scale, yaw, pitch, roll } = pose,
      ox = Math.round(x) - 122,
      oy = Math.round(y) - 97;
    hull.clearRect(0, 0, 244, 117);
    hull.lineJoin = 'round';
    const lift = raisedSail(frame.resultAge, frame.conflict);
    const pt = origami.map<Point>(([u, v, k], vertex) => {
      // Unfold the actual paper facets around their creases. The reflection uses these same vertices.
      if (vertex === 6) { u -= 7 * lift; v += 12.5 * lift; k += 8 * lift; }
      if (vertex === 9 || vertex === 10) { u *= 1 + 0.13 * lift; v += lift * 2.4; }
      if (vertex === 11) { u += 4 * lift; k += 9 * lift; }
      if (vertex === 1) v += 4.8 * lift;
      const X = u * cos(yaw) + k * sin(yaw),
        Z = k * cos(yaw) - u * sin(yaw),
        Y = -v * cos(pitch) - Z * sin(pitch),
        z = (scale * 930) / (930 - Z);
      return [x - ox + z * (X * cos(roll) - Y * sin(roll)), y - oy + z * (X * sin(roll) + Y * cos(roll))];
    });
    // The sunrise illuminates the right surfaces; the other faces receive a cooler reflected wash.
    const lightStrength = (1 - 0.54 * eclipse) * (1 - 0.65 * frame.fog);
    function plane(ii: number[], l: number) {
      const v = ii.map(i => pt[i]);
      poly(hull, v, tones[l]);
      hull.save();
      hull.clip();
      if (beam) {
        const facing = ii.includes(1) || ii[0] === 6;
        dash(
          hull,
          0,
          0,
          244,
          117,
          beam,
          lightStrength * (facing ? 0.48 : l === 0 ? 0.2 : 0.12) * (0.91 + 0.09 * cos(4 * t + roll * 12)),
        );
        if (facing) {
          dash(hull, 0, 0, 244, 117, shine, 0.49 * lightStrength);
        }
      }
      hull.translate(-(ox % 96), -(oy % 96));
      dash(hull, -95, -95, 440, 320, patterns[l], gain[l]);
      hull.restore();
      poly(hull, [...v, v[0]], ink, 0.78, 0.78);
    }
    plane([0, 4, 8], 3);
    plane([1, 8, 5], 4);
    plane([0, 8, 9], 4);
    plane([1, 8, 10], 4);
    plane([9, 6, 11], 0);
    plane([6, 10, 11], 3);
    plane([9, 11, 10, 3, 2], 3);
    plane([0, 2, 7], 4);
    plane([2, 3, 7], 2);
    plane([1, 7, 3], 1);
    poly(hull, [pt[0], pt[7], pt[1]], white, 0.95, 1.48);
    poly(hull, [pt[6], pt[11]], white, 0.9, 1.15);
    poly(hull, [pt[2], pt[7]], white, 0.63, 0.85);
    if (warm) {
      poly(hull, [pt[6], pt[10]], '#ffcf85', 0.82 * lightStrength, 0.93);
      poly(hull, [pt[7], pt[1]], '#fff2d0', lightStrength, 1.42);
    }
    // The facet facing the sun catches only a slender moving rim, repeated in its reflection.
    if (warm || night) {
      const glint = (0.52 + 0.48 * cos(5 * t + 3 * yaw)) * (1 - frame.fog * .68);
      const rim = night ? '#cce5ff' : dawn ? '#fff8d1' : '#ffcc74';
      poly(hull, [pt[6], pt[10]], rim, .24 + .55 * glint, 1.38);
      poly(hull, [pt[7], pt[1]], rim, .41 + .55 * glint, 1.83);
      const u = .51 + .41 * sin(4 * t + 2 * yaw);
      const hx = pt[7][0] * (1 - u) + pt[1][0] * u, hy = pt[7][1] * (1 - u) + pt[1][1] * u;
      halo(hull, hx, hy, 6, rim, glint * .63);
      dot(hull, hx, hy, 1.14, '#fff9de', glint * .91);
    }
    if (lift > 0) {
      const apex = pt[6], fold = pt[11];
      const seam: Point = [fold[0] + lift * 8, fold[1] - 0.7];
      poly(hull, [pt[9], apex, fold], '#fff2c8', 0.32 * lift);
      poly(hull, [apex, seam, fold], night ? '#eeb876' : '#df803e', 0.78 * lift);
      poly(hull, [apex, fold], white, 0.95 * lift, 1.25);
      poly(hull, [apex, pt[10]], night ? '#ffe6aa' : '#ffba68', 0.94 * lift, 1.18);
      halo(hull, apex[0], apex[1], 11, '#fff0bd', 0.65 * lift);
    }
    // Reflection is sampled from the actual folded facets and distorted row by row.
    const water = y - 0.6,
      low = water - oy;
    const impulse = (frame.tiltAge < 0 ? 0 : exp(-frame.tiltAge * 1.9)) + .44 * Math.abs(frame.bank) + .68 * lift;
    for (let j = 1; j < 43; j += 0.78) {
      const z = j / 43,
        crest = swellAt(frame, x, water + j) + 0.55 * (swellAt(frame, x + 33, water + j) - swellAt(frame, x - 33, water + j)),
        q = sin(j * 0.81 - t * 8) + 0.59 * sin(j * 1.63 + t * 12) + crest * 1.86,
        len = 0.44 + 0.51 * cos(j * 2.2 - t * 4) ** 2;
      c.globalAlpha = (1 - z) ** 1.55 * (0.64 + 0.105 * sin(j + 5 * t));
      const impact = impulse * sin(j * .68 - 17 * t) * (1 - z);
      const dx = q * (1.25 + 9 * z) + sin(4 * t + 1.88 * j) * z * 13 + impact * 6.3;
      c.drawImage(
        hull.canvas,
        0,
        Math.max(0, (low - 1.84 * j + q * 1.55) * S),
        244 * S,
        S * 1.46,
        ox + dx + crest * 4.3,
        water + j + crest * 0.65 + impact * .69,
        244,
        len,
      );
    }
    c.save();
    c.globalAlpha = 1;
    c.beginPath();
    c.moveTo(x - 118, oy);
    c.lineTo(x + 118, oy);
    for (let u = 118; u >= -118; u -= 2)
      c.lineTo(x + u, y + roll * u + 0.85 * sin(0.25 * u + 7 * t) + 0.27 * sin(u * 1.22 - 8 * t) + 1.6 * swellAt(frame, x + u, y));
    c.closePath();
    c.clip();
    c.drawImage(hull.canvas, ox, oy, 244, 117);
    c.restore();
  }
  function trail(t: number, pose: Pose) {
    // Sample the contact curve in the past, so a turn does not drag the old wake with it.
    for (let i = 0; i < 13; i++) {
      const n = (i + (((t / tau) * 144) % 1)) / 13,
        pt = position(t - n * 0.54, (n * 0.54 * 24) / tau);
      for (let side of [-1, 1]) {
        const curl = (pt.yaw - pose.yaw) * 25 * (1 - n);
        let x = pt.x + side * (39 * pt.scale + 40 * n) + curl,
          y = pt.y + side * pt.roll * 36 + n * 10 + side * curl * .17;
        const silk = clamp(Math.abs(curl) / 9 + Math.abs(pt.roll - pose.roll) * 3.6) * (1 - n) * clamp(n * 14);
        if (silk > .03) {
          dash(c, x - 4, y + 1.8, 12, 1, night ? '#bedaff' : warm ? '#ffb465' : '#60828a', silk * .91);
          dash(c, x - 2, y + 3.2, 7, .87, white, silk * .85);
        }
        let v = clamp(0.56 - side * 0.44 * cos(t + 0.39));
        poly(
          c,
          [
            [x - side * 11, y + 1],
            [x, y],
            [x + side * 11, y - 1.2],
            [x + side * 16, y - 2],
          ],
          steel,
          (0.23 + 0.43 * v) * (1 - n) ** 1.4 * clamp(n * 18),
          0.65,
        );
      }
    }
    for (let i = 0; i < 49; i++) {
      const u = (-56 + i * 2.35) * pose.scale,
        offset = sin(17.11 * i + t * 7);
      dash(
        c,
        pose.x + u + offset * 3,
        pose.y + u * pose.roll + 1.2 * sin(4 * i + t * 8),
        4 + 3 * sin(i * 0.61 + 4 * t),
        0.57 + 0.41 * cos(i * 2.7 + 9 * t),
        ink,
        0.42 + 0.32 * offset,
      );
    }
  }
  /** A low elliptical sounding pulse, with two returning echoes at the water line. */
  function sounding(pose: Pose) {
    if (frame.scan < 0.002) return;
    const blue = night ? '#8de6eb' : '#137884';
    const a = frame.scan * (1 - frame.focus * 0.64);
    const x = pose.x, y = pose.y + 3.8;
    c.save();
    c.beginPath();
    c.rect(0, 94, W, H - 94);
    c.clip();
    c.lineCap = 'round';
    for (let i = 0; i < 3; i++) {
      const elapsed = (frame.scanAge % 1.24) + i * 1.24;
      if (elapsed > frame.scanAge || elapsed >= 3.12) continue;
      const n = elapsed / 3.12;
      const radius = 8 + 205 * (1 - (1 - n) ** 1.45);
      const power = a * smooth(clamp(n * 12)) * (1 - n ** 1.35);
      const position = 2.2 * elapsed;
      c.lineWidth = 1.45 - n * 0.7;
      c.strokeStyle = blue;
      for (let k = 0; k < 2; k++) {
        const angle = position + k * PI;
        c.beginPath();
        c.ellipse(x, y, radius, radius * 0.147, 0, angle - 2.87, angle - 0.69);
        c.globalAlpha = power * 0.51;
        c.stroke();
        c.beginPath();
        c.ellipse(x, y, radius, radius * 0.147, 0, angle - 0.63, angle);
        c.globalAlpha = power;
        c.stroke();
        dot(c, x + radius * cos(angle), y + radius * 0.147 * sin(angle), 1.9, blue, power);
      }
      ring(c, steel, x, y, n, power * 0.7, 156);
    }
    c.restore();
  }
  /** Carry flecks back along earlier hull positions. The stronger side follows the direction of travel. */
  function freightWake(t: number) {
    if (frame.transport < 0.002) return;
    const intensity = frame.transport * (1 - 0.66 * frame.focus);
    const glint = night ? '#facf82' : '#c65b2b';
    for (let k = 0; k < 32; k++) {
      const n = (k + (frame.transportAge * 15) % 1) / 32;
      const past = t - 0.46 * n;
      const history = position(past, n * 1.76);
      const direction = Math.tanh((68 * cos(past + 0.39) + 18 * cos(2 * past - 0.15)) / 19);
      for (const side of [-1, 1]) {
        const rear = 0.5 - 0.5 * side * direction;
        const strength = intensity * (0.32 + rear * 0.68) * smooth(clamp(n * 16)) * (1 - n ** 1.42);
        const x = history.x + side * (32 * history.scale + 131 * n);
        const y = history.y + history.roll * side * 31 + 1.2 + (12 + 5 * rear) * n;
        const scatter = 2.2 * sin(26 * n + t * 7 + side) + 1.3 * cos(44 * n - t * 13);
        poly(c, [[x, y + scatter], [x + 6 * side, y + scatter + 0.35], [x + 10 * side, y + scatter + 0.83]],
          steel, strength * 0.85, 1.17);
        dash(c, x - side * 6, y + 2 - scatter * 0.65, 6, 1.25, white, strength);
        if (k % 3 === 0) dash(c, x, y - 1.6, 2.8 + n * 3.3, 1.75, glint, strength);
      }
    }
  }
  // A fixed set of paper flecks travel from the fold to the task signal and return.
  const flecks: {
    x: number;
    y: number;
    tx: number;
    ty: number;
    warnX: number;
    warnY: number;
    z: number;
    dx: number;
    dy: number;
    ringPt: boolean;
  }[] = [];
  for (let i = 0; i < 815; i++) {
    let q = rand(),
      r = rand();
    if (r + q > 1) {
      q = 1 - q;
      r = 1 - r;
    }
    const face =
      i % 4 === 0
        ? [
            [-3, -71],
            [-44, -14],
            [36, -13],
          ]
        : i % 4 === 1
          ? [
              [-83, -40],
              [-41, 1],
              [20, -8],
            ]
          : i % 4 === 2
            ? [
                [84, -41],
                [39, 1],
                [-29, -6],
              ]
            : [
                [-72, -33],
                [40, 0],
                [-40, 0],
              ];
    const [x, y] = [0, 1].map(k => face[0][k] * (1 - q - r) + face[1][k] * q + face[2][k] * r);
    const ringPt = i < 460,
      a = (tau * i) / 460,
      R = 31 + (rand() - 0.5) * 3.3,
      u = rand(),
      thickness = (rand() - 0.5) * 5;
    const tx = ringPt ? R * cos(a) : u < 0.37 ? -15 + u * 29 : -4 + (u - 0.37) * 33,
      ty = ringPt ? R * sin(a) : u < 0.37 ? -1 + u * 31 + thickness : 10 - (u - 0.37) * 35 + thickness;
    const theta = i * 2.39996, rDot = 3.65 * Math.sqrt(clamp((u - 0.72) / 0.28));
    const warnX = ringPt ? tx : u < 0.72 ? thickness * (1.55 - u * 0.72) : rDot * cos(theta);
    const warnY = ringPt ? ty : u < 0.72 ? -16 + u * 29 : 13.2 + rDot * sin(theta);
    flecks.push({ x, y, tx, ty, warnX, warnY, z: rand(), dx: (rand() - 0.5) * 114, dy: -rand() * 40 + 10, ringPt });
  }
  function confirmation(p: Pose, mix: number, sec: number) {
    const warn = frame.conflict;
    const lift = raisedSail(sec, frame.conflict);
    const rollCos = cos(p.roll), rollSin = sin(p.roll);
    const width = cos(p.yaw);
    const ox = p.x,
      oy = p.y - 50;
    const signal = warn ? (night ? '#ffbf66' : '#aa5213') : (night ? '#8ee7c0' : '#21765c');
    const wash = warn ? (night ? '#67401b' : '#fff0d3') : (night ? '#193a38' : '#f3faf6');
    if (mix > 0.48) {
      const q = smooth((mix - 0.48) / 0.52);
      halo(c, ox, oy, 62, wash, q * 0.9);
      dot(c, ox, oy, 32, paper, q * 0.92);
      ring(c, ink, ox, 110, (sec - 0.15) / 2.6, 0.75);
      ring(c, ink, ox, 110, (sec - 0.45) / 2.3, 0.63);
    }
    for (let i = 0; i < flecks.length; i++) {
      const f = flecks[i],
        v = smooth(clamp(mix * 1.28 - f.z * 0.28)),
        arc = sin(PI * v),
        pulse = sin(5 * sec + f.dx);
      const rise = clamp((-f.y - 15) / 56);
      const px = (f.x - 7 * lift * rise) * width, py = f.y - lift * 12.5 * rise;
      const x = ox + (px * rollCos - py * rollSin) * p.scale * (1 - v) + v * (warn ? f.warnX : f.tx) + f.dx * arc,
        y = p.y + (px * rollSin + py * rollCos) * p.scale * (1 - v) + v * ((warn ? f.warnY : f.ty) - 50) + arc * f.dy;
      const sz = (0.96 + 0.97 * f.z) * (1 + 0.12 * pulse),
        color = f.ringPt && i % 10 === 0 ? glow : signal;
      dash(c, x - sz * 0.5, y - sz * 0.5, sz, sz, color, clamp(mix * 2.9) * (0.64 + f.z * 0.36));
      if (i % 5 === 0)
        dash(c, x + sin(9 * sec + y * 0.68) * 3, 105 + (90 - y) * 0.51, sz * 2, 0.86, signal, 0.28 * mix);
    }
    if (warn) {
      // A quiet double pulse replaces the success burst. The glyph remains distinct without colour.
      const alpha = smooth(clamp((mix - 0.65) / 0.35));
      poly(c, [[ox - 3.4, oy - 16], [ox + 3.4, oy - 16], [ox + 2.2, oy + 5], [ox - 2.2, oy + 5]], signal, alpha);
      dot(c, ox, oy + 13, 3.4, signal, alpha);
      for (let i = 0; i < 2; i++) {
        const progress = clamp((sec - 0.7 - i * 0.66) / 0.89);
        c.beginPath();
        c.arc(ox, oy, 33 + progress * 10, 0, tau);
        c.strokeStyle = signal;
        c.lineWidth = 1.35;
        c.globalAlpha = 0.52 * sin(PI * progress) * mix;
        c.stroke();
      }
      return;
    }
    poly(
      c,
      [
        [ox - 14, oy - 1],
        [ox - 4, oy + 10],
        [ox + 16, oy - 12],
      ],
      signal,
      clamp((mix - 0.72) * 3.6),
      3.4,
    );
    for (let j = 0; j < 9; j++) {
      const u = clamp((sec - 0.99) / 0.9),
        a = (j * tau) / 9,
        r = 34 + 19 * u;
      poly(
        c,
        [
          [ox + r * cos(a), oy + r * sin(a)],
          [ox + (r + 4) * cos(a), oy + (r + 4) * sin(a)],
        ],
        glow,
        sin(u * PI) * 0.84,
        1.4,
      );
    }
  }
  function dock(t: number, pose: Pose) {
    for (let w = 0; w < 2; w++) {
      const x = w ? 563 : 514,
        y = 107;
      dash(c, x - 3, y - 24, 6, 28, ink, 0.93);
      dash(c, x - 1.8, y - 22, 1.2, 25, steel, 0.68);
      dash(c, x - 4, y - 24.5, 8, 2.5, ink, 0.91);
      for (let k = 0; k < 18; k++)
        dash(c, x + sin(10 * t + k * 1.57) * 1.9 - 3, y + k + 5, 5.6, 0.6, ink, (18 - k) * 0.026);
    }
    poly(
      c,
      [
        [509, 96],
        [630, 92],
        [680, 94],
        [508, 101],
      ],
      ink,
      0.84,
    );
    poly(
      c,
      [
        [508, 101],
        [682, 94],
        [682, 97],
        [508, 105],
      ],
      ink,
      0.74,
    );
    for (let j = 0; j < 14; j++)
      poly(
        c,
        [
          [513 + j * 10, 96 - j * 0.32],
          [516 + j * 10, 101 - j * 0.4],
        ],
        paper,
        0.5,
        0.85,
      );
    c.beginPath();
    c.moveTo(pose.x + 59, pose.y - 24);
    c.quadraticCurveTo(499, 100 + 1.7 * cos(t * 4), 514, 90);
    c.strokeStyle = ink;
    c.globalAlpha = 0.74;
    c.lineWidth = 1;
    c.stroke();
  }

  function impact(pose: Pose) {
    const { tiltAge, tiltSide } = frame;
    if (tiltAge < 0 || tiltAge > 2.8) return;
    for (let i = 0; i < 3; i++) {
      const a = tiltAge - i * 0.32;
      if (a <= 0) continue;
      const contact = pose.x + tiltSide * pose.scale * 28;
      ring(c, ink, contact, pose.y + 1, a / 2.08, 0.82 - i * 0.14, 73 - i * 9);
      if (i === 0) ring(c, ink, pose.x - tiltSide * 28, pose.y + 1, (a - 0.18) / 1.62, 0.59, 56);
    }
  }

  function launch(pose: Pose, age: number) {
    // Two crests split off from the folded corners as the sail rises. Water falls back on a parabola.
    const landing = age >= 2.5;
    const u = landing ? (age - 2.5) * 2.3 : age;
    const power = (landing ? 0.57 : 1) * (1 - frame.focus * 0.66);
    if (u < 0 || u > 1.48) return;
    for (const side of [-1, 1]) {
      const x = pose.x + side * pose.scale * 36,
        y = pose.y + side * pose.roll * 32 + 1.3;
      ring(c, steel, x, y, u / 1.43, 0.87 * power, 98);
      ring(c, night ? '#cde9ff' : glow, x, y, (u - 0.115) / 1.06, 0.88 * power, 79);
      for (let i = 0; i < 11; i++) {
        const v = (u - 0.085 - i * 0.017) / (0.46 + 0.16 * cos(i * 2.33));
        if (v <= 0 || v >= 1) continue;
        const dx = side * (9 + v * (21 + 14 * sin(i * 1.74)));
        const dy = -4 * v * (1 - v) * (5 + 11 * cos(i * 2.63) ** 2);
        dot(c, x + dx, y + dy, 0.76 + 0.34 * cos(i * 2), i % 3 ? steel : glow, 0.86 * power * sin(PI * v));
        if (v > 0.62) ring(c, steel, x + dx, y + 1, (v - 0.62) / 0.38, 0.63 * power, 12);
      }
    }
  }

  function draw(t: number, pose: Pose, eclipse: number) {
    sounding(pose);
    freightWake(t);
    impact(pose);
    if (moored) dock(t, pose);
    const a = frame.resultAge,
      start = frame.conflict ? 0.035 : 0.425,
      morph = a < 0 ? 0 : smooth(clamp((a - start) / (frame.conflict ? 0.79 : 0.655))) * smooth(clamp((3.05 - a) / 0.92));
    if (!frame.conflict && a >= 0) {
      launch(pose, a);
      ring(c, glow, pose.x - 12, pose.y + 1, a / 1.46, 0.92, 90);
      ring(c, steel, pose.x + 18, pose.y + 1.5, (a - 2.55) / 0.50, 0.71, 55);
    }
    if (morph > 0.0001) {
      boatLayer ??= buf(W, H);
      c = boatLayer;
      c.clearRect(0, 0, W, H);
      c.globalAlpha = 1;
    }
    trail(t, pose);
    foldBoat(t, pose, eclipse);
    if (c !== main) {
      const faded = c.canvas;
      c = main;
      c.globalAlpha = 1 - smooth(clamp(morph * 2.4));
      c.drawImage(faded, 0, 0, W, H);
      confirmation(pose, morph, a);
    }
  }
  return { draw, position };
}
