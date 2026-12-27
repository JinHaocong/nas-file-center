/** The same local-time boundaries are shared by the header, sign-in and the empty dock. */
export type PaperPhase = 'dawn' | 'day' | 'dusk' | 'night';
export type SkyMode = PaperPhase | 'auto' | 'theme';
export type PaperDensity = 'compact' | 'normal' | 'loose';
export type PaperMotion = 'full' | 'soft' | 'off';
export type PaperAlerts = 'all' | 'issues' | 'off';

export function paperPhase(sky: SkyMode, dark: boolean, hour: number): PaperPhase {
  if (sky === 'theme') return dark ? 'night' : 'day';
  if (sky !== 'auto') return sky;
  return hour < 5 || hour >= 20 ? 'night' : hour < 8 ? 'dawn' : hour < 17 ? 'day' : 'dusk';
}

export function preferredSky(): SkyMode {
  try {
    // A previous explicit choice, including the OS preference, wins on upgrade.
    return localStorage.getItem('nfc_theme_mode') === null ? 'auto' : 'theme';
  } catch { return 'theme'; }
}

export const paperChoices = {
  sky: ['theme', 'auto', 'dawn', 'day', 'dusk', 'night'],
  motion: ['full', 'soft', 'off'],
  density: ['normal', 'compact', 'loose'],
  alerts: ['issues', 'all', 'off'],
} as const;

export function parseChoice<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.find(choice => value === choice) ?? fallback;
}
