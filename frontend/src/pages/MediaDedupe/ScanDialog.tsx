import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Images, ScanSearch, ScanLine, Video } from 'lucide-react';

import { DirectoryPickerModal } from '../../components/DirectoryPicker';
import { isWithinDirectoryRoots } from '../../components/DirectoryPicker/selection_model';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import type { Scan } from '../../api/mediaDedupe';
import './scan-dialog.css';

type Props = {
  open: boolean;
  previous?: Scan;
  busy: boolean;
  error?: string;
  onClose: () => void;
  onStart: (v: Scan) => void;
};

const modes = [
  ['compare', '新旧资源对比', '找出已入库的文件'],
  ['within', '目录内查重', '包含所有子目录'],
] as const;
const kinds = [
  ['all', '全部', <Images size={16} aria-hidden />],
  ['image', '图片', <ConsoleIcon name="image" size={16} />],
  ['video', '视频', <Video size={16} aria-hidden />],
] as const;

type TextField = 'name' | 'incoming' | 'library';

function Field({ field, label, value, onChange, error }: {
  field: TextField;
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
}) {
  const id = useId();
  const path = field !== 'name';
  const [picker, setPicker] = useState<HTMLButtonElement | null>(null);
  return (
    <div className="mds-field">
      <div className="mds-label">
        <label htmlFor={id}>{label}</label>
        {field === 'library' && <span className="mds-protected" id={id + '-protected'}>
          <ConsoleIcon name="lock" size={12} />默认保护
        </span>}
      </div>
      <div className="mds-input" data-invalid={!!error}>
        {path && <ConsoleIcon name="folder" size={17} />}
        <input id={id} type="text" name={field} value={value} required
          autoComplete="off" spellCheck={false} maxLength={path ? 4096 : 255}
          placeholder={path ? '输入目录绝对路径' : '输入任务名称'}
          aria-invalid={!!error}
          aria-describedby={error ? id + '-error' : field === 'library' ? id + '-protected' : undefined}
          onChange={event => onChange(event.target.value)} />
        {path && <div className="mds-picker">
          <button type="button" aria-label={'选择' + label} aria-haspopup="dialog"
            onClick={event => setPicker(event.currentTarget)}>选择目录</button>
          <ConsoleIcon name="chevron-down" size={14} />
          {picker && <DirectoryPickerModal open returnFocusTo={picker} onCancel={() => setPicker(null)}
            onConfirm={selection => { if (typeof selection === 'string') onChange(selection); }} />}
        </div>}
      </div>
      {error && <span id={id + '-error'} role="alert" className="mds-error">{error}</span>}
    </div>
  );
}

function cleanPath(value: string) {
  // Keep whitespace in actual folder names, including a trailing space.
  return value.trimStart().replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
}

function pathError(path: string) {
  if (!path) return '请输入或选择目录';
  if (!path.startsWith('/')) return '目录路径须以 / 开头';
  if (path.split('/').some(part => part === '.' || part === '..')) return '请填写完整目录路径，去掉 . 或 .. 路径段';
}

function suggestedName(incoming: string, library: string, compare: boolean) {
  const source = incoming.split('/').pop() || '所选目录';
  const reference = library.split('/').pop() || '已有库';
  return compare ? source + '与' + reference : source + '内查重';
}

function validate(values: Scan) {
  const errors: Partial<Record<TextField, string>> = {};
  if (!values.name) errors.name = '请输入任务名称';
  else if (values.name.length > 255) errors.name = '任务名称最多 255 个字符';
  errors.incoming = pathError(values.incoming);
  if (values.mode === 'compare') {
    errors.library = pathError(values.library);
    if (!errors.library && !errors.incoming && (isWithinDirectoryRoots(values.library, [values.incoming]) ||
      isWithinDirectoryRoots(values.incoming, [values.library]))) {
      errors.library = '已有库与待整理目录不能相同或互相包含';
    }
  }
  return errors;
}

