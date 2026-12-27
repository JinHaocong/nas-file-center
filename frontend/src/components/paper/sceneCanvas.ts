import type { PaperPhase, PaperMotion } from '../../utils/paper';
import type { TaskSignal } from '../../utils/taskSignal';

/** All dimensions are expressed in the same paper coordinates, including cursor hit testing. */
export const WIDTH = 864;
export const HEIGHT = 156;
export const CYCLE = 24;
export const TAU = Math.PI * 2;
export const HORIZON = 93;
export type PaperVariant = 'header' | 'login' | 'empty';
export interface SceneInputs {
  phase: PaperPhase;
  motion: PaperMotion;
  intensity: number;
  quiet: boolean;
  activity: Extract<TaskSignal, 'idle' | 'scan' | 'transfer'>;
  outcome: Extract<TaskSignal, 'success' | 'conflict'>;
  disconnected: boolean;
  completion: number;
}
export type WakeSample = { steering: number; bank: number; panX: number; panY: number };
export interface Frame {
  seconds: number;
  approach: number;
  energy: number;
  focus: number;
  fog: number;
  recovery: number;
  scan: number;
  scanAge: number;
  transport: number;
  transportAge: number;
  steering: number;
  bank: number;
  panX: number;
  panY: number;
  tiltAge: number;
  tiltSide: number;
  resultAge: number;
  conflict: boolean;
  sun?: Point;
  wake: (lag: number) => WakeSample;
  drops: { x: number; y: number; age: number; power?: number }[];
}
export interface Pose {
  x: number;
  y: number;
  scale: number;
  yaw: number;
  pitch: number;
  roll: number;
}
export type Point = readonly [number, number];
export type Context = CanvasRenderingContext2D;
type Pigment = Context['fillStyle'];
export const clamp = (v: number) => Math.max(0, Math.min(1, v));
export const smooth = (n: number) => n * n * (3 - 2 * n);
export const edge = (x: number) => smooth(clamp(Math.min((x - 12) / 173, (WIDTH - 12 - x) / 142)));

export function sunPosition(phase: PaperPhase): Point {
  return phase === 'dawn' ? [573, 59] : phase === 'dusk' ? [582, 61] : [561, 43];
}

/** Use a seeded sequence for each printed layer so that remounting never changes the artwork. */
export function randomSequence(seed: number) {
  return () => (seed = (1664525 * seed + 1013904223) >>> 0) / 4294967296;
}

export function pigments(phase: PaperPhase) {
  const dawn = phase === 'dawn',
    dusk = phase === 'dusk',
    night = phase === 'night';
  return {
    phase,
    dawn,
    dusk,
    night,
    warm: dawn || dusk,
    ink: night ? '#d8e2eb' : dusk ? '#383138' : dawn ? '#273e45' : '#141b1e',
    steel: night ? '#8896aa' : dawn ? '#467b87' : dusk ? '#96625a' : '#65737d',
    paper: night ? '#14161b' : '#f8f7f3',
    glow: night ? '#f9d5a0' : dawn ? '#ee8951' : dusk ? '#d94b23' : '#da4c22',
    white: night ? '#e1e5e4' : '#fffefa',
  };
}

/** Reuse cached washes and release their large backing surfaces promptly on theme changes. */
export function createSurfaces(scale: number) {
  const buffers: HTMLCanvasElement[] = [];
  return {
    make(w: number, h: number, target?: HTMLCanvasElement) {
      const el = target ?? document.createElement('canvas');
      if (!target) buffers.push(el);
      el.width = w * scale;
      el.height = h * scale;
      const context = el.getContext('2d');
      if (!context) throw new Error('Canvas unavailable');
      context.scale(scale, scale);
      return context;
    },
    release() {
      for (const el of buffers) {
        el.width = 0;
        el.height = 0;
      }
      buffers.length = 0;
    },
  };
}
export interface Brushes {
  main: Context;
  scale: number;
  buf: ReturnType<typeof createSurfaces>['make'];
  colors: ReturnType<typeof pigments>;
  frame: Frame;
}

export function poly(g: Context, points: readonly Point[], fill: Pigment, a = 1, line = 0) {
  g.beginPath();
  points.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.globalAlpha = a;
  if (line) {
    g.strokeStyle = fill;
    g.lineWidth = line;
    g.stroke();
  } else {
    g.closePath();
    g.fillStyle = fill;
    g.fill();
  }
}
export function dot(g: Context, x: number, y: number, r: number, color: Pigment, a = 1) {
  g.globalAlpha = a;
  g.fillStyle = color;
  g.beginPath();
  g.arc(x, y, r, 0, TAU);
  g.fill();
}
export function dash(g: Context, x: number, y: number, w: number, h: number, color: Pigment, a = 1) {
  if (a <= 0.003) return;
  g.globalAlpha = clamp(a);
  g.fillStyle = color;
  g.fillRect(x, y, w, h);
}
export function halo(g: Context, x: number, y: number, r: number, col: string, a: number) {
  const f = g.createRadialGradient(x, y, 0, x, y, r);
  f.addColorStop(0, col);
  f.addColorStop(1, col + '00');
  dash(g, x - r, y - r, 2 * r, 2 * r, f, a);
}
export function ring(c: Context, ink: string, x: number, y: number, n: number, strength: number, extent = 42) {
  if (n <= 0 || n >= 1 || strength < 0.003) return;
  const radius = 2 + extent * Math.pow(n, 0.68);
  c.lineWidth = 0.96 - n * 0.55;
  c.strokeStyle = ink;
  c.globalAlpha = strength * (1 - n) ** 1.65;
  for (let j = 0; j < 3; j++) {
    c.beginPath();
    c.ellipse(x, y, radius, radius * (0.125 + n * 0.032), 0, j * 2 + 0.1, j * 2 + 1.84);
    c.stroke();
  }
}
