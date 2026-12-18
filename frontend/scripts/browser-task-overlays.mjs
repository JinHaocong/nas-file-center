/**
 * Real Chromium validation: Tasks drawer -> nested delete confirmation, and
 * terminal-status history cleanup. All API requests are mocked READ ONLY.
 * No request can reach a NAS; writes are rejected even inside the fixture.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';

const BASE_URL = 'http://127.0.0.1:4180';
const OUT = resolve(process.cwd(), 'artifacts/browser-task-overlay');
const WIDTHS = [360, 390, 430, 768, 1024, 1280, 1440, 1920];
const THEMES = [
  { mode: 'light', system: 'dark', effective: 'light' },
  { mode: 'dark', system: 'light', effective: 'dark' },
  { mode: 'system', system: 'light', effective: 'light' },
  { mode: 'system', system: 'dark', effective: 'dark' },
];
const task = {
  id: 42, job_type: 'fclones-scan', status: 'completed',
  capabilities: { supports_pause: false, supports_resume: false,
    supports_cancel: false, supports_retry: false },
  progress: { current: 12, total: 12, percent: 100, message: null },
  created_at: '2026-10-12T09:00:00+08:00',
  started_at: '2026-10-12T09:01:00+08:00',
  finished_at: '2026-10-12T09:03:00+08:00',
  heartbeat_at: '2026-10-12T09:02:00+08:00',
  error: null, error_code: null, retry_of: null,
  checkpoint: {}, payload: { scan_job_id: '42' },
};
const watchedTask = {
  ...task, id: '9007199254740999', job_type: 'cloud-copy', status: 'running',
  progress: { current: 4, total: 12, percent: 33.3, message: 'rclone 正在复制，速度 18.4 MiB/s' },
  created_at: new Date(Date.now() - 105_000).toISOString(),
  started_at: new Date(Date.now() - 95_000).toISOString(),
  heartbeat_at: new Date().toISOString(), finished_at: null,
  payload: { remote_root: 'Cloud/收集/照片归档', local_root: '/data/example/destination' },
};
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js',
  'preview', '--host', '127.0.0.1', '--port', '4180', '--strictPort'],
{ cwd: process.cwd(), stdio: 'ignore' });
let browser;
const overlaySectionOwnerAudit = [];
let completed = 0;

async function ready() {
  for (let i = 0; i < 100; i += 1) {
    if (server.exitCode !== null) throw Error('Vite preview exited');
    try { if ((await fetch(BASE_URL + '/tasks')).ok) return; } catch {}
    await sleep(200);
  }
  throw Error('Vite preview was not ready');
}
function fixture(url, useWatchFixture) {
  const { pathname: path, searchParams } = new URL(url);
  if (path === '/api/auth/me') {
    return { id: 1, username: 'visual-read-only-admin', role: 'admin', is_admin: true };
  }
  if (path === '/api/tasks') {
    const state = searchParams.get('status');
    const kind = searchParams.get('job_type');
    const page = Number(searchParams.get('page') || 1);
    const pageSize = Number(searchParams.get('page_size') || 50);
    const items = (useWatchFixture ? [watchedTask, task] : [task])
      .filter(item => (!state || item.status === state) && (!kind || item.job_type === kind));
    return { items: items.slice((page - 1) * pageSize, page * pageSize), total: items.length, page, page_size: pageSize };
  }
  if (path === '/api/tasks/42') return task;
  if (path === '/api/tasks/' + watchedTask.id) return watchedTask;
  if (/^\/api\/tasks\/\d+\/logs$/.test(path)) return { items: [], total: 0, page: 1, page_size: 50 };
  if (path === '/api/tasks/worker') return {
    status: 'offline', worker_id: null, started_at: null,
    heartbeat_at: null, heartbeat_age_seconds: null,
  };
  return { items: [], total: 0, safe_mode: true };
}

/** Verify the compact watch row, deep-link selection, and focus after a CSS-hidden opener. */
async function auditTaskMonitor(page, width) {
  const id = '#' + watchedTask.id;
  const list = page.locator('#nfc-task-queue');
  const row = list.locator(width < 768 ? 'article' : 'tbody tr').filter({ hasText: id });
  const sheet = page.getByRole('dialog', { name: '任务详情' });
  const expectedPath = watchedTask.payload.local_root;
  if (width >= 768) await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(BASE_URL + '/tasks?return=keep&task=' + watchedTask.id, { waitUntil: 'domcontentloaded' });
  await sheet.getByText(expectedPath, { exact: true }).waitFor();
  assert.match(await row.getAttribute('class') ?? '', /nfc-record-selected/);
  assert.match(await row.innerText(), /18\.4 MiB\/s/);
  assert.doesNotMatch(await row.innerText(), /example\/destination/);
  const logsButton = sheet.locator('.nfc-v2-sheet-footer').getByRole('button', { name: '查看任务日志' });
  await logsButton.waitFor();
  await sheet.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished.catch(() => {}))));
  const footerBounds = await logsButton.boundingBox();
  const pageScroll = await page.evaluate(() => window.scrollY);
  await logsButton.click();
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '任务日志');
  assert.equal(await page.evaluate(() => window.scrollY), pageScroll, 'Jump to logs only scrolls inside the sheet');
  assert.deepEqual(await logsButton.boundingBox(), footerBounds, 'The action stays fixed while the body scrolls');
  await page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.id === 'nfc-task-queue');
  assert.equal(new URL(page.url()).search, '?return=keep');
  const opener = width < 768 ? row.locator('[data-task-detail]') : row.getByRole('button', { name: id, exact: true });
  await opener.click();
  await sheet.getByText(expectedPath, { exact: true }).waitFor();
  await opener.evaluate(button => { button.style.display = 'none'; });
  await sheet.getByRole('button', { name: '关闭详情抽屉' }).click();
  await sheet.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.id === 'nfc-task-queue');
  assert.equal(new URL(page.url()).search, '?return=keep');
}

