const storageKey = 'nfc:public-demo:v1';

interface Session {
  previewScope: string;
  batchStart: number;
  indexStart: number;
  workflowStart: number;
}

/** Restore only this tab's public demo state. */
function restore(): Session {
  const fresh = { previewScope: '', batchStart: 0, indexStart: 0, workflowStart: 0 };
  try {
    const saved: Partial<Session> | null = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
    if (saved) {
      return {
        previewScope: typeof saved.previewScope === 'string' ? saved.previewScope : '',
        batchStart: Number.isFinite(saved.batchStart) ? saved.batchStart! : 0,
        indexStart: Number.isFinite(saved.indexStart) ? saved.indexStart! : 0,
        workflowStart: Number.isFinite(saved.workflowStart) ? saved.workflowStart! : 0,
      };
    }
  } catch { /* Session storage is optional. */ }
  return fresh;
}

export const session = restore();

/** Keep progress consistent on refresh without storing real file information. */
export function saveDemo() {
  try { sessionStorage.setItem(storageKey, JSON.stringify(session)); }
  catch { /* Continue in memory if the browser blocks storage. */ }
}

/** Clear demo data and workflow receipts so both scenarios can be replayed. */
export function resetDemo() {
  Object.assign(session, { previewScope: '', batchStart: 0, indexStart: 0, workflowStart: 0 });
  try {
    sessionStorage.removeItem(storageKey);
    for (const key of Object.keys(sessionStorage)) {
      if (/^nfc:workflow-(index|quick-run):/.test(key)) sessionStorage.removeItem(key);
    }
  } catch { /* In-memory state has already been reset. */ }
}
