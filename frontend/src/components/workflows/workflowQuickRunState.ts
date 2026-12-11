import { getStructuredApiError, type StructuredApiError } from '../../api/errors';

import { isSqliteId, sqliteIdText } from '../../utils/sqliteId';

import type { TaskStatus, WorkerHealthStatus } from '../../types/task';
import type { WorkflowPreviewResponse, WorkflowQuickRunRequest } from '../../types/workflow';

export interface QuickRunSelection {
  workflowId: string;
  revision: number;
  directory: string;
}

export interface QuickRunIndexReceipt {
  selection: QuickRunSelection;
  indexDirectory: string;
  jobId: string;
  utilityRecovery?: true;
}

const digestPattern = /^[0-9a-f]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const pending = new Map<string, WorkflowQuickRunRequest>();
const indexReceipts = new Map<string, QuickRunIndexReceipt>();

/** Check that the proposed index covers exactly the selected directory or one of its ancestors. */
function indexCoversDirectory(indexDirectory: unknown, directory: string): indexDirectory is string {
  return typeof indexDirectory === 'string' && indexDirectory.startsWith('/') &&
    (directory === indexDirectory || directory.startsWith(indexDirectory.replace(/\/$/, '') + '/'));
}

/** Offer indexing only when the service bound its recommendation to this run's directory. */
export function quickRunIndexScope(issue: StructuredApiError | null, selection: QuickRunSelection | null, utility = false) {
  if (!selection || issue?.details?.directory !== selection.directory) return null;
  const scope: unknown = issue.details.index_directory;
  if (utility) {
    return issue.code === 'WORKFLOW_UTILITY_INDEX_REQUIRED' && scope === selection.directory ? scope : null;
  }
  if (issue.code !== 'WORKFLOW_DIRECTORY_NOT_INDEXED' && issue.code !== 'WORKFLOW_DIRECTORY_STALE') return null;
  return indexCoversDirectory(scope, selection.directory) ? scope : null;
}

/** Restore a saved index receipt when reopening the same launcher in the current tab. */
export function readQuickRunIndex(launcher: string): QuickRunIndexReceipt | null {
  const remembered = indexReceipts.get(launcher);
  if (remembered) return remembered;
  try {
    const receipt: Partial<QuickRunIndexReceipt> | null =
      JSON.parse(sessionStorage.getItem('nfc:workflow-index:' + launcher) ?? 'null');
    const selection = receipt?.selection;
    if (selection && typeof selection.directory === 'string' &&
        typeof selection.workflowId === 'string' && isSqliteId(selection.workflowId) &&
        Number.isSafeInteger(selection.revision) && selection.revision > 0 &&
        typeof receipt?.jobId === 'string' && isSqliteId(receipt.jobId) &&
        indexCoversDirectory(receipt.indexDirectory, selection.directory) &&
        (receipt.utilityRecovery === undefined ||
          (receipt.utilityRecovery === true && receipt.indexDirectory === selection.directory))) {
      return receipt as QuickRunIndexReceipt;
    }
  } catch { /* In-memory receipts still work when browser storage is unavailable. */ }
  return null;
}

/** Keep the latest index receipt for an account and launch context, or discard it on a scope change. */
export function rememberQuickRunIndex(launcher: string, receipt: QuickRunIndexReceipt | null) {
  const key = 'nfc:workflow-index:' + launcher;
  if (receipt) indexReceipts.set(launcher, receipt);
  else indexReceipts.delete(launcher);
  try {
    if (receipt) sessionStorage.setItem(key, JSON.stringify(receipt));
    else sessionStorage.removeItem(key);
  } catch { /* The in-memory receipt covers this tab. */ }
}

/** Accept a review only if it describes the requested version, directory and usable plan. */
export function getReviewedQuickRun(selection: QuickRunSelection | null, preview?: WorkflowPreviewResponse) {
  if (!selection || !preview || preview.workflow_mode !== 'file' ||
      sqliteIdText(preview.workflow_id) !== selection.workflowId ||
      preview.workflow_revision !== selection.revision ||
      preview.file_summary?.directory !== selection.directory ||
      !Number.isSafeInteger(preview.planned_operations_count) || preview.planned_operations_count < 0 ||
      !Array.isArray(preview.items) ||
      !digestPattern.test(preview.compile_digest || '')) return null;
  const counts = preview.file_summary?.operation_counts;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts) ||
      Object.values(counts).some(count => !Number.isSafeInteger(count) || count < 0)) return null;
  return preview;
}

