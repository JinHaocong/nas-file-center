/**
 * Exercise task polling, row focus, and the stacked mobile confirmation in Chromium.
 * All API reads and deletions use local fixtures.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { visualAdminFixture, visualSafeSettingsFixture } from './visual-fixtures.mjs';

const base = 'http://127.0.0.1:4207';
const screenshotDir = process.env.NFC_TASK_SCREENSHOT_DIR;
const editedId = '9007199254740999';
const date = '2026-11-29T03:42:00Z';
const directory = '/data/摄影素材/海岸线随拍';
const organizer = {
  id: editedId,
  status: 'running',
  job_type: 'media-organizer-batch',
  history_scopes: [directory],
  progress: { current: 88, total: 90, percent: 98, message: '正在写入回执' },
  capabilities: { supports_cancel: false, supports_pause: false, supports_resume: false, supports_retry: false },
  created_at: date,
  started_at: date,
  finished_at: null,
  heartbeat_at: date,
  checkpoint: {},
  payload: { selection: directory },
};
const finished = { ...organizer, status: 'completed', finished_at: date,
  progress: { current: 90, total: 90, percent: 100, message: null } };
const older = Array.from({ length: 24 }, (_, i) => ({ ...finished, id: String(i + 700),
  job_type: 'index-root', history_scopes: ['/data/摄影素材'], payload: {} }));
const previewHistory = ['index-root', 'fclones-scan', 'media-integrity-verify', 'plan-execute'].map((job_type, i) => ({
  ...older[i], job_type, history_scopes: [['/data/摄影素材'], ['/data/项目归档'],
    ['/data/下载/新素材'], ['/data/摄影素材/温室取景']][i],
}));
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host',
  '127.0.0.1', '--port', '4207', '--strictPort'], { stdio: 'ignore' });
let browser;

/** Wait for Vite to serve the actual application route. */
async function ready() {
  for (let i = 0; i < 80 && server.exitCode === null; i++) {
    try { if ((await fetch(base + '/tasks')).ok) return; } catch {}
    await sleep(125);
  }
  throw new Error('任务页面启动失败');
}

/** Start with one running task and a scrollable history, and intercept every NAS request. */
async function openPage(reducedMotion, { preview = false } = {}) {
  const page = await browser.newPage({ viewport: { width: 390, height: 720 }, reducedMotion });
  await page.addInitScript(() => localStorage.setItem('nfc_theme_mode', 'light'));
  page.on('pageerror', error => console.error(error));
  page.setDefaultTimeout(7000);
  const fixture = { complete: false, deleted: false, deletes: [] };
  await page.route(url => url.origin === base && url.pathname.startsWith('/api/'), async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (route.request().method() === 'DELETE' && pathname === '/api/tasks/' + editedId) {
      fixture.deletes.push(pathname);
      fixture.deleted = true;
      return route.fulfill({ json: { deleted: true, id: editedId } });
    }
    if (route.request().method() !== 'GET') return route.fulfill({ status: 405 });
    if (pathname === '/api/auth/me') return route.fulfill({ json: visualAdminFixture('task-completion') });
    if (pathname === '/api/settings') return route.fulfill({ json: visualSafeSettingsFixture() });
    const current = fixture.complete ? finished : organizer;
    if (pathname === '/api/tasks/' + editedId) return route.fulfill({ json: current });
    const records = fixture.deleted ? [] : [current];
    const items = pathname === '/api/tasks' ? (preview ? [...records, ...previewHistory] : [...older, ...records])
      .filter(item => !searchParams.has('status') || item.status === searchParams.get('status')) : [];
    return route.fulfill({ json: { items, total: items.length, page: 1, page_size: 50 } });
  });
  return { page, fixture };
}

/** Record the actual rendered state when a capture directory was requested. */
async function capture(page, name) {
  if (!screenshotDir) return;
  mkdirSync(screenshotDir, { recursive: true });
  await page.screenshot({ path: join(screenshotDir, name + '.png'), animations: 'disabled' });
}

/** A polled completion has a visible interim state before archiving the original selection. */
async function auditHandoff(reducedMotion) {
  const { page, fixture } = await openPage(reducedMotion);
  try {
    await page.goto(base + '/tasks');
    const active = page.locator('.nfc-task-mobile-live [data-task-row="' + editedId + '"]');
    const first = await active.elementHandle();
    assert.ok(first);
    const opener = active.getByRole('button', { name: /查看详情/ });
    const oldHistory = await page.locator('.nfc-task-mobile-history [data-task-row="700"]').elementHandle();
    assert.equal(await active.getByRole('progressbar').getAttribute('value'), '98');
    await opener.focus();
    fixture.complete = true;
    await page.waitForFunction(row => row.isConnected &&
      row.textContent.includes('已完成') && row.querySelector('progress')?.value === 100, first, { timeout: 5000 });
    assert.equal(await active.getByRole('progressbar').getAttribute('value'), '100');
    assert.match(await active.innerText(), /归入最近记录/);
    const archived = page.locator('.nfc-task-mobile-history [data-task-row]').first();
    await page.waitForFunction(id => document.querySelector('.nfc-task-mobile-history [data-task-row]')?.getAttribute('data-task-row') === id, editedId);
    assert.doesNotMatch(await archived.getAttribute('class'), /nfc-record-selected/);
    assert.equal(await oldHistory.evaluate(row => row.isConnected), true);
    assert.equal(await archived.getByRole('button', { name: /查看详情/ }).evaluate(node => node === document.activeElement), true);
    if (reducedMotion === 'reduce') assert.equal(await archived.evaluate(row => row.getAnimations().length), 0);
  } finally {
    await page.close();
  }
}

