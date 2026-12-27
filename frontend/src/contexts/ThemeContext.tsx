import React, { createContext, useContext, useEffect, useState } from 'react';
import { usePaperPreference } from '../hooks/usePaperPreference';
import { paperPhase, type SkyMode, type PaperPhase } from '../utils/paper';
import { restoreThemeMode, persistThemeMode, shouldUseDarkTheme, syncThemeModeFromStorage, readSystemDarkPreference, watchSystemDarkPreference, type ThemeMode } from '../utils/themeMode';

// Preserve the public type contract for Login, Settings, and shell consumers.
export type { ThemeMode } from '../utils/themeMode';

interface ThemeContextType {
  mode: ThemeMode;
  isDark: boolean;
  sky: SkyMode;
  phase: PaperPhase;
  setSky: (next: SkyMode) => void;
  setMode: (mode: ThemeMode) => void;
}

const ThemeContext = createContext<ThemeContextType>({
  mode: 'system',
  isDark: false,
  sky: 'theme', phase: 'day', setSky: () => {},
  setMode: () => {},
});

/**
 * Native theme context. Design tokens belong to existing :root and
 * [data-theme='dark'] CSS declarations, not a component-library-specific JavaScript provider.
 */
const systemColorSchemeQuery = () => window.matchMedia?.('(prefers-color-scheme: dark)');

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [sky, setSky] = usePaperPreference('sky');
  const [hour, setHour] = useState(() => new Date().getHours());
  useEffect(() => {
    if (sky !== 'auto') return;
    const check = () => setHour(new Date().getHours());
    check();
    const timer = window.setInterval(check, 60_000);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [sky]);
  const [mode, setModeState] = useState<ThemeMode>(() =>
    restoreThemeMode(() => localStorage.getItem('nfc_theme_mode')),
  );
  const [systemDark, setSystemDark] = useState(() =>
    readSystemDarkPreference(systemColorSchemeQuery),
  );

  useEffect(() => watchSystemDarkPreference(systemColorSchemeQuery, setSystemDark), []);

  // Theme preferences are shared between tabs. StorageEvent does not fire
  // in the tab that made the change, and events from sessionStorage must not
  // overwrite the current selection. Accessing localStorage may itself throw.
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      try {
        if (event.storageArea !== window.localStorage) return;
      } catch {
        return;
      }
      setModeState(current => syncThemeModeFromStorage(current, event.key, event.newValue));
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  const setMode = (newMode: ThemeMode) => {
    setModeState(newMode);
    setSky('theme');
    persistThemeMode(() => localStorage.setItem('nfc_theme_mode', newMode));
  };

  const phase = paperPhase(sky, shouldUseDarkTheme(mode, systemDark), hour);
  const isDark = phase === 'night';

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
    document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
  }, [isDark]);

  return (
    <ThemeContext.Provider value={{ mode, isDark, setMode, sky, setSky, phase }}>
      {children}
    </ThemeContext.Provider>
  );
};

export const useTheme = () => useContext(ThemeContext);
