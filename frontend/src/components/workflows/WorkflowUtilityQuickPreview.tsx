import { CodePath } from '../ui/CodePath';
import { StatusBadge } from '../ui/StatusBadge';

import { sqliteIdText } from '../../utils/sqliteId';
import { selectableUtilityCandidateIds } from '../../utils/workflowUtilityDraft';

import type { WorkflowPreviewResponse, WorkflowUtilityCandidate, WorkflowUtilitySummary } from '../../types/workflow';
import type { QuickRunSelection } from './workflowQuickRunState';

const labels: Record<string, string> = {
  READY: '可折叠',
  TARGET_EXISTS: '目标已存在',
  DUPLICATE_TARGET: '目标重复',
  WRAPPER_SYMLINK: '外层是符号链接',
  CHILD_SYMLINK: '子项是符号链接',
  UNSUPPORTED_CHILD: '子项类型不支持',
  UNSUPPORTED_FILESYSTEM: '文件系统不支持',
};

/** Bind the offered candidates to the exact workflow version and selected directory. */
export function getReviewedUtility(selection: QuickRunSelection | null, preview?: WorkflowPreviewResponse) {
  const summary = preview?.utility_summary;
  if (!selection || preview?.workflow_mode !== 'utility' ||
      sqliteIdText(preview.workflow_id) !== selection.workflowId || preview.workflow_revision !== selection.revision ||
      !/^[a-f0-9]{64}$/.test(preview.compile_digest) || summary?.scope_path !== selection.directory ||
      summary.utility_action !== 'single_child_wrapper_collapse' || !Array.isArray(summary.candidates)) return null;
  return { preview, summary };
}

interface Props {
  summary: WorkflowUtilitySummary;
  selection: readonly string[];
  disabled: boolean;
  onChange: (selection: string[]) => void;
}

/** Show paths relative to the reviewed directory while keeping the complete path readable. */
function CandidatePath({ title, path, scope }: { title: string; path: string; scope: string }) {
  const prefix = scope.replace(/\/$/, '') + '/';
  return <div className="nfc-workflow-utility-path">
    <span>{title}</span>
    <CodePath value={path} displayValue={path.startsWith(prefix) ? path.slice(prefix.length) : path} copy={false} />
  </div>;
}

/** Preserve server classifications and offer confirmation only for selectable candidates. */
export function WorkflowUtilityQuickPreview({ summary, selection, disabled, onChange }: Props) {
  const { candidates, scope_path: scope } = summary;
  const ready = new Set(selectableUtilityCandidateIds(candidates));
  const needsNoChange = candidates.filter(candidate => candidate.state === 'NOT_SINGLE_CHILD').length;
  const conflictCount = candidates.length - ready.size - needsNoChange;
  const hasOtherBlock = candidates.some(candidate => !ready.has(candidate.candidate_id) &&
    !['NOT_SINGLE_CHILD', 'TARGET_EXISTS', 'DUPLICATE_TARGET'].includes(candidate.state));
  const counts = [['可折叠', ready.size], [hasOtherBlock ? '不可折叠' : '目标冲突', conflictCount],
    ['无需调整', needsNoChange]] as const;

  /** A blocked or already satisfactory row never enters the execution selection. */
  function toggle(candidate: WorkflowUtilityCandidate, checked: boolean) {
    if (disabled || !ready.has(candidate.candidate_id)) return;
    const ids = new Set(selection);
    if (checked) ids.add(candidate.candidate_id);
    else ids.delete(candidate.candidate_id);
    onChange([...ids]);
  }

  return <section className="nfc-workflow-quick-run-preview" aria-label="折叠预览">
    <div className="nfc-workflow-quick-run-heading">
      <h3>折叠预览</h3><span>仅检查当前目录下的直属子文件夹</span>
    </div>
    <dl className="nfc-workflow-quick-run-counts nfc-workflow-utility-counts">
      {counts.map(([label, count]) => <div key={label}><dt>{label}</dt><dd>{count.toLocaleString()}</dd></div>)}
    </dl>
    {ready.size === 0 && <p className="nfc-workflow-quick-run-caption">该目录下没有可折叠的单子目录外层。</p>}
    <ul className="nfc-workflow-utility-candidates" aria-label="目录折叠候选">
      {candidates.filter(candidate => candidate.state !== 'NOT_SINGLE_CHILD').map(candidate => {
        const selectable = ready.has(candidate.candidate_id);
        const name = candidate.wrapper_path.split('/').pop() || candidate.wrapper_path;
        return <li key={candidate.candidate_id}>
          <div className="nfc-workflow-utility-candidate">
            {selectable ? <label>
              <input type="checkbox" checked={selection.includes(candidate.candidate_id)} disabled={disabled}
                onChange={event => toggle(candidate, event.currentTarget.checked)} />
              <span>{name}</span>
            </label> : <strong>{name}</strong>}
            <StatusBadge status={selectable ? 'ready' : 'blocked'} label={labels[candidate.state] ?? '不可折叠'} />
          </div>
          <CandidatePath title="来源" path={candidate.child_path || candidate.wrapper_path} scope={scope} />
          {candidate.target_path && <CandidatePath title="目标" path={candidate.target_path} scope={scope} />}
        </li>;
      })}
    </ul>
  </section>;
}
