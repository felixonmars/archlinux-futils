'use strict';

// Run with Playwright and Chromium; Ruby serves the real routes with isolated
// recordings and a fake input bridge. No Codex process or package build is run.
const {chromium} = require(process.argv[2] || 'playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const http = require('node:http');
const {gunzipSync} = require('node:zlib');

(async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-browser-'));
  const id = 'a'.repeat(24);
  const recording = path.join(directory, 'codex', id);
  fs.mkdirSync(recording, {recursive: true});
  let state = {status: 'exited', activity: null};
  function setState(next) {
    state = {...state, ...next};
    fs.writeFileSync(path.join(directory, 'state.new'), JSON.stringify(state));
    fs.renameSync(path.join(directory, 'state.new'), path.join(directory, 'fixture.json'));
  }
  setState({});
  fs.writeFileSync(path.join(recording, 'output'), '');
  fs.writeFileSync(path.join(recording, 'frames'), '');
  fs.writeFileSync(path.join(recording, 'status.json'), '{}');
  function resize(cols, rows) {
    fs.appendFileSync(path.join(recording, 'frames'), JSON.stringify({cols, rows}) + '\n');
  }
  function output(text) {
    const bytes = Buffer.from(text);
    let offset = fs.statSync(path.join(recording, 'output')).size;
    fs.appendFileSync(path.join(recording, 'output'), bytes);
    for (let i = 0; i < bytes.length; i += 65536) {
      const length = Math.min(65536, bytes.length - i);
      offset += length;
      fs.appendFileSync(path.join(recording, 'frames'), JSON.stringify({offset, bytes: length}) + '\n');
    }
  }
  resize(110, 40);
  for (let i = 0; i < 600; i++) output(`\x1b[${i % 2 ? 31 : 32}mhistory ${i} ${'wrapped '.repeat(i % 20)}\x1b[0m\r\n`);
  output('\x1b[38;1Hworking…\x1b[K'.repeat(70000));
  const idle = '\x1b[?2026h\x1b[39m\x1b[49m\x1b[0m\x1b[38;3H\x1b[?25h\x1b[?2026l';
  output((idle + '\x1b]2;working\x07').repeat(12000));
  output('\x1b]2;cancelled\x18visible\x07\x1b]0;cancelled\x1avisible\x07');
  output('\x1b]2;cancelled\x1b[1Avisible\x07');
  resize(87, 39);
  output(idle.repeat(2));
  output('\x1b[8;5Hsaved\x1b7\x1b[2;35r\x1b[12;4Hactive\x1b[?25l\x1b[6n\x1b[33');

  const server = spawn('ruby', ['-e', `
    ENV['ARCHRISCV_BUILDD_STATE_DIR'] = ARGV.fetch(1)
    load ARGV.fetch(0)
    directory = ARGV.fetch(1)
    id = 'a' * 24
    manager = BuildManager.allocate
    write_state = ->(changes) do
      target = File.join(directory, 'fixture.json')
      state = JSON.parse(File.read(target)).merge(changes)
      File.write("#{target}.new", JSON.generate(state))
      File.rename("#{target}.new", target)
    end
    manager.define_singleton_method(:codex_sessions) do
      state = JSON.parse(File.read(File.join(directory, 'fixture.json')))
      entry = CodexSession.new(id: id, build_id: 'fixture', pkgbase: 'fixture', status: state.fetch('status'),
        rebuild: state.fetch('rebuild', true), rebuild_with_overlay: state.fetch('rebuild_with_overlay', true),
        stop_requested: state.fetch('stop_requested', false), exit_status: state['status'] == 'running' ? nil : 0)
      entry.activity = state['activity']
      [entry]
    end
    manager.define_singleton_method(:set_codex_rebuild) do |_id, rebuild:, rebuild_with_overlay: true|
      write_state.call('rebuild' => rebuild, 'rebuild_with_overlay' => rebuild_with_overlay)
    end
    manager.define_singleton_method(:stop_codex) do |_id, rebuild: false, rebuild_with_overlay: true|
      write_state.call('status' => 'stopped', 'rebuild' => rebuild,
        'rebuild_with_overlay' => rebuild_with_overlay, 'stop_requested' => true)
    end
    manager.define_singleton_method(:codex_input) do |_id, message|
      target = File.join(directory, 'codex', id)
      if message['action'] == 'resize'
        File.open(File.join(target, 'frames'), 'a') { |f| f.puts(JSON.generate(message.slice('cols', 'rows'))) }
      else
        File.open(File.join(directory, 'input'), 'a') { |f| f.puts(JSON.generate(message)) }
      end
    end
    auth = GitHubAuth.new(editors: 'tester', public_url: 'http://localhost/buildd/')
    auth.define_singleton_method(:session) { |_| {login: 'tester', csrf: 'test'} }
    app = WebApp.new(manager, auth: auth)
    server = WEBrick::HTTPServer.new(BindAddress: '127.0.0.1', Port: 0, AccessLog: [], Logger: WEBrick::Log.new(File::NULL))
    auth.instance_variable_set(:@origin, "http://127.0.0.1:#{server.listeners.first.addr[1]}")
    server.mount_proc('/') do |req, res|
      if req.path == '/buildd/'
        res['Content-Type'] = 'text/html'
        res.body = '<h1>Build dashboard</h1>'
      else
        req.instance_variable_set(:@path, req.path.sub(%r{\\A/buildd}, ''))
        app.call(req, res)
      end
    end
    trap('TERM') { Thread.new { server.shutdown } }
    STDOUT.sync = true
    puts server.listeners.first.addr[1]
    server.start
  `, path.resolve(__dirname, '../archriscv-buildd'), directory], {stdio: ['ignore', 'pipe', 'inherit']});
  let browser;
  try {
    const port = await new Promise((resolve, reject) => {
      server.stdout.once('data', data => resolve(Number(data.toString().trim())));
      server.once('exit', code => reject(new Error(`Ruby fixture exited: ${code}`)));
    });
    browser = await chromium.launch({executablePath: '/usr/bin/chromium', headless: true});
    const page = await browser.newPage({viewport: {width: 1280, height: 1000}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://cdnjs.snrat.com/**', route => route.abort());
    await page.addInitScript(() => {
      let constructor;
      Object.defineProperty(window, 'Terminal', {
        get: () => constructor,
        set: value => { constructor = class extends value { constructor(options) { super(options); window.testTerminal ||= this; } }; }
      });
    });
    const url = `http://127.0.0.1:${port}/buildd/codex/${id}`;
    async function ready() {
      await page.waitForFunction(() => document.querySelector('#codex-terminal')?.getAttribute('aria-busy') === 'false');
      assert.equal(await page.locator('#codex-error').textContent(), '');
    }
    const policyLabels = {
      default: 'Default: rebuild with overlay branch on exit',
      noRebuild: 'On exit: no rebuild'
    };
    const stopActionLabels = [
      'Stop and rebuild without overlay branch',
      "Stop and don't rebuild"
    ];
    async function verifyCodexActions(label, expectedPolicy, expectedButtons) {
      assert.equal((await page.locator('.codex-policy-tag').textContent()).trim(), expectedPolicy, label);
      const buttons = page.locator('.codex-actions button');
      assert.deepEqual(await buttons.allTextContents(), expectedButtons, label);
      assert.equal(await page.locator('.codex-actions button:enabled').count(), expectedButtons.length, label);
      assert.equal(await page.locator('.codex-actions form[action$="/rebuild"]').count(),
        expectedButtons.includes('Use overlay rebuild on exit') ? 1 : 0, label);
      assert.equal(await page.locator('.codex-page input[type="checkbox"]').count(), 0, label);
      const layout = await page.evaluate(() => {
        const actions = document.querySelector('.codex-actions');
        const controls = [...actions.querySelectorAll('button, .codex-policy-tag')];
        const actionRect = actions.getBoundingClientRect();
        const rects = controls.map(control => control.getBoundingClientRect());
        const overlaps = rects.some((left, index) => rects.slice(index + 1).some(right =>
          left.left < right.right - 1 && right.left < left.right - 1 &&
          left.top < right.bottom - 1 && right.top < left.bottom - 1));
        const terminal = document.querySelector('#codex-terminal').getBoundingClientRect();
        return {
          inDetails: Boolean(actions.closest('details')),
          visible: rects.every(rect => rect.width > 0 && rect.height > 0),
          contained: rects.every(rect => rect.left >= actionRect.left - 1 && rect.right <= actionRect.right + 1),
          textFits: controls.every(control => control.scrollWidth <= control.clientWidth + 2 &&
            control.scrollHeight <= control.clientHeight + 2),
          overlaps,
          horizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          clearOfTerminal: Math.max(...rects.map(rect => rect.bottom)) <= terminal.top + 1,
          terminalHeight: terminal.height
        };
      });
      assert.equal(layout.inDetails, false, `${label}: actions must be visible outside Options`);
      assert.equal(layout.visible, true, `${label}: actions must be visible`);
      assert.equal(layout.contained, true, `${label}: actions must remain inside their row`);
      assert.equal(layout.textFits, true, `${label}: action labels must not clip`);
      assert.equal(layout.overlaps, false, `${label}: actions must not overlap`);
      assert.equal(layout.horizontalOverflow, false, `${label}: page must not overflow horizontally`);
      assert.equal(layout.clearOfTerminal, true, `${label}: actions must not cover the terminal`);
      assert.ok(layout.terminalHeight >= 240, `${label}: terminal must remain usable (${layout.terminalHeight}px)`);
    }
    // Build the reference from original bytes at resize boundaries, independently
    // of the server's chunking/coalescing and the browser's streamed NDJSON parser.
    async function compare() {
      const bytes = fs.readFileSync(path.join(recording, 'output'));
      let offset = 0;
      let end = 0;
      const events = [];
      const journal = path.join(recording, 'frames');
      if (fs.existsSync(journal)) {
        for (const line of fs.readFileSync(journal, 'utf8').trim().split('\n')) {
          const event = JSON.parse(line);
          if (event.cols) {
            if (end > offset) events.push({data: bytes.subarray(offset, end).toString('base64')});
            offset = end;
            events.push(event);
          } else end = event.offset;
        }
        if (end > offset) events.push({data: bytes.subarray(offset, end).toString('base64')});
      } else {
        events.push(await page.evaluate(() => ({cols: window.testTerminal.cols, rows: window.testTerminal.rows})));
        events.push({data: bytes.toString('base64')});
      }
      await page.evaluate(async events => {
        const reference = new Terminal({cols: 100, rows: 30, scrollback: 100000});
        for (const event of events) {
          if (event.cols) reference.resize(event.cols, event.rows);
          else await new Promise(resolve => reference.write(Uint8Array.from(atob(event.data), c => c.charCodeAt(0)), resolve));
        }
        function contents(terminal) {
          const buffer = terminal.buffer.normal;
          return {cols: terminal.cols, rows: terminal.rows, x: buffer.cursorX, y: buffer.cursorY,
            lines: Array.from({length: buffer.length}, (_, y) => {
              const line = buffer.getLine(y);
              return [line.isWrapped, line.translateToString(true), Array.from({length: terminal.cols}, (_, x) => {
                const cell = line.getCell(x);
                return [cell.getChars(), cell.getWidth(), cell.getFgColor(), cell.getBgColor(), cell.isBold()];
              })];
            })};
        }
        window.expectedTerminal = JSON.stringify(contents(reference));
        window.terminalContents = contents;
        reference.dispose();
      }, events);
      await page.waitForFunction(() => JSON.stringify(window.terminalContents(window.testTerminal)) === window.expectedTerminal);
    }
    let started = performance.now();
    await page.goto(url);
    await ready();
    assert.equal((await page.locator('.codex-policy-tag').textContent()).trim(), policyLabels.default);
    assert.equal(await page.locator('.codex-actions button:disabled').count(), stopActionLabels.length);
    assert.equal(await page.locator('.codex-actions form[action$="/rebuild"]').count(), 0);
    const touchPolicy = await page.evaluate(() => {
      const terminal = document.querySelector('#codex-terminal');
      const viewport = terminal.querySelector('.xterm-viewport');
      return {
        body: getComputedStyle(document.body).overscrollBehaviorY,
        page: getComputedStyle(document.querySelector('.codex-page')).overscrollBehavior,
        terminal: getComputedStyle(terminal).overscrollBehavior,
        viewport: getComputedStyle(viewport).overscrollBehaviorY,
        touchAction: getComputedStyle(viewport).touchAction
      };
    });
    assert.deepEqual(touchPolicy, {
      body: 'none', page: 'contain', terminal: 'contain', viewport: 'contain', touchAction: 'pan-y'
    });
    console.log(`Synthetic ${fs.statSync(path.join(recording, 'output')).size}-byte replay: ${Math.round(performance.now() - started)} ms including page/CDN loading`);
    await compare();
    assert.equal(await page.evaluate(() => window.testTerminal.buffer.active.viewportY === window.testTerminal.buffer.active.baseY), true);
    await page.evaluate(() => window.testTerminal.scrollToTop());
    assert.equal(await page.evaluate(() => window.testTerminal.buffer.active.viewportY), 0);
    assert.equal(page.url(), url, 'historical logs stay open while scrolling');
    let resumeCursor = 0;
    await page.route('**/recording?*', async route => {
      await page.unroute('**/recording?*');
      const response = await route.fetch();
      const first = (await response.text()).split('\n')[0];
      assert.equal(JSON.parse(first).more, true);
      resumeCursor = JSON.parse(first).cursor;
      await route.fulfill({status: 200, contentType: 'application/x-ndjson', body: first + '\n'});
    });
    const resumed = page.waitForRequest(request => request.url().includes('/recording?cursor=') &&
      Number(new URL(request.url()).searchParams.get('cursor')) > 0);
    await page.reload();
    assert.equal(Number(new URL((await resumed).url()).searchParams.get('cursor')), resumeCursor);
    await ready();
    await compare();

    // Exercise the decoder used by browsers without Uint8Array.fromBase64.
    await page.addInitScript(() => { Uint8Array.fromBase64 = undefined; });
    await page.reload();
    await ready();
    await compare();

    setState({status: 'running', activity: 'working'});
    await page.reload();
    await ready();
    await page.waitForFunction(() => window.testTerminal.cols !== 87);
    await compare();
    await verifyCodexActions('desktop', policyLabels.default, stopActionLabels);
    assert.equal(fs.existsSync(path.join(directory, 'input')), false, 'recorded cursor queries must not be sent back to Codex');
    output('m\x1b8continued\x1b[0m\r\n');
    output(Buffer.from([0xe4, 0xb8]));
    await compare();
    output(Buffer.from([0xad]));
    output('\x1b]2;unfinished');
    await compare();
    output('\x07\x1b[6n');
    await page.waitForFunction(() => document.querySelector('#codex-error').textContent === '');
    await compare();
    await page.waitForTimeout(100);
    assert.match(fs.readFileSync(path.join(directory, 'input'), 'utf8'), /data/);
    fs.rmSync(path.join(directory, 'input'), {force: true});
    let inputRequests = 0;
    await page.route('**/input', async route => {
      inputRequests++;
      await new Promise(resolve => setTimeout(resolve, 120));
      await route.continue();
    });
    let frameRequests = 0;
    const countFrames = request => {
      if (request.url().includes('/frames?')) frameRequests++;
    };
    page.on('request', countFrames);
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type('slow input', {delay: 40});
    await page.waitForTimeout(800);
    const input = fs.readFileSync(path.join(directory, 'input'), 'utf8').trim().split('\n').map(line => Buffer.from(JSON.parse(line).data, 'base64').toString()).join('');
    assert.match(input, /slow input/);
    console.log(`Slow input: ${inputRequests} POSTs, ${frameRequests} frame polls`);
    assert.ok(inputRequests <= 5, `coalesced slow input into ${inputRequests} requests`);
    assert.ok(frameRequests >= 6, `interactive polling made ${frameRequests} frame requests`);
    page.off('request', countFrames);
    await page.unroute('**/input');
    await page.setViewportSize({width: 390, height: 844});
    await page.waitForFunction(() => {
      const button = document.querySelector('#codex-ctrl-d');
      return button.getClientRects().length > 0 && !button.disabled;
    });
    await verifyCodexActions('390px mobile', policyLabels.default, stopActionLabels);
    await page.setViewportSize({width: 320, height: 720});
    await verifyCodexActions('320px mobile', policyLabels.default, stopActionLabels);
    await page.setViewportSize({width: 390, height: 844});
    fs.rmSync(path.join(directory, 'input'), {force: true});
    await page.locator('#codex-ctrl-d').click();
    await page.waitForTimeout(150);
    const ctrlDInput = fs.readFileSync(path.join(directory, 'input'), 'utf8').trim().split('\n').map(line => Buffer.from(JSON.parse(line).data, 'base64').toString()).join('');
    assert.equal(ctrlDInput, '\x04');
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')), true);
    await page.setViewportSize({width: 1280, height: 1000});

    setState({activity: 'waiting_for_input'});
    await page.waitForFunction(() => document.querySelector('#codex-status').textContent.includes('waiting for input'));
    setState({activity: 'working'});
    await page.waitForFunction(() => document.querySelector('#codex-status').textContent.includes('working'));
    await page.route('**/frames?*', async route => { await page.unroute('**/frames?*'); await route.fulfill({status: 503, body: 'unavailable'}); });
    await page.waitForResponse(response => response.url().includes('/frames?') && response.status() === 503);
    assert.equal(page.url(), url);
    await page.waitForFunction(() => document.querySelector('#codex-error').textContent === '');
    await page.setViewportSize({width: 1000, height: 750});
    await page.reload();
    await ready();
    await compare();
    for (const status of ['exited', 'stopped', 'failed', 'interrupted']) {
      setState({status, activity: null});
      await page.waitForURL('**/buildd/');
      await page.goto(url);
      await ready();
      await compare();
      assert.equal(page.url(), url);
      setState({status: 'running', activity: 'working'});
      await page.reload();
      await ready();
    }
    await page.route('**/recording?*', async route => {
      setState({status: 'exited', activity: null});
      await page.unroute('**/recording?*');
      await route.continue();
    });
    await page.reload();
    await page.waitForURL('**/buildd/');
    setState({status: 'running', activity: 'working'});
    await page.goto(url);
    await ready();
    await page.route('**/frames?*', route => route.fulfill({status: 403, body: 'expired'}));
    await page.waitForFunction(() => document.querySelector('#codex-error').textContent.includes('Session expired'));
    assert.equal(page.url(), url);
    await page.unroute('**/frames?*');
    setState({status: 'exited', activity: null});
    fs.renameSync(path.join(recording, 'frames'), path.join(recording, 'frames.saved'));
    await page.goto(url);
    await ready();
    await compare();
    fs.renameSync(path.join(recording, 'frames.saved'), path.join(recording, 'frames'));

    if (process.argv[3]) {
      for (const name of ['output', 'frames']) fs.copyFileSync(path.join(process.argv[3], name), path.join(recording, name));
      const wire = await new Promise((resolve, reject) => {
        http.get(`${url}/recording`, {headers: {'Accept-Encoding': 'gzip'}}, response => {
          const chunks = [];
          response.on('data', chunk => chunks.push(chunk));
          response.on('end', () => resolve({headers: response.headers, bytes: Buffer.concat(chunks)}));
          response.on('error', reject);
        }).on('error', reject);
      });
      assert.equal(wire.headers['content-encoding'], 'gzip');
      const payload = gunzipSync(wire.bytes).toString();
      const batches = payload.trim().split('\n').map(line => JSON.parse(line));
      const replayBytes = batches.flatMap(batch => batch.events).reduce((total, event) =>
        total + (event.data ? Buffer.from(event.data, 'base64').length : 0), 0);
      console.log(`Recording transfer: ${wire.bytes.length} compressed bytes; ${replayBytes} terminal bytes in ${batches.length} batches`);
      let requests = 0;
      page.on('request', request => { if (request.url().includes('/recording?')) requests++; });
      started = performance.now();
      await page.goto(url);
      await ready();
      const elapsed = Math.round(performance.now() - started);
      assert.equal(requests, 1);
      await compare();
      console.log(`Captured ${fs.statSync(path.join(recording, 'output')).size}-byte replay: ${elapsed} ms, one recording request, exact screen/cursor/colors`);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', {rate: 4});
      started = performance.now();
      await page.reload();
      await ready();
      console.log(`Captured replay with 4x CPU slowdown: ${Math.round(performance.now() - started)} ms`);
      await cdp.send('Emulation.setCPUThrottlingRate', {rate: 1});
      await cdp.detach();
      await compare();
    }
    setState({status: 'running', activity: 'working', rebuild: true, rebuild_with_overlay: true, stop_requested: false});
    await page.goto(url);
    await ready();
    await verifyCodexActions('default action policy', policyLabels.default, stopActionLabels);
    const isAction = (request, action) => request.method() === 'POST' &&
      new URL(request.url()).pathname === `/buildd/codex/${id}/${action}`;
    const dialogMessages = [];

    setState({status: 'running', activity: 'working', rebuild: false});
    await page.reload();
    await ready();
    await verifyCodexActions('restore action', policyLabels.noRebuild,
      ['Use overlay rebuild on exit', ...stopActionLabels]);
    await page.setViewportSize({width: 390, height: 844});
    await verifyCodexActions('restore action 390px', policyLabels.noRebuild,
      ['Use overlay rebuild on exit', ...stopActionLabels]);
    await page.setViewportSize({width: 320, height: 720});
    await verifyCodexActions('restore action 320px', policyLabels.noRebuild,
      ['Use overlay rebuild on exit', ...stopActionLabels]);
    await page.setViewportSize({width: 1280, height: 1000});
    let actionRequest = page.waitForRequest(request => isAction(request, 'rebuild'));
    await page.getByRole('button', {name: 'Use overlay rebuild on exit', exact: true}).click();
    await actionRequest;
    await ready();
    await verifyCodexActions('restored default', policyLabels.default, stopActionLabels);

    page.once('dialog', dialog => {
      dialogMessages.push(dialog.message());
      dialog.accept();
    });
    actionRequest = page.waitForRequest(request => isAction(request, 'stop-rebuild'));
    await page.getByRole('button', {name: stopActionLabels[0], exact: true}).click();
    await actionRequest;
    await page.waitForURL('**/buildd/');
    assert.equal(dialogMessages.pop(), 'Stop Codex and rebuild without the overlay branch?');
    setState({status: 'running', activity: 'working', rebuild: true, rebuild_with_overlay: true, stop_requested: false});
    await page.goto(url);
    await ready();

    page.once('dialog', dialog => {
      dialogMessages.push(dialog.message());
      dialog.accept();
    });
    actionRequest = page.waitForRequest(request => isAction(request, 'stop'));
    await page.getByRole('button', {name: stopActionLabels[1], exact: true}).click();
    await actionRequest;
    await page.waitForURL('**/buildd/');
    assert.equal(dialogMessages.pop(), 'Stop Codex without scheduling a rebuild?');
    assert.deepEqual(errors, []);
    console.log('Chromium: replay, historical geometry, colors, cursor, saved cursor/margins, split UTF-8/CSI/OSC, scrollback, input, reconnect, direct actions, labels, exit races, legacy output, and HTTP/auth failures passed.');
  } finally {
    await browser?.close();
    const exited = new Promise(resolve => server.once('exit', resolve));
    server.kill('SIGTERM');
    await exited;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