/** Filter estimates query the server. Only applying the draft changes the visible ledger URL. */
async function auditMobileTaskFilters(page) {
  await page.goto(BASE_URL + '/tasks?page=2&page_size=1', { waitUntil: 'domcontentloaded' });
  const trigger = page.getByRole('button', { name: '任务筛选与更多操作', exact: true });
  const filter = page.locator('.nfc-task-toolbar-sheet');
  await trigger.click();
  await filter.getByRole('button', { name: '查看 2 项', exact: true }).click();
  await filter.waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).searchParams.get('page'), '2', 'An unchanged draft preserves the current page');
  await trigger.click();
  await filter.locator('[data-task-status="completed"]').click();
  await filter.locator('#nfc-task-type-filter').selectOption('fclones-scan');
  assert.equal(new URL(page.url()).searchParams.get('status'), null);
  await filter.getByRole('button', { name: '查看 1 项', exact: true }).click();
  await filter.waitFor({ state: 'hidden' });
  const params = new URL(page.url()).searchParams;
  assert.equal(params.get('status'), 'completed');
  assert.equal(params.get('job_type'), 'fclones-scan');
  assert.equal(params.get('page'), null);
}
/** Audit the mounted dialog after Radix registers its pointer layer. */
async function inspect(page, theme, width, mode) {
  // Radix mounts visible content before its dismissable layer enables pointer hits.
  const target = mode === 'nested' ? '.nfc-v2-confirm-dialog' : '.nfc-v2-history-dialog';
  await page.waitForFunction(({ target, width }) => {
    const hit = document.elementFromPoint(width / 2, innerHeight / 2);
    return Boolean(hit?.closest(target));
  }, { target, width }, { timeout: 5000 });
  return page.evaluate(({ theme, width, mode, target }) => {
    const read = selector => {
      const node = document.querySelector(selector);
      if (!node) throw Error('Missing actual Radix DOM element: ' + selector);
      const style = getComputedStyle(node);
      const b = node.getBoundingClientRect();
      return {
        z: Number(style.zIndex), background: style.backgroundColor,
        filter: style.backdropFilter, webkitFilter: style.webkitBackdropFilter,
        rect: { left: b.left, right: b.right, top: b.top, bottom: b.bottom },
      };
    };
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--studio-paper)';
    document.querySelector(target).append(probe);
    const expected = getComputedStyle(probe).backgroundColor;
    probe.remove();
    if (expected === 'rgba(0, 0, 0, 0)') throw Error('Missing opaque dialog surface token');
    const rows = mode === 'nested' ? [
      ['sheet overlay', '.nfc-v2-sheet-overlay', 1100, false],
      ['sheet dialog', '.nfc-v2-sheet.nfc-overlay-drawer', 1101, true],
      ['confirm overlay', '.nfc-v2-confirm-overlay', 1300, false],
      ['confirm dialog', '.nfc-v2-confirm-dialog', 1301, true],
    ] : [
      // History opens from the phone toolbar Sheet (1100/1101), so it uses
      // the confirm layer (1300/1301) at every width to stay above that Sheet.
      ['history overlay', '.nfc-v2-dialog-overlay.nfc-v2-confirm-overlay', 1300, false],
      ['history dialog', '.nfc-v2-history-dialog', 1301, true],
    ];
    const errors = [];
    const check = (valid, why) => { if (!valid) errors.push(why); };
    check(document.documentElement.dataset.theme === theme, 'Wrong effective theme');
    for (const [name, selector, z, content] of rows) {
      const x = read(selector);
      check(x.z === z, name + ' z-index ' + x.z + ' expected ' + z);
      if (content) {
        check(x.background === expected, name + ' surface ' + x.background);
        check(x.rect.left >= -2 && x.rect.right <= width + 2,
          name + ' horizontal overflow ' + JSON.stringify(x.rect));
        check(x.rect.top >= -2 && x.rect.bottom <= innerHeight + 2,
          name + ' vertical overflow ' + JSON.stringify(x.rect));
      } else {
        check(x.filter === 'none' &&
          (x.webkitFilter === undefined || x.webkitFilter === 'none'),
          name + ' backdrop is not dim-only');
      }
    }
    const element = document.elementFromPoint(width / 2, innerHeight / 2);
    check(Boolean(element?.closest(target)), 'Top-most dialog does not receive pointer hit');
    return errors;
  }, { theme, width, mode, target });
}

