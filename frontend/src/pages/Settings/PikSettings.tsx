import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowLeft, Check, CheckCircle2, Minus, Plus, RotateCcw, Split } from 'lucide-react';

import { getStructuredApiError } from '../../api/errors';
import { pikpakApi, type PikLimits } from '../../api/pikpak';
import { SettingsGroup, SettingsRow } from '../../components/settings/SettingsRows';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { DataPanel } from '../../components/ui/DataPanel';

const limitsKey = ['pikpak', 'limits'] as const;
const defaults = { tasks: 2, files: 4, streams: 2, auto: true };
const fields = [
  ['tasks', '同时下载的任务', '超过上限的任务按顺序排队。', 8],
  ['files', '同时下载的文件', '所有 PikPak 任务共享此上限。', 16],
  ['streams', '单个文件的连接数', '可设 1 至 8 条，小文件可能只用 1 条。', 8],
] as const;

function editValues(limits: PikLimits) {
  const { tasks, files, streams, auto, revision } = limits;
  return { tasks: String(tasks), files: String(files), streams: String(streams), auto, revision };
}

type Draft = ReturnType<typeof editValues>;

function invalidEntry(draft: Draft) {
  return fields.find(([key, , , max]) => !/^[1-9]\d*$/.test(draft[key]) || Number(draft[key]) > max);
}

function changed(draft: Draft | null, current?: PikLimits) {
  return !!(draft && current && (draft.auto !== current.auto ||
    fields.some(([key]) => draft[key] !== String(current[key]))));
}

/** Keep the edit buffer and its original revision across tab switches and background reads. */
export function usePikSettings(active: boolean) {
  const cache = useQueryClient();
  const query = useQuery({ queryKey: limitsKey, queryFn: pikpakApi.limits, retry: false, enabled: active });
  const [changes, setChanges] = useState<Draft | null>(null);
  const [savedRevision, setSavedRevision] = useState<number | null>(null);
  const inFlight = useRef(false);
  const current = query.data;
  const draft = changes ?? (current && editValues(current));
  const dirty = changed(changes, current);
  const mutation = useMutation({
    mutationFn: pikpakApi.saveLimits,
    retry: false,
    onSuccess: limits => {
      cache.setQueryData(limitsKey, limits);
      setChanges(null);
      setSavedRevision(limits.revision);
      void cache.invalidateQueries({ queryKey: ['cloud-files', 'transfers'] });
      void cache.invalidateQueries({ queryKey: limitsKey });
    },
    onError: async error => {
      if (getStructuredApiError(error).status === 409) await query.refetch();
    },
    onSettled: () => { inFlight.current = false; },
  });
  const error = mutation.isError ? getStructuredApiError(mutation.error) : null;
  const conflict = dirty && changes?.revision !== current?.revision;
  const canSave = dirty && !conflict && !!draft && !invalidEntry(draft) && !mutation.isPending &&
    !query.isFetching && !query.isError;

  function update(next: Draft | null) {
    if (inFlight.current) return;
    setChanges(changed(next, current) ? next : null);
    setSavedRevision(null);
    if (error) mutation.reset();
  }

  function submit() {
    if (!active || !canSave || !draft || inFlight.current) return;
    inFlight.current = true;
    mutation.mutate({
      tasks: Number(draft.tasks), files: Number(draft.files), streams: Number(draft.streams),
      auto: draft.auto, revision: draft.revision,
    });
  }

  return { query, update, submit, draft, current, canSave, dirty, conflict, error,
    saving: mutation.isPending, saved: current?.revision === savedRevision };
}

type Editor = ReturnType<typeof usePikSettings>;

