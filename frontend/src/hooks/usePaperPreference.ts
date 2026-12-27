import { useCallback, useEffect, useState } from 'react';
import { paperChoices, parseChoice, preferredSky } from '../utils/paper';

const read = {
  sky: (raw: string | null) => parseChoice(raw, paperChoices.sky, preferredSky()),
  motion: (raw: string | null) => parseChoice(raw, paperChoices.motion, 'full'),
  density: (raw: string | null) => parseChoice(raw, paperChoices.density, 'normal'),
  alerts: (raw: string | null) => parseChoice(raw, paperChoices.alerts, 'issues'),
  intensity: (raw: string | null) => {
    const parsed = parseFloat(raw ?? '');
    return parsed >= 0 && parsed <= 1 ? parsed : 0.82;
  },
  quiet: (raw: string | null) => raw !== 'false',
  autoHide: (raw: string | null) => raw !== 'false',
};

type Name = keyof typeof read;
type Preference<Key extends Name> = ReturnType<typeof read[Key]>;

/** Use separate keys so changing one control doesn't overwrite choices made in a parallel tab. */
export function usePaperPreference<K extends Name>(name: K) {
  const key = `nfc_paper_${name}`;
  const restore = useCallback(() => {
    let raw: string | null = null;
    try { raw = localStorage.getItem(key); } catch { /* Storage can be blocked on embedded browsers. */ }
    return read[name](raw) as Preference<K>;
  }, [key, name]);
  const [value, set] = useState<Preference<K>>(restore);
  const save = useCallback((next: Preference<K>) => {
    set(next);
    try { localStorage.setItem(key, String(next)); } catch { /* Keep the session choice. */ }
  }, [key]);
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key !== null && event.key !== key) return;
      try { if (event.storageArea === window.localStorage) set(restore()); } catch { /* Keep the session choice. */ }
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [key, restore]);
  return [value, save] as const;
}
