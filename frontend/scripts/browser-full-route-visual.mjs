/**
 * Final acceptance: actual React app on EVERY declared route, not a component mock.
 * 8 CI jobs × 4 effective theme modes × 27 routes = 864 real Chromium visits.
 * GET APIs are 100% synthetic; any outbound or mutating request fails closed.
 * Captures screenshot, route, page heading, render/runtime errors and viewport overflow.
 * Screenshot collection is evidence to REVIEW; it does not automatically approve UI.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { visualThemes, visualViewports, visualAdminFixture, visualSafeSettingsFixture } from './visual-fixtures.mjs';
import { requiresFullPageReview, requiresWorkspaceScrollReview,
  requiresExpandedInteractionFullPageReview } from './visual-screenshot-policy.mjs';
import { computedContrastRatio } from './computed-contrast.mjs';
import { captureRouteAccessibility, assessRouteAccessibility } from './route-accessibility-audit.mjs';
import { parseComputedPaintColor, contrastRatioForOpaqueChannels } from './computed-paint-color.mjs';

const routes = Object.freeze([
  { path: '/login', id: 'login', public: true },
  { path: '/dashboard', id: 'dashboard' },
  { path: '/cloud-files', id: 'cloud-files' },
  { path: '/indexes', id: 'indexes' },
  { path: '/media', id: 'media' },
  { path: '/archive-recovery', id: 'archive-recovery' },
  { path: '/media-dedupe', id: 'media-dedupe' },
  { path: '/scans', id: 'scans' },
  { path: '/scans/1', id: 'scan-detail', template: 'scans/:id' },
  { path: '/scans/1/dedupe', id: 'scan-dedupe', template: 'scans/:id/dedupe' },
  { path: '/path-match', id: 'path-match' },
  { path: '/directory-diff', id: 'directory-diff' },
  { path: '/download-verification', id: 'download-verification' },
  { path: '/download-sources', id: 'download-sources' },
  { path: '/filename-audit', id: 'filename-audit' },
  { path: '/rename', id: 'rename' },
  { path: '/batch', id: 'batch' },
  { path: '/organizer', id: 'organizer' },
  { path: '/workflows', id: 'workflows' },
  { path: '/workflows/1', id: 'workflow-detail', template: 'workflows/:id' },
  { path: '/schedules', id: 'schedules' },
  { path: '/plans', id: 'plans' },
  { path: '/plans/1', id: 'plan-detail', template: 'plans/:id' },
  { path: '/quarantine', id: 'quarantine' },
  { path: '/tasks', id: 'tasks' },
  { path: '/audit', id: 'audit' },
  { path: '/settings', id: 'settings' },
]);

// Ensure the inventory changes when a new React route is introduced.
const router = readFileSync('src/router/index.tsx', 'utf8');
const declared = [...router.matchAll(/<Route\s+path="([^"]+)"/g)]
  .map(m => m[1].replace(/^\/+/, '')).filter(path => path !== '*' && path !== '');
const tested = routes.map(r => r.template || r.path.slice(1));
assert.equal(new Set(tested).size, tested.length, 'Duplicate visual route case');
assert.deepEqual([...tested].sort(), [...declared].sort(),
  'Visual matrix must include every router path, including dynamic details');
assert.equal(routes.length, 27);

const width = Number(process.env.NFC_VISUAL_WIDTH);
assert.ok(visualViewports.includes(width), 'Set NFC_VISUAL_WIDTH to one of the eight required widths');
const PORT = 4196;
const BASE = 'http://127.0.0.1:' + PORT;
const OUT = resolve('artifacts/full-route-visual', String(width));
mkdirSync(OUT, { recursive: true });
const server = spawn(process.execPath, [
  'node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1',
  '--port', String(PORT), '--strictPort',
], { cwd: process.cwd(), stdio: 'ignore' });

async function ready() {
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) throw Error('Vite preview exited before startup');
    try { if ((await fetch(BASE + '/login')).ok) return; } catch {}
    await sleep(200);
  }
  throw Error('Vite preview failed to start');
}
const TS = '2026-10-16T08:00:00Z';
const mediaScan = {
  id: '1', name: '新旧照片核对', mode: 'compare', kind: 'all', incoming: '/mock/new', library: '/mock/library',
  status: 'completed', created_at: TS, error: null, skipped: 0, execution_enabled: false,
  progress: { current: 2, total: 2, phase: 'complete', message: '扫描完成', cached: 0 },
};
const mediaPhoto = 'data:image/jpeg;base64,' + readFileSync('src/demo/images/coast.jpg').toString('base64');
const fixtureScan = {
  id: 1, name: 'Mock 完整扫描 / 图片视频资料归档', status: 'completed',
  created_at: TS, started_at: TS, finished_at: TS, root_paths: ['/mock/library'],
  mode: 'fclones', roots: ['/mock/library'], total_files: 12500,
  total_size: 8712312000, total_groups: 2, total_files_in_groups: 5,
  duplicate_group_count: 2, duplicate_files: 5,
  reclaimable_bytes: 1350000000, error: null,
};
const fixturePlan = {
  id: 1, name: 'Mock 精确去重审查计划', kind: 'dedupe', status: 'draft',
  created_at: TS, updated_at: TS, expected_changes: 2,
  expected_reclaim_bytes: 1350000000, items: [], total: 0,
  preview_digest: 'synthetic-read-only', can_execute: false,
};
const fixtureWorkflow = {
  id: 1, name: 'Mock 文件巡检工作流', description: '浏览器截图专用模拟数据',
  current_revision: 1, is_builtin: false, mode: 'file',
  created_by_user_id: 1, archived_at: null,
  definition: { schema_version: 1, mode: 'file', steps: [] },
  created_at: TS, updated_at: TS,
};
const downloadRun = {
  id: 7, work_job_id: 16, remote_root: 'PikPak/Movies', local_root: '/mock/library/movies',
  result: 'DIFFERENT', job_status: 'completed', checked: 8, total: 9,
  bytes_checked: 9443284231, error_code: null, created_at: TS, finished_at: TS,
};
const page = items => ({ items, total: items.length, page: 1, page_size: 50 });
function fixture(path) {
  if (path === '/api/auth/me') return visualAdminFixture('full-site-visual-mock');
  if (path === '/api/media-dedupe/scans') return { items: [mediaScan] };
  if (path === '/api/media-dedupe/scans/1') return mediaScan;
  if (path === '/api/media-dedupe/scans/1/plan') return {
    id: '', status: 'none', count: 0, bytes: 0, job_id: null, destination: null, zspace_available: false, error: null,
  };
  if (path === '/api/media-dedupe/scans/1/results') return {
    ...page([{
      id: 'group1', label: '海岸日落', level: 'exact', kind: 'image', evidence: '两份文件的完整 SHA-256 一致。',
      recommendation: '建议保留已有库版本。', recommended_id: '1', decision: null,
      versions: ['/mock/library', '/mock/new'].map((folder, i) => ({
        id: String(i + 1), name: '海岸日落.jpg', folder, path: folder + '/海岸日落.jpg', size: 86972,
        dimensions: '900 × 583', detail: 'JPEG', note: '', offset: 0, duration: null, visual: 1, audio: null,
        protected: !i, preview_url: mediaPhoto, thumbnail_url: mediaPhoto, motion_url: null, motion_name: null,
      })),
    }]),
    counts: { check: 1, new: 0, later: 0, record: 0 }, plan_count: 0, plan_bytes: 0,
  };
  if (path === '/api/cloud-files/configuration') return {
    enabled: true, writable: false, local_root: '/mock/library',
    openlist: { enabled: true, name: 'OpenList', web_url: null },
    rclone: { enabled: true, web_url: null },
  };
  if (path === '/api/cloud-files/entries') return { items: [
    { name: '项目资料', kind: 'directory', size: null },
    { name: '交付清单.pdf', kind: 'file', size: 2600000 },
  ] };
  if (path === '/api/cloud-files/transfers') return { items: [{
    id: '1', provider: 'rclone', remote: '素材库', path: '', destination: '/mock/library',
    names: ['拍摄备份'], status: 'running', progress: 68, speed: 12000000, error: null,
    created_at: TS, native_ids: ['48'], files: [], can_cancel: false, can_delete: false,
  }] };
  if (path === '/api/settings') return {
    ...visualSafeSettingsFixture(), protect_last_file: true, allowed_roots: ['/mock/library'],
    quarantine_root: '/mock/quarantine', fclones_binary: 'fclones',
    verification_hash: 'sha256',
  };
  if (path === '/api/auth/sessions') return { sessions: [] };
  if (path === '/api/data-lifecycle') return {
    audit_retention_days: 30, updated_at: TS,
  };
  if (path === '/api/audit/retention-preview') return {
    retention_days: 30, total_count: 24, keep_count: 24, delete_count: 0,
    cutoff: TS, oldest_timestamp: TS,
  };
  if (path === '/api/quarantine/retention-policy') return {
    quarantine_retention_days: 30,
  };
  if (path === '/api/database-maintenance') return {
    database: { database_bytes: 32_000_000, wal_bytes: 1_000_000, reusable_bytes: 800_000,
      estimated_reclaimable_bytes: 800_000, wal_retained_limit_bytes: 8_000_000, active_jobs: 0 },
    task_events: { jobs: 2, rows: 24 }, operation_journal: { rows: 16 },
    policy: { automatic: false, task_event_retention_days: 30, operation_journal_retention_days: 90 },
  };
  if (path === '/api/settings/resource-policy') return {
    revision: 1, scan_threads: 2, hash_threads: 2,
    io_limit: 'normal', job_priority: 'normal',
    active_window_enabled: false, active_window_start: null,
    active_window_end: null, active_window_timezone: 'UTC',
    outside_window_mode: 'limited',
    effective_now: {
      profile: 'normal', effective_thread_cap: 2,
      resource_jobs_admitted: 0, resource_jobs_running: 0,
      active_window_open: true,
    },
  };
  if (path === '/api/dashboard/summary') return {
    indexed_files: 123456, indexed_folders: 5100, queued_or_running_jobs: 0,
    plan_count: 12, latest_scan_id: 1, duplicate_group_count: 2,
    latest_reclaimable_bytes: 1350000000,
  };
  if (path === '/api/media/summary') return {
    total: 3, image: 2, video: 1, healthy: 2, corrupt: 1, unknown: 0,
    verification_unverified: 1, verification_baseline: 0, verification_verified: 1,
    verification_changed: 1, verification_unknown: 0,
  };
  if (path === '/api/scans/1') return fixtureScan;
  if (path === '/api/scans/1/groups') return page([]);
  if (path === '/api/scans') return page([fixtureScan]);
  if (path === '/api/plans/1/items' || path === '/api/plans/1/operation-journal') return page([]);
  if (path === '/api/plans/legacy/summary') return {
    plan_count: 2, item_count: 8, affected_scan_count: 1,
  };
  if (path === '/api/plans/1') return fixturePlan;
  if (path === '/api/plans') return page([fixturePlan]);
  if (path === '/api/workflows/1') return fixtureWorkflow;
  if (path === '/api/workflows/1/latest-run') return null;
  if (path === '/api/workflows/1/revisions') return [];
  if (path === '/api/workflows') return [fixtureWorkflow];
  if (path === '/api/download-verifications/sources/1/browse') return {
    path: '', items: [{ name: 'PikPak', kind: 'directory', size: null }],
  };
  if (path === '/api/download-verifications/sources') return { items: [
    { id: 1, name: 'AList', provider: 'alist', base_url: 'http://alist:5244',
      username: '', has_password: false, revision: 1, active: true },
  ] };
  if (path === '/api/download-verifications/configuration') return {
    configured: false, endpoint: '', mode: 'strict', read_only: true,
  };
  if (path === '/api/download-verifications') return page([downloadRun]);
  if (path === '/api/download-verifications/7/items') return page([
    { relative_path: 'movies/Archive.Movie.2026.mkv', kind: 'file',
      status: 'HASH_MISMATCH', remote_size: 500000, local_size: 500000,
      remote_sha256: 'f'.repeat(64), local_sha256: '0'.repeat(64), reason_code: 'HASH_MISMATCH' },
    { relative_path: 'movies/Only-on-NAS.mkv', kind: 'file',
      status: 'ONLY_LOCAL', remote_size: null, local_size: 800000,
      remote_sha256: null, local_sha256: null, reason_code: 'ONLY_LOCAL' },
  ]);
  if (path === '/api/indexes') return page([
    { id: 1, root: '/mock/library', files: 12500, folders: 500,
      path_state: 'available', exists: true, can_remove: false, has_active_job: false,
      created_at: TS, last_indexed_at: TS },
  ]);
  if (path === '/api/tasks') return page([]);
  if (path === '/api/media') return page([]);
  if (path === '/api/quarantine') return page([]);
  if (path === '/api/audit') return page([]);
  if (path === '/api/filesystem/list') return {
    path: '/mock/library', parent: null, allowed_roots: ['/mock'],
    items: [{name:'Movies', path:'/mock/library/Movies', type:'directory', is_dir:true}],
    total: 1, page: 1, page_size: 50,
  };
  if (path === '/api/filesystem/favorites' || path === '/api/filesystem/recent') return page([]);
  return page([]);
}

let browser;
const report = [];
const failures = [];
const schedulerErrorPaintCases = [];
/** Mounted Scheduler 503 alert: real keyboard Retry, computed flat paint,
 * strict opaque ancestor composition and full AA contrast verification. */