function ScanForm({ onStart, busy, previous, error }: Omit<Props, 'open' | 'onClose'>) {
  const [mode, setMode] = useState<Scan['mode']>(previous?.mode ?? 'compare');
  const [kind, setKind] = useState<Scan['kind']>(previous?.kind ?? 'all');
  const [name, setName] = useState<string>();
  const [incoming, setIncoming] = useState(previous?.incoming ?? '');
  const [library, setLibrary] = useState(previous?.library ?? '');
  const [attempted, setAttempted] = useState(false);
  const compare = mode === 'compare';
  const source = cleanPath(incoming);
  const reference = compare ? cleanPath(library) : '';
  const sameScope = previous && previous.mode === mode && previous.incoming === source && previous.library === reference;
  const title = name ?? (sameScope ? previous.name : suggestedName(source, reference, compare));
  const values = {
    mode, kind, name: title.trim(), incoming: source, library: reference,
  };
  const errors = attempted ? validate(values) : {};
  const feedback = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) feedback.current?.scrollIntoView({ block: 'nearest' });
  }, [error]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const issues = validate(values);
    const invalid = (['name', 'incoming', 'library'] as const).find(field => issues[field]);
    if (invalid) {
      setAttempted(true);
      event.currentTarget.querySelector<HTMLInputElement>('input[name="' + invalid + '"]')?.focus();
      return;
    }
    onStart(values);
  }

  return (
    <form noValidate onSubmit={submit}>
      <fieldset data-form-dialog-body disabled={busy}>
        <div className="mds-modes" role="radiogroup" aria-label="扫描方式">
          {modes.map(([value, label, hint]) => (
            <label key={value}>
              <input type="radio" name="mode" value={value} checked={mode === value}
                onChange={() => setMode(value)} />
              <strong>{label}</strong>
              <small>{hint}</small>
            </label>
          ))}
        </div>
        <Field field="name" label="任务名称" value={title} onChange={setName} error={errors.name} />
        <Field field="incoming" label={compare ? '待整理目录' : '扫描目录'} value={incoming}
          onChange={setIncoming} error={errors.incoming} />
        {compare && <Field field="library" label="已有库" value={library}
          onChange={setLibrary} error={errors.library} />}
        <div className="mds-field">
          <span className="mds-label">媒体类型</span>
          <div className="mds-kinds" role="radiogroup" aria-label="媒体类型">
            {kinds.map(([value, label, icon]) => (
              <label key={value}>
                <input type="radio" name="kind" value={value} checked={kind === value}
                  onChange={() => setKind(value)} />
                {icon}{label}
              </label>
            ))}
          </div>
        </div>
        <div className="mds-notes">
          <p><ConsoleIcon name="database" size={15} />自动复用缓存，文件或规则变化后重新分析。</p>
          <p><ScanLine size={15} />每对候选单独判断，相似关系由你逐对复核。</p>
          <p><ConsoleIcon name="shield-check" size={15} />实况照片与配对视频一起保留或回收。</p>
        </div>
        {error && <div ref={feedback} role="alert" className="mds-error">{error}</div>}
      </fieldset>
      <footer data-form-dialog-actions>
        <Dialog.Close asChild><ConsoleButton disabled={busy}>取消</ConsoleButton></Dialog.Close>
        <ConsoleButton type="submit" variant="primary" loading={busy} leadingIcon={<ScanSearch size={16} />}>开始扫描</ConsoleButton>
      </footer>
    </form>
  );
}

export function ScanDialog({ open, onClose, ...form }: Props) {
  const title = useRef<HTMLHeadingElement>(null);
  const launcher = useRef<HTMLElement | null>(null);
  return (
    <Dialog.Root open={open} onOpenChange={next => { if (!next && !form.busy) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="nfc-v2-dialog-overlay mds-overlay" />
        <Dialog.Content className="nfc-overlay-modal mds-dialog" data-form-dialog
          onOpenAutoFocus={event => {
            launcher.current = document.querySelector<HTMLButtonElement>('[data-action="new"]') ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
            // 先聚焦标题，避免手机弹出键盘遮住目录选项。
            event.preventDefault();
            title.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={event => {
            if (launcher.current?.isConnected && !launcher.current.matches(':disabled')) {
              event.preventDefault();
              launcher.current.focus({ preventScroll: true });
            }
          }}>
          <header data-form-dialog-header>
            <span className="mds-mark"><ScanSearch size={22} aria-hidden /></span>
            <div>
              <Dialog.Title tabIndex={-1} ref={title}>新建媒体扫描</Dialog.Title>
              <Dialog.Description>只读扫描，按内容查找重复和相似文件。</Dialog.Description>
            </div>
            <Dialog.Close disabled={form.busy} aria-label="关闭新建媒体扫描"><ConsoleIcon name="x" size={18} /></Dialog.Close>
          </header>
          <ScanForm {...form} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
