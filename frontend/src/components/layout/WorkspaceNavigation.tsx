import { useEffect, useRef, useState, type MouseEventHandler } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArchiveRestore, ChevronRight, LayoutGrid, ScanSearch, Server } from 'lucide-react';

import { usePaper } from '../../contexts/PaperContext';
import { tasksApi } from '../../api/tasks';
import { ConsoleIcon } from '../ui/ConsoleIcon';
import { consoleNavGroups, currentDestination, type ConsoleNavItem } from './navItems';
import { useCompactNavigationHint } from './useCompactNavigationHint';
import { FolderShortcuts, places, type Place } from './FolderShortcuts';

interface Props {
  compact: boolean;
  filesHref: string;
  onOpenNavigation: MouseEventHandler<HTMLButtonElement>;
}

/** Reuse task-center heartbeats. An unreachable API is distinct from a confirmed offline worker. */
function Connection() {
  const { disconnected, busy } = usePaper();
  const { data, isError } = useQuery({
    queryKey: ['workerStatus'], queryFn: tasksApi.getWorkerStatus,
    // The header owns polling at every breakpoint.
    staleTime: 5_000, retry: false,
  });
  const connected = !disconnected && !isError && data?.status === 'online';
  const status = isError ? '连接异常' : !data ? '连接中' : data.status === 'offline' ? 'Worker 离线'
    : data.status === 'stale' ? '心跳延迟' : disconnected ? '连接异常' : busy ? '任务运行中' : 'Worker 在线';
  return <Link className="paper-service" to="/dashboard?view=overview" aria-label={`运行概览 · ${status}`} title="运行概览">
    <Server size={26} aria-hidden="true" /><span>{status}<small>v3.0.0</small></span><i data-ready={connected} />
  </Link>;
}

/** A short rail with expandable groups. The complete list remains searchable from the command menu. */
export function WorkspaceNavigation({ compact, filesHref, onOpenNavigation }: Props) {
  const { pathname, search } = useLocation();
  const scrollArea = useRef<HTMLDivElement>(null);
  const destination = currentDestination(pathname, search);
  const { hint, show, dismiss } = useCompactNavigationHint(compact, destination);
  const [files, checks, maintenance, tools] = consoleNavGroups;
  const [expanded, setExpanded] = useState<string>();
  const group = [checks, maintenance].find(section => section.items.some(item => item.path === destination));
  const toggle = (key: string) => setExpanded(current => current === key ? undefined : key);
  useEffect(() => { setExpanded(group?.label); }, [group, destination]);
  useEffect(() => {
    const rail = scrollArea.current;
    const current = rail?.querySelector('[aria-current="page"]');
    if (!rail || !current || !rail.clientHeight) return;
    const bounds = rail.getBoundingClientRect(), item = current.getBoundingClientRect();
    if (item.top < bounds.top + 8) rail.scrollTop += item.top - bounds.top - 8;
    else if (item.bottom > bounds.bottom - 8) rail.scrollTop += item.bottom - bounds.bottom + 8;
  }, [destination, compact, expanded]);

  function hintEvents(label: string) {
    if (!compact) return {};
    return {
      onPointerEnter: (event: React.PointerEvent<HTMLElement>) => {
        if (event.pointerType !== 'touch') show(event.currentTarget, label);
      },
      onPointerLeave: dismiss,
      onFocus: (event: React.FocusEvent<HTMLElement>) => {
        if (event.currentTarget.matches(':focus-visible')) show(event.currentTarget, label);
      },
      onBlur: dismiss,
    };
  }
  function link(item: ConsoleNavItem) {
    return <Link key={item.path} to={item.path === '/dashboard' ? filesHref : item.path}
      state={item.path === '/dashboard' && filesHref !== '/dashboard' ? { restoreFileWorkspace: true } : undefined}
      aria-current={destination === item.path ? 'page' : undefined} aria-label={compact ? item.label : undefined}
      onClick={dismiss} {...hintEvents(item.label)}>
      <ConsoleIcon name={item.icon} size={19} /><span>{item.label}</span>
    </Link>;
  }
  function disclosure(label: string, icon: React.ReactNode, key: string, children: React.ReactNode) {
    const open = expanded === key;
    return <div key={key} className="paper-nav-section">
      <button type="button" aria-label={label} aria-expanded={open} {...hintEvents(label)}
        onClick={event => { dismiss(); if (compact) onOpenNavigation(event); else toggle(key); }}>
        {icon}<span>{label}</span><ChevronRight size={15} aria-hidden="true" />
      </button>
      {open && !compact && <div className="paper-nav-children">{children}</div>}
    </div>;
  }
  function place(key: Place) {
    return <FolderShortcuts place={key} onNavigate={() => setExpanded(undefined)} />;
  }
  const available = tools.items.filter(item => item.path !== '/settings' &&
    (item.path === '/tasks' || item.path === '/workflows' || item.path === destination));
  return (
    <nav className="nfc-workspace-navigation" aria-label="主导航" data-compact={compact || undefined}
      onKeyDown={event => { if (event.key === 'Escape') { dismiss(); setExpanded(undefined); } }}>
      <div ref={scrollArea} id="nfc-workspace-navigation-links" className="nfc-workspace-navigation-scroll" onScroll={dismiss}>
        <section className="nfc-workspace-navigation-group" aria-label={files.label}>
          <p className="nfc-workspace-navigation-title" aria-hidden="true">{files.label}</p>
          {files.items.map(link)}
        </section>
        {!compact && <section className="nfc-workspace-navigation-group" aria-label="快捷访问">
          <p className="nfc-workspace-navigation-title" aria-hidden="true">快捷访问</p>
          {places.map(({ label, icon: Icon, key }) => disclosure(label, <Icon size={19} />, key, place(key)))}
        </section>}
        <section className="nfc-workspace-navigation-group" aria-label="工具与任务">
          <p className="nfc-workspace-navigation-title" aria-hidden="true">工具与任务</p>
          {compact ? [...checks.items, ...maintenance.items].map(link) : <>
            {disclosure(checks.label, <ScanSearch size={19} />, checks.label, checks.items.map(link))}
            {disclosure(maintenance.label, <ArchiveRestore size={19} />, maintenance.label, maintenance.items.map(link))}
          </>}
          {available.map(link)}
          <button type="button" aria-label="全部工具" onClick={onOpenNavigation} {...hintEvents('全部工具')}>
            <LayoutGrid size={19} /><span>全部工具</span><kbd>{typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
          </button>
        </section>
      </div>
      <div className="paper-nav-foot">{tools.items.filter(item => item.path === '/settings').map(link)}<Connection /></div>
      {hint && createPortal(<div key={hint.label} className="nfc-workspace-navigation-tooltip" aria-hidden="true"
        style={{ left: hint.x, top: hint.y }}>{hint.label}</div>, document.body)}
    </nav>
  );
}