async function inspectSchedulerListErrorPaint(page, theme, width) {
  const snapshot = await page.evaluate(() => {
    const alert = document.querySelector('.nfc-v2-scheduler-note.is-warning[role="alert"]');
    const retry = alert?.querySelector('button');
    const title = alert?.querySelector('strong');
    const detail = alert?.querySelector('p');
    const label = retry?.querySelector('span');
    if (!alert || !title?.textContent?.includes('计划任务加载失败') ||
        !detail?.textContent?.trim() ||
        !retry || !label?.textContent?.includes('重试'))
      throw Error('Missing mounted real Scheduler list failure alert/Retry labels');
    if (document.activeElement !== retry || !retry.matches(':focus-visible') ||
        retry.disabled)
      throw Error('Scheduler list Retry must have actual keyboard-visible enabled focus');
    const alertBox = alert.getBoundingClientRect();
    if (!alertBox.width || !alertBox.height || alertBox.left < -2 ||
        alertBox.right > innerWidth + 2 || alertBox.top < -2 ||
        alertBox.bottom > innerHeight + 2)
      throw Error('Scheduler 503 alert overflows viewport');
    const retryBox = retry.getBoundingClientRect();
    if (!retryBox.width || !retryBox.height || retryBox.left < -2 ||
        retryBox.right > innerWidth + 2 || retryBox.top < -2 ||
        retryBox.bottom > innerHeight + 2)
      throw Error('Scheduler list Retry escapes the visible viewport');
    const ring = getComputedStyle(retry);
    const ringWidth = Number.parseFloat(ring.outlineWidth);
    const ringOffset = Number.parseFloat(ring.outlineOffset);
    if (ring.outlineStyle !== 'solid' || !Number.isFinite(ringWidth) ||
        !Number.isFinite(ringOffset) || ringWidth < 2 || ringOffset < 1)
      throw Error('Scheduler list Retry keyboard focus indicator is not solid/visible');
    const flat = element => {
      const ancestors = [];
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.backgroundImage !== 'none' || Number(style.opacity) !== 1 ||
            style.filter !== 'none' || style.backdropFilter !== 'none' ||
            (style.webkitBackdropFilter && style.webkitBackdropFilter !== 'none'))
          throw Error('Unsupported Scheduler alert paint ancestor: ' + node.tagName);
        ancestors.push({ tag: node.tagName, color: style.backgroundColor });
      }
      return { foreground: getComputedStyle(element).color, ancestors };
    };
    return {
      texts: [
        { name: 'error-title', ...flat(title) },
        { name: 'error-detail', ...flat(detail) },
        { name: 'retry-label', ...flat(label) },
      ],
      alertPaint: flat(alert),
      buttonPaint: flat(retry),
      focus: { foreground: ring.outlineColor, width: ringWidth,
        offset: ringOffset, keyboard: true },
    };
  });
  const compose = (paint, name) => {
    const layers = [];
    for (const layer of paint.ancestors) {
      const decoded = parseComputedPaintColor(layer.color);
      if (decoded.alpha > 0) layers.push({ ...layer, ...decoded });
      if (decoded.alpha === 1) break;
    }
    if (!layers.length || layers.at(-1).alpha !== 1)
      throw Error('Scheduler list ' + name + ' lacks opaque painted ancestor');
    let background = [0, 0, 0];
    for (const layer of [...layers].reverse()) {
      background = background.map((value, i) =>
        layer.channels[i] * layer.alpha + value * (1 - layer.alpha));
    }
    return { background, layers: layers.map(({ tag, color, alpha }) => ({ tag, color, alpha })) };
  };
  const wcag = (ink, background) => {
    const foreground = parseComputedPaintColor(ink);
    if (foreground.alpha !== 1)
      throw Error('Translucent Scheduler list ink or ring needs rendered-pixel audit');
    const integer = channels => 'rgb(' + channels.map(Math.round).join(', ') + ')';
    return Math.min(
      contrastRatioForOpaqueChannels(foreground.channels, background),
      computedContrastRatio(integer(foreground.channels), integer(background)),
    );
  };
  const pairs = snapshot.texts.map(pair => {
    const paint = compose(pair, pair.name);
    const contrast = wcag(pair.foreground, paint.background);
    assert.ok(contrast >= 4.5, 'Scheduler list failure/Retry text below 4.5:1: ' +
      JSON.stringify({ width, theme, pair, contrast, paint }));
    return { name: pair.name, foreground: pair.foreground,
      contrast: Number(contrast.toFixed(3)), ...paint };
  });
  const alert = compose(snapshot.alertPaint, 'error-banner');
  const button = compose(snapshot.buttonPaint, 'retry-button');
  const focusPairs = [['error-banner', alert], ['retry-button', button]].map(
    ([name, paint]) => {
      const contrast = wcag(snapshot.focus.foreground, paint.background);
      assert.ok(contrast >= 3, 'Scheduler list Retry outline below 3:1: ' +
        JSON.stringify({ width, theme, name, contrast, paint, focus: snapshot.focus }));
      return { name, contrast: Number(contrast.toFixed(3)), ...paint };
    });
  schedulerErrorPaintCases.push({ width, mode: theme.mode, system: theme.system,
    effective: theme.effective, texts: pairs, focus: snapshot.focus,
    focusPairs });
}

/** Measure the authenticated page against the shell's shared gutters and page-header gap. */
async function workspaceGeometry(tab) {
  return tab.evaluate(() => {
    const main = document.querySelector('#main-content');
    const page = main?.firstElementChild;
    if (!main || !page) return null;
    const area = main.getBoundingClientRect();
    const root = page.getBoundingClientRect();
    const heading = page.querySelector('.nfc-page-header,.nfc-file-workspace-page-heading');
    let panel = heading?.nextElementSibling;
    while (panel && !panel.getBoundingClientRect().height) panel = panel.nextElementSibling;
    const header = heading?.getBoundingClientRect();
    const firstPanel = panel?.getBoundingClientRect();
    return {
      left: root.left - area.left,
      right: area.left + main.clientWidth - root.right,
      top: root.top - area.top,
      headerLeft: header ? header.left - root.left : 0,
      gap: header && firstPanel ? firstPanel.top - header.bottom : null,
    };
  });
}

function checkWorkspaceGeometry(path, geometry, problems) {
  const gutter = width < 768 ? 16 : width < 1200 ? 20 : 28;
  const top = width < 768 ? 16 : width < 1200 ? 20 : 26;
  const gap = width < 1200 ? 16 : 19;
  if (!geometry || Math.abs(geometry.left - gutter) > 2 || Math.abs(geometry.right - gutter) > 2 ||
    Math.abs(geometry.top - top) > 2 || Math.abs(geometry.headerLeft) > 2 ||
    (geometry.gap !== null && Math.abs(geometry.gap - gap) > 2)) {
    problems.push('Workspace gutter or heading gap differs: ' + JSON.stringify({ path, geometry, gutter, top, gap }));
  }
}

