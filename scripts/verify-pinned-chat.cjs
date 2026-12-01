// E2E: prove the Qoder-style pinned question bar in the real app.
// Opens this workspace, selects a session with long answers, scrolls a prompt
// out of view, then asserts the summary bar appears, carries the prompt text,
// jumps back to the question on click, and hides again at the top.
// Screenshots of each state land in %TEMP%.
//
// Run: electron scripts/verify-pinned-chat.cjs
const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow } = require('electron');

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail });
  console.log(`[verify] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};
const TMP = app.getPath('temp');
const shot = (win, img, name) => {
  const file = path.join(TMP, `barang-${name}.png`);
  fs.writeFileSync(file, img.toPNG());
  return file;
};
// The pinned bar is synced from a scroll rAF; a hidden (headless) window
// throttles rAF, so this check runs against the real, visible window.
app.commandLine.appendSwitch('disable-background-timer-throttling');

app.whenReady().then(async () => {
  require('../electron/main/index.js');
  let win = null;
  for (let i = 0; i < 40 && !win; i++) {
    await new Promise((r) => setTimeout(r, 500));
    win = BrowserWindow.getAllWindows()[0] || null;
  }
  if (!win) { console.log('no window'); app.exit(1); return; }
  try {
    await win.webContents.executeJavaScript(`window.barang.app.openPath(${JSON.stringify(process.cwd())})`);
  } catch {}
  await new Promise((r) => setTimeout(r, 13000)); // server boot + session list

  const picked = await win.webContents.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const tabs = [...document.querySelectorAll('.sess-tab')];
    if (!tabs.length) return { ok: false, reason: 'no session tabs' };
    // Prefer sessions that hold a long conversation: click the last few until
    // the transcript is tall enough to scroll a prompt out of view.
    for (let i = tabs.length - 1; i >= 0 && i >= tabs.length - 6; i--) {
      tabs[i].click();
      await wait(1200);
      const list = document.querySelector('.chat-list');
      const users = list ? [...list.querySelectorAll('.msg.is-user')] : [];
      if (list && users.length && list.scrollHeight - list.clientHeight > list.clientHeight) {
        return { ok: true, sessions: tabs.length, users: users.length, tab: i };
      }
    }
    return { ok: false, reason: 'no scrollable session', sessions: tabs.length };
  })()`).catch((e) => ({ ok: false, reason: e.message }));
  check('a scrollable session opens', picked.ok === true, picked.reason || `${picked.users} prompts, ${picked.sessions} tabs`);
  if (!picked.ok) { app.exit(1); return; }

  // Scroll a question out of view: pick the last prompt with a long answer
  // beneath it so the transcript can actually push it above the top edge.
  const before = await win.webContents.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const list = document.querySelector('.chat-list');
    const ready = () => [...list.querySelectorAll('.msg.is-user')].length > 0;
    for (let i = 0; i < 40 && !ready(); i++) await wait(100);
    const rows = [...list.querySelectorAll('.msg.is-user')];
    let idx = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].offsetTop + 24 + list.clientHeight + 40 < list.scrollHeight) { idx = i; break; }
    }
    if (idx < 0) idx = rows.length - 1;
    const row = rows[idx];
    list.scrollTop = row.offsetTop + 24;
    // Two rAF ticks: one queues the scroll sync, one paints it.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await wait(250);
    const bar = document.querySelector('.chat-pinbar');
    const r = bar.getBoundingClientRect();
    const lr = list.getBoundingClientRect();
    return {
      idx,
      rowsLen: rows.length,
      on: bar.classList.contains('is-on'),
      text: (bar.querySelector('.pinbar-text')?.textContent || '').trim(),
      qtext: (row.dataset.qtext || '').trim(),
      barTop: Math.round(r.top - lr.top),
      barH: Math.round(r.height),
      barW: Math.round(r.width),
      listW: Math.round(lr.width),
      opacity: getComputedStyle(bar).opacity,
      clickable: getComputedStyle(bar).pointerEvents,
      tabIndex: bar.tabIndex,
      rowPosition: getComputedStyle(row).position,
      scrollTop: Math.round(list.scrollTop),
      rowTop: Math.round(row.offsetTop),
      panel: (() => { const p = document.querySelector('.agent-panel').getBoundingClientRect();
        return { x: Math.round(p.x), y: Math.round(p.y), width: Math.round(p.width), height: Math.round(p.height) }; })(),
      barAbs: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    };
  })()`).catch((e) => ({ err: e.message }));

  if (before.err) {
    check('pinned bar dom readable', false, before.err);
  } else {
    check('prompt scrolled out of view', before.on === true, `scrollTop=${before.scrollTop} rowTop=${before.rowTop}`);
    check('bar carries the prompt text', !!before.text && before.qtext.startsWith(before.text.slice(0, 24)),
      `"${(before.text || '').slice(0, 48)}"`);
    check('bar sits flush at the transcript top', before.barTop === 0 && before.barH >= 30 && before.barH <= 44,
      `top=${before.barTop} h=${before.barH}`);
    check('bar spans the transcript width', Math.abs(before.barW - before.listW) <= 1, `${before.barW}/${before.listW}`);
    check('bar is opaque + clickable when pinned', before.opacity === '1' && before.clickable === 'auto',
      `opacity=${before.opacity} pointer=${before.clickable}`);
    check('bar is keyboard reachable while pinned', before.tabIndex === 0);
    check('rows never stick (answer keeps the scrollport)', before.rowPosition !== 'sticky', before.rowPosition);
  }
  const full = await win.webContents.capturePage(before.panel);
  check('pinned screenshot', fs.existsSync(shot(win, full, 'pinned-bar')), path.join(TMP, 'barang-pinned-bar.png'));
  // 3x strip: the artifact used to eyeball the hairline, glyph and truncation.
  const strip = await win.webContents.capturePage({
    x: before.barAbs.x, y: before.barAbs.y, width: before.barAbs.width, height: before.barAbs.height + 8,
  });
  const strip3x = strip.resize({
    width: strip.getSize().width * 3, height: strip.getSize().height * 3, quality: 'best',
  });
  check('3x bar strip', fs.existsSync(shot(win, strip3x, 'pinned-bar-3x')), path.join(TMP, 'barang-pinned-bar-3x.png'));

  // Click the bar: it must scroll back to the question and flash it.
  const jumped = await win.webContents.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const list = document.querySelector('.chat-list');
    const bar = document.querySelector('.chat-pinbar');
    const targetQid = (() => {
      const rows = [...list.querySelectorAll('.msg.is-user')];
      // The bar pins the last prompt whose top scrolled above the viewport.
      return rows.filter((r) => r.offsetTop < list.scrollTop).pop()?.dataset.qid ?? '';
    })();
    bar.click();
    await wait(250);
    const flashed = document.querySelector('.msg.is-user.is-jump-target');
    const flashedEarly = !!flashed;
    // Let the smooth scroll settle before reading where we landed.
    let prev = -1, stable = 0;
    for (let i = 0; i < 80; i++) {
      await wait(50);
      const st = Math.round(list.scrollTop);
      if (st === prev) { if (++stable >= 4) break; } else { stable = 0; prev = st; }
    }
    const row = [...list.querySelectorAll('.msg.is-user')].find((r) => r.dataset.qid === targetQid);
    const rowTop = row ? Math.round(row.offsetTop) : null;
    return {
      on: bar.classList.contains('is-on'),
      flashedEarly,
      // The jump lands the prompt card at the top edge (a little air above it).
      landedOnQuestion: rowTop !== null && rowTop - list.scrollTop >= 0 && rowTop - list.scrollTop <= 24,
      targetQid,
      scrollTop: Math.round(list.scrollTop),
      rowTop,
    };
  })()`).catch((e) => ({ err: e.message }));

  if (jumped.err) {
    check('jump-to-question runnable', false, jumped.err);
  } else {
    check('click jumps back to the question', jumped.landedOnQuestion === true,
      `scrollTop=${jumped.scrollTop} rowTop=${jumped.rowTop}`);
    check('landed prompt flashes', jumped.flashedEarly === true);
    check('bar hides once the question is in view', jumped.on === false);
  }
  const afterShot = await win.webContents.capturePage(before.panel);
  check('jump screenshot', fs.existsSync(shot(win, afterShot, 'jump-back')), path.join(TMP, 'barang-jump-back.png'));

  // Back to the very top: the bar must stay hidden.
  const top = await win.webContents.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const list = document.querySelector('.chat-list');
    const bar = document.querySelector('.chat-pinbar');
    list.scrollTop = 0;
    await wait(400);
    return { on: bar.classList.contains('is-on'), opacity: getComputedStyle(bar).opacity, tabIndex: bar.tabIndex };
  })()`).catch((e) => ({ err: e.message }));
  check('bar stays hidden at the top of the transcript',
    top.err ? false : top.on === false && top.opacity === '0' && top.tabIndex === -1,
    top.err || `opacity=${top.opacity}`);

  const failed = results.filter((r) => !r.ok);
  console.log(`[verify] ${results.length - failed.length}/${results.length} passed`);
  await new Promise((r) => setTimeout(r, 200));
  app.exit(failed.length === 0 ? 0 : 1);
});
