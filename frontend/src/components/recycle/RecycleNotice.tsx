import type { ReactNode } from 'react';

/** Show the destination and its recovery context in a plan or task. */
export function RecycleNotice({ title, children, warning = false }: {
  title: string;
  children: ReactNode;
  warning?: boolean;
}) {
  return <div className="nfc-recycle-dest" data-state={warning ? 'warn' : 'ok'}>
    <strong>{title}</strong><p>{children}</p>
  </div>;
}
