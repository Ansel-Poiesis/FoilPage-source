// Copyright (c) 2026 Ansel
// SPDX-License-Identifier: MPL-2.0
// Settings -> Startup local service & resource curbing UI, i18n, and responsive checks.
import assert from 'node:assert/strict';
import {before, after, test} from 'node:test';
import {chromium} from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import installMock from './ui_fixture.cjs';

const root = path.resolve(import.meta.dirname, '..');
const shots = path.join(root, '.ui-audit', 'resource-curb');
let browser;

before(async () => {
  fs.mkdirSync(shots, {recursive: true});
  browser = await chromium.launch({headless: true});
});

after(async () => {
  await browser?.close();
});

async function openStartup(options = {}, size = {width: 1280, height: 800}) {
  const page = await browser.newPage({viewport: size, reducedMotion: 'reduce'});
  page.setDefaultTimeout(5000);
  page.errors = [];
  page.on('pageerror', err => page.errors.push(err.message));
  await page.addInitScript(installMock, options);
  await page.goto(pathToFileURL(path.join(root, 'app/webview_ui/index.html')).href, {waitUntil: 'domcontentloaded', timeout: 30000});
  await page.waitForSelector('.nav-row[aria-current=page]');
  await page.locator('[data-page=settings]').click();
  await page.locator('.sitem[data-section=startup]').click();
  await page.waitForSelector('#resourceCurbLabel');
  return page;
}

test('settings startup resource curb controls save preferences, curb, arm window, and wake', async () => {
  const page = await openStartup({settings: {theme: 'dark', font_scale: 1.15}});
  try {
    const pane = page.locator('#settingsPane');
    assert.equal(await pane.getByRole('heading', {name: '本地服务与资源收束', exact: true}).isVisible(), true);
    assert.equal(await page.locator('#resourceCurbLabel').innerText(), '正常待命');
    assert.match(await page.locator('#resourceCurbSummary').innerText(), /空闲 15 分钟后自动收束/);
    assert.equal(await page.locator('#resourceWakeBtn').isHidden(), true);
    assert.equal(await page.locator('#resourceWindowCancelBtn').isHidden(), true);

    // Save idle timeout & curb scope.
    const idleSelect = page.locator('#idleCurbMinutesSelect');
    await idleSelect.selectOption('30');
    await page.waitForFunction(() => AppState.settings.idle_curb_minutes === 30);
    await page.waitForFunction(() => /空闲 30 分钟后自动收束/.test(document.querySelector('#resourceCurbSummary')?.textContent || ''));

    const modeSelect = page.locator('#idleCurbModeSelect');
    await modeSelect.selectOption('deep');
    await page.waitForFunction(() => AppState.settings.idle_curb_mode === 'deep');

    // Arm a 30-minute active window.
    await page.locator('#resourceWindow30Btn').click();
    await page.waitForFunction(() => document.querySelector('#resourceCurbLabel')?.textContent === '限时运行中');
    assert.equal(await page.locator('#resourceWindow30Btn').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#resourceWindowCancelBtn').isVisible(), true);

    // Capture desktop dark screenshot in timed-window state.
    await page.locator('#resourceCurbLabel').scrollIntoViewIfNeeded();
    await page.screenshot({path: path.join(shots, 'startup-resource-curb-dark-1280.png')});

    // Cancel timed window.
    await page.locator('#resourceWindowCancelBtn').click();
    await page.waitForFunction(() => document.querySelector('#resourceCurbLabel')?.textContent === '正常待命');
    assert.equal(await page.locator('#resourceWindowCancelBtn').isHidden(), true);

    // Curb immediately (deep mode selected above).
    await page.locator('#resourceCurbNowBtn').click();
    await page.waitForFunction(() => document.querySelector('#resourceCurbLabel')?.textContent === '已深度收束');
    assert.equal(await page.locator('#resourceCurbNowBtn').isDisabled(), true);
    assert.equal(await page.locator('#resourceWakeBtn').isVisible(), true);

    // Wake local services.
    await page.locator('#resourceWakeBtn').click();
    await page.waitForFunction(() => document.querySelector('#resourceCurbLabel')?.textContent === '正常待命');
    assert.equal(await page.locator('#resourceCurbNowBtn').isDisabled(), false);
    assert.equal(await page.locator('#resourceWakeBtn').isHidden(), true);

    // Switch to English and verify full localization of the new group.
    await page.evaluate(() => Settings.save({ui_language: 'en'}, false));
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    const groupText = await pane.locator('.set-group').nth(1).innerText();
    assert.match(groupText, /Local services & resource curbing/);
    assert.match(groupText, /Active standby/);
    assert.match(groupText, /Auto-curb when idle/);
    assert.match(groupText, /Timed active window/);
    assert.equal(/[\u4e00-\u9fff]/.test(groupText), false, `Unexpected Chinese text in EN mode: ${groupText}`);

    assert.deepEqual(page.errors, []);
  } finally {
    await page.close();
  }
});

for (const cfg of [
  {theme: 'paper', width: 1280, scale: 1.15, shot: 'startup-resource-curb-paper-1280.png'},
  {theme: 'dark', width: 560, scale: 1.3, shot: 'startup-resource-curb-dark-560.png'},
  {theme: 'paper', width: 560, scale: 1.3, shot: 'startup-resource-curb-paper-560.png'},
]) {
  test(`settings startup resource curb fits without horizontal overflow (${cfg.theme} ${cfg.width}px scale ${cfg.scale})`, async () => {
    const page = await openStartup(
      {settings: {theme: cfg.theme, font_scale: cfg.scale}},
      {width: cfg.width, height: 800},
    );
    try {
      await page.locator('#resourceCurbNowBtn').click();
      await page.waitForFunction(() => document.querySelector('#resourceCurbLabel')?.textContent === '已收束占用');
      await page.locator('#resourceCurbLabel').scrollIntoViewIfNeeded();
      await page.screenshot({path: path.join(shots, cfg.shot)});

      const overflow = await page.evaluate(() => {
        const pane = document.getElementById('settingsPane');
        return {
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          paneOverflow: pane ? pane.scrollWidth - pane.clientWidth : 0,
        };
      });
      assert.ok(overflow.docOverflow <= 1, `document horizontal overflow: ${JSON.stringify(overflow)}`);
      assert.ok(overflow.paneOverflow <= 1, `settingsPane horizontal overflow: ${JSON.stringify(overflow)}`);
      assert.deepEqual(page.errors, []);
    } finally {
      await page.close();
    }
  });
}