try {
  await ready();
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  for (const theme of visualThemes) {
    const context = await browser.newContext({
      viewport: { width, height: 900 }, colorScheme: theme.system,
      reducedMotion: 'reduce',
    });
    const writes = [], outbound = [], pageErrors = [];
    let loginFixture = false;
    let failSchedulerList = false;
    await context.addInitScript(mode => localStorage.setItem('nfc_theme_mode', mode), theme.mode);
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== BASE) {
        outbound.push(request.method() + ' ' + url.href);
        await route.abort('blockedbyclient');
      } else if (url.pathname.startsWith('/api/')) {
        if (request.method() !== 'GET') {
          writes.push(request.method() + ' ' + url.pathname);
          await route.fulfill({ status: 405, contentType: 'application/json',
            body: JSON.stringify({ error: 'READ_ONLY_VISUAL_AUDIT' }) });
        } else if (url.pathname === '/api/schedules' && failSchedulerList) {
          await route.fulfill({ status: 503, contentType: 'application/json',
            body: JSON.stringify({ detail: 'Synthetic read-only scheduler listing failure' }) });
        } else if (url.pathname === '/api/auth/me' && loginFixture) {
          // The login route must remain a real unauthenticated page.
          await route.fulfill({ status: 401, contentType: 'application/json',
            body: JSON.stringify({ detail: 'synthetic unauthenticated fixture' }) });
        } else {
          await route.fulfill({ status: 200, contentType: 'application/json',
            body: JSON.stringify(fixture(url.pathname)) });
        }
      } else {
        await route.continue();
      }
    });
    const tab = await context.newPage();
    tab.on('pageerror', err => pageErrors.push(err.message));
    const themeLabel = theme.mode + '-' + theme.system;
    for (const item of routes) {
      const beforeErrors = pageErrors.length;
      const problems = [];
      try {
        loginFixture = Boolean(item.public);
        if (item.id === 'dashboard') {
          await tab.goto(BASE + item.path, { waitUntil: 'domcontentloaded' });
          await tab.locator('.nfc-file-workspace-list-footer, .nfc-file-workspace-column-head, .nfc-file-workspace-entries').first().waitFor();
          checkWorkspaceGeometry(item.path, await workspaceGeometry(tab), problems);
          const fileWorkspaceOverflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          if (fileWorkspaceOverflow > 3) problems.push('File workspace horizontal overflow: ' + fileWorkspaceOverflow + 'px');
        }
        // Metrics and scan-list checks target the separate overview.
        const pagePath = item.id === 'dashboard' ? item.path + '?view=overview' : item.path;
        await tab.goto(BASE + pagePath, { waitUntil: 'domcontentloaded' });
        if (item.public) await tab.locator('#nfc-login-theme-select').waitFor();
        else await tab.locator('#main-content').waitFor();
        // The scan detail route can mount its data panel after the shell.
        // Wait for actual non-empty route content rather than a fixed 160ms
        // race. Fail closed if it never renders; the same <25-char audit
        // below remains authoritative at every width and theme.
        if (item.id === 'scan-detail') {
          await tab.waitForFunction(() => {
            const main = document.querySelector('main') || document.querySelector('#root');
            return (main?.innerText || '').trim().length >= 25;
          }, null, { timeout: 6000 });
        }
        await tab.waitForTimeout(160);
        const audit = await tab.evaluate(() => {
          const main = document.querySelector('main') || document.querySelector('#root');
          const shell = document.querySelector('.nfc-v2-shell');
          const visible = main?.innerText?.trim() || '';
          const heading = [...document.querySelectorAll('h1,h2')].map(x =>
            x.innerText.trim()).filter(Boolean).slice(0, 4);
          const area = main?.getBoundingClientRect();
          const header = document.querySelector('.nfc-v2-header');
          const identity = header?.querySelector('.nfc-v2-breadcrumb > strong');
          const parentCrumb = header?.querySelector('.nfc-v2-breadcrumb > span');
          const commandCluster = header?.querySelector('.nfc-header-command-cluster');
          const left = header?.querySelector('.nfc-v2-header-left');
          const identityStyle = identity ? getComputedStyle(identity) : null;
          const dock = shell?.querySelector('.nfc-v2-mobile-dock');
          const activeDock = dock?.querySelector('.nfc-mobile-dock-item.is-active');
          const indicator = dock?.querySelector('.nfc-mobile-dock-marker');
          function center(element) {
            const rect = element?.getBoundingClientRect();
            return rect ? [rect.x + rect.width / 2, rect.y + rect.height / 2] : null;
          }
          const control = center(activeDock);
          const highlight = center(indicator);
          const activeIcon = center(activeDock?.querySelector('svg'));
          const activeLabel = center(activeDock?.querySelector('span'));
          return {
            pathname: location.pathname,
            effectiveTheme: document.documentElement.dataset.theme,
            title: document.title,
            heading,
            visibleChars: visible.length,
            horizontalOverflow: document.documentElement.scrollWidth - window.innerWidth,
            mainRight: area?.right ?? null,
            mainDocumentBottom: area ? area.bottom + window.scrollY : null,
            viewportHeight: window.innerHeight,
            hasShell: Boolean(shell),
            busy: Boolean(main?.querySelector('.nfc-session-loading')),
            dockAligned: control !== null && highlight !== null && activeIcon !== null && activeLabel !== null &&
              control.every((value, index) => Math.abs(value - highlight[index]) <= .75) &&
              Math.abs(activeIcon[0] - highlight[0]) <= .75 && Math.abs(activeLabel[0] - highlight[0]) <= .75,
            mobileHeader: header && identity && commandCluster && left ? {
              identityText: identity.textContent?.trim() || '',
              identityHeight: identity.getBoundingClientRect().height,
              identityLineHeight: parseFloat(identityStyle.lineHeight),
              identityWrap: identityStyle.whiteSpace,
              parentCrumbDisplay: parentCrumb ? getComputedStyle(parentCrumb).display : 'none',
              commandsLeft: commandCluster.getBoundingClientRect().left,
              commandsRight: commandCluster.getBoundingClientRect().right,
              leftRight: left.getBoundingClientRect().right,
            } : null,
          };
        });
        if (!item.public) {
          audit.workspaceGeometry = await workspaceGeometry(tab);
          checkWorkspaceGeometry(pagePath, audit.workspaceGeometry, problems);
        }
        if (audit.pathname !== item.path) problems.push('Route redirected: ' + audit.pathname);
        if (audit.effectiveTheme !== theme.effective) problems.push('Theme mismatch');
        if (!item.public && !audit.hasShell) problems.push('Missing authenticated React shell');
        if (audit.visibleChars < 25) problems.push('Empty/near-empty rendered page');
        if (audit.busy) problems.push('Still showing session loading');
        if (audit.horizontalOverflow > 3) problems.push(
          'Document horizontal overflow: ' + audit.horizontalOverflow + 'px');
        if (width <= 767 && !item.public && (audit.mainDocumentBottom ?? 0) < audit.viewportHeight - 2)
          problems.push('Mobile workspace exposes the legacy canvas below short content');
        if (width <= 767 && !item.public && !audit.dockAligned)
          problems.push('Mobile dock indicator is not centered on its current tab');
        if (width <= 768 && !item.public) {
          const h = audit.mobileHeader;
          if (!h) problems.push('Mobile page header controls are missing');
          else {
            if (!h.identityText) problems.push('Mobile page identity is empty');
            if (h.identityWrap !== 'nowrap' ||
                h.identityHeight > h.identityLineHeight + 2) problems.push(
              'Narrow-header breadcrumb wraps onto two lines: ' + h.identityText);
            if (h.parentCrumbDisplay !== 'none') problems.push(
              'Redundant mobile parent breadcrumb consumes horizontal space');
            if (h.leftRight > h.commandsLeft + 2) problems.push(
              'Mobile page identity overlaps header status controls');
            if (h.commandsRight > width + 2) problems.push(
              'Mobile header actions exceed viewport width');
          }
        }
        if (item.id === 'login' || item.id === 'settings') {
          // Measured from mounted native React DOM, after late legacy owners.
          // Keep read-only: never submit login or mutate Settings state.
          if (item.id === 'settings') {
            const tabs = [
              ['界面显示', 'appearance'], ['安全与授权', 'safety'], ['保留与清理', 'retention'],
              ['数据库维护', 'database'], ['资源控制', 'resources'], ['登录设备', 'sessions'],
            ];
            for (const [name, id] of tabs) {
              const control = tab.getByRole('tab', { name, exact: true });
              if (id !== 'appearance') await control.click();
              await tab.locator('.nfc-settings-grid > #' + id).waitFor();
              const rendered = await tab.locator('.nfc-settings-grid > .nfc-data-panel')
                .evaluateAll(panels => panels.map(panel => panel.id));
              if (rendered.length !== 1 || rendered[0] !== id ||
                  await control.getAttribute('aria-selected') !== 'true') {
                problems.push('Settings tab should display only its own panel: ' +
                  JSON.stringify({ id, rendered }));
              }
            }
            await tab.getByRole('tab', { name: '保留与清理' }).click();
            await tab.locator('#retention').waitFor();
          }
          const painted = await tab.evaluate(route => {
            const readPaint = selector => {
              const node = document.querySelector(selector);
              if (!node) return null;
              const style = getComputedStyle(node);
              return { background: style.backgroundColor,
                image: style.backgroundImage };
            };
            return route === 'login'
              ? { shell: readPaint('.nfc-v2-login-shell'),
                  panel: readPaint('.nfc-v2-login-shell .nfc-login-panel') }
              : { panel: readPaint('.nfc-v2-settings .nfc-settings-grid > .nfc-data-panel'),
                  subpanel: readPaint('.nfc-v2-settings .nfc-settings-subpanel') };
          }, item.id);
          const required = theme.effective === 'dark'
            ? { canvas: 'rgb(25, 28, 25)', paper: 'rgb(35, 39, 34)' }
            : { canvas: 'rgb(247, 246, 241)', paper: 'rgb(255, 254, 250)' };
          audit.loginSettingsPaint = { ...painted, required };
          const match = item.id === 'login'
            ? painted.shell?.background === required.canvas &&
              painted.shell?.image === 'none' &&
              painted.panel?.background === required.paper
            : painted.panel?.background === required.paper && painted.subpanel?.background === required.paper;
          if (!match) problems.push('Login/Settings workspace paint mismatch: ' +
            JSON.stringify({ route: item.id, effectiveTheme: theme.effective, painted }));
          if (item.id === 'settings') {
            await tab.getByRole('tab', { name: '界面显示' }).click();
            await tab.locator('#appearance').waitFor();
          }
        }
        if (item.id === 'tasks') {
          // Stage #70: actual 390/1440px dark screenshots of Tasks from
          // merged #354 show #15191f behind the filter controls. Historical
          // v056 paints .nfc-filter-bar !important from W2 surface.
          // Assert the rendered element's computed paint at ALL widths and
          // all light/dark/system theme configurations.
          const taskPaint = await tab.evaluate(() => {
            const page = document.querySelector('.nfc-v2-tasks-page');
            const filter = page?.querySelector('.nfc-v2-task-filter-bar');
            const list = page?.querySelector('.nfc-mobile-record-list');
            const card = list?.querySelector('.nfc-task-mobile-history-rows');
            const row = list?.querySelector('.nfc-task-mobile-card');
            const active = list?.querySelector('.nfc-task-mobile-card[data-task-running]');
            const swatch = document.createElement('span');
            swatch.style.cssText = 'display:none;color:var(--studio-paper)';
            page?.append(swatch);
            const paper = getComputedStyle(swatch).color;
            swatch.style.color = 'var(--nfc-tint-soft)';
            const activeSurface = getComputedStyle(swatch).color;
            swatch.remove();
            const read = node => node ? {
              background: getComputedStyle(node).backgroundColor,
              backgroundImage: getComputedStyle(node).backgroundImage,
              width: Math.round(node.getBoundingClientRect().width),
              height: Math.round(node.getBoundingClientRect().height),
              borderStyle: getComputedStyle(node).borderTopStyle,
              borderWidth: getComputedStyle(node).borderTopWidth,
            } : null;
            return {
              filter: read(filter), list: read(list), card: read(card), row: read(row), active: read(active), paper, activeSurface,
              cardContained: !!list && !!card &&
                card.getBoundingClientRect().left >= list.getBoundingClientRect().left &&
                card.getBoundingClientRect().right <= list.getBoundingClientRect().right,
              rowContained: !!list && !!row &&
                row.getBoundingClientRect().left >= list.getBoundingClientRect().left &&
                row.getBoundingClientRect().right <= list.getBoundingClientRect().right,
              inheritedW2Surface: page && getComputedStyle(page)
                .getPropertyValue('--nfc-w2-surface').trim(),
            };
          });
          const required = theme.effective === 'dark'
            ? 'rgb(36, 36, 34)' : 'rgb(255, 255, 255)';
          const cardNeutralComposite = taskPaint.card?.background === taskPaint.paper;
          audit.tasksFilterNeutralPaint = { ...taskPaint, required, cardNeutralComposite };
          // Mock Tasks can have zero jobs: an absent mobile list/card
          // is legitimate, but an existing list or card MUST be neutral.
          if (!taskPaint.filter ||
              taskPaint.filter.background !== (width <= 767 ? 'rgba(0, 0, 0, 0)' : required) ||
              taskPaint.filter.backgroundImage !== 'none' ||
              taskPaint.filter.width <= 100 || taskPaint.filter.height <= 40 ||
              (width <= 767 && taskPaint.list && (
                taskPaint.list.background !== 'rgba(0, 0, 0, 0)' ||
                taskPaint.list.backgroundImage !== 'none' ||
                taskPaint.list.width <= 100 || taskPaint.list.height <= 40 ||
                !taskPaint.row || !taskPaint.rowContained ||
                (taskPaint.active && taskPaint.active.background !== taskPaint.activeSurface) ||
                (taskPaint.card && (!cardNeutralComposite ||
                  taskPaint.card.backgroundImage !== 'none' ||
                  !taskPaint.cardContained ||
                  taskPaint.card.borderStyle !== 'solid' ||
                  taskPaint.card.borderWidth === '0px' ||
                  taskPaint.card.width <= 100 || taskPaint.card.height <= 40))
              ))) {
            problems.push('Tasks filter/mobile list inherited non-neutral navy paint: ' +
              JSON.stringify({ width, theme: themeLabel, ...audit.tasksFilterNeutralPaint }));
          }
        }
        if (item.id === 'plan-detail') {
          // Stage #70: original merged-#353 screenshots showed #15191f
          // lifecycle/ledger and #191e25 action surfaces even on the v2.1
          // neutral Plan Detail route. Audit real computed paint after all
          // CSS owners have loaded, at all eight widths/four theme modes.
          const detailPaint = await tab.evaluate(() => {
            const page = document.querySelector('.nfc-plan-detail-page');
            const lifecycle = page?.querySelector('.nfc-lifecycle-strip');
            const actions = page?.querySelector('.nfc-plan-action-surface');
            const list = page?.querySelector('.nfc-mobile-record-list');
            const card = list?.querySelector('.nfc-plan-item-mobile-card');
            const empty = list?.querySelector('.nfc-console-empty[role="status"]');
            const read = node => node ? {
              background: getComputedStyle(node).backgroundColor,
              backgroundImage: getComputedStyle(node).backgroundImage,
              width: Math.round(node.getBoundingClientRect().width),
              height: Math.round(node.getBoundingClientRect().height),
              borderStyle: getComputedStyle(node).borderTopStyle,
              borderWidth: getComputedStyle(node).borderTopWidth,
            } : null;
            return {
              lifecycle: read(lifecycle), actions: read(actions),
              list: read(list), card: read(card), empty: read(empty),
              hasEmptyMessage: !!empty && !!empty.querySelector('strong') &&
                !!empty.querySelector('strong').textContent.trim(),
              cardContained: !!list && !!card &&
                card.getBoundingClientRect().left >= list.getBoundingClientRect().left &&
                card.getBoundingClientRect().right <= list.getBoundingClientRect().right,
              w2Surface: page && getComputedStyle(page)
                .getPropertyValue('--nfc-w2-surface').trim(),
              w2Soft: page && getComputedStyle(page)
                .getPropertyValue('--nfc-w2-surface-soft').trim(),
            };
          });
          const paper = theme.effective === 'dark'
            ? 'rgb(36, 36, 34)' : 'rgb(255, 255, 255)';
          const soft = theme.effective === 'dark'
            ? 'rgb(43, 43, 40)' : 'rgb(245, 245, 243)';
          const mobile = width <= 767;
          const cardNeutralComposite = !!detailPaint.card &&
            (detailPaint.card.background === paper ||
              detailPaint.card.background === 'rgba(0, 0, 0, 0)');
          const emptyNeutralComposite = !!detailPaint.empty &&
            (detailPaint.empty.background === paper ||
              detailPaint.empty.background === 'rgba(0, 0, 0, 0)');
          // The fixture can legitimately have zero PlanItems. In that case,
          // require a real role=status empty message instead of a card.
          const ledgerContentValid = detailPaint.card
            ? cardNeutralComposite &&
              detailPaint.card.backgroundImage === 'none' &&
              detailPaint.cardContained &&
              detailPaint.card.borderStyle === 'solid' &&
              detailPaint.card.borderWidth !== '0px' &&
              detailPaint.card.width > 100 && detailPaint.card.height > 100
            : emptyNeutralComposite && detailPaint.hasEmptyMessage &&
              detailPaint.empty.backgroundImage === 'none' &&
              detailPaint.empty.width > 100 &&
              detailPaint.empty.height > 30;
          audit.planDetailNeutralPaint = {
            ...detailPaint, requiredPaper: paper, requiredSoft: soft,
            mobile, cardNeutralComposite, ledgerContentValid,
          };
          if (!detailPaint.lifecycle || !detailPaint.actions ||
              detailPaint.lifecycle.background !== paper ||
              detailPaint.actions.background !== soft ||
              detailPaint.lifecycle.backgroundImage !== 'none' ||
              detailPaint.actions.backgroundImage !== 'none' ||
              detailPaint.lifecycle.width <= 100 ||
              // Desktop steps are laid out in one short horizontal row
              // (v056 min-height 66px); phones stack into a taller strip.
              detailPaint.lifecycle.height <= (mobile ? 100 : 40) ||
              detailPaint.actions.width <= 100 ||
              detailPaint.actions.height <= 20 ||
              (mobile && (
                !detailPaint.list || detailPaint.list.background !== paper ||
                detailPaint.list.backgroundImage !== 'none' ||
                detailPaint.list.width <= 100 || detailPaint.list.height <= 100 ||
                !ledgerContentValid
              ))) {
            problems.push('Plan Detail legacy navy lifecycle/action/ledger paint: ' +
              JSON.stringify({ width, theme: themeLabel, ...audit.planDetailNeutralPaint }));
          }
        }
        if (item.id === 'plans' && width <= 767) {
          // Stage #70: actual 390px dark screenshots from merged #352
          // contain a large #15191f navy region in Plans' mobile list.
          // Require neutral *painted* list/card composition, not merely
          // a CSS variable string; preserve the border and geometry.
          const planPaint = await tab.evaluate(() => {
            const page = document.querySelector('.nfc-v2-plans-page');
            const list = page?.querySelector('.nfc-mobile-record-list');
            const card = list?.querySelector('.nfc-plan-mobile-card');
            const read = node => node ? {
              background: getComputedStyle(node).backgroundColor,
              backgroundImage: getComputedStyle(node).backgroundImage,
              width: Math.round(node.getBoundingClientRect().width),
              height: Math.round(node.getBoundingClientRect().height),
              borderStyle: getComputedStyle(node).borderTopStyle,
              borderWidth: getComputedStyle(node).borderTopWidth,
            } : null;
            return {
              list: read(list), card: read(card),
              cardContained: !!list && !!card &&
                card.getBoundingClientRect().left >= list.getBoundingClientRect().left &&
                card.getBoundingClientRect().right <= list.getBoundingClientRect().right,
              inheritedW2Surface: page && getComputedStyle(page)
                .getPropertyValue('--nfc-w2-surface').trim(),
            };
          });
          const required = theme.effective === 'dark'
            ? 'rgb(36, 36, 34)' : 'rgb(255, 255, 255)';
          // A transparent bordered card composites the verified opaque
          // parent list; it need not independently paint the same color.
          const cardShowsNeutralPaper = !!planPaint.card &&
            (planPaint.card.background === required ||
              planPaint.card.background === 'rgba(0, 0, 0, 0)');
          audit.planMobileNeutralPaint = { ...planPaint, required, cardShowsNeutralPaper };
          if (!planPaint.list || !planPaint.card ||
              planPaint.list.background !== required ||
              !cardShowsNeutralPaper ||
              planPaint.list.backgroundImage !== 'none' ||
              planPaint.card.backgroundImage !== 'none' ||
              !planPaint.cardContained ||
              planPaint.card.borderStyle !== 'solid' ||
              planPaint.card.borderWidth === '0px' ||
              planPaint.list.width <= 100 || planPaint.list.height <= 100 ||
              planPaint.card.width <= 100 || planPaint.card.height <= 100) {
            problems.push('Plans mobile inherited non-neutral navy list/card: ' +
              JSON.stringify({ width, theme: themeLabel, ...audit.planMobileNeutralPaint }));
          }
        }
        if (item.id === 'scans' && width <= 767) {
          // Stage #70: exact-HEAD 390px Chromium screenshots exposed a
          // #15191f navy block behind scan history's mobile card. v056 paints
          // .nfc-mobile-record-list via inherited --nfc-w2-surface even when
          // this page already owns Pure White v2.1 card and panel styles.
          // Fail closed on the actual mounted/list/card computed backgrounds
          // at all three phone widths, including system theme parity.
          const scanPaint = await tab.evaluate(() => {
            const page = document.querySelector('.nfc-v2-scans-page');
            const list = page?.querySelector('.nfc-mobile-record-list');
            const card = list?.querySelector('.nfc-scan-mobile-card');
            const read = node => node ? {
              background: getComputedStyle(node).backgroundColor,
              backgroundImage: getComputedStyle(node).backgroundImage,
              width: Math.round(node.getBoundingClientRect().width),
              height: Math.round(node.getBoundingClientRect().height),
              borderStyle: getComputedStyle(node).borderTopStyle,
              borderWidth: getComputedStyle(node).borderTopWidth,
            } : null;
            return {
              list: read(list), card: read(card),
              cardContained: !!list && !!card &&
                card.getBoundingClientRect().left >= list.getBoundingClientRect().left &&
                card.getBoundingClientRect().right <= list.getBoundingClientRect().right,
              inheritedW2Surface: page && getComputedStyle(page)
                .getPropertyValue('--nfc-w2-surface').trim(),
            };
          });
          const required = theme.effective === 'dark'
            ? 'rgb(36, 36, 34)' : 'rgb(255, 255, 255)';
          // Chromium reports the *card* itself as transparent; the painted
          // navy pixels came from the list behind it. Require that ancestor
          // list to be opaque exact neutral paper, and verify the bounded
          // card has its intended visible border and cannot expose a
          // non-neutral background image. No fake card repaint is needed.
          const cardShowsNeutralPaper = !!scanPaint.card &&
            (scanPaint.card.background === required ||
              scanPaint.card.background === 'rgba(0, 0, 0, 0)');
          audit.scanMobileNeutralPaint = { ...scanPaint, required, cardShowsNeutralPaper };
          if (!scanPaint.list || !scanPaint.card ||
              scanPaint.list.background !== required ||
              !cardShowsNeutralPaper ||
              scanPaint.list.backgroundImage !== 'none' ||
              scanPaint.card.backgroundImage !== 'none' ||
              !scanPaint.cardContained ||
              scanPaint.card.borderStyle !== 'solid' ||
              scanPaint.card.borderWidth === '0px' ||
              scanPaint.list.width <= 100 || scanPaint.list.height <= 100 ||
              scanPaint.card.width <= 100 || scanPaint.card.height <= 100) {
            problems.push('Scans mobile inherited non-neutral navy list/card: ' +
              JSON.stringify({ width, theme: themeLabel, ...audit.scanMobileNeutralPaint }));
          }
        }
        if (item.id === 'indexes' && width <= 767) {
          // Stage #70: actual 360/390px dark screenshots exposed inherited
          // v056 navy mobile-list/card backgrounds (#15191f) in Indexes.
          // Assert computed paint on mounted content, not token text alone.
          const indexPaint = await tab.evaluate(() => {
            const page = document.querySelector('.nfc-v2-indexes-page');
            const list = page?.querySelector('.nfc-v2-indexes-mobile');
            const card = list?.querySelector('.nfc-index-mobile-card');
            const read = node => node ? {
              background: getComputedStyle(node).backgroundColor,
              backgroundImage: getComputedStyle(node).backgroundImage,
              width: Math.round(node.getBoundingClientRect().width),
              borderStyle: getComputedStyle(node).borderTopStyle,
              borderWidth: getComputedStyle(node).borderTopWidth,
            } : null;
            return {
              list: read(list), card: read(card),
              cardContained: !!list && !!card &&
                card.getBoundingClientRect().left >= list.getBoundingClientRect().left &&
                card.getBoundingClientRect().right <= list.getBoundingClientRect().right,
              localPaper: page && getComputedStyle(page)
                .getPropertyValue('--nfc-idx-bg').trim(),
              inheritedW2Surface: page && getComputedStyle(page)
                .getPropertyValue('--nfc-w2-surface').trim(),
            };
          });
          const paperColor = theme.effective === 'dark'
            ? 'rgb(36, 36, 34)' : 'rgb(255, 255, 255)';
          // The card's structural box is actually transparent in Chromium:
          // the visible color is its *verified opaque parent list*. Retain the
          // card's painted border and geometry rather than adding new CSS paint
          // or asserting an opaque background on a deliberately clear layer.
          const cardShowsNeutralPaper = !!indexPaint.card &&
            (indexPaint.card.background === paperColor ||
              indexPaint.card.background === 'rgba(0, 0, 0, 0)');
          audit.indexMobileNeutralPaint = { ...indexPaint, required: paperColor,
            cardShowsNeutralPaper };
          if (!indexPaint.list || !indexPaint.card ||
              indexPaint.list.background !== paperColor ||
              indexPaint.list.backgroundImage !== 'none' ||
              !cardShowsNeutralPaper ||
              indexPaint.card.backgroundImage !== 'none' ||
              !indexPaint.cardContained ||
              indexPaint.card.borderStyle !== 'solid' ||
              indexPaint.card.borderWidth === '0px' ||
              indexPaint.list.width <= 100 || indexPaint.card.width <= 100) {
            problems.push('Indexes mobile card/list inherited non-neutral painted surface: ' +
              JSON.stringify({ width, theme: themeLabel, ...audit.indexMobileNeutralPaint }));
          }
        }
        if (item.id === 'workflows') {
          // Stage #70: real screenshots showed navy workflow cards on a dark
          // mobile page despite the Pure White neutral theme contract.
          // Verify actual painted panel plus visible mobile card / desktop
          // table head after every historical stylesheet has been applied.
          const paint = await tab.evaluate(() => {
            const page = document.querySelector('.nfc-v2-workflow-list-page');
            const panel = page?.querySelector('.nfc-data-panel-dense');
            const body = panel?.querySelector('.nfc-data-panel-body');
            const list = page?.querySelector('.nfc-v2-workflow-mobile-list');
            const card = list?.querySelector('.nfc-workflow-mobile-card');
            const heading = page?.querySelector('.nfc-v2-workflow-table th');
            const read = node => node ? {
              background: getComputedStyle(node).backgroundColor,
              width: Math.round(node.getBoundingClientRect().width),
            } : null;
            return { panel: read(panel), body: read(body), list: read(list),
              card: read(card), heading: read(heading),
              localSurface: page && getComputedStyle(page)
                .getPropertyValue('--nfc-wfl-bg').trim() };
          });
          // Actual Chromium shows a deliberately distinct neutral panel
          // in the studio palette, while the mobile card uses the raised
          // paper surface (#fff / #242422); they must NOT be equalized.
          const panelColor = theme.effective === 'dark'
            ? 'rgb(35, 39, 34)' : 'rgb(255, 254, 250)';
          const cardColor = theme.effective === 'dark'
            ? 'rgb(36, 36, 34)' : 'rgb(255, 255, 255)';
          const headColor = theme.effective === 'dark'
            ? 'rgb(45, 45, 42)' : 'rgb(245, 245, 243)';
          const mobile = width <= 767;
          audit.workflowListNeutralPaint = { ...paint, mobile,
            required: { panelColor, cardColor, headColor } };
          if (!paint.panel || paint.panel.background !== panelColor ||
              paint.panel.width <= 100 ||
              // DataPanel's structural body is deliberately transparent:
              // the mobile list / desktop table below it owns visible paint.
              !paint.body || paint.body.background !== 'rgba(0, 0, 0, 0)' ||
              paint.body.width <= 100 ||
              (mobile ? (!paint.list || paint.list.background !== headColor ||
                paint.list.width <= 100 ||
                !paint.card || paint.card.background !== cardColor ||
                paint.card.width <= 100) :
                (!paint.heading || paint.heading.background !== headColor ||
                paint.heading.width <= 20))) {
            problems.push('Workflow list inherited non-neutral rendered surface: ' +
              JSON.stringify({ width, theme: themeLabel, ...audit.workflowListNeutralPaint }));
          }
        }
        if (item.id === 'organizer') {
          // The catalog-owned neutral theme token must survive the older shared
          // v056 !important filter toolbar rule in the actual rendered DOM.
          // The input uses the same token: compare resolved painted surfaces.
          const toolbarPaint = await tab.evaluate(() => {
            const panel = document.querySelector('.nfc-v2-organizer-profile-list');
            const toolbar = panel?.querySelector('.nfc-v2-organizer-profile-toolbar');
            const search = panel?.querySelector('.nfc-v2-organizer-search');
            if (!panel || !toolbar || !search) return null;
            const toolbarStyle = getComputedStyle(toolbar);
            const searchStyle = getComputedStyle(search);
            const panelStyle = getComputedStyle(panel);
            const rect = toolbar.getBoundingClientRect();
            return {
              toolbarBackground: toolbarStyle.backgroundColor,
              searchBackground: searchStyle.backgroundColor,
              panelToken: panelStyle.getPropertyValue('--nfc-opl-surface').trim(),
              toolbarToken: toolbarStyle.getPropertyValue('--nfc-opl-surface').trim(),
              bounds: { left: rect.left, right: rect.right, width: rect.width },
            };
          });
          audit.organizerToolbarPaint = toolbarPaint;
          if (!toolbarPaint || !toolbarPaint.panelToken ||
              toolbarPaint.panelToken !== toolbarPaint.toolbarToken ||
              toolbarPaint.toolbarBackground !== toolbarPaint.searchBackground ||
              toolbarPaint.bounds.width < 100 ||
              toolbarPaint.bounds.left < -2 ||
              toolbarPaint.bounds.right > width + 2) {
            problems.push('Organizer theme toolbar does not match owned neutral search surface: ' +
              JSON.stringify(toolbarPaint));
          }
        }
        if (item.id === 'dashboard') {
          // Actual 768/1024 Chromium PNGs show a huge blank heading-to-action gap.
          // Inspect resolved layout after all CSS layers, not source token text.
          const geom = await tab.evaluate(() => {
            const hero = document.querySelector('.nfc-v2-dashboard-hero');
            const copy = hero?.querySelector('.nfc-page-header-copy');
            const actions = hero?.querySelector('.nfc-page-actions');
            const metrics = document.querySelector('.nfc-v2-dashboard-metrics');
            const shelf = document.querySelector('.nfc-studio-shelf');
            if (!hero || !copy || !actions || !metrics || !shelf) return null;
            const h = hero.getBoundingClientRect();
            const c = copy.getBoundingClientRect();
            const a = actions.getBoundingClientRect();
            const m = metrics.getBoundingClientRect();
            const style = getComputedStyle(copy);
            return {
              heroHeight: Number(h.height.toFixed(1)),
              copyFlexBasis: style.flexBasis,
              copyFlexGrow: style.flexGrow,
              copyHeight: Number(c.height.toFixed(1)),
              actionsInline: a.left >= c.right - 1,
              actionGap: Number((a.top - c.bottom).toFixed(1)),
              metricGap: Number((m.top - shelf.getBoundingClientRect().bottom).toFixed(1)),
              actionVisible: a.width > 30 && a.height > 25,
            };
          });
          audit.dashboardGeometry = geom;
          if (!geom) problems.push('Dashboard title/action/metric geometry is missing');
          else if (width >= 768 && width <= 1024) {
            if (geom.copyFlexBasis !== 'auto' || geom.copyFlexGrow !== '0')
              problems.push('Dashboard tablet flex-basis is not content-sized: ' +
                geom.copyFlexBasis + ' grow=' + geom.copyFlexGrow);
            if (geom.heroHeight > 300 || (!geom.actionsInline && (geom.actionGap > 96 || geom.actionGap < -2)))
              problems.push('Dashboard tablet hero has excessive vertical gap: ' +
                JSON.stringify(geom));
            if (!geom.actionVisible || geom.metricGap < -2 || geom.metricGap > 90)
              problems.push('Dashboard tablet refresh/metrics are mispositioned: ' +
                JSON.stringify(geom));
          }
        }
        if (item.id === 'dashboard' && width === 768) {
          // Screenshot-grounded intrinsic table geometry: contain horizontal
          // overflow and reject the former one-glyph-per-line scan filename.
          const scans = await tab.evaluate(() => {
            const scroll = document.querySelector('.nfc-v2-recent-scans-scroll');
            const table = scroll?.querySelector('.nfc-v2-recent-scans-table');
            const name = table?.querySelector('tbody tr:first-child td:first-child .nfc-v2-row-link');
            if (!scroll || !table || !name) return null;
            const rect = name.getBoundingClientRect();
            return {
              accessibleName: scroll.getAttribute('aria-label') ?? '',
              tabIndex: scroll.tabIndex,
              scrollClient: scroll.clientWidth,
              scrollContent: scroll.scrollWidth,
              scrollOverflow: getComputedStyle(scroll).overflowX,
              tableWidth: Math.round(table.getBoundingClientRect().width),
              filenameWidth: Math.round(rect.width),
              filenameHeight: Math.round(rect.height),
              filenameText: name.textContent?.trim() ?? '',
              rightEdge: Math.round(scroll.getBoundingClientRect().right),
            };
          });
          audit.recentScansGeometry = scans;
          if (!scans) problems.push('Tablet Dashboard recent scans table/name missing');
          else {
            if (scans.tabIndex !== 0 || !scans.accessibleName.includes('最近扫描'))
              problems.push('Scrollable recent scans region is not keyboard-accessible');
            if (scans.scrollOverflow !== 'auto' ||
                scans.scrollContent < scans.scrollClient + 120 ||
                scans.tableWidth < 840 || scans.rightEdge > width + 2)
              problems.push('Tablet recent scans must scroll inside panel: ' +
                JSON.stringify(scans));
            if (scans.filenameWidth < 145 || scans.filenameHeight > 72 ||
                !scans.filenameText.includes('Mock'))
              problems.push('Tablet recent scans filename is squeezed or missing: ' +
                JSON.stringify(scans));
          }
        }
        if (item.id === 'download-verification' || item.id === 'download-sources') {
          // Assert that the preloaded CSS owner reaches both mounted routes.
          const owner = await tab.evaluate(() => {
            const root = document.querySelector('.nfc-download-verify');
            if (!root) return null;
            const style = getComputedStyle(root);
            return {
              display: style.display,
              paper: style.getPropertyValue('--dv-paper').trim(),
              line: style.getPropertyValue('--dv-line').trim(),
              text: style.getPropertyValue('--dv-text').trim(),
              width: root.getBoundingClientRect().width,
            };
          });
          audit.downloadVerificationCssOwner = owner;
          if (!owner || owner.display !== 'grid' || !owner.paper ||
              !owner.line || !owner.text || owner.width < 100) {
            problems.push('Download Verification route CSS owner missing or unpainted: ' +
              JSON.stringify({ route: item.id, owner }));
          }
        }
        if (item.id === 'download-verification') {
          const mobile = width < 768;
          if (mobile) await tab.locator('.nfc-dv-mobile-run').first().waitFor();
          const form = await tab.evaluate(() => {
            const field = document.querySelector('.nfc-download-verify-field');
            const name = field?.querySelector('label');
            const input = field?.querySelector('input');
            const scroller = document.querySelector('.nfc-download-verify-table-scroll');
            return {
              hasAccessibleField: Boolean(field && name && input),
              labelBottom: name?.getBoundingClientRect().bottom ?? 0,
              inputTop: input?.getBoundingClientRect().top ?? 0,
              scrollerClient: scroller?.clientWidth ?? 0,
              scrollerContent: scroller?.scrollWidth ?? 0,
              scrollerOverflow: scroller ? getComputedStyle(scroller).overflowX : '',
              mobileHistory: Boolean(document.querySelector('.nfc-dv-mobile-history .nfc-dv-mobile-run')),
            };
          });
          if (!form.hasAccessibleField) problems.push('Download verification remote folder field is missing');
          if (form.inputTop < form.labelBottom + 4) problems.push(
            'Download verification form field overlaps label');
          if (mobile && (!form.mobileHistory || form.scrollerClient)) problems.push(
            'Mobile download history must display records without a horizontal table');
          if (!mobile && form.scrollerOverflow !== 'auto') problems.push(
            'Download verification table lost local horizontal scrollbar');
        }
        if (item.id === 'rename' && width < 768) {
          const field = tab.getByRole('textbox', { name: '目录路径', exact: true });
          const chooser = tab.getByRole('button', { name: '选择目录', exact: true });
          const inputBox = await field.boundingBox();
          const chooserBox = await chooser.boundingBox();
          if (!inputBox || !chooserBox ||
              Math.max(inputBox.y, chooserBox.y) -
                Math.min(inputBox.y + inputBox.height, chooserBox.y + chooserBox.height) > 16) {
            problems.push('Mobile rename picker separates its input and button: ' +
              JSON.stringify({ inputBox, chooserBox }));
          }
        }
        if (item.id === 'scan-dedupe' && width <= 430) {
          // Stage #71 actual screenshot defect: inactive path/extension scorer
          // cards stretched to hundreds of blank pixels on 390px light/dark.
          // Assert rendered geometry in Chromium, not just CSS source text.
          const geometry = await tab.evaluate(() => {
            const editor = document.querySelector('.nfc-v2-scorer-editor');
            if (!editor) return null;
            const style = getComputedStyle(editor);
            const measure = suffix => {
              const card = editor.querySelector(
                'section.nfc-v2-scorer-card[aria-labelledby$="' + suffix + '"]');
              const heading = card?.querySelector('.nfc-v2-scorer-heading');
              const weight = card?.querySelector('.nfc-v2-scorer-weight');
              if (!card || !heading) return null;
              const h = heading.getBoundingClientRect();
              const w = weight?.getBoundingClientRect();
              const c = card.getBoundingClientRect();
              return {
                height: Math.round(c.height),
                gapToWeight: w ? Math.round(w.top - h.bottom) : null,
                hasWeight: Boolean(w),
                active: Boolean(card.querySelector('input[type="checkbox"]')?.checked),
              };
            };
            return {
              gridAutoRows: style.gridAutoRows, alignContent: style.alignContent,
              path: measure('-path-priority-heading'),
              extension: measure('-preferred-extension-heading'),
            };
          });
          audit.scorerMobileGeometry = geometry;
          if (!geometry || geometry.gridAutoRows !== 'max-content' ||
              geometry.alignContent !== 'start' ||
              !geometry.path || !geometry.extension) {
            problems.push('Mobile dedupe scorer content-height layout missing: ' +
              JSON.stringify(geometry));
          } else {
            for (const [factor, card] of [
              ['path', geometry.path], ['extension', geometry.extension],
            ]) {
              if (!card.active && (card.height > 88 || card.hasWeight)) {
                problems.push('Mobile inactive dedupe scorer must only show its heading and switch: ' +
                  JSON.stringify({ factor, ...card }));
              } else if (card.active && !card.hasWeight) {
                problems.push('Mobile active dedupe scorer has no weight field: ' + factor);
              }
            }
          }
        }
        // Stage #72: on every real route/viewport/theme, inspect rendered
        // controls (including disabled ones), labels and broken ARIA relations.
        // Keep this BEFORE screenshots, independent of keyboard focus/overlay
        // tests. No writes or external requests; fail closed on actual defects.
        const a11ySnapshot = await tab.evaluate(captureRouteAccessibility);
        audit.accessibility = assessRouteAccessibility(a11ySnapshot);
        if (audit.accessibility.issues.length) problems.push(
          'Mounted accessibility semantics: ' +
          audit.accessibility.issues.slice(0, 12).join('; ') +
          (audit.accessibility.issues.length > 12 ?
            ' (+' + (audit.accessibility.issues.length - 12) + ' more)' : ''));
        if (pageErrors.length > beforeErrors) problems.push(
          'Uncaught React errors: ' + pageErrors.slice(beforeErrors).join('; '));
        const name = item.id + '-' + themeLabel + '-' + width;
        // The same long-page coverage MUST apply to light/dark/system cases.
        // 390px and 1440px capture the entire document, not just the first fold.
        audit.screenshotFullPage = requiresFullPageReview(width);
        const baselinePng = await tab.screenshot({
          path: resolve(OUT, name + '.png'),
          fullPage: audit.screenshotFullPage,
          animations: 'disabled',
        });
        // Verify actual PNG dimensions, not merely the requested Playwright
        // option: a dark/system screenshot clipped to the first viewport must
        // fail before any reviewer can mistake it for full-page evidence.
        const pixelWidth = baselinePng.readUInt32BE(16);
        const pixelHeight = baselinePng.readUInt32BE(20);
        const documentHeight = await tab.evaluate(() => Math.ceil(Math.max(
          document.documentElement.scrollHeight,
          document.body?.scrollHeight || 0,
        )));
        audit.screenshotPixels = { width: pixelWidth, height: pixelHeight, documentHeight };
        if (pixelWidth !== width ||
            (audit.screenshotFullPage
              ? pixelHeight < documentHeight - 2
              : pixelHeight !== 900)) {
          problems.push('Baseline screenshot missing required viewport/full-page pixels: ' +
            JSON.stringify({ width, theme: themeLabel, fullPage: audit.screenshotFullPage,
              pixelWidth, pixelHeight, documentHeight }));
        }
        if (requiresWorkspaceScrollReview(width, item.path)) {
          // The desktop .nfc-page-content is a nested overflow-y:auto region
          // inside a fixed-height app shell. Chromium fullPage does NOT include
          // its offscreen contents. Keep the 800 baseline screenshots unchanged;
          // add a separately labeled bottom-of-workspace review PNG when needed.
          if (item.id === 'settings') {
            await tab.getByRole('tab', { name: '保留与清理' }).click();
            await tab.locator('#retention').waitFor();
          }
          const scroll = await tab.evaluate(() => {
            const pane = document.querySelector('.nfc-app-main .nfc-page-content');
            if (!pane) return null;
            const computed = getComputedStyle(pane);
            const maxScroll = Math.max(0, pane.scrollHeight - pane.clientHeight);
            const scrollable = maxScroll > 48 && ['auto', 'scroll'].includes(computed.overflowY);
            if (scrollable) pane.scrollTop = maxScroll;
            return {
              overflowY: computed.overflowY,
              maxScroll, scrollable,
              bottomReached: !scrollable || pane.scrollTop >= maxScroll - 2,
              visibleHeight: pane.clientHeight,
            };
          });
          if (!scroll || scroll.visibleHeight < 100 || !scroll.bottomReached) {
            problems.push('Desktop workspace nested scroll unavailable or bottom unreachable: ' +
              JSON.stringify({ route: item.path, scroll }));
          }
          let captured = false;
          try {
            if (scroll?.scrollable && scroll.bottomReached) {
              const png = await tab.screenshot({
                path: resolve(OUT, name + '-workspace-bottom.png'),
                fullPage: false, animations: 'disabled',
              });
              captured = png.readUInt32BE(16) === width &&
                png.readUInt32BE(20) === 900;
              if (!captured) problems.push(
                'Desktop workspace bottom screenshot has incorrect PNG dimensions');
            }
          } finally {
            await tab.evaluate(() => {
              const pane = document.querySelector('.nfc-app-main .nfc-page-content');
              if (pane) pane.scrollTop = 0;
            });
          }
          audit.workspaceScroll = scroll ? { ...scroll, captured } : null;
        }
        // Real keyboard bypass regression: the first Tab on every authenticated
        // page must expose a legible skip link; Enter moves focus to the real
        // main landmark. Keep this AFTER baseline screenshots, not in their pixels.
        if (!item.public) {
          if (item.id === 'settings') {
            // Start the skip-link test from fresh navigation after the tab clicks.
            await tab.goto(BASE + item.path, { waitUntil: 'domcontentloaded' });
            await tab.locator('#appearance').waitFor();
          }
          const describeFocus = () => {
            const node = document.activeElement;
            const shell = document.querySelector('.nfc-v2-shell');
            const skip = document.querySelector('.nfc-v2-skip-link');
            return {
              active: node ? [node.tagName, node.id, String(node.className).slice(0, 80),
                node.getAttribute('aria-label') || '', (node.textContent || '').trim().slice(0, 24),
                String(node.parentElement?.className || '').slice(0, 60)].join('|') : null,
              hasFocus: document.hasFocus(),
              shellInert: Boolean(shell?.closest('[inert]')),
              skipHidden: skip ? getComputedStyle(skip).visibility + '/' + getComputedStyle(skip).display : 'missing',
              dialogs: document.querySelectorAll('[role="dialog"],[role="alertdialog"]').length,
            };
          };
          const focusBeforeTab = await tab.evaluate(describeFocus);
          await tab.keyboard.press('Tab');
          const focusAfterTab = await tab.evaluate(describeFocus);
          const focusAudit = await tab.evaluate(() => {
            const skip = document.querySelector('.nfc-v2-skip-link');
            const navToggle = document.querySelector('.nfc-header-nav-toggle');
            const style = skip ? getComputedStyle(skip) : null;
            const rect = skip?.getBoundingClientRect();
            const navMotion = navToggle ? getComputedStyle(navToggle) : null;
            return {
              firstTabOnSkip: Boolean(skip && document.activeElement === skip),
              skipText: skip?.textContent?.trim() ?? '',
              skipHref: skip?.getAttribute('href') ?? '',
              skipVisible: Boolean(rect && rect.top >= -1 && rect.left >= -1 &&
                rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1 &&
                rect.width >= 80 && rect.height >= 44),
              focusOutline: Boolean(style && style.outlineStyle !== 'none' &&
                parseFloat(style.outlineWidth) >= 2),
              focusColor: style?.color ?? '',
              focusBackground: style?.backgroundColor ?? '',
              focusOutlineColor: style?.outlineColor ?? '',
              skipTransitionSeconds: style?.transitionDuration ?? '',
              skipAnimationSeconds: style?.animationDuration ?? '',
              reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
              navTransitionSeconds: navMotion?.transitionDuration ?? '',
              navAnimationSeconds: navMotion?.animationDuration ?? '',
            };
          });
          if (!focusAudit.firstTabOnSkip || focusAudit.skipText !== '跳转到主要内容' ||
              focusAudit.skipHref !== '#main-content') problems.push(
            'First Tab must focus an accessible skip-to-main link');
          if (!focusAudit.firstTabOnSkip) problems.push(
            'Skip-link focus diagnostics: ' + JSON.stringify({ before: focusBeforeTab, after: focusAfterTab }));
          if (!focusAudit.skipVisible || !focusAudit.focusOutline) problems.push(
            'Keyboard skip link is clipped, hidden or has no visible focus outline');
          // Check focused computed colors after ALL CSS layers, not token strings.
          // WCAG AA: >=4.5:1 text and >=3:1 non-text focus indication.
          const focusTextContrast = computedContrastRatio(
            focusAudit.focusColor, focusAudit.focusBackground);
          const focusOutlineContrast = computedContrastRatio(
            focusAudit.focusOutlineColor, focusAudit.focusBackground);
          audit.skipFocusContrast = {
            text: Number(focusTextContrast.toFixed(2)),
            outline: Number(focusOutlineContrast.toFixed(2)),
          };
          if (focusTextContrast < 4.5) problems.push(
            'Skip link computed text contrast below 4.5:1: ' + focusTextContrast.toFixed(2));
          if (focusOutlineContrast < 3) problems.push(
            'Skip link computed focus indicator contrast below 3:1: ' + focusOutlineContrast.toFixed(2));
          if (!focusAudit.reducedMotion ||
              [focusAudit.navTransitionSeconds, focusAudit.navAnimationSeconds,
                focusAudit.skipTransitionSeconds, focusAudit.skipAnimationSeconds]
                .flatMap(value => value.split(','))
                .some(value => {
                  const number = parseFloat(value);
                  return !Number.isFinite(number) || (value.trim().endsWith('ms') ?
                    number / 1000 : number) > 0.001;
                })) problems.push('Reduced motion is not enforced on primary navigation');
          await tab.keyboard.press('Enter');
          const skipped = await tab.evaluate(() => ({
            mainFocused: document.activeElement?.id === 'main-content',
            locationHash: location.hash,
            mainTabIndex: document.querySelector('#main-content')?.tabIndex,
          }));
          if (!skipped.mainFocused || skipped.locationHash !== '#main-content' ||
              skipped.mainTabIndex !== -1) problems.push(
            'Skip-to-main activation did not move keyboard focus to main landmark');
        }
        if (item.id === 'tasks' || item.id === 'quarantine') {
          // Real keyboard modality and computed foreground/ring colors for
          // the shared native ConsoleSelect across all 8 widths x 4 themes.
          // Do not change a selected option or issue a mutating request.
          const targets = item.id === 'tasks'
            ? [['#nfc-task-status-filter', '状态'], ['#nfc-task-type-filter', '任务类型']]
            : [['#quarantine-state-filter', '隔离状态']];
          const options = item.id === 'tasks'
            ? tab.getByRole('button', { name: '任务筛选与更多操作', exact: true })
            : null;
          await options?.click();
          if (item.id === 'tasks' && width <= 767) await tab.locator('.nfc-task-extra-states > summary').click();
          audit.nativeSelectFocus = [];
          for (const [selector, accessibleName] of targets) {
            const control = tab.locator(selector);
            await control.focus();
            // The last select can be the last tabbable element on an empty page.
            // Walk from its previous control without crossing browser chrome.
            await tab.keyboard.press('Shift+Tab');
            await tab.keyboard.press('Tab');
            const data = await control.evaluate(element => {
              const style = getComputedStyle(element);
              const rect = element.getBoundingClientRect();
              return {
                isNativeSelect: element.tagName === 'SELECT',
                isFocused: document.activeElement === element,
                focusVisible: element.matches(':focus-visible'),
                accessibleName: element.getAttribute('aria-label') ?? '',
                hasAssociatedLabel: [...(element.labels ?? [])].some(label =>
                  label.getAttribute('for') === element.id),
                optionCount: element.options?.length ?? 0,
                selectedValue: element.value,
                disabled: element.disabled,
                outline: style.outlineStyle,
                outlineWidth: parseFloat(style.outlineWidth),
                outlineColor: style.outlineColor,
                color: style.color,
                background: style.backgroundColor,
                visibleInViewport: rect.width >= 70 && rect.height >= 32 &&
                  rect.left >= -2 && rect.right <= innerWidth + 2 &&
                  rect.top >= -2 && rect.bottom <= innerHeight + 2,
              };
            });
            const focusContrast = computedContrastRatio(data.outlineColor, data.background);
            const textContrast = computedContrastRatio(data.color, data.background);
            audit.nativeSelectFocus.push({
              selector, ...data,
              focusContrast: Number(focusContrast.toFixed(2)),
              textContrast: Number(textContrast.toFixed(2)),
            });
            if (!data.isNativeSelect || !data.hasAssociatedLabel ||
                data.accessibleName !== accessibleName || data.optionCount < 2 ||
                data.disabled || !data.visibleInViewport)
              problems.push('Native filter select is missing/inaccessible: ' +
                JSON.stringify({ selector, ...data }));
            if (!data.isFocused || !data.focusVisible ||
                data.outline === 'none' || data.outlineWidth < 2 ||
                focusContrast < 3 || textContrast < 4.5)
              problems.push('Native filter select computed keyboard contrast failed: ' +
                JSON.stringify({ selector, ...data, focusContrast, textContrast }));
          }
          if (options) {
            await tab.keyboard.press('Escape');
            if (await options.getAttribute('aria-expanded') !== 'false' ||
                !await options.evaluate(button => document.activeElement === button))
              problems.push('Task options should close and restore the toolbar trigger on Escape');
          }
        }
        if (item.id === 'dashboard' && width === 768) {
          // AFTER the normal screenshot and skip-link focus checks.
          const scroll = tab.locator('.nfc-v2-recent-scans-scroll');
          await scroll.focus();
          // Programmatic .focus() alone does not guarantee :focus-visible.
          // Walk the real Tab sequence into the first row and Shift+Tab
          // back to the scroll region before checking keyboard focus chrome.
          await tab.keyboard.press('Tab');
          await tab.keyboard.press('Shift+Tab');
          const focus = await scroll.evaluate(element => {
            const style = getComputedStyle(element);
            return {
              isFocused: document.activeElement === element,
              focusVisible: element.matches(':focus-visible'),
              outline: style.outlineStyle,
              outlineWidth: parseFloat(style.outlineWidth),
              outlineColor: style.outlineColor,
              transitionDuration: style.transitionDuration,
              computedAccent: style.getPropertyValue('--v2-indigo').trim(),
            };
          });
          audit.recentScansFocus = focus;
          if (!focus.isFocused || !focus.focusVisible ||
              focus.outline === 'none' || focus.outlineWidth < 2)
            problems.push('Tablet recent scans keyboard focus indicator is missing: ' +
              JSON.stringify(focus));
          await tab.keyboard.press('ArrowRight');
          await tab.waitForTimeout(120);
          const scrollLeft = await scroll.evaluate(element => element.scrollLeft);
          audit.recentScansKeyboardScrollLeft = Number(scrollLeft.toFixed(1));
          if (scrollLeft < 3)
            problems.push('Tablet recent scans do not respond to keyboard ArrowRight');
        }
        if (item.id === 'download-verification') {
          // Exercise the real Radix remote chooser against strictly read-only AList fixtures.
          const pickerAction = tab.getByRole('button', { name: '选择目录' }).first();
          await pickerAction.click();
          const remotePicker = tab.getByRole('dialog', { name: '选择来源目录' });
          await remotePicker.waitFor();
          await remotePicker.getByRole('button', { name: /PikPak/ }).waitFor();
          await tab.screenshot({ path: resolve(OUT, name + '-remote-picker.png'), animations: 'disabled' });
          await remotePicker.getByRole('button', { name: '选择此目录' }).click();
          await remotePicker.waitFor({ state: 'hidden' });
          // Capture the interactive report in its responsive layout.
          const action = tab.getByRole('button', { name: '查看条目' }).first();
          await action.click();
          if (width < 768) {
            const report = tab.getByRole('list', { name: '校验明细' });
            await report.waitFor();
            const entry = report.locator('details').first();
            await entry.locator('summary').click();
            if (await entry.getAttribute('open') === null) problems.push(
              'Mobile download evidence must open from its record summary');
          } else {
            await tab.getByRole('table', { name: '校验明细' }).waitFor();
          }
          // Selected-detail interaction evidence needs the SAME full-page
          // policy in explicit and system light/dark. Old code captured the
          // 390px long table only in explicit light, hiding lower dark content.
          const detailFullPage = requiresExpandedInteractionFullPageReview(width);
          // Chromium can complete the first fullPage capture just before a
          // system-theme layout/late font settles (observed 430px screenshot
          // 1854px high vs subsequent document 1939px). Retry *capturing*,
          // never relax the required actual pixel height or omit the evidence.
          let detailPixels;
          for (let captureAttempt = 1; captureAttempt <= 3; captureAttempt++) {
            if (detailFullPage) {
              await tab.evaluate(() => new Promise(resolve => {
                requestAnimationFrame(() => requestAnimationFrame(resolve));
              }));
            }
            const detailPng = await tab.screenshot({
              path: resolve(OUT, name + '-selected-detail.png'),
              fullPage: detailFullPage,
              animations: 'disabled',
            });
            detailPixels = {
              width: detailPng.readUInt32BE(16),
              height: detailPng.readUInt32BE(20),
              documentHeight: await tab.evaluate(() => Math.ceil(Math.max(
                document.documentElement.scrollHeight,
                document.body?.scrollHeight || 0,
              ))),
              fullPage: detailFullPage,
              captureAttempt,
            };
            if (!detailFullPage ||
                detailPixels.height >= detailPixels.documentHeight - 2) break;
          }
          audit.detailScreenshotPixels = detailPixels;
          if (detailPixels.width !== width ||
              (detailFullPage
                ? detailPixels.height < detailPixels.documentHeight - 2
                : detailPixels.height !== 900) ||
              (width <= 430 && detailPixels.documentHeight <= 900)) {
            problems.push('Selected-detail screenshot missing required full-page pixels: ' +
              JSON.stringify({ width, theme: themeLabel, ...detailPixels }));
          }
          if (pageErrors.length > beforeErrors) problems.push(
            'Uncaught detail-panel React errors: ' + pageErrors.slice(beforeErrors).join('; '));
        }
        if (item.id === 'schedules') {
          await tab.getByRole('button', { name: '新建计划任务', exact: true }).click();
          const scheduleDialog = tab.getByRole('dialog', { name: '新建计划任务' });
          await scheduleDialog.getByRole('textbox', { name: '名称', exact: true }).click({ timeout: 4000 });
          await scheduleDialog.getByRole('button', { name: '关闭编辑窗口', exact: true }).click();
          await scheduleDialog.waitFor({ state: 'hidden' });

          // Baseline happy-path screenshots and route keyboard gates above
          // are unchanged. Exercise a real React Query HTTP 503/refetch
          // only after the default route has been audited.
          failSchedulerList = true;
          await tab.getByRole('button', { name: '刷新', exact: true }).click();
          await tab.getByText('计划任务加载失败', { exact: true })
            .waitFor({ state: 'visible', timeout: 30000 });
          await tab.screenshot({ path: resolve(OUT, 'scheduler-list-503-' + themeLabel + '-' + width + '.png') });
          const retry = tab.locator('.nfc-v2-scheduler-note.is-warning[role="alert"]')
            .getByRole('button', { name: '重试', exact: true });
          await retry.focus();
          await tab.keyboard.press('Tab');
          await tab.keyboard.press('Shift+Tab');
          await inspectSchedulerListErrorPaint(tab, theme, width);
          if ([390, 1440].includes(width))
            await tab.screenshot({ path: resolve(OUT, 'scheduler-list-503-keyboard-' +
              themeLabel + '-' + width + '.png') });
          failSchedulerList = false;
          await retry.click();
          await tab.getByText('计划任务加载失败', { exact: true })
            .waitFor({ state: 'hidden', timeout: 15000 });
          if (pageErrors.length > beforeErrors)
            problems.push('Scheduler 503 Retry caused uncaught React errors: ' +
              pageErrors.slice(beforeErrors).join('; '));
        }
        if (item.id === 'download-sources') {
          // Source editor is a separate route; no POST requests are issued by this fixture.
          await tab.getByRole('button', { name: '新增来源' }).click();
          await tab.getByRole('textbox', { name: '来源名称' }).waitFor();
          // A 390px source editor grows beyond the first 900px viewport.
          // The original extra interaction PNG ended inside the editor form;
          // capture the complete document for BOTH effective light/dark and
          // system themes, without changing runtime UI or safe network rules.
          const editorFullPage = requiresExpandedInteractionFullPageReview(width);
          const editorPng = await tab.screenshot({
            path: resolve(OUT, name + '-source-editor.png'),
            fullPage: editorFullPage,
            animations: 'disabled',
          });
          const editorPixels = {
            width: editorPng.readUInt32BE(16),
            height: editorPng.readUInt32BE(20),
            documentHeight: await tab.evaluate(() => Math.ceil(Math.max(
              document.documentElement.scrollHeight,
              document.body?.scrollHeight || 0,
            ))),
            fullPage: editorFullPage,
          };
          audit.sourceEditorScreenshotPixels = editorPixels;
          if (editorPixels.width !== width ||
              (editorFullPage
                ? editorPixels.height < editorPixels.documentHeight - 2
                : editorPixels.height !== 900) ||
              (width <= 430 && editorPixels.documentHeight <= 900)) {
            problems.push('Source editor screenshot missing below-the-fold form pixels: ' +
              JSON.stringify({ width, theme: themeLabel, ...editorPixels }));
          }
          await tab.getByRole('button', { name: '取消' }).click();
        }
        if (item.id === 'cloud-files' && width >= 861) {
          const layout = tab.locator('.nfc-cloud-files-layout[data-browser-ready]');
          await layout.waitFor();
          const fit = await layout.evaluate(node => {
            const main = node.closest('#main-content');
            const bottom = main.getBoundingClientRect().bottom - parseFloat(getComputedStyle(main).paddingBottom);
            return { extra: main.scrollHeight - main.clientHeight, bottomGap: bottom - node.getBoundingClientRect().bottom };
          });
          assert.ok(fit.extra <= 1 && Math.abs(fit.bottomGap) <= 1,
            'The cloud workspace should fit below its actual header: ' + JSON.stringify(fit));
        }
        if (item.id === 'cloud-files' && (width === 390 || width === 1440) && themeLabel === 'light-dark') {
          const cloudReadRoutes = [BASE + '/api/cloud-files/configuration', BASE + '/api/cloud-files/entries?**'];
          const entries = Array.from({ length: 20 }, (_, i) => ({
            name: '海岸公路 · 外景素材备份及机位补充说明 ' + String(i + 1).padStart(2, '0') + '.mp4',
            kind: 'file', size: 24000000,
          }));
          await tab.route(cloudReadRoutes[0], route => route.request().method() === 'GET'
            ? route.fulfill({ json: { ...fixture('/api/cloud-files/configuration'), writable: true } }) : route.fallback());
          await tab.route(cloudReadRoutes[1], route => route.request().method() === 'GET'
            ? route.fulfill({ json: { items: entries } }) : route.fallback());
          try {
            await tab.reload({ waitUntil: 'domcontentloaded' });
            for (const entry of entries) await tab.getByRole('checkbox', { name: '选择 ' + entry.name, exact: true }).check();
            const opener = tab.getByRole('button', { name: '复制到 NAS', exact: true });
            await opener.focus();
            await tab.keyboard.press('Enter');
            const dialog = tab.getByRole('dialog', { name: '复制到 NAS', exact: true });
            await dialog.waitFor();
            const geometry = await dialog.evaluate(node => {
              const rect = node.getBoundingClientRect();
              const body = node.querySelector('.nfc-cloud-copy-content');
              const header = node.querySelector('header');
              const footer = node.querySelector('footer');
              const before = [header.getBoundingClientRect().top, footer.getBoundingClientRect().bottom];
              body.scrollTop = body.scrollHeight;
              const after = [header.getBoundingClientRect().top, footer.getBoundingClientRect().bottom];
              const result = { x: rect.x, y: rect.y, width: rect.width, height: rect.height,
                scrolled: body.scrollTop, before, after,
                hasHorizontalOverflow: body.scrollWidth > body.clientWidth,
                listOverflow: getComputedStyle(node.querySelector('.nfc-cloud-copy-selection')).overflowY };
              body.scrollTop = 0;
              return result;
            });
            assert.equal(geometry.hasHorizontalOverflow, false, JSON.stringify(geometry));
            if (width === 390) {
              assert.ok(geometry.x === 0 && geometry.width === width && Math.abs(geometry.y + geometry.height - 900) < 1,
                'Copy review anchors to the full mobile bottom edge: ' + JSON.stringify(geometry));
              assert.ok(geometry.scrolled > 100 && geometry.listOverflow === 'visible',
                'One scroll body contains the target and the entire file list: ' + JSON.stringify(geometry));
              assert.deepEqual(geometry.before, geometry.after, 'Title and actions stay fixed while reviewing mobile files');
            } else {
              assert.ok(Math.abs(geometry.x + geometry.width / 2 - width / 2) < 1 &&
                Math.abs(geometry.y + geometry.height / 2 - 450) < 1, 'Keep the desktop copy dialog centered');
            }
            await tab.keyboard.press('Escape');
            await dialog.waitFor({ state: 'hidden' });
            await tab.waitForFunction(() => document.activeElement?.textContent?.trim() === '复制到 NAS');
            const transfer = tab.locator('.nfc-cloud-files-ledger');
            await transfer.locator('.nfc-cloud-transfer-row').first().waitFor();
            const inset = await transfer.evaluate(node =>
              ['.nfc-cloud-ledger-header', '.nfc-cloud-transfer-row'].map(selector =>
                getComputedStyle(node.querySelector(selector)).paddingInlineStart));
            assert.deepEqual(inset, Array(2).fill(width === 390 ? '15px' : '20px'));
            // On a phone the two panels stack until the transfer ledger is collapsed.
            if (width === 390) {
              await transfer.getByRole('button', { name: '折叠传输任务' }).click();
              await transfer.waitFor({ state: 'hidden' });
            }
            const scroll = await tab.locator('.nfc-cloud-files-list-area').evaluate(list => {
              const main = list.closest('#main-content');
              list.scrollTop = list.scrollHeight;
              const last = list.querySelector('.nfc-cloud-files-entries li:last-child');
              return {
                list: list.scrollTop, page: main.scrollHeight - main.clientHeight,
                document: document.documentElement.scrollHeight - innerHeight,
                clipped: last.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom,
              };
            });
            assert.ok(scroll.list > 0 && Math.max(scroll.page, scroll.document, scroll.clipped) <= 1,
              'Long cloud directories scroll inside the list: ' + JSON.stringify(scroll));
          } finally {
            for (const pattern of cloudReadRoutes) await tab.unroute(pattern);
          }
          await tab.reload({ waitUntil: 'domcontentloaded' });
          await tab.locator('.nfc-cloud-files-browser').waitFor();
        }
        if (item.id === 'cloud-files' && width === 1440 && themeLabel === 'light-dark') {
          const rail = tab.getByRole('navigation', { name: '主导航', exact: true });
          const collapse = rail.getByRole('button', { name: '收起主导航', exact: true });
          await collapse.waitFor({ timeout: 5000 });
          await collapse.focus();
          await tab.keyboard.press('Enter');
          const expand = rail.getByRole('button', { name: '展开主导航', exact: true });
          assert.equal(await expand.getAttribute('aria-expanded'), 'false');
          assert.equal(await expand.evaluate(node => document.activeElement === node), true);
          const index = rail.getByRole('link', { name: '文件索引', exact: true });
          await index.hover();
          const hint = tab.locator('.nfc-workspace-navigation-tooltip');
          await hint.getByText('文件索引', { exact: true }).waitFor();
          const [label, icon] = await Promise.all([hint.boundingBox(), index.boundingBox()]);
          assert.ok(label && icon && label.x > icon.x + icon.width, 'The label must appear outside the scrollable rail');
          await tab.screenshot({ path: resolve(OUT, name + '-compact-navigation-tooltip.png'), animations: 'disabled' });
          await tab.mouse.move(280, 30);
          await hint.waitFor({ state: 'hidden' });
          await index.focus();
          await hint.getByText('文件索引', { exact: true }).waitFor();
          await tab.keyboard.press('Escape');
          await hint.waitFor({ state: 'hidden' });
          assert.equal(await index.evaluate(node => document.activeElement === node), true);
          await rail.getByRole('link', { name: '任务中心', exact: true }).click();
          await tab.getByRole('heading', { name: '任务中心', exact: true }).waitFor();
          assert.equal(await rail.getByRole('link', { name: '任务中心', exact: true }).getAttribute('aria-current'), 'page');
          await tab.reload({ waitUntil: 'domcontentloaded' });
          await expand.waitFor({ timeout: 5000 });
          await expand.click();
          await rail.getByRole('link', { name: '文件空间', exact: true }).click();
          await tab.locator('.nfc-file-workspace-entries').waitFor();
          assert.equal(await collapse.getAttribute('aria-expanded'), 'true');
          // Return the isolated browser context to the automatic route default.
          await tab.evaluate(() => localStorage.removeItem('nfc_navigation_compact'));
          await tab.goto(BASE + item.path, { waitUntil: 'domcontentloaded' });
          await collapse.waitFor({ timeout: 5000 });
        }
        if (item.id === 'dashboard') {
          // Exercise the actual global shortcut, result list and return target after capturing the page.
          const opener = tab.getByRole('button', { name: '打开导航菜单' });
          await opener.focus();
          await tab.keyboard.press('Control+k');
          const directory = tab.getByRole('dialog', { name: '所有工具' });
          const search = directory.getByRole('searchbox', { name: '搜索工具' });
          await search.fill('隔离区');
          await search.press('ArrowDown');
          assert.equal(await tab.evaluate(() => document.activeElement?.getAttribute('href')), '/quarantine');
          await tab.keyboard.press('Escape');
          await directory.waitFor({ state: 'hidden' });
          await tab.waitForFunction(() => document.activeElement === document.querySelector('.nfc-header-nav-toggle'));
          if ((width === 390 || width === 1440) && themeLabel === 'light-dark') {
            const mobile = width === 390;
            const shortcuts = tab.getByRole('navigation', { name: mobile ? '移动端快捷导航' : '主导航', exact: true });
            await shortcuts.getByRole('link', { name: mobile ? '整理' : '智能媒体整理', exact: true }).click();
            await tab.getByRole('heading', { name: '智能媒体整理', exact: true }).waitFor();
            await opener.click();
            await directory.getByRole('link', { name: '批量处理', exact: true }).click();
            await tab.getByRole('heading', { name: '批量隔离', exact: true }).waitFor();
            await tab.goBack();
            await tab.getByRole('heading', { name: '智能媒体整理', exact: true }).waitFor();
          }
        }
        if (item.id === 'batch' && (width === 390 || width === 1440) && themeLabel === 'light-dark') {
          const tools = tab.getByRole('button', { name: '切换文件工具' });
          const chooser = tab.getByRole('group', { name: '操作类型' });
          for (const label of ['智能媒体整理', '批量移动', '批量改名', '批量隔离']) {
            await tools.click();
            await chooser.getByRole('button', { name: label, exact: true }).click();
            await tab.getByRole('heading', { name: label, exact: true }).waitFor();
            await chooser.waitFor({ state: 'hidden' });
            assert.equal(await tools.evaluate(button => button === document.activeElement), true);
          }
          if (pageErrors.length > beforeErrors) problems.push(...pageErrors.slice(beforeErrors));
        }
        const headerCollision = await tab.evaluate(() => {
          const bounds = Array.from(document.querySelectorAll(
            '.nfc-v2-header > :is(.nfc-v2-header-left, .nfc-header-command-cluster)',
          )).map(node => node.getBoundingClientRect()).filter(rect => rect.width > 0);
          return bounds.slice(1).some((rect, index) => bounds[index].right > rect.left + 1);
        });
        if (headerCollision) problems.push('Header location, tools or system actions overlap');
        if (width >= 1200 && !item.public) {
          const rail = tab.getByRole('navigation', { name: '主导航', exact: true });
          if (await rail.count() !== 1 || !await rail.isVisible() ||
              await rail.locator('[aria-current="page"]').count() !== 1) {
            problems.push('The desktop navigation must expose one active destination');
          }
        }
        report.push({ route: item.path, width, theme: themeLabel, ...audit, problems });
        if (problems.length) failures.push({ route: item.path, theme: themeLabel, problems });
      } catch (err) {
        const message = String(err?.message || err);
        failures.push({ route: item.path, theme: themeLabel, problems: [message] });
        report.push({ route: item.path, width, theme: themeLabel, problems: [message] });
        await tab.screenshot({
          path: resolve(OUT, item.id + '-' + themeLabel + '-' + width + '-failed.png'),
          animations: 'disabled',
        }).catch(() => {});
      }
    }
    if (writes.length) failures.push({ theme: themeLabel, problems: ['Mutating API: ' + writes.join(', ')] });
    if (outbound.length) failures.push({ theme: themeLabel, problems: ['External requests: ' + outbound.join(', ')] });
    await context.close();
  }
  assert.equal(schedulerErrorPaintCases.length, visualThemes.length,
    'Every Scheduler route theme requires real keyboard-visible retry and computed AA');
  assert.ok(schedulerErrorPaintCases.every(entry =>
    entry.texts.length === 3 && entry.texts.every(pair => pair.contrast >= 4.5) &&
    entry.focus.keyboard && entry.focus.width >= 2 && entry.focus.offset >= 1 &&
    entry.focusPairs.length === 2 &&
    entry.focusPairs.every(pair => pair.contrast >= 3)),
    'Scheduler text and keyboard outline must pass actual painted AA');
  writeFileSync(resolve(OUT, 'scheduler-list-error-retry-paint-audit.json'),
    JSON.stringify({ width, total: schedulerErrorPaintCases.length,
      paintedTextPairs: schedulerErrorPaintCases.length * 3,
      paintedFocusPairs: schedulerErrorPaintCases.length * 2,
      scope: 'actual-React-scheduler-503-keyboard-focus-flat-computed-paint-not-pixel-or-human',
      cases: schedulerErrorPaintCases }, null, 2));
  console.log('[SCHEDULER LIST ERROR PAINT] width=' + width +
    ' 4/4 real alerts, 12 painted texts >=4.5:1 and 8 keyboard focus pairs >=3:1');
  writeFileSync(resolve(OUT, 'manifest.json'),
    JSON.stringify({ width, routes: routes.length, themes: visualThemes.length,
      captured: report.length, failures, report }, null, 2));
  console.log('[FULL ROUTE AUDIT] width=' + width + ', routes=' + routes.length +
    ', themes=' + visualThemes.length + ', captures=' + report.length +
    ', failures=' + failures.length + '; screenshot manifest saved.');
  assert.deepEqual(failures, [], 'All-route mock visual audit detected failures; see manifest.json');
  assert.equal(report.length, routes.length * visualThemes.length);
} finally {
  await browser?.close();
  server.kill('SIGTERM');
}
