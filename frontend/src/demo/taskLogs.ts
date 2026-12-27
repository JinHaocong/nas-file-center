import type { TaskEvent } from '../types/task';
import {
  conflictFolder,
  ids,
  mediaFolder,
  photoLibrary,
  photoConflict,
  previewMoves,
  timestamp,
  type DemoTask,
} from './fixtures';

/** Only the public demo transport calls this projection. Use its own task clock and progress. */
export function demoTaskLogs(task: DemoTask): TaskEvent[] {
  const events: TaskEvent[] = [];
  const start = Date.parse(task.started_at || task.created_at || timestamp);
  const root = task.payload.selection ?? task.payload.root ?? task.payload.directory;
  if (task.id === ids.preview && root === photoLibrary) {
    // One finished, read-only preview with three real pages in the demo transport.
    const records: [string, string, TaskEvent['context']?, TaskEvent['level']?][] = [
      ['task.created', '已创建整理预览', { root }],
      ['task.started', '以只读方式检查目录', { directory: root }],
      ['organizer.scope', '已核对目录访问范围', { root }],
      ['organizer.rules', '读取照片与视频分类规则'],
      ['organizer.discover', '找到 4 个一级目录', { count: 4 }],
      ['organizer.exclude', '排除待归档目录', { directory: `${root}/待归档` }],
      ['organizer.directory', '读取海岸线随拍', { directory: mediaFolder }],
    ];
    for (const file of previewMoves) {
      const name = file.source.slice(mediaFolder.length + 1);
      records.push(
        ['organizer.inspect', `读取${file.kind === 'P' ? '照片' : '视频'} ${name}`, { source: file.source }],
        ['organizer.verify', `核对 ${name} 的目标位置`, { source: file.source, target: file.target }, 'debug'],
      );
    }
    records.push(
      ['organizer.group', '照片分组已建立', { count: 3 }],
      ['organizer.group', '视频分组已建立', { count: 2 }],
      ['organizer.rename', '已核对 5 个文件的新名称', { count: 5 }],
      ['organizer.plan', '已生成 5 条移动建议', { directory: mediaFolder, count: 5 }],
      ['organizer.directory', '读取城市夜景', { directory: `${root}/城市夜景` }],
      ['organizer.verify', '检查已有的文件编号', { count: 4 }, 'debug'],
      ['organizer.skip', '城市夜景已符合整理规则'],
      ['organizer.directory', '读取海岸线选片', { directory: conflictFolder }],
      ['organizer.inspect', '检查 DSC_0198.jpg 的目标位置', { source: photoConflict.source }],
      [
        'organizer.conflict',
        '目标文件已存在，跳过此目录',
        {
          source: photoConflict.source,
          target: photoConflict.target,
          reason: '保留原文件，未覆盖同名照片。',
          session: 'demo',
        },
        'warning',
      ],
      ['organizer.review', '已排除 1 个冲突目录', { directory: conflictFolder }],
      ['organizer.report', '已保存预览结果', { count: 3 }],
      ['task.completed', '整理预览完成，未修改原文件'],
    );
    return records.map(([event_type, message, context = {}, level = 'info'], index) => ({
      id: index + 1,
      event_type,
      message,
      context,
      level,
      timestamp: new Date(start - (records.length - index - 1) * 2000).toISOString(),
    }));
  }
  function append(
    event_type: string,
    message: string,
    context: TaskEvent['context'] = {},
    level: TaskEvent['level'] = 'info',
    elapsed = 0,
  ) {
    events.push({
      id: events.length + 1,
      timestamp: new Date(start + elapsed).toISOString(),
      level,
      message,
      event_type,
      context,
    });
  }
  append('task.created', '已创建任务', { job_type: task.job_type, task_id: task.id });
  if (task.status === 'queued') return events;
  append('task.started', '开始处理', root ? { root } : {});
  if (task.id === ids.batch || task.id === ids.preview) {
    const batch = task.id === ids.batch;
    const within = (folder: string) => typeof root === 'string' && (folder === root || folder.startsWith(`${root}/`));
    if (within(mediaFolder)) {
      append('organizer.directory', '读取海岸线随拍', { directory: mediaFolder });
      for (const file of previewMoves) {
        append(
          'organizer.inspect',
          `核对${file.kind === 'P' ? '照片' : '视频'} ${file.source.slice(mediaFolder.length + 1)}`,
          { source: file.source, target: file.target },
        );
      }
      append('organizer.plan', batch ? '按媒体类型整理文件' : '已生成移动建议', { count: previewMoves.length });
    }
    if (within(conflictFolder)) {
      append(
        'organizer.conflict',
        '目标文件已存在，跳过此目录',
        {
          source: photoConflict.source,
          target: photoConflict.target,
          reason: '保留原文件，未覆盖同名照片。',
        },
        'warning',
      );
    }
    append('organizer.review', '核对目录处理结果', { directory: root });
  } else if (task.job_type === 'index-root') {
    const count = task.progress.current;
    for (let i = 12; i <= count; i += 12) {
      append(
        'index.progress',
        `已扫描 ${i} 项`,
        { root, count: i },
        'info',
        task.id === ids.index && i > 72 ? 9500 : 0,
      );
      if (i !== 72 || task.id !== ids.index) continue;
      const batches = task.status === 'completed' ? 3 : Math.min(3, Math.floor((Date.now() - start) / 3000));
      for (let batch = 1; batch <= batches; batch++) {
        append('index.check', `核对第 ${batch} 批文件信息`, { root }, 'debug', batch * 3000);
      }
    }
  } else {
    append('task.progress', '读取任务进度', { count: task.progress.current });
  }
  if (task.status === 'completed')
    append(
      'task.completed',
      task.progress.message || '任务已完成',
      {},
      'info',
      task.id === ids.index ? 9500 : task.id === ids.batch ? 4400 : 0,
    );
  if (task.status === 'failed') append('task.failed', task.error || '任务执行失败', {}, 'error');
  return events;
}
