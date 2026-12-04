#!/usr/bin/env node
// A guided tour of a simulated fleet (scripts/sim/fleet.mjs up): signs in to the hub in Chrome
// (playwright-core, no browser download) and captures the screens of the multi-machine work into
// <sim root>/shots, so a reviewer sees them without clicking around. Needs Google Chrome.
//
//   mise run sim-tour            (headless)
//   mise run sim-tour -- --show  (a visible window, slowed down: a demo)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(process.env.HOOKED_SIM_DIR || path.join(os.tmpdir(), 'hooked-sim'));
const S = JSON.parse(fs.readFileSync(path.join(ROOT, 'state.json'), 'utf8'));
const HUB = S.machines.hub.url;
const OUT = path.join(ROOT, 'shots');
const show = process.argv.includes('--show');
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: !show, slowMo: show ? 400 : 0 });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`));

async function shot(name, url, prep) {
  await page.goto(HUB + url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  if (prep) await prep();
  const file = path.join(OUT, `${name}.png`);
  await page.screenshot({ path: file });
  console.log(`captured ${name.padEnd(18)} ${url}`);
}

// Sign in (auth "login").
await page.goto(HUB + '/login', { waitUntil: 'networkidle' });
await page.fill('input[type="password"]', S.machines.hub.password);
await page.keyboard.press('Enter');
await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15_000 });

await shot('01-deck', '/');
await shot('02-machines', '/machines');
await shot('03-remote-session', `/session/${S.machines.laptop.sessions[0].id}`);
await shot('04-new-session', '/new');
await shot('05-new-on-laptop', '/new?node=laptop');
await shot('06-workspaces', '/machines/workspaces');
await shot('07-new-workspace', '/machines/workspaces?new=1');
await shot('08-access', '/settings#pset-access', async () => {
  await page.locator('text=Pair a device').first().scrollIntoViewIfNeeded().catch(() => {});
});

await browser.close();
console.log(`\n${OUT}`);
if (errors.length) { console.log('\nPage errors:'); for (const e of errors) console.log('  ' + e); process.exit(1); }
