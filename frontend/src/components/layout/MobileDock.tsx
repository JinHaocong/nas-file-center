import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ConsoleIcon } from '../ui/ConsoleIcon';
import { WorkflowRunActivityButton } from '../workflows/WorkflowRunActivityButton';
import { currentDestination, primaryDestinations } from './navItems';

interface Props {
  filesHref?: string;
  moreOpen: boolean;
  onMore: React.MouseEventHandler<HTMLButtonElement>;
}

/** Keep the selected destination visible across nested routes and organizer reports. */
export const MobileDock: React.FC<Props> = ({ filesHref = '/dashboard', moreOpen, onMore }) => {
  const location = useLocation();
  const current = currentDestination(location.pathname, location.search);
  const activeTab = primaryDestinations.findIndex(item => item.path === (current === '/media-dedupe' ? '/scans' : current));
  const moreActive = moreOpen || activeTab < 0;
  const indicatorStyle = { '--nfc-dock-index': moreActive ? primaryDestinations.length : activeTab } as React.CSSProperties;
  return <nav className="nfc-mobile-dock nfc-v2-mobile-dock" aria-label="移动端快捷导航">
    <div className="nfc-mobile-dock-surface" style={indicatorStyle}>
      <span className="nfc-mobile-dock-track" aria-hidden="true"><span className="nfc-mobile-dock-marker" /></span>
      {primaryDestinations.map((item, index) => <Link key={item.path} to={index === 0 ? filesHref : item.path}
        state={index === 0 && filesHref !== '/dashboard' ? { restoreFileWorkspace: true } : undefined}
        aria-current={activeTab === index ? 'page' : undefined}
        className={'nfc-mobile-dock-item' + (!moreOpen && activeTab === index ? ' is-active' : '')}>
        <ConsoleIcon name={item.path === '/scans' ? 'scan-search' : item.icon} size={21} /><span>{item.label}</span>
      </Link>)}
      <button type="button" className={'nfc-mobile-dock-item' + (moreActive ? ' is-active' : '')}
        aria-haspopup="dialog" aria-expanded={moreOpen} onClick={onMore}>
        <ConsoleIcon name="ellipsis" size={21} /><span>更多</span>
      </button>
    </div>
    <WorkflowRunActivityButton compact />
  </nav>;
};
