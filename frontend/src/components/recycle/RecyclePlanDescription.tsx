import { RecycleNotice } from './RecycleNotice';

import type { RecyclePreflight } from '../../types/recycle';

/** Present the whole plan's recycle scope and recovery location before submission. */
export function RecyclePlanDescription({ name, preflight }: { name: string; preflight: RecyclePreflight }) {
  const directories = preflight.directory_count ?? 0;
  const files = preflight.count - directories;
  const scope = [
    files > 0 ? `${files.toLocaleString()} 个文件` : null,
    directories > 0 ? `${directories.toLocaleString()} 个目录` : null,
  ].filter(Boolean).join('、');
  return <div className="nfc-recycle-preview">
    <p>{name} · {scope}</p>
    {preflight.status === 'available'
      ? <RecycleNotice title="去向：极空间回收站">授权可用。处理后可在极空间回收站恢复。</RecycleNotice>
      : <RecycleNotice title="请选择本次处理方式" warning>
          极空间当前无法验证授权，文件还未移动。你可以终止，或仅将本次计划移入 NAS File Center 隔离区。
        </RecycleNotice>}
    <p className="nfc-recycle-detail">{preflight.status === 'available' && '按原路径向极空间提交回收请求。'}
      {files > 0 && '执行前仍会重新校验文件和保留副本。'}
      {directories > 0 && '移入前会重新检查目录。发现新文件时保留目录。'}</p>
  </div>;
}
