import { useState } from 'react';

import { ConsoleCheckbox } from '../ui/ConsoleCheckbox';
import type { MediaCleanupOptions } from '../../types/task';

/** Start each confirmation with both reusable data sets retained. */
export function useMediaCleanupOptions() {
  const [selected, setSelected] = useState<MediaCleanupOptions>({});
  return { selected, setSelected, reset: () => setSelected({}) };
}

/** Only whole-history cleanup can also remove previous scans' unreferenced data. */
export function MediaCleanupFields({ options, busy, allStatuses = false }: {
  options: ReturnType<typeof useMediaCleanupOptions>;
  busy: boolean;
  allStatuses?: boolean;
}) {
  const { selected, setSelected } = options;
  return <fieldset className="nfc-media-cleanup" disabled={busy}>
    <legend>智能媒体去重 · 额外清理</legend>
    <label>
      <ConsoleCheckbox aria-label="清理扫描缓存" checked={Boolean(selected.clear_media_cache)}
        onCheckedChange={checked => setSelected(current => ({ ...current, clear_media_cache: checked }))} />
      <span>清理扫描缓存<small>{selected.clear_media_cache
        ? allStatuses ? '移除全部未共用的缓存，含早前保留的缓存。下次需重新分析。'
          : '仅移除未共用的指纹和比对结果，下次需重新分析。'
        : '默认保留指纹和比对结果，加快下次扫描。'}</small></span>
    </label>
    <label>
      <ConsoleCheckbox aria-label="清理忽略记录" checked={Boolean(selected.clear_media_ignores)}
        onCheckedChange={checked => setSelected(current => ({ ...current, clear_media_ignores: checked }))} />
      <span>清理忽略记录<small>{selected.clear_media_ignores
        ? allStatuses ? '清除全部未共用的忽略记录，含早前保留的记录。下次扫描时重新复核。'
          : '下次扫描时，已忽略的相似项会重新进入待复核。'
        : '默认保留，未变化的相似项仍会被忽略。'}</small></span>
    </label>
  </fieldset>;
}
