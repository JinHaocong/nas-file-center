const jobTypes: Record<string, string> = {
  'fclones-scan': '去重扫描',
  'media-dedupe-scan': '智能媒体去重扫描',
  'media-dedupe-execute': '执行智能媒体去重',
  'index-root': '更新文件索引',
  'media-organizer-preview': '生成整理预览',
  'media-organizer-batch': '整理媒体',
  'album-organizer-preview': '扫描相册',
  'album-organizer-batch': '整理相册',
  'media-analysis': '分析媒体',
  'media-integrity-verify': '校验媒体完整性',
  'download-verify-webdav': '核对下载文件',
  'cloud-copy': '云端复制到 NAS',
  'workflow-scheduled': '定时工作流',
  'workflow-quick-run': '工作流快捷运行',
  'plan-execute': '执行计划',
};

/** Keep the original job type visible when a newer Worker introduces a new operation. */
export function taskTypeLabel(type: string): string {
  return jobTypes[type] ?? type;
}
