import {
  WIDTH as W,
  HEIGHT as H,
  HORIZON as horizon,
  TAU as tau,
  clamp,
  edge,
  randomSequence,
  sunPosition,
  dash,
  dot,
  halo,
  poly,
  type Brushes,
  type Point,
} from './sceneCanvas';

const { abs, sin, cos, PI } = Math;

/** Print the washes and dots once per palette so the grid stays fixed as the boat moves. */
function printSky({ buf, colors }: Brushes) {
  const { ink, steel, paper, glow, dusk, dawn, warm, night } = colors;
  const sky = buf(W, H);
  let rand = randomSequence(74126);
  // Keep the paper grid still even when the boat changes heading.
  for (let i = 0; i < H; i += 4) {
    for (let j = 0; j < W; j += 4) {
      const a = edge(j) * clamp(i / 58) * clamp((H - i) / 39) * (night ? 0.074 : 0.06);
      dash(sky, j, i, 4, 0.5, steel, a);
      dash(sky, j, i, 0.5, 4, steel, a);
    }
  }
  const [sx, sy] = sunPosition(colors.phase);
  // A thin layered wash stays behind the ink, with a clean edge along the breadcrumb.
  if (warm) {
    const wash = sky.createLinearGradient(0, 0, 0, 156);
    const shades = dawn
      ? ['#88b6c700', '#b9d8de78', '#ffdfb787', '#fbd8be6b', '#b7cfd65b', '#9db6c000']
      : ['#cd9c9d00', '#e2af9c63', '#ffa36993', '#f7965f6e', '#efa77340', '#f5b88300'];
    [0, 0.23, 0.45, 0.6, 0.76, 1].forEach((k, i) => wash.addColorStop(k, shades[i]));
    for (let i = 0; i < W; i++)
      dash(sky, i, 0, 1, H, wash, edge(i) * (0.5 + 0.38 * Math.exp(-(((i - sx) / 206) ** 2))));
    halo(sky, sx, sy, 74, dawn ? '#ffdeb0' : '#fc8b48', 0.38);
    for (let j = 0; j < 2200; j++) {
      const x = rand() * W,
        y = rand() * 145;
      dash(sky, x, y, 0.66, 0.56, steel, 0.24 * rand() * edge(x) * Math.sin((y / 145) * PI));
    }
  }
  rand = randomSequence(194);
  // Separate the light source from the ink wash so a change of hour can move it along the sky.
  const light = buf(112, 112);
  if (night) {
    halo(light, 56, 56, 47, '#e2e9fd', 0.16);
    sky.save(); sky.translate(523, 66); sky.scale(1, 0.267);
    halo(sky, 0, 0, 252, '#486392', .25);
    sky.restore();
    const moon = buf(36, 36);
    dot(moon, 18, 18, 15, '#ffefcd');
    moon.globalCompositeOperation = 'destination-out';
    dot(moon, 24.3, 12.1, 14, ink);
    light.globalAlpha = 1;
    light.drawImage(moon.canvas, 38, 38, 36, 36);
  } else {
    halo(light, 56, 56, 43, '#eea466', 0.09);
    const disc = light.createLinearGradient(56, 35, 56, 77);
    disc.addColorStop(0, dusk ? '#ffac58' : dawn ? '#ffe398' : '#f46936');
    disc.addColorStop(.52, glow);
    disc.addColorStop(1, dusk ? '#c03c23' : dawn ? '#df7947' : '#d24320');
    dot(light, 56, 56, dawn ? 17.4 : dusk ? 20.8 : 16.6, disc, 0.98);
    if (dusk) for (let j = 0; j < 5; j++) {
      const offset = j * 2.35 + 5.8, side = Math.sqrt(20.8 ** 2 - offset ** 2);
      dash(light, 56 - side, 56 + offset, side * 2, 0.58 + j * .095, '#ffdb9c', .22 + j * .09);
    }
    for (let n = 0; n < 130; n++) {
      let a = rand() * tau,
        r = 16.35 * Math.sqrt(rand());
      dash(light, 56 + r * cos(a), 56 + r * sin(a), 0.6, 0.6, paper, rand() * 0.42);
    }
  }
  return { sky, light, sx, sy };
}

