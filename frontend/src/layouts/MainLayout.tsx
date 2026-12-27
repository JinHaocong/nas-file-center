import React, { useEffect, useRef, useState } from 'react';
import { Outlet, Navigate, matchPath, useLocation } from 'react-router-dom';

import { useAuth } from '../contexts/AuthContext';
import { isDemo } from '../api/request';
import { useWorkspaceMotion } from '../hooks/useWorkspaceMotion';
import { useWorkspaceScroll } from '../hooks/useWorkspaceScroll';
import { Header } from '../components/Header';
import { ResponsiveNav } from '../components/layout/ResponsiveNav';
import { SearchReturnProvider, useSearchBridge, type SearchStart } from '../components/layout/searchReturn';
import { MobileDock } from '../components/layout/MobileDock';
import { WorkspaceNavigation } from '../components/layout/WorkspaceNavigation';
import { ConsoleIcon } from '../components/ui/ConsoleIcon';
import { WorkflowRunActivityProvider } from '../components/workflows/WorkflowRunActivity';
import { useResponsive } from '../hooks/useResponsive';

const navigationCompactKey = 'nfc_navigation_compact';

/** Start expanded unless the user explicitly collapsed the rail. */
function readNavigationCompact(): boolean | undefined {
  try {
    const saved = window.localStorage.getItem(navigationCompactKey);
    if (saved === 'true' || saved === 'false') return saved === 'true';
  } catch {
    // The desktop control still works when browser storage is unavailable.
  }
  return undefined;
}

/** Mount the workspace and preserve the actual opener across menu navigation. */
export const MainLayout: React.FC = () => {
  const { user, isAuthenticated, loading } = useAuth();
  const demo = isDemo();
  const { isMobile, isDesktop } = useResponsive();
  const [landscape, setLandscape] = useState(false);
  useEffect(() => {
    const media = window.matchMedia?.('(orientation: landscape) and (min-width: 560px) and (max-width: 1023px) and (max-height: 540px)');
    const sync = () => setLandscape(!!media?.matches);
    sync();
    media?.addEventListener?.('change', sync);
    return () => media?.removeEventListener?.('change', sync);
  }, []);
  const { pathname, search } = useLocation();
  const fileSpace = Boolean(matchPath('/dashboard', pathname)) && new URLSearchParams(search).get('view') !== 'overview';
  const [preferredCompact, setPreferredCompact] = useState(readNavigationCompact);
  const compactNavigation = preferredCompact ?? false;
  const lastFiles = useRef<{ owner: typeof user; href: string }>();
  useEffect(() => {
    if (!isAuthenticated) lastFiles.current = undefined;
    else if (fileSpace) lastFiles.current = { owner: user, href: pathname + search };
  }, [isAuthenticated, fileSpace, user, pathname, search]);
  const filesHref = !fileSpace && lastFiles.current?.owner?.id === user?.id ? lastFiles.current?.href ?? '/dashboard' : '/dashboard';
  const [navigationOpen, setNavigationOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const owner = user && isAuthenticated ? JSON.stringify([user.id, user.role]) : null;
  const [launch, setLaunch] = useState<{ owner: string; search: SearchStart }>();
  const bridge = useSearchBridge(owner, search => {
    if (!owner || loading) return;
    opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement : null;
    setLaunch({ owner, search });
    setSearching(true);
    setNavigationOpen(true);
  });
  useEffect(() => {
    setLaunch(undefined);
    setNavigationOpen(false);
    setSearching(false);
  }, [owner]);

  const main = useRef<HTMLElement>(null);
  useWorkspaceScroll(main, isAuthenticated && !loading);
  useWorkspaceMotion(main, pathname, isAuthenticated && !loading);

  useEffect(() => {
    if (!isAuthenticated || loading) return;
    /** Open global search from anywhere in the workspace, outside active task dialogs. */
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey ||
          !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      if (navigationOpen) {
        event.preventDefault();
        if (searching) setNavigationOpen(false);
        else { setLaunch(undefined); setSearching(true); }
        return;
      }
      if (document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open]')) return;
      event.preventDefault();
      setLaunch(undefined);
      opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement : document.querySelector<HTMLButtonElement>('.nfc-header-nav-toggle');
      setSearching(true);
      setNavigationOpen(true);
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [isAuthenticated, loading, navigationOpen, searching]);

  useEffect(() => {
    if (!demo) return;
    /** Keep in-page section links from replacing the demo's hash route. */
    function focusSection(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
          !(event.target instanceof Element)) return;
      const id = event.target.closest('a[href^="#"]')?.getAttribute('href')?.slice(1);
      const section = id ? document.getElementById(id) : null;
      if (!section) return;
      event.preventDefault();
      if (!section.hasAttribute('tabindex')) section.tabIndex = -1;
      section.focus({ preventScroll: true });
      section.scrollIntoView({ block: 'start' });
    }
    document.addEventListener('click', focusSection);
    return () => document.removeEventListener('click', focusSection);
  }, [demo]);

  /** Keep focus restoration bound to the exact trigger, including the phone dock. */
  function openNavigation(event: React.MouseEvent<HTMLButtonElement>) {
    setLaunch(undefined);
    setSearching(false);
    opener.current = event.currentTarget;
    setNavigationOpen(true);
  }

  function openSearch(event: React.MouseEvent<HTMLButtonElement>) {
    setLaunch(undefined);
    opener.current = event.currentTarget;
    setSearching(true);
    setNavigationOpen(true);
  }

  /** Apply the user's choice across this workspace, including after reload when supported. */
  function toggleNavigationCompact() {
    const next = !compactNavigation;
    setPreferredCompact(next);
    try {
      window.localStorage.setItem(navigationCompactKey, String(next));
    } catch {
      // Keep the in-memory choice for the current session.
    }
  }

  if (loading) {
    return <div className="nfc-session-loading" role="status">
      <ConsoleIcon name="shield-check" size={28} /><span>正在验证登录状态…</span>
    </div>;
  }
  if (!isAuthenticated) return <Navigate to="/login" replace />;

  const account = String(user?.id ?? '');
  return <WorkflowRunActivityProvider account={account} key={account}>
    <SearchReturnProvider value={bridge}>
    <div data-rail={compactNavigation ? 'compact' : 'full'} className={'nfc-app-shell nfc-v2-shell nfc-studio' + (fileSpace ? ' nfc-file-space-shell' : '')}>
      <a className="nfc-v2-skip-link" href="#main-content">跳转到主要内容</a>
      <div className="nfc-app-main nfc-v2-main">
        <Header isMobile={isMobile} navigationOpen={navigationOpen} onOpenNavigation={isMobile ? openNavigation : openSearch}
          compact={compactNavigation} onToggleCompact={isDesktop ? toggleNavigationCompact : undefined} />
        <div className="nfc-workspace-frame">
          {isDesktop && <WorkspaceNavigation compact={compactNavigation} onOpenNavigation={openNavigation} filesHref={filesHref} />}
          <main ref={main} className="nfc-page-content nfc-v2-page-content" id="main-content" tabIndex={-1}>
            <Outlet />
          </main>
        </div>
        {(isMobile || landscape) && <MobileDock filesHref={filesHref} moreOpen={navigationOpen} onMore={openNavigation} />}
      </div>
      <ResponsiveNav key={owner} initial={launch && owner === launch.owner ? launch.search : undefined} searching={searching} onSearch={() => setSearching(true)} open={navigationOpen} onClose={() => setNavigationOpen(false)} opener={opener} />
    </div>
    </SearchReturnProvider>
  </WorkflowRunActivityProvider>;
};
