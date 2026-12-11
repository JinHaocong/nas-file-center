import type { RecyclePreflight, RecycleReviewAction, TaskRecycleState } from '../types/recycle';

/** Accept only a destination status and count from a complete preflight response. */
export function validRecyclePreflight(value?: RecyclePreflight): value is RecyclePreflight {
  if (!value || !Number.isSafeInteger(value.count)) return false;
  if (value.status === 'not_applicable') return value.count === 0;
  if (value.status !== 'available' && value.status !== 'unavailable') return false;
  const directories = value.directory_count ?? 0;
  return value.count > 0 && Number.isSafeInteger(directories) && directories >= 0 && directories <= value.count;
}

/** Read persisted destination state after older tasks and unrelated checkpoints. */
export function readTaskRecycle(checkpoint?: Record<string, unknown> | null): TaskRecycleState | null {
  const value = checkpoint?.recycle as Partial<TaskRecycleState> | null | undefined;
  if (!value || !['awaiting', 'uncertain', 'native', 'quarantine', 'stopped'].includes(value.status ?? '')) return null;
  if (!Number.isSafeInteger(value.recycled_count) || !Number.isSafeInteger(value.remaining_count)) return null;
  return value as TaskRecycleState;
}

/** Route an authorization pause to its destination controls. */
export function taskRecycleBlocked(state: TaskRecycleState | null) {
  return state?.status === 'awaiting' || state?.status === 'uncertain';
}

/** Use the server's witness to distinguish resetting a staging move from confirming a dispatched request. */
export function taskRecycleReview(state: TaskRecycleState | null): {
  action: RecycleReviewAction;
  path: string;
  token: string;
} | null {
  if (state?.status !== 'uncertain') return null;
  const { review_remote_path: path, review_token: token } = state;
  if (typeof path !== 'string' || !path.startsWith('/') || typeof token !== 'string' || !token) return null;
  if (state.staging_recovery_available === true) return { action: 'recover_staging', path, token };
  if (state.review_available === true && state.staging_pending !== true) {
    return { action: 'review_recycled', path, token };
  }
  return null;
}
