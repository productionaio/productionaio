/**
 * Smoke tests for MonitorReceiver.jsx.
 *
 * This repo has no React test harness — no jest, no vitest, no
 * @testing-library — and the brief for this change was not to add npm
 * dependencies. So rather than skip renderer coverage entirely, these tests
 * load the component the *same way the app does*: transpiled by the repo's own
 * vendored `src/vendor/babel.min.js`, evaluated as a script that assigns
 * globals. Everything else is Node's built-in test runner and `vm`.
 *
 * That covers what a smoke test is actually for here — the file parses under
 * the exact Babel the app ships, it registers what index.html expects, and the
 * pure helpers behave — without pulling in jsdom to render hooks. Full
 * interaction coverage needs a real harness; see the README's follow-ups.
 *
 * Run:  node --test src/components/audio/__tests__/
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const COMPONENT = path.join(REPO_ROOT, 'src', 'components', 'audio', 'MonitorReceiver.jsx');
const BABEL = path.join(REPO_ROOT, 'src', 'vendor', 'babel.min.js');

/** Load the component into a fresh sandbox, exactly as index.html would. */
function loadComponent(windowExtras = {}) {
    // eslint-disable-next-line import/no-dynamic-require, global-require
    const Babel = require(BABEL);
    const source = fs.readFileSync(COMPONENT, 'utf8');
    const { code } = Babel.transform(source, { presets: ['react'] });

    const windowStub = Object.assign({}, windowExtras);
    const sandbox = {
        window: windowStub,
        // Only the hook factories are touched at module scope (they are not —
        // but a typo that moved a hook call out of the component would show
        // up here rather than at runtime in front of an operator).
        React: {
            useState: () => [undefined, () => {}],
            useRef: () => ({ current: null }),
            useEffect: () => {},
            useCallback: (fn) => fn,
            createElement: () => ({}),
        },
        navigator: { mediaDevices: { enumerateDevices: async () => [] } },
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        MediaStream: function MediaStream() {},
        RTCPeerConnection: function RTCPeerConnection() {},
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, { filename: 'MonitorReceiver.jsx' });
    return windowStub;
}

// ─── Load ────────────────────────────────────────────────────────────
test('the component transpiles under the app\'s own vendored Babel', () => {
    assert.doesNotThrow(() => loadComponent());
});

test('it registers the globals index.html relies on', () => {
    const w = loadComponent();
    assert.strictEqual(typeof w.MonitorReceiver, 'function');
    assert.strictEqual(w.MonitorReceiver.name, 'MonitorReceiver');
    assert.strictEqual(typeof w.isLikelyBluetooth, 'function');
    assert.strictEqual(typeof w.monitorDefaultIceServers, 'function');
    assert.strictEqual(typeof w.waitForIceGathering, 'function');
    assert.strictEqual(typeof w.MONITOR_DEFAULTS, 'object');
});

// ─── Tuning constants ────────────────────────────────────────────────
test('the stability/latency slider spans 10-400 ms with a default inside it', () => {
    const { MONITOR_DEFAULTS: d } = loadComponent();
    assert.strictEqual(d.MIN_DELAY_MS, 10);
    assert.strictEqual(d.MAX_DELAY_MS, 400);
    assert.ok(d.DEFAULT_DELAY_MS >= d.MIN_DELAY_MS && d.DEFAULT_DELAY_MS <= d.MAX_DELAY_MS);
    // The doc's expected typical end-to-end budget is 120-250 ms; starting the
    // operator at the low end of that is the useful default.
    assert.ok(d.DEFAULT_DELAY_MS <= 250);
});

test('reconnect backoff rises and is capped at 5 s', () => {
    const { MONITOR_DEFAULTS: d } = loadComponent();
    assert.ok(Array.isArray(d.BACKOFF_MS) && d.BACKOFF_MS.length > 1);
    for (let i = 1; i < d.BACKOFF_MS.length; i += 1) {
        assert.ok(d.BACKOFF_MS[i] >= d.BACKOFF_MS[i - 1], 'backoff must be non-decreasing');
    }
    assert.strictEqual(Math.max(...d.BACKOFF_MS), 5000);
});

test('ICE gathering cannot hang past the backend command timeout', () => {
    const { MONITOR_DEFAULTS: d } = loadComponent();
    // main.js rejects a command after 15 s; the offer has to be sent well
    // before that or the operator sees a timeout instead of a stream.
    assert.ok(d.ICE_GATHER_TIMEOUT_MS < 15000);
});

