import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { cloudFilesApi, type CloudTransfer, type CloudTransfers } from '../../api/cloudFiles';
import { getStructuredApiError } from '../../api/errors';
import { isLiveTransfer, latestTransferSnapshot } from '../../pages/CloudFiles/presentation';
import { transferPollMs } from '../../pages/CloudFiles/transferSpeedHistory';
import { transferOutcome, type QueueOutcome } from '../../utils/taskReceipts';

interface Pending { lastSeen: number; task?: CloudTransfer }
interface TransferState { following: boolean; active: CloudTransfer[] }
const empty: TransferState = { following: false, active: [] };

/** Observe the existing admin ledger. Outside it, poll only for transfers already seen in this session. */
export function useTaskTransfers(owner: string | undefined, insideLedger: boolean,
  announce: (results: QueueOutcome[], idle: boolean) => void, invalidate: (id?: string) => void) {
  const client = useQueryClient();
  const [state, setState] = useState(empty);
  useQuery({
    queryKey: ['headerTransfers', owner], queryFn: cloudFilesApi.list,
    enabled: !!owner && state.following && !insideLedger,
    retry: false, refetchInterval: transferPollMs, gcTime: 0,
  });
  useEffect(() => {
    setState(empty);
    if (!owner) return;
    const pending = new Map<string, Pending>();
    const finished = new Map<string, string | undefined>();
    let listedIds = new Set(client.getQueryData<CloudTransfers>(['cloud-files', 'transfers'])?.items.map(row => row.id));
    function update() {
      const active: CloudTransfer[] = [];
      for (const [id, row] of pending) {
        // A vanished entry or an upstream outage never means the copy finished.
        if (Date.now() - row.lastSeen > 30_000) pending.delete(id);
        else if (row.task && isLiveTransfer(row.task.status)) active.push(row.task);
      }
      setState({ following: pending.size > 0, active });
    }
    return client.getQueryCache().subscribe(event => {
      if (event.type !== 'updated') return;
      const [base, key, id] = event.query.queryKey;
      const ledger = base === 'cloud-files' && key === 'transfers';
      if (!ledger && !(base === 'headerTransfers' && key === owner)) return;
      if (event.action.type === 'error') {
        const status = getStructuredApiError(event.action.error).status;
        if (status === 401 || status === 403) {
          pending.clear(); finished.clear(); invalidate();
        } else if (typeof id === 'string' && (status === 404 || status === 410)) {
          pending.delete(id); finished.delete(id); invalidate(id);
        } else if (id == null) {
          for (const row of pending.values()) row.task = undefined;
        }
        update();
        return;
      }
      if (event.action.type !== 'success') return;
      const detail = typeof id === 'string';
      const data = event.query.state.data;
      const tasks: CloudTransfer[] = detail ? [data as CloudTransfer] : (data as CloudTransfers)?.items ?? [];
      if (!detail) {
        const listed = new Set(tasks.map(task => task.id));
        // TransferLedger removes a row from its local cache only after a confirmed deletion.
        // A partial provider response or an evicted detail query is not a deletion.
        if (ledger && event.action.manual) {
          for (const prior of listedIds) {
            if (listed.has(prior)) continue;
            pending.delete(prior);
            if (finished.delete(prior)) invalidate(prior);
          }
        } else {
          for (const [key, row] of pending) if (!listed.has(key)) row.task = undefined;
        }
        if (ledger) listedIds = listed;
      }
      const results: QueueOutcome[] = [];
      for (const task of tasks) {
        if (!task || typeof task.id !== 'string' || (detail && task.id !== id) || !task.id.startsWith(task.provider + '.')) continue;
        if (finished.has(task.id)) {
          const prior = finished.get(task.id);
          if (prior && (prior !== task.destination_directory || task.status !== 'completed' || task.error)) {
            invalidate(task.id); finished.delete(task.id);
          }
          continue;
        }
        // CloudWorkspace writes the submission under the first native ID. A batch can return
        // several IDs; follow each separately and wait for its own authoritative receipt.
        if (detail && event.action.manual && task.native_ids.length) {
          const first = task.native_ids[0];
          if (first && task.id.endsWith('.' + first)) {
            const prefix = task.id.slice(0, -first.length);
            for (const native of task.native_ids) {
              const identity = prefix + native;
              if (!pending.has(identity) && !finished.has(identity)) pending.set(identity, { lastSeen: Date.now() });
            }
          }
          if (task.native_ids.length > 1 || (task.status === 'completed' && !task.destination_directory)) continue;
        }
        const watching = pending.get(task.id);
        if (isLiveTransfer(task.status)) {
          if (!ledger && !watching) continue;
          const current = watching?.task;
          pending.set(task.id, { lastSeen: Date.now(), task: current ? latestTransferSnapshot(current, task) : task });
          continue;
        }
        if (!watching) continue;
        const outcome = transferOutcome(task, true);
        if (!outcome) { watching.task = undefined; continue; }
        pending.delete(task.id);
        finished.set(task.id, outcome.destination);
        const oldest = finished.keys().next().value;
        if (finished.size > 200 && oldest) finished.delete(oldest);
        results.push(outcome);
      }
      update();
      if (results.length) announce(results, !pending.size);
    });
  }, [client, owner, announce, invalidate]);
  return owner ? state.active : empty.active;
}