/**
 * Stage 70: measure mounted overlay sections in an actual Task Detail Radix
 * portal, not unmounted CSS or the page shell. Earlier v049 !important
 * background/radius may override v054 and native normal-priority rules.
 * Resolve the expected root token with a short-lived child probe; remove it
 * before screenshots and keep the request fixture completely read-only.
 */
async function auditMountedOverlaySectionOwnership(page, theme, width, phase) {
  const sectionsSelector = '.nfc-v2-sheet.nfc-task-detail-drawer .nfc-v2-task-inspector .nfc-overlay-section';
  await page.locator(sectionsSelector).nth(3).waitFor({ state: 'attached', timeout: 5000 });
  const result = await page.evaluate(({ theme, width, phase, sectionsSelector }) => {
    const sheet = document.querySelector('.nfc-v2-sheet.nfc-task-detail-drawer');
    const sections = [...document.querySelectorAll(sectionsSelector)];
    if (!sheet || sections.length < 4)
      throw Error('Missing real mounted Task Inspector overlay sections: ' + sections.length);
    const samples = sections.map((section, index) => {
      const probe = document.createElement('span');
      probe.setAttribute('aria-hidden', 'true');
      probe.style.setProperty('background-color', 'var(--nfc-ui-panel-bg-strong)');
      probe.style.setProperty('border-radius', 'var(--nfc-ui-inner-radius)');
      probe.style.setProperty('display', 'none');
      section.append(probe);
      const expectedStyle = getComputedStyle(probe);
      const background = expectedStyle.backgroundColor;
      const radius = expectedStyle.borderRadius;
      probe.remove();

      const style = getComputedStyle(section);
      const actual = {
        background: style.backgroundColor,
        radius: style.borderRadius,
        image: style.backgroundImage,
        borderStyle: style.borderTopStyle,
      };
      const rect = section.getBoundingClientRect();
      if (!background || background === 'transparent' ||
          background === 'rgba(0, 0, 0, 0)' || radius !== '12px' ||
          actual.background !== background || actual.radius !== radius ||
          actual.image !== 'none' || actual.borderStyle !== 'solid' ||
          rect.width <= 0 || rect.height <= 0 || rect.left < -2 ||
          rect.right > width + 2) {
        throw Error('Mounted Task overlay precedence changed: ' + JSON.stringify({
          theme, width, phase, index, expected: { background, radius },
          actual, rect: { left: rect.left, right: rect.right, width: rect.width },
        }));
      }
      return { index, className: section.className,
        expected: { background, radius }, actual };
    });
    return { theme, width, phase, sections: samples };
  }, { theme, width, phase, sectionsSelector });
  overlaySectionOwnerAudit.push(result);
}

