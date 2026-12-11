export type RecycleDestination = 'native' | 'quarantine';
export type RecycleReviewAction = 'review_recycled' | 'recover_staging';
export type RecycleDecision = 'stop' | 'quarantine' | RecycleReviewAction;

export interface RecyclePreflight {
  status: 'not_applicable' | 'available' | 'unavailable';
  count: number;
  directory_count?: number;
  reason?: string;
}

export interface TaskRecycleState {
  status: 'awaiting' | 'uncertain' | 'native' | 'quarantine' | 'stopped';
  recycled_count: number;
  remaining_count: number;
  quarantined_count?: number;
  pending_file?: string;
  reason?: string;
  review_available?: boolean;
  staging_pending?: boolean;
  staging_recovery_available?: boolean;
  review_remote_path?: string;
  review_token?: string;
  renamed_directory_count?: number;
  staged_recycle_count?: number;
}
