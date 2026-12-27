function quiet() {
  return (
    document.documentElement?.dataset.motion === 'off' ||
    !!window.matchMedia?.('(prefers-reduced-motion:reduce)').matches
  );
}
/** Visible feedback supplements the copy control’s existing live region. */
export function feedbackNote(source: HTMLElement | null, label: string) {
  if (!source?.isConnected || !document.body) return;
  document.querySelector('.paper-feedback-note')?.remove();
  const note = document.createElement('output');
  note.className = 'paper-feedback-note';
  note.setAttribute('aria-hidden', 'true');
  note.textContent = label;
  document.body.append(note);
  const r = source?.getBoundingClientRect(),
    w = note.offsetWidth;
  note.style.left = `${Math.max(9, Math.min(innerWidth - w - 9, r ? r.left + (r.width - w) / 2 : (innerWidth - w) / 2))}px`;
  note.style.top = `${r && r.top > 69 ? r.top - 49 : r ? r.bottom + 9 : innerHeight - 124}px`;
  if (quiet() || !note.animate) {
    setTimeout(() => note.remove(), 1500);
    return;
  }
  note
    .animate(
      [
        { opacity: 0, translate: '0 7px' },
        { opacity: 1, translate: 'none', offset: 0.12 },
        { opacity: 1, offset: 0.82 },
        { opacity: 0, translate: '0 -5px' },
      ],
      { duration: 1670, easing: 'ease-out', fill: 'both' }
    )
    .finished.then(
      () => note.remove(),
      () => note.remove()
    );
}

/** Paper flecks follow the actual favorite icon, including when the global rail is collapsed. */
export function favoriteTrail(from: DOMRect | undefined, saved: boolean) {
  if (!from?.width || !document.body?.animate || quiet()) return;
  const destination =
    document.querySelector<HTMLElement>('.paper-nav-section [aria-label="收藏"] svg') ??
    document.querySelector<HTMLElement>('.nfc-header-nav-toggle');
  const target = destination?.getBoundingClientRect();
  const x = from.x + from.width / 2,
    y = from.y + from.height / 2;
  const travel = !!(saved && target?.width && target.y > 0 && target.bottom < innerHeight);
  const dx = travel ? target!.x + target!.width / 2 - x : 0,
    dy = travel ? target!.y + target!.height / 2 - y : 0;
  const amount = document.documentElement.dataset.motion === 'soft' ? 5 : 13;
  for (let i = 0; i < amount; i++) {
    const p = document.createElement('i'),
      a = (i / amount) * Math.PI * 2,
      rx = Math.cos(a) * (30 + (i % 4) * 6),
      ry = Math.sin(a) * (19 + (i % 3) * 7);
    p.className = 'paper-spark';
    p.setAttribute('aria-hidden', 'true');
    Object.assign(p.style, {
      left: `${x - 2}px`,
      top: `${y - 2}px`,
      width: `${3 + (i % 4)}px`,
      height: `${3 + (i % 3)}px`,
    });
    document.body.append(p);
    const frames = Array.from({ length: 30 }, (_, j) => {
      const t = j / 29,
        u = t * t * (3 - 2 * t),
        spread = travel ? Math.sin(t * Math.PI) : Math.sqrt(t);
      const lx = dx * u + rx * spread,
        ly = dy * u + ry * spread - (travel ? Math.max(16, Math.min(y * 0.38, 87)) * Math.sin(u * Math.PI) : 0);
      return {
        transform: `translate3d(${lx}px,${ly}px,0) rotate(${360 * t + i * 32}deg) scale(${0.9 + 0.24 * spread})`,
        opacity: Math.min(1, t * 12, (1 - t) * (travel ? 9 : 2)),
      };
    });
    p.animate(frames, { duration: travel ? 645 + i * 12 : 410 + i * 7, delay: i * 10, fill: 'both' }).finished.then(
      () => p.remove(),
      () => p.remove()
    );
  }
  if (travel)
    destination?.animate(
      [
        { transform: 'none' },
        { color: 'var(--paper-hot)', transform: 'scale(1.36) rotate(12deg)', offset: 0.5 },
        { transform: 'none' },
      ],
      { delay: 586, duration: 420, easing: 'ease-out' }
    );
}
