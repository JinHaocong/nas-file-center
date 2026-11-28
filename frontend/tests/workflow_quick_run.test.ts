import assert from 'node:assert/strict';
import test from 'node:test';

import {
  readPendingQuickRun, rememberPendingQuickRun, clearPendingQuickRun,
  getReviewedQuickRun, quickRunConnection, quickRunExecutionId, quickRunSubmissionUnknown,
} from '../src/components/workflows/workflowQuickRunState';
import type { WorkflowPreviewResponse } from '../src/types/workflow';

const selection = { workflowId: '42', revision: 3, directory: '/data/Photos/11月' };
const digest = '1'.repeat(64);
const preview: WorkflowPreviewResponse = {
  workflow_id: 42, revision: 3, workflow_revision: 3, definition_sha256: digest, workflow_mode: 'file',
  preview_source: 'index', live_filesystem_verified: false, compile_digest: digest,
  matched_count: 40, matched_bytes: 1000, planned_operations_count: 40, page: 1, page_size: 8, total_pages: 5,
  items: [], file_summary: { directory: selection.directory, operation_counts: { move: 28, rename: 11, quarantine: 1 } },
};

test('quick run accepts only the exact reviewed workflow revision and directory with its full summary', () => {
  assert.equal(getReviewedQuickRun(selection, preview), preview);
  assert.equal(getReviewedQuickRun({ ...selection, directory: '/data/Photos/12月' }, preview), null);
  assert.equal(getReviewedQuickRun({ ...selection, revision: 4 }, preview), null);
  assert.equal(getReviewedQuickRun({ ...selection, workflowId: '43' }, preview), null);
  assert.equal(getReviewedQuickRun(selection, { ...preview, file_summary: undefined }), null);
  assert.equal(getReviewedQuickRun(selection, { ...preview, compile_digest: 'corrupt' }), null);
});

test('an uncertain submission keeps the original request by account and execution scope', () => {
  const request = {
    revision: selection.revision, directory: selection.directory, expected_compile_digest: digest,
    request_id: '410675a0-c955-4f18-940f-055da2817142',
  };
  rememberPendingQuickRun('7', selection, request);
  assert.deepEqual(readPendingQuickRun('7', selection), request);
  assert.equal(readPendingQuickRun('8', selection), null);
  assert.equal(readPendingQuickRun('7', { ...selection, directory: '/data/Photos/12月' }), null);
  clearPendingQuickRun('7', selection);
  assert.equal(readPendingQuickRun('7', selection), null);
});

test('unknown HTTP outcomes use the same token, while definitive rejections require a new review', () => {
  for (const status of [undefined, 0, 408, 500, 504]) assert.equal(quickRunSubmissionUnknown(status), true);
  for (const status of [400, 401, 403, 409, 422]) assert.equal(quickRunSubmissionUnknown(status), false);
});

test('queued execution uses only an exact string task ID, even after interrupted preparation', () => {
  assert.equal(quickRunExecutionId({ execution_job_id: '9007199254740993' }), '9007199254740993');
  assert.equal(quickRunExecutionId({ execution_job_id: 9007199254740992 }), null);
  assert.equal(quickRunExecutionId({ execution_job_id: 'invalid' }), null);
});

test('a transport interruption preserves acceptance time while a fresh reply restores it', () => {
  const browser = { online: true, resumedAt: 0 };
  const running = { status: 'running' } as const;
  const saved = { dataUpdatedAt: 3000, restoredAt: 0, error: { status: 503 }, fetchStatus: 'idle' };
  assert.equal(quickRunConnection(running, saved, browser, undefined, 8000), 'reconnecting');
  const restored = { ...saved, dataUpdatedAt: 9000, restoredAt: 9000, error: null };
  assert.equal(quickRunConnection(running, restored, browser, undefined, 9500), 'restored');
  assert.equal(quickRunConnection(running, { ...saved, error: { status: 403 } }, browser, undefined, 9500), 'unavailable');
  assert.equal(quickRunConnection(running, restored, { online: true, resumedAt: 10000 }, undefined, 10500), 'reconnecting');
  assert.equal(quickRunConnection(running, { ...restored, dataUpdatedAt: 11000 }, { online: true, resumedAt: 10000 }, undefined, 11500), 'restored');
});

test('Worker offline requires a fresh successful heartbeat read and a genuinely queued task', () => {
  const browser = { online: true, resumedAt: 0 };
  const read = { dataUpdatedAt: 1000, restoredAt: 0, error: null, fetchStatus: 'idle' };
  const worker = { data: { status: 'offline' }, dataUpdatedAt: 1000, error: null } as const;
  assert.equal(quickRunConnection({ status: 'queued' }, read, browser, worker, 2000), 'worker-offline');
  assert.equal(quickRunConnection({ status: 'queued' }, read, browser, { ...worker, error: { status: 503 } }, 2000), 'live');
  assert.equal(quickRunConnection({ status: 'queued' }, read, browser, worker, 15000), 'live');
  assert.equal(quickRunConnection({ status: 'running' }, read, browser, worker, 2000), 'live');
  assert.equal(quickRunConnection({ status: 'queued' }, read, { online: false, resumedAt: 0 }, worker, 2000), 'reconnecting');
});

test('returning to a visible tab marks old accepted progress as stale even while the browser is online', () => {
  const browser = { online: true, resumedAt: 0, focusedAt: 11000 };
  const task = { status: 'running' } as const;
  const previous = { dataUpdatedAt: 3000, restoredAt: 0, error: null, fetchStatus: 'fetching' };
  assert.equal(quickRunConnection(task, previous, browser, undefined, 11100), 'reconnecting');
  assert.equal(quickRunConnection(task, { ...previous, dataUpdatedAt: 10800 }, browser, undefined, 11100), 'live');
  const accepted = { ...previous, fetchStatus: 'idle', dataUpdatedAt: 11500, restoredAt: 11500 };
  assert.equal(quickRunConnection(task, accepted, browser, undefined, 11501), 'restored');
});