// ─── Bluetooth detection ─────────────────────────────────────────────
test('it flags Bluetooth outputs by label', () => {
    const { isLikelyBluetooth } = loadComponent();
    for (const label of [
        'AirPods Pro', 'Bose QuietComfort 45', 'WH-1000XM5',
        'Jabra Elite 85t', 'Galaxy Buds2', 'Bluetooth Headset',
        'JBL Tune 760NC', 'Anker Soundcore Life Q30',
    ]) {
        assert.ok(isLikelyBluetooth(label), `expected "${label}" to be flagged`);
    }
});

test('it does not flag wired or built-in outputs', () => {
    const { isLikelyBluetooth } = loadComponent();
    for (const label of [
        'MacBook Pro Speakers', 'Scarlett 2i2 USB', 'External Headphones',
        'MOTU M2', 'Studio Display Speakers', '',
    ]) {
        assert.ok(!isLikelyBluetooth(label), `did not expect "${label}" to be flagged`);
    }
});

test('bluetooth detection tolerates a missing label', () => {
    const { isLikelyBluetooth } = loadComponent();
    assert.strictEqual(isLikelyBluetooth(undefined), false);
    assert.strictEqual(isLikelyBluetooth(null), false);
});

// ─── ICE servers ─────────────────────────────────────────────────────
test('ICE config puts STUN first and TURN second, with credentials', () => {
    const { monitorDefaultIceServers } = loadComponent();
    const servers = monitorDefaultIceServers();
    assert.strictEqual(servers.length, 2);
    assert.ok(servers[0].urls.every(u => u.startsWith('stun:')));
    assert.ok(servers[1].urls.every(u => u.startsWith('turn:') || u.startsWith('turns:')));
    assert.ok(servers[1].username);
    assert.ok(servers[1].credential);
});

test('ICE config does not advertise TURN on 443, which is not deployed', () => {
    // coturn listens on 3478 and 5349 only — nginx owns 443 on the VPS. If
    // that changes, this assertion and rtc_publisher.TURN_TCP_443_AVAILABLE
    // move together.
    const { monitorDefaultIceServers } = loadComponent();
    const urls = monitorDefaultIceServers().flatMap(s => s.urls);
    assert.ok(!urls.some(u => u.includes(':443')));
});

test('ICE config honours window.PAIO.RELAY overrides', () => {
    const { monitorDefaultIceServers } = loadComponent({
        PAIO: { RELAY: { TURN_HOST: 'turn.example.org', TURN_USER: 'u', TURN_PASS: 'p' } },
    });
    const servers = monitorDefaultIceServers();
    assert.ok(servers[1].urls.every(u => u.includes('turn.example.org')));
    assert.strictEqual(servers[1].username, 'u');
    assert.strictEqual(servers[1].credential, 'p');
});

// ─── Vanilla ICE gathering ───────────────────────────────────────────
function fakePeerConnection(initialState = 'gathering') {
    const listeners = new Set();
    return {
        iceGatheringState: initialState,
        addEventListener: (_type, fn) => listeners.add(fn),
        removeEventListener: (_type, fn) => listeners.delete(fn),
        listenerCount: () => listeners.size,
        emit(state) {
            this.iceGatheringState = state;
            for (const fn of Array.from(listeners)) fn();
        },
    };
}

test('gathering resolves immediately when it is already complete', async () => {
    const { waitForIceGathering } = loadComponent();
    const pc = fakePeerConnection('complete');
    assert.strictEqual(await waitForIceGathering(pc, 1000), true);
});

test('gathering resolves when the state reaches complete', async () => {
    const { waitForIceGathering } = loadComponent();
    const pc = fakePeerConnection();
    const pending = waitForIceGathering(pc, 2000);
    pc.emit('gathering');                       // an intermediate event is ignored
    pc.emit('complete');
    assert.strictEqual(await pending, true);
    assert.strictEqual(pc.listenerCount(), 0, 'listener must be removed');
});

test('gathering gives up rather than hanging on an unreachable TURN server', async () => {
    const { waitForIceGathering } = loadComponent();
    const pc = fakePeerConnection();
    // Resolving false is deliberate: host and STUN candidates gathered so far
    // still connect on most networks, and a hung offer never connects at all.
    assert.strictEqual(await waitForIceGathering(pc, 20), false);
    assert.strictEqual(pc.listenerCount(), 0, 'listener must be removed on timeout');
});

test('a late completion after timeout does not resolve twice', async () => {
    const { waitForIceGathering } = loadComponent();
    const pc = fakePeerConnection();
    const result = await waitForIceGathering(pc, 20);
    assert.strictEqual(result, false);
    assert.doesNotThrow(() => pc.emit('complete'));
});
