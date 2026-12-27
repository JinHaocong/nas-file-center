import { useEffect, useRef } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { ShieldCheck } from 'lucide-react';
import { resetDemo } from '../api/request';

const mediaHref = '/batch?' + new URLSearchParams({ operation: 'media-organize', directory: '/data/摄影素材' });
const workflowHref = '/dashboard?' + new URLSearchParams({ directory: '/data/摄影素材/待归档', demo: 'workflow' });

/** Keep the demo scenarios and reset close to the regular workspace controls. */
export function DemoBar() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const mobileMenu = useRef<HTMLDetailsElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const query = new URLSearchParams(search);
  const workflowSelected = pathname === '/dashboard' && query.get('demo') === 'workflow';
  const mediaSelected = pathname === '/batch' && query.get('operation') === 'media-organize';

  useEffect(() => {
    /** Dismiss the mobile disclosure when interacting outside it. */
    function dismissOutside(event: PointerEvent) {
      const menu = mobileMenu.current;
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    }
    document.addEventListener('pointerdown', dismissOutside);
    return () => document.removeEventListener('pointerdown', dismissOutside);
  }, []);

  /** Close the menu when choosing a route and after opening the reset dialog. */
  function closeMenu() {
    if (mobileMenu.current) mobileMenu.current.open = false;
  }

  /** Restore only the session state owned by the demonstration. */
  function confirmReset() {
    resetDemo();
    navigate('/dashboard', { replace: true });
    window.location.reload();
  }

  const actions = <nav className="nfc-demo-links" aria-label="演示操作">
    <Link to={mediaHref} aria-current={mediaSelected ? 'page' : undefined} onClick={closeMenu}>体验媒体整理</Link>
    <Link to={workflowHref} aria-current={workflowSelected ? 'page' : undefined} onClick={closeMenu}>体验工作流</Link>
    <button type="button" onClick={event => {
      const button = event.currentTarget;
      opener.current = button.closest('details')?.querySelector('summary') ?? button;
      closeMenu();
      dialog.current?.showModal();
    }}>重置演示</button>
  </nav>;

  return <>
    <section className="nfc-demo-strip" aria-label="演示模式">
      <details ref={mobileMenu} className="nfc-demo-actions-menu" onKeyDown={event => {
        if (event.key !== 'Escape' || !event.currentTarget.open) return;
        event.preventDefault();
        closeMenu();
        event.currentTarget.querySelector('summary')?.focus();
      }}>
        <summary className="nfc-header-status-badge is-safe" aria-label="模拟执行，演示操作"><ShieldCheck size={15} />模拟执行</summary>
        <div className="paper-demo-menu"><strong>演示模式</strong><p>使用示例文件，操作仅在演示中生效</p>{actions}</div>
      </details>
    </section>
    <dialog ref={dialog} className="nfc-demo-confirm" aria-labelledby="nfc-demo-reset-title"
      aria-describedby="nfc-demo-reset-description" onClose={() => opener.current?.focus()}>
      <h2 id="nfc-demo-reset-title">重置演示？</h2>
      <p id="nfc-demo-reset-description">示例文件、索引和任务记录会恢复到初始状态。</p>
      <footer>
        <button type="button" onClick={() => dialog.current?.close()}>取消</button>
        <button type="button" onClick={confirmReset}>重置演示</button>
      </footer>
    </dialog>
  </>;
}