/** Confirmation returns to its exact launcher, and closing the sheet leaves the list in place. */
async function auditOverlays() {
  const { page, fixture } = await openPage('reduce');
  fixture.complete = true;
  try {
    await page.goto(base + '/tasks');
    const row = page.locator('[data-task-row="' + editedId + '"]');
    const entry = row.getByRole('button', { name: /查看详情/ });
    await entry.scrollIntoViewIfNeeded();
    const listScroll = await page.locator('main').evaluate(node => [node.scrollTop, window.scrollY]);
    assert.ok(listScroll.some(offset => offset > 0), 'The fixture must use a scrolled task list');
    await entry.click();
    const sheet = page.getByRole('dialog', { name: '任务详情' });
    const footer = sheet.locator('footer');
    const deleteRecord = sheet.getByRole('button', { name: '删除任务记录' });
    const confirm = page.getByRole('alertdialog', { name: '删除任务记录' });
    await deleteRecord.waitFor();
    assert.match(await sheet.innerText(), /90 \/ 90 项/);
    assert.equal(await sheet.getByText(directory, { exact: true }).isVisible(), true);
    assert.equal(await footer.getByRole('link', { name: '查看整理结果' }).isVisible(), true);
    const sheetRect = await sheet.boundingBox();
    const footerRect = await footer.boundingBox();
    assert.ok(sheetRect.y > 300 && sheetRect.y + sheetRect.height >= 718);
    await deleteRecord.click();
    await confirm.waitFor();
    assert.equal(await confirm.getByRole('button', { name: '取消' }).evaluate(node => node === document.activeElement), true);
    await sheet.waitFor({ state: 'hidden' });
    const confirmRect = await confirm.boundingBox();
    assert.ok(Math.abs(confirmRect.y + confirmRect.height / 2 - 360) < 3);
    assert.ok(confirmRect.x >= 16, JSON.stringify(await confirm.evaluate(node => ({
      width: getComputedStyle(node).width, minWidth: getComputedStyle(node).minWidth,
      maxWidth: getComputedStyle(node).maxWidth, boxSizing: getComputedStyle(node).boxSizing,
      rect: node.getBoundingClientRect().toJSON(),
    }))));
    await page.keyboard.press('Escape');
    await confirm.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.textContent === '删除任务记录');
    assert.deepEqual(await sheet.boundingBox(), sheetRect);
    assert.deepEqual(await footer.boundingBox(), footerRect);
    await deleteRecord.click();
    await confirm.getByRole('button', { name: '取消' }).click();
    await confirm.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.textContent === '删除任务记录');
    assert.deepEqual(fixture.deletes, []);
    await footer.getByRole('button', { name: '关闭', exact: true }).click();
    await sheet.waitFor({ state: 'hidden' });
    await page.waitForFunction(id => document.activeElement?.closest('[data-task-row]')?.getAttribute('data-task-row') === id, editedId);
    assert.match(await row.getAttribute('class'), /nfc-record-selected/);
    assert.deepEqual(await page.locator('main').evaluate(node => [node.scrollTop, window.scrollY]), listScroll);
    await entry.click();
    await deleteRecord.click();
    await confirm.getByRole('button', { name: '删除记录' }).click();
    await row.waitFor({ state: 'detached' });
    await sheet.waitFor({ state: 'hidden' });
    assert.deepEqual(fixture.deletes, ['/api/tasks/' + editedId]);
  } finally {
    await page.close();
  }
}

/** A filtered running list must never gain a row that no longer matches it. */
async function auditRunningFilter() {
  const { page, fixture } = await openPage('reduce');
  try {
    await page.goto(base + '/tasks?status=running');
    const row = page.locator('[data-task-row="' + editedId + '"]');
    await row.waitFor();
    fixture.complete = true;
    await row.waitFor({ state: 'detached' });
    assert.match(await page.locator('#nfc-task-queue').innerText(), /没有匹配的任务/);
    assert.equal(await page.locator('.nfc-task-mobile-history').count(), 0);
    assert.equal(new URL(page.url()).searchParams.get('status'), 'running');
  } finally {
    await page.close();
  }
}

/** Capture a short, realistic list while keeping screenshots out of the normal test run. */
async function capturePreview() {
  const { page, fixture } = await openPage('no-preference', { preview: true });
  try {
    await page.goto(base + '/tasks');
    const running = page.locator('[data-task-running][data-task-row="' + editedId + '"]');
    await running.waitFor();
    await capture(page, '03-01-running');
    fixture.complete = true;
    await page.locator('[data-task-finishing][data-task-row="' + editedId + '"]').waitFor();
    await capture(page, '03-02-completed-in-place');
    const entry = page.locator('.nfc-task-mobile-history [data-task-detail]').first();
    await page.waitForFunction(id => document.querySelector('.nfc-task-mobile-history [data-task-row]')?.getAttribute('data-task-row') === id, editedId);
    await capture(page, '03-03-recent-records');
    await entry.click();
    const sheet = page.getByRole('dialog', { name: '任务详情' });
    const deleteRecord = sheet.getByRole('button', { name: '删除任务记录' });
    await deleteRecord.waitFor();
    await capture(page, '05-01-mobile-task-detail');
    await deleteRecord.click();
    await page.getByRole('alertdialog', { name: '删除任务记录' }).waitFor();
    await capture(page, '05-02-mobile-delete-confirmation');
  } finally {
    await page.close();
  }
}

try {
  await ready();
  browser = await chromium.launch({ headless: true });
  await Promise.all([auditHandoff('no-preference'), auditHandoff('reduce'), auditOverlays(), auditRunningFilter()]);
  if (screenshotDir) await capturePreview();
  console.log('任务轮询归档、键盘焦点、移动端叠层和模拟删除验证通过');
} finally {
  await browser?.close();
  server.kill('SIGTERM');
}
