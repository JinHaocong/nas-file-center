import type { ScanJob } from '../../types';
import { formatBytes } from '../../utils/format';

/** Keep units separate so the same three values fit on a narrow phone. */
export function ScanMetrics({ scan }: { scan: ScanJob }) {
  const [amount, unit] = formatBytes(scan.reclaimable_bytes).split(' ');
  const sizeKnown = scan.reclaimable_bytes != null && (scan.reclaimable_bytes > 0 || scan.status === 'completed');
  const metrics = [
    ['重复组', scan.total_groups?.toLocaleString(), '组'],
    ['重复文件', scan.total_files_in_groups?.toLocaleString(), '个'],
    ['可释放', sizeKnown ? amount : undefined, unit],
  ];
  return (
    <dl className="nfc-paper-scan-metrics">
      {metrics.map(([label, value, suffix]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd data-digits={value && value.length > 6 ? 'many' : undefined}>
            {value ?? '—'}{value && <small>{suffix}</small>}
          </dd>
        </div>
      ))}
    </dl>
  );
}
