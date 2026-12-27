import { useId, type ReactNode } from 'react';
import { Bell, Image, ListCollapse, Moon, Palette, Rows3, Sailboat, SunMedium, Sunrise, Sunset, Wind } from 'lucide-react';

import { useTheme } from '../../contexts/ThemeContext';
import { usePaper } from '../../contexts/PaperContext';
import { useDisplayPreferences } from '../../contexts/DisplayPreferencesContext';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { DataPanel } from '../../components/ui/DataPanel';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';

const skies = [
  ['dawn', '晨曦', Sunrise], ['day', '白昼', SunMedium], ['dusk', '黄昏', Sunset], ['night', '星夜', Moon],
] as const;

function Segments<T extends string>({ label, value, choices, onChange }: {
  label: string; value?: T; choices: readonly (readonly [T, string])[]; onChange: (v: T) => void;
}) {
  return <div className="paper-segment" role="group" aria-label={label}>
    {choices.map(([key, text]) => <button type="button" key={key} aria-pressed={key === value}
      onClick={() => onChange(key)}>{text}</button>)}
  </div>;
}

function Preference({ icon, title, hint, children }: {
  icon: ReactNode; title: string; hint?: string; children: ReactNode;
}) {
  return <div className="paper-setting">
    <div className="paper-setting-label">{icon}<div><strong>{title}</strong>{hint && <small>{hint}</small>}</div></div>
    {children}
  </div>;
}

function Toggle({ label, checked, change }: { label: string; checked: boolean; change: (on: boolean) => void }) {
  return <button type="button" className="paper-switch" role="switch" aria-label={label}
    aria-checked={checked} onClick={() => change(!checked)}><span /></button>;
}

/** Browser-only display preferences. No account, authorization or resource policies change here. */
export function PaperPreferences() {
  const { mode, setMode, sky, setSky, phase } = useTheme();
  const { motion, setMotion, density, setDensity, alerts, setAlerts, quiet, setQuiet,
    intensity, setIntensity, autoHide, setAutoHide } = usePaper();
  const { showThumbnails, setShowThumbnails } = useDisplayPreferences();
  const slider = useId();
  function restore() {
    setSky('auto'); setMotion('full'); setDensity('normal'); setQuiet(true);
    setIntensity(.82); setAlerts('issues'); setAutoHide(true); setShowThumbnails(true);
  }
  return <DataPanel id="appearance" title="外观偏好" className="nfc-settings-appearance paper-appearance"
    action={<ConsoleButton size="sm" onClick={restore} leadingIcon={<ConsoleIcon name="refresh" size={15} />}>恢复默认</ConsoleButton>}>
    <div className="paper-preference-grid">
      <section aria-label="界面显示">
        <Preference title="跟随当地时间" icon={<Palette size={18} />}>
          <Toggle label="跟随当地时间" checked={sky === 'auto'} change={on => setSky(on ? 'auto' : phase)} />
        </Preference>
        <div className="paper-skies" role="group" aria-label="选择固定时段">
          {skies.map(([key, label, Icon]) => <button type="button" key={key} data-sky={key} aria-pressed={sky === key}
            onClick={() => setSky(key)}><span><Icon size={19} /></span>{label}</button>)}
        </div>
        <Segments label="主题模式" value={sky === 'theme' ? mode : undefined} onChange={setMode}
          choices={[[ 'light', '浅色' ], ['dark', '深色'], ['system', '跟随系统']]} />
        <Preference title="场景动效" icon={<Sailboat size={18} />}>
          <Segments label="场景动效" value={motion} onChange={setMotion} choices={[[ 'full', '完整' ], ['soft', '轻柔'], ['off', '静止']]} />
        </Preference>
        <div className="paper-intensity"><label htmlFor={slider}>动效强度</label><output htmlFor={slider}>{Math.round(intensity * 100)}%</output>
          <input type="range" min="0" max="100" value={Math.round(intensity * 100)} id={slider} disabled={motion !== 'full'}
            onChange={event => setIntensity(event.target.valueAsNumber / 100)} />
        </div>
        <small className="paper-reduced">当前设备已开启减少动态效果，场景将保持静止。</small>
      </section>
      <section aria-label="文件与预览">
        <Preference title="列表密度" icon={<Rows3 size={18} />}>
          <Segments label="列表密度" value={density} onChange={setDensity} choices={[[ 'compact', '紧凑' ], ['normal', '标准'], ['loose', '宽松']]} />
        </Preference>
        <Preference title="媒体缩略图" icon={<Image size={18} />}>
          <Toggle label="显示媒体缩略图" checked={showThumbnails} change={setShowThumbnails} />
        </Preference>
        <Preference title="专注浏览" icon={<Wind size={18} />} hint="滚动或选片时减弱场景动效">
          <Toggle label="专注浏览" checked={quiet} change={setQuiet} />
        </Preference>
        <Preference title="自动收起页头" icon={<ListCollapse size={18} />} hint="浏览长目录时为文件留出空间">
          <Toggle label="自动收起页头" checked={autoHide} change={setAutoHide} />
        </Preference>
        <Preference title="任务提醒" icon={<Bell size={18} />}>
          <Segments label="任务提醒" value={alerts} onChange={setAlerts} choices={[[ 'all', '全部' ], ['issues', '仅需处理'], ['off', '静音']]} />
        </Preference>
      </section>
    </div>
    <div className="nfc-settings-panel-footer"><span className="nfc-settings-footer-message"><ConsoleIcon name="check-circle" size={15} />仅应用于当前浏览器</span></div>
  </DataPanel>;
}
