import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  ArrowLeftRight, Columns2, Maximize2, Minus, Plus, Scan, SquareSplitHorizontal, X,
} from 'lucide-react';

import type { Entry, Group } from '../../api/mediaDedupe';
import { useResponsive } from '../../hooks/useResponsive';
import { compareImages, projection, type Difference } from './difference';
import { versionLetter } from './reviewModel';

const modes = [
  ['side', '并排', Columns2], ['slide', '滑动', SquareSplitHorizontal], ['difference', '差异', Scan],
] as const;

type Mode = typeof modes[number][0];

function DifferenceLayer({ entry, diff, large, watermark }: {
  entry: Entry; diff: Difference; large: boolean; watermark: boolean;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [box, setBox] = useState({ width: 0, height: 0, left: 0, top: 0 });
  const r = diff.region;
  useLayoutEffect(() => {
    const node = frame.current!;
    const resize = () => setBox(projection(diff, node.clientWidth, node.clientHeight, large));
    const observer = new ResizeObserver(resize);
    resize();
    observer.observe(node);
    return () => observer.disconnect();
  }, [diff, large]);

  useEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    const data = ctx.createImageData(diff.width, diff.height);
    data.data.set(diff.pixels);
    ctx.putImageData(data, 0, 0);
  }, [diff]);

  return <div ref={frame} className="md-art">
    <div className="md-diff-image" style={box}>
      <img src={entry.preview_url} alt={entry.name} draggable={false} />
      {r ? <div className="md-hotspot" style={{
        left: r.x / diff.width * 100 + '%', top: r.y / diff.height * 100 + '%',
        width: r.width / diff.width * 100 + '%', height: r.height / diff.height * 100 + '%',
      }}>
        <span data-left={r.x / diff.width < .2} data-below={r.y / diff.height < .15}>
          {watermark ? '水印区域' : '差异区域'}
        </span>
      </div> : <canvas ref={canvas} width={diff.width} height={diff.height} aria-hidden />}
    </div>
  </div>;
}

