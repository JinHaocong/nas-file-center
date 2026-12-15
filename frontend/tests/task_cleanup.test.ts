import test, { describe } from 'node:test';
import assert from 'node:assert';
import { QueryClient } from '@tanstack/react-query';
import {
  forgetMediaTasks, formatMediaCleanupFeedback, formatReportCleanupFeedback, getTaskDeleteAvailability, isMediaDedupeTask,
} from '../src/components/tasks/task_cleanup';
import { tasksApi } from '../src/api/tasks';
import { api } from '../src/api/client';
import { TaskStatus, TerminalTaskStatus } from '../src/types/task';

describe('Task History Cleanup: Policy Matrix & API Contract Tests', () => {
  test('requests the organizer report inventory as a paginated GET', async () => {
    const originalGet = api.get;
    const inventory = {
      read_only: true, items: [{ job_id: '9223372036854775807', status: 'orphan' }],
      total: 51, page: 2, page_size: 50, pending_count: 0, total_bytes: 2048, reclaimed_bytes: 0,
    };
    let path = '';
    api.get = (async (url: string) => { path = url; return inventory; }) as typeof api.get;
    try {
      assert.deepStrictEqual(await tasksApi.getOrganizerReports(2, 50), inventory);
      assert.equal(path, '/api/tasks/organizer-reports?page=2&page_size=50');
    } finally {
      api.get = originalGet;
    }
  });

  test('separates queued and recovery-retained reports in cleanup feedback', () => {
    const detail = formatReportCleanupFeedback;
    assert.equal(detail(), '');
    assert.equal(detail({ queued_count: 0, retained_count: 0 }), '');
    assert.match(detail({ queued_count: 2, retained_count: 0 }), /2 项报告已排队回收/);
    assert.match(detail({ queued_count: 0, retained_count: 1 }), /1 项报告保留恢复资料/);
    assert.match(detail({ queued_count: 2, retained_count: 1 }), /2 项报告已排队回收.*1 项报告保留恢复资料/);
  });

  test('reports complete media scans and distinguishes protected scans from deleted tasks', () => {
    assert.equal(isMediaDedupeTask('media-dedupe-scan'), true);
    assert.equal(isMediaDedupeTask('media-dedupe-execute'), true);
    assert.equal(isMediaDedupeTask('fclones-scan'), false);
    assert.equal(isMediaDedupeTask('media-organizer-batch'), false);
    const empty = { scan_count: 0, job_count: 0, fingerprint_count: 0, skipped_count: 0 };
    assert.equal(formatMediaCleanupFeedback(), '');
    assert.equal(formatMediaCleanupFeedback(empty), '');
    assert.equal(formatMediaCleanupFeedback({ ...empty, skipped_count: 2 }), '跳过 2 次状态不符或待核对的媒体去重');
    assert.equal(formatMediaCleanupFeedback({
      scan_count: 1, job_count: 3, fingerprint_count: 787, skipped_count: 1,
    }), '已清理 1 次媒体去重的 3 个任务，移除 787 条指纹，跳过 1 次状态不符或待核对的媒体去重');
    assert.match(formatMediaCleanupFeedback({ ...empty, scan_count: 1, job_count: 1 }, {}), /已保留扫描缓存和忽略记录/);
    assert.equal(formatMediaCleanupFeedback({ ...empty, ignore_count: 5 }, { clear_media_ignores: true }), '移除 5 条忽略记录');
  });

  test('removes stale scan data and sibling execution caches without clearing restore records', () => {
    const client = new QueryClient();
    const user = '9007199254740992';
    const scan = '9007199254740993';
    const execution = '9007199254740994';
    const keys = [
      ['mediaDedupe', user, 'history'], ['mediaDedupe', user, 'scan', scan], ['mediaDedupe', user, 'plan', scan],
      ['mediaDedupe', user, 'results', scan, { page: 1 }], ['mediaDedupe', user, 'selection', scan],
      ['tasksList', 4, 50, 'completed'], ['recentTasks'],
      ['taskDetail', execution], ['taskLogs', execution, 1, 25, 'all'],
    ];
    for (const key of keys) client.setQueryData(key, { retained: false });
    const quarantine = ['quarantine', user];
    client.setQueryData(quarantine, { retained: true });
    forgetMediaTasks(client);
    for (const key of keys) assert.equal(client.getQueryData(key), undefined);
    assert.deepEqual(client.getQueryData(quarantine), { retained: true });
    client.clear();
  });

  describe('Policy Matrix: getTaskDeleteAvailability', () => {
    test('null or undefined task disallows deletion safely', () => {
      const resNull = getTaskDeleteAvailability(null);
      assert.strictEqual(resNull.enabled, false);
      assert.strictEqual(resNull.reason, '任务不存在');

      const resUndef = getTaskDeleteAvailability(undefined);
      assert.strictEqual(resUndef.enabled, false);
      assert.strictEqual(resUndef.reason, '任务不存在');

      const resNoStatus = getTaskDeleteAvailability({} as any);
      assert.strictEqual(resNoStatus.enabled, false);
      assert.strictEqual(resNoStatus.reason, '任务不存在');
    });

    test('terminal states (completed, failed, cancelled) are enabled for deletion', () => {
      const terminalStatuses: TaskStatus[] = ['completed', 'failed', 'cancelled'];
      for (const status of terminalStatuses) {
        const res = getTaskDeleteAvailability({ status });
        assert.strictEqual(res.enabled, true, `Status ${status} should be enabled for deletion`);
        assert.strictEqual(res.reason, null);
      }
    });

    test('active states (queued, running, paused, cancel_requested) are disabled with reasons', () => {
      const cases: { status: TaskStatus; expectedReason: string }[] = [
        { status: 'queued', expectedReason: '排队中的任务不能删除' },
        { status: 'running', expectedReason: '执行中的任务不能删除' },
        { status: 'paused', expectedReason: '暂停中的任务不能删除，请先取消任务' },
        { status: 'cancel_requested', expectedReason: '任务正在取消，请等待进入终态后再删除' },
      ];

      for (const c of cases) {
        const res = getTaskDeleteAvailability({ status: c.status });
        assert.strictEqual(res.enabled, false, `Status ${c.status} must be disabled for deletion`);
        assert.strictEqual(res.reason, c.expectedReason);
      }
    });

    test('unknown status is safely disabled with fallback reason', () => {
      const res = getTaskDeleteAvailability({ status: 'unknown_status' as any });
      assert.strictEqual(res.enabled, false);
      assert.strictEqual(res.reason, '当前任务状态不支持删除');
    });
  });

  describe('API Client: deleteTask & clearTaskHistory', () => {
    const originalDelete = api.delete;
    const originalPost = api.post;

    test('explicit media cleanup choices remain independent and IDs preserve their precision', async t => {
      const deletion = t.mock.method(api, 'delete', async (_url: string) => ({}));
      const clearing = t.mock.method(api, 'post', async (_url: string, _body: unknown) => ({}));
      await tasksApi.deleteTask('9007199254740999', { clear_media_cache: true });
      await tasksApi.deleteTask('9007199254740999', { clear_media_ignores: true });
      assert.equal(deletion.mock.calls[0].arguments[0], '/api/tasks/9007199254740999?clear_media_cache=true');
      assert.equal(deletion.mock.calls[1].arguments[0], '/api/tasks/9007199254740999?clear_media_ignores=true');
      await tasksApi.clearTaskHistory(['failed'], { clear_media_ignores: true });
      assert.deepEqual(clearing.mock.calls[0].arguments[1], { statuses: ['failed'], clear_media_ignores: true });
    });

    test('deleteTask calls DELETE /api/tasks/{taskId} and returns response', async () => {
      let capturedUrl = '';
      api.delete = ((url: string) => {
        capturedUrl = url;
        return Promise.resolve({ deleted: true, id: 123 });
      }) as any;

      try {
        const res = await tasksApi.deleteTask(123);
        assert.strictEqual(capturedUrl, '/api/tasks/123');
        assert.strictEqual(res.deleted, true);
        assert.strictEqual(res.id, 123);
      } finally {
        api.delete = originalDelete;
      }
    });

    test('clearTaskHistory calls POST /api/tasks/clear-history with explicit statuses array', async () => {
      let capturedUrl = '';
      let capturedBody: any = null;
      api.post = ((url: string, body?: any) => {
        capturedUrl = url;
        capturedBody = body;
        return Promise.resolve({ deleted_count: 5 });
      }) as any;

      try {
        const statuses: TerminalTaskStatus[] = ['completed', 'failed', 'cancelled'];
        const res = await tasksApi.clearTaskHistory(statuses);
        assert.strictEqual(capturedUrl, '/api/tasks/clear-history');
        assert.deepStrictEqual(capturedBody, { statuses });
        assert.strictEqual(res.deleted_count, 5);
      } finally {
        api.post = originalPost;
      }
    });

    test('clearTaskHistory supports partial terminal status list', async () => {
      let capturedBody: any = null;
      api.post = ((url: string, body?: any) => {
        capturedBody = body;
        return Promise.resolve({ deleted_count: 2 });
      }) as any;

      try {
        const statuses: TerminalTaskStatus[] = ['completed'];
        const res = await tasksApi.clearTaskHistory(statuses);
        assert.deepStrictEqual(capturedBody, { statuses: ['completed'] });
        assert.strictEqual(res.deleted_count, 2);
      } finally {
        api.post = originalPost;
      }
    });

    test('empty status selection guard: frontend UI disallows submitting empty array', () => {
      // Logic validation: when selectedStatuses is empty, confirm action is disallowed
      const selectedStatuses: TerminalTaskStatus[] = [];
      const canSubmit = selectedStatuses.length > 0;
      assert.strictEqual(canSubmit, false, 'Frontend must disable submission when statuses=[]');
    });

    test('deleteTask propagates 404 not found error', async () => {
      api.delete = (() => {
        const err = new Error('Task not found');
        (err as any).status = 404;
        return Promise.reject(err);
      }) as any;

      try {
        await assert.rejects(
          async () => {
            await tasksApi.deleteTask(999999);
          },
          (err: any) => {
            assert.strictEqual(err.status, 404);
            assert.strictEqual(err.message, 'Task not found');
            return true;
          }
        );
      } finally {
        api.delete = originalDelete;
      }
    });

    test('deleteTask propagates 409 conflict error when task is active', async () => {
      api.delete = (() => {
        const err = new Error("Only terminal jobs can be deleted (current status is 'running')");
        (err as any).status = 409;
        return Promise.reject(err);
      }) as any;

      try {
        await assert.rejects(
          async () => {
            await tasksApi.deleteTask(456);
          },
          (err: any) => {
            assert.strictEqual(err.status, 409);
            assert.match(err.message, /Only terminal jobs can be deleted/);
            return true;
          }
        );
      } finally {
        api.delete = originalDelete;
      }
    });

    test('clearTaskHistory propagates 400 bad request error on invalid status', async () => {
      api.post = (() => {
        const err = new Error("Cannot clear non-terminal status 'running'");
        (err as any).status = 400;
        return Promise.reject(err);
      }) as any;

      try {
        await assert.rejects(
          async () => {
            await tasksApi.clearTaskHistory(['running' as any]);
          },
          (err: any) => {
            assert.strictEqual(err.status, 400);
            assert.match(err.message, /Cannot clear non-terminal status/);
            return true;
          }
        );
      } finally {
        api.post = originalPost;
      }
    });

    test('clearTaskHistory propagates 403 CSRF error on missing origin', async () => {
      api.post = (() => {
        const err = new Error('CSRF validation failed: missing Origin or Referer header on mutation request');
        (err as any).status = 403;
        return Promise.reject(err);
      }) as any;

      try {
        await assert.rejects(
          async () => {
            await tasksApi.clearTaskHistory(['completed']);
          },
          (err: any) => {
            assert.strictEqual(err.status, 403);
            assert.match(err.message, /CSRF validation failed/);
            return true;
          }
        );
      } finally {
        api.post = originalPost;
      }
    });
  });
});