try {
  await ready();
  mkdirSync(OUT, { recursive: true });
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  for (const width of WIDTHS) {
    for (const theme of THEMES) {
      const context = await browser.newContext({
        viewport: { width, height: 900 }, colorScheme: theme.system,
        reducedMotion: 'reduce',
      });
      await context.addInitScript(mode => {
        localStorage.setItem('nfc_theme_mode', mode);
      }, theme.mode);
      const page = await context.newPage();
      const writes = [];
      let useWatchFixture = false;
      await page.route('**/api/**', async route => {
        const request = route.request();
        if (request.method() !== 'GET') {
          writes.push(request.method() + ' ' + request.url());
          await route.fulfill({ status: 405, contentType: 'application/json',
            body: JSON.stringify({ detail: 'READ_ONLY_VISUAL_FIXTURE' }) });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json',
          body: JSON.stringify(fixture(request.url(), useWatchFixture)) });
      });
      const label = theme.mode + '-' + theme.system + '-' + width;
      try {
        await page.goto(BASE_URL + '/tasks', { waitUntil: 'domcontentloaded' });
        const detailLauncher = page.getByRole('button', { name: '详情' }).first();
        const detailOpener = await detailLauncher.elementHandle();
        assert.ok(detailOpener, 'Tasks detail needs a mounted keyboard launcher');
        await detailLauncher.click({ timeout: 15000 });
        const sheet = page.locator('.nfc-v2-sheet.nfc-overlay-drawer');
        await sheet.waitFor({ state: 'visible' });
        if (width === 390 && theme.mode === 'light') {
          const more = sheet.getByRole('button', { name: '更多操作', exact: true });
          await more.click();
          const source = sheet.getByRole('link', { name: '查看来源扫描 #42' });
          await source.focus();
          await page.screenshot({ path: resolve(OUT, 'detail-actions-' + label + '.png'), animations: 'disabled' });
          await page.keyboard.press('Escape');
          await source.waitFor({ state: 'hidden' });
          assert.equal(await more.evaluate(button => button === document.activeElement), true);
          assert.equal(await sheet.isVisible(), true);
        }
        await auditMountedOverlaySectionOwnership(page, theme.effective, width, 'sheet');
        const deleteLauncher = sheet.getByRole('button', { name: '删除任务 #42' });
        const deleteOpener = await deleteLauncher.elementHandle();
        assert.ok(deleteOpener, 'Nested confirmation needs its original DOM launcher');
        await deleteLauncher.click();
        const confirm = page.locator('.nfc-v2-confirm-dialog');
        await confirm.waitFor({ state: 'visible' });
        await auditMountedOverlaySectionOwnership(page, theme.effective, width, 'nested');
        const nestedErrors = await inspect(page, theme.effective, width, 'nested');
        assert.deepEqual(nestedErrors, [], 'Nested ' + label + ': ' + nestedErrors.join(', '));
        await page.screenshot({ path: resolve(OUT, 'nested-' + label + '.png') });
        await page.keyboard.press('Escape');
        await confirm.waitFor({ state: 'hidden' });
        await sheet.waitFor({ state: 'visible' });
        const launcherFocused = () => document.activeElement?.getAttribute('aria-label') ===
          '删除任务 #42' && Boolean(document.activeElement.closest('.nfc-v2-sheet'));
        await page.waitForFunction(launcherFocused);
        // A restored keyboard target must reopen the same nested confirmation.
        await page.keyboard.press('Enter');
        await confirm.waitFor({ state: 'visible' });
        await confirm.getByRole('button', { name: '取消' }).click();
        await confirm.waitFor({ state: 'hidden' });
        await page.waitForFunction(launcherFocused);
        await page.getByRole('button', { name: '关闭详情抽屉' }).click();
        await sheet.waitFor({ state: 'hidden' });
        await page.waitForFunction(opener => document.activeElement === opener, detailOpener);
        // Reopen this exact Task Sheet by keyboard and test independent Escape.
        await page.keyboard.press('Enter');
        await sheet.waitFor({ state: 'visible' });
        await page.keyboard.press('Escape');
        await sheet.waitFor({ state: 'hidden' });
        await page.waitForFunction(opener => document.activeElement === opener, detailOpener);
        // Simulate controls becoming semantically unavailable while a nested
        // confirmation is open. aria-disabled buttons can still receive focus,
        // so a mounted native button alone is not a safe return target.
        await page.keyboard.press('Enter');
        await sheet.waitFor({ state: 'visible' });
        await deleteLauncher.click();
        await confirm.waitFor({ state: 'visible' });
        await page.evaluate(node => node.setAttribute('aria-disabled', 'true'), deleteOpener);
        await confirm.getByRole('button', { name: '取消' }).click();
        await confirm.waitFor({ state: 'hidden' });
        assert.equal(await page.evaluate(node => document.activeElement === node, deleteOpener),
          false, 'Nested confirmation must not refocus an aria-disabled launcher');
        await page.evaluate(node => node.removeAttribute('aria-disabled'), deleteOpener);
        await sheet.getByRole('button', { name: '关闭详情抽屉' }).click();
        await sheet.waitFor({ state: 'hidden' });
        await page.waitForFunction(opener => document.activeElement === opener, detailOpener);

        // The sheet opener can independently become aria-disabled during a
        // refresh. Closing must not re-focus that no-longer-actionable control.
        await page.keyboard.press('Enter');
        await sheet.waitFor({ state: 'visible' });
        await page.evaluate(node => node.setAttribute('aria-disabled', 'true'), detailOpener);
        await sheet.getByRole('button', { name: '关闭详情抽屉' }).click();
        await sheet.waitFor({ state: 'hidden' });
        assert.equal(await page.evaluate(node => document.activeElement === node, detailOpener),
          false, 'Sheet must not refocus an aria-disabled launcher');
        await page.evaluate(node => node.removeAttribute('aria-disabled'), detailOpener);
        console.log('[TASK BROWSER NESTED PASS] ' + label);

        // Stage 5E-AA: history cleanup is a controlled Dialog with no Trigger.
        // Keep the exact launcher so three safe dismissal paths restore keyboard focus.
        await page.getByRole('button', { name: '任务筛选与更多操作', exact: true }).click();
        const historyLauncher = page.getByRole('button', { name: '清理历史' });
        await historyLauncher.waitFor();
        const historyOpener = await historyLauncher.elementHandle();
        assert.ok(historyOpener, 'Task History launcher must remain mounted');
        // Test pointer hit placement, not just DOM visibility, since clipping can leave a visible locator.
        await page.waitForFunction(button => {
          const { left, right, top, bottom } = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
        }, historyOpener, { timeout: 3000 });
        await historyLauncher.click();
        const history = page.locator('.nfc-v2-history-dialog');
        await history.waitFor({ state: 'visible' });
        const historyErrors = await inspect(page, theme.effective, width, 'history');
        assert.deepEqual(historyErrors, [], 'History ' + label + ': ' + historyErrors.join(', '));
        const choices = history.locator('.nfc-v2-history-statuses input[type="checkbox"]');
        assert.equal(await choices.count(), 3, 'Only three terminal statuses are selectable');
        for (let i = 0; i < 3; i += 1) await choices.nth(i).uncheck();
        const destructive = history.getByRole('button', { name: '确认清理' });
        assert.equal(await destructive.isDisabled(), true, 'No selection must disable deletion');
        await choices.first().check();
        assert.equal(await destructive.isEnabled(), true);
        await page.screenshot({ path: resolve(OUT, 'history-' + label + '.png') });
        await history.getByRole('button', { name: '取消' }).click();
        await history.waitFor({ state: 'hidden' });
        await page.waitForFunction(opener => document.activeElement === opener, historyOpener);
        // The launcher is keyboard-reachable after cancel, then Escape, then X.
        await page.keyboard.press('Enter');
        await history.waitFor({ state: 'visible' });
        // On phones the launcher sits in the toolbar Sheet. Radix registers the
        // dialog's Escape layer in the same effect pass that moves focus inside;
        // an earlier Escape reaches the Sheet and closes both.
        await page.waitForFunction(() => Boolean(document.activeElement?.closest('.nfc-v2-history-dialog')));
        await page.keyboard.press('Escape');
        await history.waitFor({ state: 'hidden' });
        await page.waitForFunction(opener => document.activeElement === opener, historyOpener, { timeout: 5000 })
          .catch(async error => {
            const where = await page.evaluate(opener => {
              const node = document.activeElement;
              return {
                active: node ? [node.tagName, String(node.className).slice(0, 80),
                  node.getAttribute('aria-label') || '', (node.textContent || '').trim().slice(0, 20)].join('|') : null,
                openerConnected: opener.isConnected,
                openers: document.querySelectorAll('[aria-label="清理历史"]').length,
                sheetOpen: Boolean(document.querySelector('.nfc-task-toolbar-sheet')),
                dialogs: document.querySelectorAll('[role="dialog"]').length,
              };
            }, historyOpener);
            throw new Error('Escape did not return focus to the history launcher: ' + JSON.stringify(where), { cause: error });
          });
        await page.keyboard.press('Enter');
        await history.waitFor({ state: 'visible' });
        await history.getByRole('button', { name: '关闭历史清理窗口' }).click();
        await history.waitFor({ state: 'hidden' });
        await page.waitForFunction(opener => document.activeElement === opener, historyOpener);
        if ((width === 390 && theme.mode === 'light') || (width === 1440 && theme.mode === 'dark')) {
          useWatchFixture = true;
          if (width === 390) await auditMobileTaskFilters(page);
          await auditTaskMonitor(page, width);
        }
        assert.deepEqual(writes, [], 'Browser must not submit any mutating API request');
        completed += 1;
        console.log('[TASK BROWSER HISTORY PASS] ' + label);
      } catch (error) {
        console.error('[TASK BROWSER FAIL] ' + label, error);
        await page.screenshot({ path: resolve(OUT, 'failure-' + label + '.png') }).catch(() => {});
        throw error;
      } finally {
        await context.close();
      }
    }
  }
  assert.equal(completed, 32);
  assert.equal(overlaySectionOwnerAudit.length, WIDTHS.length * THEMES.length * 2,
    'All widths and themes must measure both Sheet and nested task dialog');
  assert.ok(overlaySectionOwnerAudit.every(x => x.sections.length >= 4),
    'Real mounted Task Inspector sections must all be audited');
  writeFileSync(resolve(OUT, 'mounted-overlay-section-important-owner-audit.json'),
    JSON.stringify({
      total: overlaySectionOwnerAudit.length,
      sampledSections: overlaySectionOwnerAudit.reduce((n, x) => n + x.sections.length, 0),
      scope: 'real-React-GET-only-computed-style-v049-important-v054-normal-not-human-pixel-or-real-NAS',
      cases: overlaySectionOwnerAudit,
    }, null, 2));
  console.log('[STAGE 70 OVERLAY IMPORTANT] ' + overlaySectionOwnerAudit.length +
    ' mounted Sheet/nested theme-width groups with computed background/radius preserved.');
  console.log('[TASK BROWSER] 32/32 theme-viewport cases, 64 actual dialog screenshots; read-only synthetic APIs.');
} finally {
  await browser?.close();
  server.kill('SIGTERM');
}
