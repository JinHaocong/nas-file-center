import React, { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { DirectoryPicker } from '../../components/DirectoryPicker';
import { PageHeader } from '../../components/ui/PageHeader';
import { DataPanel } from '../../components/ui/DataPanel';
import { ActionBar } from '../../components/ui/ActionBar';
import { CodePath } from '../../components/ui/CodePath';
import { commonDirectoryPrefix, PathPrefixDisclosure, usePathPrefix } from '../../components/ui/PathPrefixDisclosure';
import { GroupedDiffResults } from './GroupedDiffResults';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { useConsoleToast } from '../../components/ui/ConsoleToast';
import { useTitle } from '../../hooks/useTitle';
import { directoryDiffApi } from '../../api/domain';
import type { DirectoryDiffResponse, DirectoryDiffRow } from '../../api/domain';
import { getStructuredApiError } from '../../api/errors';
import {
  applyDirectoryDiffVerification,
  buildDirectoryDiffRequest, buildDirectoryDiffVerifyRequest, buildDirectoryDiffCsv,
} from '../../utils/directoryDiffSafety';

/** Export all rows of the active filter, including those in collapsed folders and later pages. */
function exportCsv(rows: readonly DirectoryDiffRow[]): void {
  const csv = buildDirectoryDiffCsv(rows);
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'nas-directory-diff.csv';
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** Only Preview and explicit on-demand SHA256; no filesystem mutation or Plan creation. */
export const DirectoryDiffPage: React.FC = () => {
  useTitle('双目录差异对比');
  const toast = useConsoleToast();
  const [rootA, setRootA] = useState('');
  const [rootB, setRootB] = useState('');
  const [result, setResult] = useState<DirectoryDiffResponse | null>(null);
  const [editing, setEditing] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [verifyingPath, setVerifyingPath] = useState<string | null>(null);
  const activePreviewKey = useRef<string | null>(null);
  const requestTicket = useRef(0);
  const previewGuard = useRef(false);
  const verifyGuard = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activePreviewKey.current = null;
      requestTicket.current += 1;
    };
  }, []);

  const clearResult = () => {
    // Unique ticket also rejects the ABA case of editing A -> B -> A while a request is pending.
    requestTicket.current += 1;
    activePreviewKey.current = null;
    setResult(null);
    setEditing(false);
  };
  const patchRoot = (which: 'a' | 'b', value: string) => {
    if (which === 'a') setRootA(value);
    else setRootB(value);
    clearResult();
  };

  const canSwapRoots = Boolean(rootA.trim() && rootB.trim() && rootA !== rootB);

  /** Reversing the sides invalidates the directional results and their verification authority. */
  const swapRoots = () => {
    if (!canSwapRoots || previewGuard.current || verifyGuard.current) return;
    setRootA(rootB);
    setRootB(rootA);
    clearResult();
  };

  const previewMutation = useMutation({ mutationFn: directoryDiffApi.preview });
  const verifyMutation = useMutation({ mutationFn: directoryDiffApi.verify });

  const runPreview = async () => {
    if (previewGuard.current) return;
    const input = buildDirectoryDiffRequest(rootA, rootB);
    if (!input) {
      toast.error(!rootA.trim() || !rootB.trim()
        ? '请选择需要对比的 A 和 B 目录' : 'A 与 B 必须选择不同目录');
      return;
    }
    clearResult();
    const ticket = requestTicket.current;
    const requestKey = JSON.stringify(input);
    activePreviewKey.current = requestKey;
    previewGuard.current = true;
    setPreviewLoading(true);
    try {
      const report = await previewMutation.mutateAsync(input);
      if (!mountedRef.current || requestTicket.current !== ticket ||
          activePreviewKey.current !== requestKey) return;
      setResult(report);
      // All SHA256 calls must use the canonical server paths, never text assembled in UI.
      activePreviewKey.current = JSON.stringify({ root_a: report.root_a, root_b: report.root_b });
      toast.success('只读对比完成，列出 ' + report.total + ' 个路径');
    } catch (error: unknown) {
      if (mountedRef.current && requestTicket.current === ticket &&
          activePreviewKey.current === requestKey) {
        clearResult();
        toast.error(getStructuredApiError(error).message || '目录对比失败');
      }
    } finally {
      previewGuard.current = false;
      if (mountedRef.current) setPreviewLoading(false);
    }
  };

  /** Apply verification to the active comparison and announce it wherever the user is reviewing. */
  const verifyRow = async (row: DirectoryDiffRow, hasInlineFeedback: () => boolean) => {
    if (verifyGuard.current || previewGuard.current || previewLoading || !result) return;
    const request = buildDirectoryDiffVerifyRequest(result, row);
    const key = JSON.stringify({ root_a: result.root_a, root_b: result.root_b });
    if (!request || activePreviewKey.current !== key) return;
    const ticket = requestTicket.current;
    verifyGuard.current = true;
    setVerifyingPath(request.relative_path);
    try {
      const response = await verifyMutation.mutateAsync(request);
      if (!mountedRef.current || requestTicket.current !== ticket ||
          activePreviewKey.current !== key) return;
      const updated = applyDirectoryDiffVerification(result, request, response);
      if (!updated) {
        toast.error('校验响应与当前路径不匹配，请重新对比');
        return;
      }
      setResult(current => current ? applyDirectoryDiffVerification(current, request, response) || current : current);
      if (!hasInlineFeedback()) toast.info(response.same_content ? 'SHA256 一致：内容相同' : 'SHA256 不一致：内容不同');
    } catch (error: unknown) {
      if (mountedRef.current && requestTicket.current === ticket &&
          activePreviewKey.current === key) {
        toast.error(getStructuredApiError(error).message || '精确校验失败，请重新对比');
      }
    } finally {
      verifyGuard.current = false;
      if (mountedRef.current) setVerifyingPath(null);
    }
  };

  const paths = usePathPrefix(result ? commonDirectoryPrefix([result.root_a, result.root_b]) : undefined);
  const canVerify = (row: DirectoryDiffRow) => result !== null &&
    activePreviewKey.current === JSON.stringify({ root_a: result.root_a, root_b: result.root_b }) &&
    !!buildDirectoryDiffVerifyRequest(result, row);
  return (
    <div className="nfc-operations-page nfc-directory-diff-page nfc-page-layout-workbench nfc-v2-directory-diff nfc-tool-workspace">
      <PageHeader title="双目录差异对比" description={result ? undefined : '逐项核对相对路径、文件类型和大小，必要时校验文件内容。'} />
      {result && !editing && <section className="nfc-diff-root-strip" aria-label="对比目录">
        <div><span className="nfc-diff-letter">A</span><div><small>来源目录</small><code title={result.root_a}>{result.root_a}</code></div></div>
        <ConsoleButton className="nfc-diff-swap" size="sm" variant="ghost" aria-label="交换目录 A 和 B" title="交换目录 A 和 B"
          disabled={!canSwapRoots || previewLoading || verifyingPath !== null} onClick={swapRoots} leadingIcon={<ConsoleIcon name="git-compare" size={16} />} />
        <div><span className="nfc-diff-letter is-b">B</span><div><small>对照目录</small><code title={result.root_b}>{result.root_b}</code></div></div>
        <ConsoleButton size="sm" variant="ghost" aria-label="更改对比目录" title="更改对比目录" onClick={() => setEditing(true)}
          leadingIcon={<ConsoleIcon name="pencil" size={14} />} />
      </section>}
      {(!result || editing) && <>
        <DataPanel title="选择对比目录" action={result && <ConsoleButton size="sm" variant="ghost" onClick={() => setEditing(false)}>收起</ConsoleButton>}
          description="选择两个互不包含的目录。每侧最多读取 10,000 个条目，自动排除隔离区和符号链接。"
          className="nfc-complex-form-panel nfc-file-tool-form nfc-tool-workbench">
          <div className="nfc-v2-directory-diff-form" aria-busy={previewLoading || undefined}>
            <div className="nfc-v2-directory-diff-pair">
              <div className="nfc-v2-directory-diff-field" role="group" aria-label="目录 A">
                <span className="nfc-v2-directory-diff-label"><ConsoleIcon name="folder-open" size={18} />目录 A</span>
                <DirectoryPicker value={rootA} placeholder="选择待对比的 A 目录"
                  onChange={value => patchRoot('a', typeof value === 'string' ? value : value[0] || '')} />
              </div>
              <ConsoleButton className="nfc-v2-directory-diff-connector nfc-tool-swap-directories" size="sm"
                aria-label="交换目录 A 和 B" disabled={!canSwapRoots || previewLoading || verifyingPath !== null}
                onClick={swapRoots} leadingIcon={<ConsoleIcon name="git-compare" size={17} />}>交换</ConsoleButton>
              <div className="nfc-v2-directory-diff-field" role="group" aria-label="目录 B">
                <span className="nfc-v2-directory-diff-label"><ConsoleIcon name="folder-open" size={18} />目录 B</span>
                <DirectoryPicker value={rootB} placeholder="选择待对比的 B 目录"
                  onChange={value => patchRoot('b', typeof value === 'string' ? value : value[0] || '')} />
              </div>
            </div>
            <ActionBar className="nfc-file-tool-primary-actions">
              <ConsoleButton variant="primary" loading={previewLoading}
                leadingIcon={<ConsoleIcon name="git-compare" size={17} />}
                onClick={() => { void runPreview(); }}>生成只读差异</ConsoleButton>
            </ActionBar>
          </div>
        </DataPanel>
        <div className="nfc-v2-directory-diff-notice nfc-page-alert" role="note">
          <ConsoleIcon name="info" size={19} />
          <div><strong>只读核验</strong>
            <p>目录按相对路径对应。大小相同的文件可做 SHA256 核验，单文件校验上限 256 MiB。</p>
          </div>
        </div>
      </>}
      {result && <>
        <GroupedDiffResults report={result} canVerify={canVerify} onVerify={(row, hasInlineFeedback) => { void verifyRow(row, hasInlineFeedback); }}
          verifyingPath={verifyingPath} exportCsv={exportCsv} />
        <details className="nfc-diff-metadata"><summary>对比信息</summary><div>
          <p>目录 A {result.entries_a.toLocaleString()} 项 · 目录 B {result.entries_b.toLocaleString()} 项</p>
          <p>已排除符号链接：目录 A {result.skipped_symlinks_a} 个，目录 B {result.skipped_symlinks_b} 个</p>
          <PathPrefixDisclosure {...paths} compact />
          <div className="nfc-diff-full-roots"><CodePath value={result.root_a} displayValue={paths.displayPath(result.root_a)} />
            <CodePath value={result.root_b} displayValue={paths.displayPath(result.root_b)} /></div>
          <p>大小相同的文件可做 SHA256 核验，单文件校验上限 256 MiB。</p>
        </div></details>
      </>}
    </div>
  );
};