function LimitsForm({ editor }: { editor: Editor }) {
  const { current, draft, dirty, saving, saved, query, canSave, update, submit, conflict, error } = editor;
  if (!draft || !current) {
    return query.isError ? <div className="parallel-feedback" role="alert">
      无法读取 PikPak 下载设置。<ConsoleButton size="sm" onClick={() => void query.refetch()}>重试</ConsoleButton>
    </div> : <div className="nfc-v2-settings-loading" role="status">正在读取下载设置…</div>;
  }
  const invalid = invalidEntry(draft);
  const files = Number(draft.files);
  const streams = Number(draft.streams);
  const message = invalid ? '请检查并发上限' : saving ? '正在保存…' : dirty ? '有未保存的更改'
    : saved ? '下载设置已保存' : '已生效';
  return <>
    <div className="nfc-settings-groups">
      <SettingsGroup title="并发上限" action={<button type="button" className="parallel-back" disabled={saving}
        onClick={() => update(editValues({ ...defaults, revision: draft.revision }))}>
        <RotateCcw size={13} />恢复默认</button>}>
        {fields.map(([key, label, description, max]) => {
          const value = Number(draft[key]);
          const bad = invalid?.[0] === key;
          const change = (next: string) => update({ ...draft, [key]: next });
          const note = key === 'tasks' && !invalid && value > files
            ? '受文件上限限制，最多同时下载 ' + files + ' 个任务。' : description;
          return <SettingsRow key={key} label={label} description={note}>
            <div className="parallel-number" role="group" aria-label={label}>
              <button type="button" disabled={saving || !(value > 1)} aria-label={'减少' + label}
                onClick={() => change(String(Math.min(max, Math.ceil(value) - 1)))}><Minus size={14} /></button>
              <input aria-label={label} inputMode="numeric" value={draft[key]} disabled={saving}
                aria-invalid={bad || undefined} aria-describedby={bad ? 'pikpak-limit-error' : undefined}
                onChange={event => change(event.target.value)} />
              <button type="button" disabled={saving || value >= max} aria-label={'增加' + label}
                onClick={() => change(String(Math.max(1, (Math.floor(value) || 0) + 1)))}><Plus size={14} /></button>
            </div>
          </SettingsRow>;
        })}
        <div className="parallel-cap" aria-live="polite" data-state={invalid ? 'invalid' : undefined}>
          <Split size={16} />
          {invalid ? <span id="pikpak-limit-error">{invalid[1]}应为 1 至 {invalid[3]} 的整数</span>
            : <><span>{files} 个文件 × {streams} 条连接</span><strong>理论上限 {files * streams} 条</strong></>}
        </div>
      </SettingsGroup>
      <SettingsGroup title="网络自适应">
        <SettingsRow label="自动降低并发" description={draft.auto
          ? '遇到限流或连续超时时，减少同时下载的文件。网络稳定后逐步恢复。'
          : '下载按设定上限运行，遇到限流或超时也不会自动调整。'}>
          <label className="nfc-settings-toggle">
            <input type="checkbox" role="switch" aria-label="自动降低并发" checked={draft.auto}
              aria-checked={draft.auto} disabled={saving} onChange={event => update({ ...draft, auto: event.target.checked })} />
            <span aria-hidden="true" />
          </label>
        </SettingsRow>
      </SettingsGroup>
      <p className="parallel-note">设置在下次分配下载任务时生效，不中断正在下载的文件。</p>
      {query.isError ? <div className="parallel-feedback" role="alert">刷新设置失败，已保留当前输入。
        <ConsoleButton size="sm" onClick={() => void query.refetch()}>重新读取</ConsoleButton>
      </div> : conflict ? <div className="parallel-feedback" role="alert">
        <span>设置已在其他页面更改。当前为 {current.tasks} 个任务、{current.files} 个文件、每个文件最多 {current.streams} 条连接，
          自动调节已{current.auto ? '开启' : '关闭'}。请核对后继续编辑，或取消修改以使用最新设置。</span>
        <ConsoleButton size="sm" disabled={query.isFetching} onClick={() => update({ ...draft, revision: current.revision })}>
          保留输入并继续
        </ConsoleButton>
      </div> : error && dirty && <div className="parallel-feedback" role="alert">
        保存失败，已保留当前输入。{error.message}
      </div>}
    </div>
    <div className="nfc-settings-panel-footer">
      <span className="nfc-settings-footer-message" role="status" data-state={invalid ? 'invalid' : dirty ? 'draft' : 'saved'}>
        {!invalid && !dirty && <CheckCircle2 size={14} />}{message}
      </span>
      <div className="parallel-actions">
        <ConsoleButton size="sm" disabled={!dirty || saving} onClick={() => update(null)}>取消修改</ConsoleButton>
        <ConsoleButton size="sm" variant="primary" disabled={!canSave} loading={saving} leadingIcon={<Check size={14} />}
          onClick={submit}>保存设置</ConsoleButton>
      </div>
    </div>
  </>;
}

export function PikSettings({ editor }: { editor: Editor }) {
  return <DataPanel id="pikpak" title="PikPak 下载" className="parallel-settings"
    description="仅调整 PikPak 的下载并发，不影响 OpenList 和 rclone。"
    action={<Link className="parallel-back" to="/cloud-files"><ArrowLeft size={14} />云端文件</Link>}>
    <LimitsForm editor={editor} />
  </DataPanel>;
}
