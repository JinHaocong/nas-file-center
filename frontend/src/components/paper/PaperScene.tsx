import { useEffect, useRef } from 'react';

import { usePaper } from '../../contexts/PaperContext';

import { connectScene } from './sceneAnimation';
import type { PaperVariant } from './sceneCanvas';

interface PaperSceneProps {
  variant?: PaperVariant;
  className?: string;
  offline?: boolean;
}

/** A decorative layer. Task state and connectivity remain readable in the surrounding UI. */
export function PaperScene({ variant = 'header', className, offline = false }: PaperSceneProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const animation = useRef<ReturnType<typeof connectScene> | null>(null);
  const { phase, motion, intensity, quiet, activity, outcome, disconnected, completion } = usePaper();

  useEffect(() => {
    const el = canvas.current;
    if (
      !el ||
      typeof el.getContext !== 'function' ||
      typeof window === 'undefined' ||
      typeof document === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    )
      return;
    const scene = connectScene(el, variant);
    animation.current = scene;
    return () => {
      scene.dispose();
      animation.current = null;
    };
  }, [variant]);

  useEffect(() => {
    animation.current?.update({
      phase,
      motion,
      intensity,
      quiet,
      activity,
      outcome,
      disconnected: offline || disconnected,
      completion,
    });
  }, [variant, phase, motion, intensity, quiet, activity, outcome, offline, disconnected, completion]);

  return (
    <div
      aria-hidden="true"
      className={className ? `nfc-paper-scene ${className}` : 'nfc-paper-scene'}
      data-variant={variant}
    >
      <canvas ref={canvas} />
    </div>
  );
}