/** Midpoint displacement subdivides each mountain ridge. The layer nearest the viewer also holds the trees. */
function printShore({ buf, colors }: Brushes) {
  const { ink, steel, paper, glow, night } = colors;
  const layers = [buf(W, H), buf(W, H), buf(W, H)];
  const land = layers[2],
    lake = buf(W, H);
  const rand = randomSequence(249073);
  const stars = Array.from({ length: 89 }, () => [
    44 + rand() * 757,
    6 + rand() * 64,
    rand() * tau,
    0.2 + rand() * 0.67,
  ]);
  const ridges: Point[][] = [
    [
      [0, 71],
      [110, 62],
      [149, 65],
      [210, 41],
      [236, 52],
      [266, 36],
      [310, 57],
      [340, 53],
      [441, 82],
      [477, 68],
      [516, 74],
      [562, 66],
      [596, 71],
      [660, 41],
      [709, 62],
      [755, 43],
      [861, 66],
    ],
    [
      [0, 79],
      [131, 55],
      [200, 73],
      [240, 64],
      [292, 79],
      [345, 58],
      [390, 76],
      [440, 88],
      [492, 78],
      [574, 86],
      [614, 65],
      [669, 72],
      [735, 55],
      [864, 64],
    ],
    [
      [0, 72],
      [83, 61],
      [124, 73],
      [169, 70],
      [233, 84],
      [305, 94],
      [390, 98],
      [544, 99],
      [583, 93],
      [648, 83],
      [677, 79],
      [712, 71],
      [754, 74],
      [813, 47],
      [864, 73],
    ],
  ];
  const profile = (nodes: Point[], level: number) => {
    const a = new Float32Array(W + 1);
    function fold(x: number, y: number, u: number, v: number, j: number): void {
      if (u - x < 2) {
        a[x] = y;
        return;
      }
      const z = (x + u) >> 1,
        s = (y + v) / 2 + (rand() - 0.5) * j;
      fold(x, y, z, s, j * 0.61);
      fold(z, s, u, v, j * 0.61);
    }
    for (let j = 1; j < nodes.length; j++) fold(...nodes[j - 1], ...nodes[j], 10 - level);
    return a;
  };
  const dots = '·:::+=*#%';
  for (const [k, nodes] of ridges.entries()) {
    const land = layers[k],
      top = profile(nodes, k),
      depth = (night ? [0.26, 0.49, 0.87] : [0.30, 0.55, 0.86])[k],
      tint = k === 2 ? ink : steel;
    land.font = '3.9px Menlo,monospace';
    for (let x = 1; x < W; x += 1) {
      const y = top[x],
        a = edge(x) * depth;
      if (y < horizon) {
        dash(land, x, y, 1, horizon - y, tint, a * (0.18 + 0.08 * sin(x * 0.06)));
        if (x % 2 === 0) {
          for (let j = 92; j > y; j -= 3.3) {
            const z = clamp((j - y) / (horizon - y)),
              v = clamp(
                0.56 + 0.23 * sin(x * 0.11 + j * 0.19) + 0.2 * cos(x * 0.29 - j * 0.32) + 0.44 * rand() - 0.35 * z,
              );
            land.globalAlpha = clamp(a * v);
            land.fillStyle = tint;
            land.fillText(dots[Math.floor(v * 8)], x - 1, j + 1);
          }
        }
      }
      if (k === 2 && y < 88 && rand() > 0.54) {
        const ht = 2 + rand() ** 2 * 13;
        for (let i = 0; i < ht; i += 0.7) {
          let w = 0.6 + (rand() * 3.3 * i) / ht;
          dash(land, x - w / 2, y - ht + i, w, 0.87, ink, a * (0.54 + 0.38 * rand()));
        }
        dash(land, x, y - ht, 1, ht + 1, ink, a * 0.53);
      }
    }
  }
  // A tiny navigation light on the far promontory gives the scene a second scale.
  const tower = 657;
  land.save();
  land.translate(tower, 84);
  poly(
    land,
    [
      [-11, 1],
      [-4, -3],
      [4, -3],
      [9, 0],
      [9, 3],
      [-10, 3],
    ],
    ink,
    0.87,
  );
  poly(
    land,
    [
      [-5, 0],
      [-2.7, -19],
      [2.7, -19],
      [5, 0],
    ],
    ink,
    0.94,
  );
  poly(
    land,
    [
      [-4.1, -1],
      [-2, -18],
      [0.2, -18],
      [0.6, -1],
    ],
    paper,
    0.9,
  );
  dash(land, -4.6, -10, 8.7, 3, night ? steel : glow, 0.97);
  dash(land, -5, -19.8, 10, 1.8, ink, 0.93);
  dash(land, -3.6, -25, 7.2, 5, ink, 0.94);
  dash(land, -2.3, -24, 4.6, 3.6, night ? glow : paper, 0.96);
  poly(
    land,
    [
      [-5, -25],
      [0, -29],
      [5, -25],
    ],
    ink,
    0.96,
  );
  dash(land, -0.3, -31, 0.7, 3, ink, 0.9);
  land.restore();
  // A still underprint carries fine grain. Only highlights and rippled reflections move.
  for (let i = 0; i < 2950; i++) {
    const y = rand() ** 1.8,
      x = rand() * W;
    dash(
      lake,
      x,
      horizon + 1 + y * 58,
      0.6 + rand() ** 3 * (7 + y * 8),
      0.36 + rand() * 0.54,
      steel,
      edge(x) * (0.12 + rand() * 0.4) * (1 - y) ** 1.6,
    );
  }
  const ripples = Array.from({ length: 580 }, () => [rand() * W, rand() ** 1.65, rand() * tau, rand()]);
  const glitter = Array.from({ length: 148 }, () => [rand() - 0.5, rand() ** 1.65, rand() * tau, rand()]);

  return { stars, layers, land, lake, tower, ripples, glitter };
}

