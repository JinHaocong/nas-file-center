import type { ReactNode } from 'react';
import { CircleAlert } from 'lucide-react';

import { ConsoleIcon } from '../../components/ui/ConsoleIcon';

/** Place copy outcomes and their next action beside the directory being copied. */
export function CloudCopyNotice({ tone, title, children, action }: {
  tone: 'neutral' | 'success' | 'warning' | 'error';
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return <div className="nfc-cloud-copy-notice" data-tone={tone}>
    {tone === 'error' ? <CircleAlert size={19} strokeWidth={1.85} aria-hidden="true" />
      : <ConsoleIcon name={tone === 'success' ? 'check-circle' : tone === 'neutral' ? 'activity' : 'info'} size={19} />}
    <div className="nfc-cloud-copy-notice-copy" role={tone === 'success' || tone === 'neutral' ? 'status' : 'alert'}>
      <strong>{title}</strong>
      {children && <div>{children}</div>}
    </div>
    {action}
  </div>;
}