export function PhotoPreview({ group, focus }: { group: Group; focus: number }) {
  const { isMobile } = useResponsive();
  // Follow the viewport only until a reviewer explicitly chooses a comparison mode.
  const [selectedMode, setMode] = useState<Mode>();
  const mode = selectedMode ?? (isMobile && typeof window !== 'undefined' ? 'slide' : 'side');
  const [split, setSplit] = useState(50);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState([0, 0]);
  const [large, setLarge] = useState(false);
  const [diff, setDiff] = useState<Difference | null>();
  const [failed, setFailed] = useState<string>();
  const origin = useRef([0, 0]);
  const launcher = useRef<HTMLButtonElement>(null);
  const first = group.versions[0];
  const second = group.versions[focus];
  const leftLabel = versionLetter(group, 0);
  const rightLabel = versionLetter(group, focus);
  const watermark = Boolean(diff?.region && (first.note === '含水印' || second.note === '含水印'));

  useEffect(() => {
    if (mode !== 'difference') return;
    let cancelled = false;
    setDiff(undefined);
    compareImages(first.preview_url, second.preview_url).then(
      result => { if (!cancelled) setDiff(result); },
      () => { if (!cancelled) setDiff(null); },
    );
    return () => { cancelled = true; };
  }, [mode, first.preview_url, second.preview_url]);

  function updateZoom(value: number) {
    setZoom(value);
    setPan([0, 0]);
  }
  function begin(event: PointerEvent<HTMLDivElement>) {
    if (zoom <= 1 || !event.isPrimary) return;
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    origin.current = [event.clientX / target.clientWidth - pan[0], event.clientY / target.clientHeight - pan[1]];
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const el = event.currentTarget;
    if (!el.hasPointerCapture(event.pointerId) || zoom <= 1) return;
    const max = (zoom - 1) / 2;
    const bound = (v: number) => Math.max(-max, Math.min(max, v));
    setPan([bound(event.clientX / el.clientWidth - origin.current[0]), bound(event.clientY / el.clientHeight - origin.current[1])]);
  }
  const transform = 'translate(' + pan[0] * 100 + '%,' + pan[1] * 100 + '%) scale(' + zoom + ')';
  const art = (entry: Entry, expanded = false) => <div className="md-art" style={{ transform }}>
    {diff && mode === 'difference' ?
      <DifferenceLayer diff={diff} large={expanded} entry={entry} watermark={watermark} /> :
      <img src={entry.preview_url} alt={entry.name} draggable={false} onError={() => setFailed(entry.id)}
        onLoad={() => setFailed(previous => previous === entry.id ? undefined : previous)} />}
  </div>;
  const toolbar = (expanded: boolean) => <div className="md-photo-bar">
    <div className="md-options" role="group" aria-label="图片对比方式">
      {modes.map(([id, label, Icon]) => <button key={id} data-mode-button={id} aria-pressed={id === mode}
        onClick={() => setMode(id)}><Icon size={15} />{label}</button>)}
    </div>
    <div className="md-zoom">
      <button aria-label="同步缩小" onClick={() => updateZoom(zoom - .5)} disabled={zoom === 1}><Minus size={15} /></button>
      <button title="重置缩放" onClick={() => updateZoom(1)}>{zoom * 100}%</button>
      <button aria-label="同步放大" onClick={() => updateZoom(zoom + .5)} disabled={zoom >= 3}><Plus size={15} /></button>
      <i />
      <button ref={expanded ? undefined : launcher} aria-label={expanded ? '关闭大图' : '放大查看'}
        onClick={() => setLarge(!expanded)}>{expanded ? <X size={17} /> : <Maximize2 size={16} />}</button>
    </div>
  </div>;
  const display = (expanded: boolean) => <div className="md-photo-space" data-mode={mode} data-zoom={zoom > 1}>
    {mode === 'side' ? [0, focus].map(i => <div className="md-frame" key={i} onPointerDown={begin} onPointerMove={move}>
      {art(group.versions[i])}<span className="md-frame-tag">{versionLetter(group, i)}</span>
    </div>) : <div className="md-frame md-combined" onPointerDown={begin} onPointerMove={move}>
      {mode === 'slide' ? <>
        {art(second)}<div className="md-clipped" style={{ clipPath: 'inset(0 ' + (100 - split) + '% 0 0)' }}>{art(first)}</div>
        <span className="md-frame-tag">{leftLabel}</span>
        <span className="md-frame-tag right">{rightLabel}</span>
        <div className="md-split-mark" aria-hidden style={{ left: split + '%' }}><ArrowLeftRight size={17} /></div>
        <span className="md-split-reading" aria-hidden>{leftLabel} {split}% · {rightLabel} {100 - split}%</span>
        <input type="range" className="md-range-split" value={split} min="1" max="99" aria-label="左右滑动比较图片"
          aria-valuetext={`${leftLabel} 占画面 ${split}%，${rightLabel} 占画面 ${100 - split}%`}
          style={{ clipPath: zoom > 1 ? 'inset(0 calc(' + (100 - split) + '% - 25px) 0 calc(' + split + '% - 25px))' : undefined }}
          onPointerDown={event => event.stopPropagation()} onChange={event => setSplit(event.target.valueAsNumber)} />
      </> : <>
        {art(second, expanded)}
        <span className="md-frame-tag" role="status">{diff === null ? '无法读取预览像素' : !diff ? '正在比较画面…' :
          diff.identical ? '预览画面一致' : watermark ? '检测到水印' : '画面细节有差异'}</span>
      </>}
    </div>}
  </div>;
  return <>
    <div className="md-preview">
      {toolbar(false)}{display(false)}
      {(failed === first.id || failed === second.id) &&
        <p className="md-note is-warn" role="alert">图片预览不可用，请检查文件是否已变化。</p>}
    </div>
    <Dialog.Root open={large} onOpenChange={setLarge}>
      <Dialog.Portal>
        <Dialog.Overlay className="md-shade" />
        <Dialog.Content className="md-big" aria-describedby={undefined}
          onCloseAutoFocus={event => { event.preventDefault(); launcher.current?.focus(); }}>
          <Dialog.Title className="sr-only">{group.label}</Dialog.Title>
          {toolbar(true)}{display(true)}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </>;
}