/** Broken strokes keep the sun and shore visible at the light edge of each wisp. */
function printMist({ buf, colors }: Brushes) {
  const { night, dawn, dusk } = colors;
  const mistInk = night ? '#9cb4d4' : dawn ? '#fcffff' : dusk ? '#fff2d8' : '#fffefa';
  const rainInk = night ? '#343c4e' : dawn ? '#e6eded' : dusk ? '#f6e6d8' : '#e6e8e8';
  const edgeInk = night ? '#607da3' : dusk ? '#c87e69' : dawn ? '#6b98ac' : '#869aa3';
  function vapor(type: number) {
    const cloud = type === 1,
      g = buf(288, 56);
    const color = type === 2 ? rainInk : mistInk;
    const rand = randomSequence(82263 + 266 * type);
    // A clustered central body with much finer strokes around the edge.
    for (let j = 0; j < 25; j++) {
      const x = 50 + rand() * 188,
        y = 31 + sin(0.045 * x + type) * 4 - 7 * rand();
      const f = 0.4 + 0.7 * sin((PI * (x - 40)) / 208),
        radius = (19 + 30 * rand()) * f;
      g.save();
      g.translate(x, y);
      g.scale(1, 0.14 + 0.35 * rand());
      halo(g, 0, 0, radius, color, (cloud ? 0.45 : 0.54) * f);
      g.restore();
    }
    for (let i = 0; i < 180; i++) {
      const x = 3 + rand() * 249,
        y = 30 + 4 * cos(0.044 * x + type) + (rand() - 0.5) * (cloud ? 16 : 12);
      const w = 3 + rand() ** 2 * 36,
        opacity = (0.26 + 0.39 * rand()) * sin((PI * x) / 252);
      dash(g, x, y, w, 0.45 + 0.38 * rand(), color, opacity);
      if (cloud && i % 4 === 0) dash(g, x + 3, y + 3, w * 0.74, 0.52, edgeInk, 0.41 * opacity);
    }
    for (let i = 0; i < 790; i++) {
      const x = 2 + 284 * rand(),
        v = sin((PI * x) / 288),
        y = 26 + cos(x * 0.036) * 4 + (rand() - 0.5) * 28 * v;
      dash(
        g,
        x,
        y,
        0.35 + rand() * 0.95,
        0.7,
        cloud && i % 5 === 0 ? edgeInk : color,
        0.5 * v * (1 - abs(y - 26) / 26),
      );
    }
    return g.canvas;
  }
  return { wisp: vapor(0), veil: vapor(1), rain: vapor(2) };
}

function printBarge({ buf, colors }: Brushes) {
  const { night, steel, glow } = colors;
  const barge = buf(80, 32);
  const darkHull = night ? '#bdcad8' : '#343f45',
    cabin = night ? '#637991' : '#faf7eb';
  poly(
    barge,
    [
      [7, 20],
      [54, 20],
      [64, 17],
      [75, 17],
      [70, 24],
      [66, 26],
      [13, 26],
      [9, 24],
    ],
    darkHull,
  );
  poly(
    barge,
    [
      [9, 23],
      [70, 23],
      [66, 25],
      [12, 25],
    ],
    night ? '#f4b778' : '#c45a35',
  );
  dash(barge, 12, 10, 12, 10, cabin);
  poly(
    barge,
    [
      [12, 20],
      [12, 10],
      [24, 10],
      [24, 20],
    ],
    darkHull,
    1,
    0.85,
  );
  dash(barge, 10, 9, 16, 1.6, darkHull);
  dash(barge, 14, 12, 3, 2.5, night ? glow : darkHull);
  dash(barge, 18.8, 12, 3, 2.5, night ? glow : darkHull);
  dash(barge, 14, 3, 0.8, 6, darkHull);
  dash(barge, 18, 6, 4, 3, darkHull);
  dot(barge, 14, 3, 1, glow);
  for (let k = 0; k < 3; k++) {
    const x = 27 + k * 12;
    dash(barge, x, 13.5, 11, 6.5, [steel, night ? '#ca7959' : '#cb7044', darkHull][k]);
    for (let j = 0; j < 4; j++) dash(barge, x + 1.7 + j * 2.5, 14.2, 0.67, 4.8, cabin, 0.52);
  }
  dash(barge, 64, 11, 0.9, 7, darkHull);
  poly(
    barge,
    [
      [64, 10],
      [58, 11.7],
      [64, 13.1],
    ],
    night ? '#ff9565' : '#cf4623',
  );
  for (let k = 0; k < 3; k++) dot(barge, 63 + k * 3.2, 20.7, 0.66, cabin, 0.95);
  return barge.canvas;
}

export function printLayers(brushes: Brushes) {
  return { ...printSky(brushes), ...printShore(brushes), ...printMist(brushes), cargo: printBarge(brushes) };
}
