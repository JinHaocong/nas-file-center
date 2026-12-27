import React, { createContext, useCallback, useContext, useLayoutEffect, useState } from 'react';

import { usePaperPreference } from '../hooks/usePaperPreference';
import type { PaperAlerts, PaperDensity, PaperMotion, PaperPhase } from '../utils/paper';
import { useTheme } from './ThemeContext';

export type PaperActivity = 'idle' | 'scan' | 'transfer';
export type PaperOutcome = 'success' | 'conflict';

interface PaperState {
  phase: PaperPhase;
  density: PaperDensity;
  motion: PaperMotion;
  alerts: PaperAlerts;
  setDensity: (value: PaperDensity) => void;
  setMotion: (value: PaperMotion) => void;
  setAlerts: (value: PaperAlerts) => void;
  intensity: number;
  quiet: boolean;
  autoHide: boolean;
  setIntensity: (value: number) => void;
  setQuiet: (value: boolean) => void;
  setAutoHide: (value: boolean) => void;
  busy: boolean;
  activity: PaperActivity;
  setActivity: (value: PaperActivity) => void;
  outcome: PaperOutcome;
  disconnected: boolean;
  setDisconnected: (value: boolean) => void;
  completion: number;
  celebrate: (result: PaperOutcome) => void;
}
const noop = () => {};
const PaperContext = createContext<PaperState>({
  phase: 'day', density: 'normal', motion: 'full', alerts: 'issues', busy: false, disconnected: false,
  intensity: 0.82, quiet: true, autoHide: true, setIntensity: noop, setQuiet: noop, setAutoHide: noop,
  completion: 0, setDensity: noop, setMotion: noop, setAlerts: noop, activity: 'idle', setActivity: noop, outcome: 'success', setDisconnected: noop, celebrate: noop,
});

export function PaperProvider({ children }: { children: React.ReactNode }) {
  const { phase } = useTheme();
  const [motion, setMotion] = usePaperPreference('motion');
  const [density, setDensity] = usePaperPreference('density');
  const [alerts, setAlerts] = usePaperPreference('alerts');
  const [quiet, setQuiet] = usePaperPreference('quiet');
  const [autoHide, setAutoHide] = usePaperPreference('autoHide');
  const [intensity, setIntensity] = usePaperPreference('intensity');
  const [activity, setActivity] = useState<PaperActivity>('idle');
  const [outcome, setOutcome] = useState<PaperOutcome>('success');
  const [disconnected, setDisconnected] = useState(false);
  const [completion, setCompletion] = useState(0);
  const celebrate = useCallback((result: PaperOutcome) => {
    setOutcome(result);
    setCompletion(value => value + 1);
  }, []);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.paper = phase;
    root.dataset.density = density;
    root.dataset.motion = motion;
    const color = getComputedStyle(root).getPropertyValue('--paper-bg').trim();
    if (color) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', color);
  }, [phase, density, motion]);
  return <PaperContext.Provider value={{ phase, density, setDensity, motion, setMotion, alerts, setAlerts,
    intensity, setIntensity, quiet, setQuiet, autoHide, setAutoHide,
    busy: activity !== 'idle', activity, setActivity, outcome, disconnected, setDisconnected, completion, celebrate }}>{children}</PaperContext.Provider>;
}

export const usePaper = () => useContext(PaperContext);
