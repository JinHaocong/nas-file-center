import { useEffect, useState } from 'react';

import { ConsoleIcon } from '../../components/ui/ConsoleIcon';

import type { MediaOrganizedMonth } from '../../api/mediaOrganizerBatch';

const kinds = [['luolcy', 'Luolcy'], ['other', '非 Luolcy']] as const;

/** Display the calendar month without changing its corresponding directory name. */
function monthLabel(month: string) {
  return `20${month.slice(0, 2)} 年 ${month.slice(2).replace(/^0/, '')} 月`;
}

/** Keep the exact date directory visible beneath its readable label. */
function dayLabel(day: string) {
  return `${day.slice(2, 4).replace(/^0/, '')} 月 ${day.slice(4).replace(/^0/, '')} 日`;
}

/** Show the completed run's changed dates and filter the server's result ledger by exact path. */
export function OrganizerResultDates({ months, dateDirectory, onSelectDate }: {
  months: MediaOrganizedMonth[];
  dateDirectory?: string;
  onSelectDate: (directory?: string) => void;
}) {
  const [monthPath, setMonthPath] = useState<string>();
  const monthForDate = months.find(item => item.days.some(day => day.directory === dateDirectory))?.directory;
  useEffect(() => {
    if (monthForDate) setMonthPath(monthForDate);
  }, [monthForDate]);
  const month = months.find(item => item.directory === monthForDate)
    ?? months.find(item => item.directory === monthPath) ?? months[0];
  if (!month) return null;
  const label = month.kind === 'luolcy' ? 'Luolcy' : '非 Luolcy';
  const daysTotal = months.reduce((sum, item) => sum + item.days.length, 0);

  return <section className="nfc-organizer-result-dates" aria-label="本次整理的日期">
    <header>
      <span className="nfc-organizer-date-icon"><ConsoleIcon name="calendar" size={18} /></span>
      <div><h2>本次整理的日期</h2><p>按目录日期汇总本次有变更的整理单元</p></div>
      <span className="nfc-organizer-date-count">{months.length} 个月份目录 · {daysTotal} 个日期目录</span>
    </header>
    <div className="nfc-organizer-date-grid">
      <div className="nfc-organizer-date-months">
        {kinds.map(([kind, title]) => {
          const group = months.filter(item => item.kind === kind);
          return group.length > 0 && <section key={kind} className="nfc-organizer-date-group" aria-label={title}>
            <header><strong>{title}</strong><span>{group.length} 个月份目录</span></header>
            {group.map(item => <button key={item.directory} type="button" className="nfc-organizer-date-row"
              aria-pressed={item.directory === month.directory} onClick={() => {
                setMonthPath(item.directory);
                if (dateDirectory && !item.days.some(day => day.directory === dateDirectory)) onSelectDate();
              }}>
              <span className="nfc-organizer-date-folder"><ConsoleIcon name="folder" size={15} /></span>
              <span><strong>{monthLabel(item.month)}</strong><code>{item.directory}</code></span>
              <small>{item.days.length} 个日期</small><ConsoleIcon name="chevron-right" size={14} />
            </button>)}
          </section>;
        })}
      </div>
      <section className="nfc-organizer-date-days" key={month.directory} aria-label={`${label} ${monthLabel(month.month)}`}>
        <header><h3>{monthLabel(month.month)}</h3><small>{label}</small>
          <small data-tone="green">已整理 {month.unit_count} 个单元</small></header>
        <span className="nfc-organizer-date-path"><ConsoleIcon name="folder-open" size={14} /><code>{month.directory}</code></span>
        <ul>
          {month.days.map(day => <li key={day.directory}>
            <button type="button" className="nfc-organizer-date-row" aria-pressed={day.directory === dateDirectory}
              onClick={() => onSelectDate(day.directory === dateDirectory ? undefined : day.directory)}>
              <span className="nfc-organizer-date-folder"><ConsoleIcon name="folder" size={14} /></span>
              <span><strong>{dayLabel(day.date)}</strong><code>{day.date}/</code></span>
              <small>已整理 {day.unit_count} 个单元</small><ConsoleIcon name="chevron-right" size={14} />
            </button>
          </li>)}
        </ul>
        <p>点日期查看该日的执行结果</p>
      </section>
    </div>
  </section>;
}
