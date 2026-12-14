import React from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { MainLayout } from '../layouts/MainLayout';
import { LoginPage } from '../pages/Login';
import { DashboardPage } from '../pages/Dashboard';
import { CloudFilesPage } from '../pages/CloudFiles';
import { IndexesPage } from '../pages/Indexes';
import { MediaPage } from '../pages/Media';
import { ArchiveRecoveryPage } from '../pages/ArchiveRecovery';
import { MediaDedupePage } from '../pages/MediaDedupe';
import { ScansPage } from '../pages/Scans';
import { ScanDetailPage } from '../pages/Scans/ScanDetail';
import { AdvancedDedupePage } from '../pages/Scans/AdvancedDedupePage';
import { PathMatchPage } from '../pages/PathMatch';
import { DirectoryDiffPage } from '../pages/DirectoryDiff';
import { DownloadVerificationPage } from '../pages/DownloadVerification';
import { DownloadSourcesPage } from '../pages/DownloadVerification/SourcesPage';
import { FilenameAuditPage } from '../pages/FilenameAudit';
import { RenamePage } from '../pages/Rename';
import { BatchPage } from '../pages/Batch';
import { OrganizerPage } from '../pages/Organizer';
import { PlansPage } from '../pages/Plans';
import { PlanDetailPage } from '../pages/Plans/PlanDetail';
import { TasksPage } from '../pages/Tasks';
import { AuditPage } from '../pages/Audit';
import { SettingsPage } from '../pages/Settings';
import { QuarantinePage } from '../pages/Quarantine';
import { WorkflowListPage, WorkflowBuilderPage } from '../pages/Workflows';
import { SchedulerPage } from '../pages/Scheduler';

export const AppRouter: React.FC = () => {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/" element={<MainLayout />}>
        <Route index element={<Navigate to="/dashboard" replace />} />
        <Route path="dashboard" element={<DashboardPage />} />
        <Route path="cloud-files" element={<CloudFilesPage />} />
        <Route path="indexes" element={<IndexesPage />} />
        <Route path="media" element={<MediaPage />} />
        <Route path="archive-recovery" element={<ArchiveRecoveryPage />} />
        <Route path="media-dedupe" element={<MediaDedupePage />} />
        <Route path="scans" element={<ScansPage />} />
        <Route path="scans/:id" element={<ScanDetailPage />} />
        <Route path="scans/:id/dedupe" element={<AdvancedDedupePage />} />
        <Route path="path-match" element={<PathMatchPage />} />
        <Route path="directory-diff" element={<DirectoryDiffPage />} />
        <Route path="download-verification" element={<DownloadVerificationPage />} />
        <Route path="download-sources" element={<DownloadSourcesPage />} />
        <Route path="filename-audit" element={<FilenameAuditPage />} />
        <Route path="rename" element={<RenamePage />} />
        <Route path="batch" element={<BatchPage />} />
        <Route path="organizer" element={<OrganizerPage />} />
        <Route path="workflows" element={<WorkflowListPage />} />
        <Route path="workflows/:id" element={<WorkflowBuilderPage />} />
        <Route path="schedules" element={<SchedulerPage />} />
        <Route path="plans" element={<PlansPage />} />
        <Route path="plans/:id" element={<PlanDetailPage />} />
        <Route path="quarantine" element={<QuarantinePage />} />
        <Route path="tasks" element={<TasksPage />} />
        <Route path="audit" element={<AuditPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Route>
    </Routes>
  );
};