/** Keep unresolved receipts scoped to this account, saved version and directory. */
function pendingKey(account: string, selection: QuickRunSelection) {
  return 'nfc:workflow-quick-run:' + JSON.stringify([account, selection.workflowId, selection.revision, selection.directory]);
}

/** Restore an unresolved request in this tab so a retry always reuses its original token. */
export function readPendingQuickRun(account: string, selection: QuickRunSelection): WorkflowQuickRunRequest | null {
  const key = pendingKey(account, selection);
  const remembered = pending.get(key);
  if (remembered) return remembered;
  try {
    const value: Partial<WorkflowQuickRunRequest> | null = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (value?.directory === selection.directory && value.revision === selection.revision &&
        typeof value.request_id === 'string' && uuidPattern.test(value.request_id) &&
        typeof value.expected_compile_digest === 'string' && digestPattern.test(value.expected_compile_digest)) {
      return value as WorkflowQuickRunRequest;
    }
  } catch { /* An unavailable browser store still permits retries in memory. */ }
  return null;
}

/** Record the token before sending an execution request. */
export function rememberPendingQuickRun(account: string, selection: QuickRunSelection, request: WorkflowQuickRunRequest) {
  const key = pendingKey(account, selection);
  pending.set(key, request);
  try { sessionStorage.setItem(key, JSON.stringify(request)); }
  catch { /* The in-memory record still covers close and reopen in this tab. */ }
}

/** Clear the retry token after a receipt or a definitive rejection. */
export function clearPendingQuickRun(account: string, selection: QuickRunSelection) {
  const key = pendingKey(account, selection);
  pending.delete(key);
  try { sessionStorage.removeItem(key); }
  catch { /* The browser store may be unavailable. */ }
}

/** A lost response does not establish whether the worker received the request. */
export function quickRunSubmissionUnknown(status?: number): boolean {
  return status === undefined || status === 0 || status === 408 || status >= 500;
}

/** Use the worker's exact child-task ID, including IDs beyond JS numeric precision. */
export function quickRunExecutionId(checkpoint?: Record<string, unknown> | null): string | null {
  const id = checkpoint?.execution_job_id;
  return typeof id === 'string' && isSqliteId(id) ? id : null;
}

export type QuickRunConnection = 'live' | 'reconnecting' | 'restored' | 'worker-offline' | 'unavailable';
export interface QuickRunBrowserConnection { online: boolean; resumedAt: number; focusedAt?: number }
interface ProgressRead { dataUpdatedAt: number; restoredAt: number; error: unknown; fetchStatus: string }
interface WorkerRead { data?: { status: WorkerHealthStatus }; dataUpdatedAt: number; error: unknown }

/** Keep definitive HTTP read errors distinct from temporary communication failures. */
export function quickRunConnectionInterrupted(error: unknown) {
  return error != null && quickRunSubmissionUnknown(getStructuredApiError(error).status);
}

/** Mark a cached progress sample stale on focus after it missed two poll intervals. */
export function quickRunFocusMissed(acceptedAt: number, focusedAt: number) {
  return acceptedAt > 0 && focusedAt - acceptedAt > 3000;
}

/** Decide the receipt's communication status using accepted task and heartbeat reads. */
export function quickRunConnection(
  task: { status: TaskStatus } | undefined, read: ProgressRead, browser: QuickRunBrowserConnection,
  worker?: WorkerRead, now = Date.now(),
): QuickRunConnection {
  if (read.error != null && !quickRunConnectionInterrupted(read.error)) return 'unavailable';
  if (!browser.online || read.fetchStatus === 'paused' || quickRunConnectionInterrupted(read.error) ||
      (browser.resumedAt > 0 && read.dataUpdatedAt < browser.resumedAt) ||
      quickRunFocusMissed(read.dataUpdatedAt, browser.focusedAt ?? 0)) return 'reconnecting';
  if (task?.status === 'queued' && worker?.data?.status === 'offline' && worker.error == null &&
      now - worker.dataUpdatedAt <= 10_000) return 'worker-offline';
  const restoredAt = Math.max(read.restoredAt, browser.resumedAt);
  return restoredAt > 0 && now - restoredAt <= 6000 ? 'restored' : 'live';
}

/** Construct a UUID using secure randomness, including on HTTP origins without randomUUID. */
export function createQuickRunRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
