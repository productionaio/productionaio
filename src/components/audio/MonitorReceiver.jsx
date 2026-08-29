/**
 * MonitorReceiver — operator-side playback for the WAN audio monitor feed.
 *
 * Receives the venue's Opus stereo broadcast bus over WebRTC and plays it to a
 * chosen output device. Implements the operator half of
 * `paio-product-audit-2026-06/audio-consoles/monitor-stream-architecture-research.md`
 * §6: Chromium gives us NetEQ (adaptive jitter buffer, packet-loss
 * concealment, clock-drift resampling) for free, which is the whole reason
 * playback lives in this renderer rather than in a native player.
 *
 * Signaling rides the machinery that already exists — no new socket:
 *
 *     this component
 *       -> window.electronAPI.invoke('send-command', {type:'MONITOR_OFFER'})
 *       -> main.js sendToPython()  (ZMQ locally, or the relay /operate socket)
 *       -> venue ws_bridge -> dispatch_command -> rtc_publisher.handle_offer()
 *       <- the answer comes back as that command's ordinary response
 *
 * Because the response channel is request/response, this is **vanilla ICE**:
 * the offer carries every candidate it is going to have. `waitForIceGathering`
 * enforces that, with a timeout so a stalled STUN server cannot hang the UI.
 *
 * Not yet mounted anywhere. V1Workspace integration is deliberately a separate
 * change — see py_backend/modules/audio_monitor/README.md.
 *
 * Usage:
 *     <MonitorReceiver monitorToken={token} autoConnect={false} />
 */

// ─── Tuning ──────────────────────────────────────────────────────────
const MONITOR_DEFAULTS = {
    // "Stability <-> Latency" slider range, in milliseconds. playoutDelayHint
    // is a hint, not a guarantee: NetEQ still grows the buffer past this when
    // the network demands it. Low end trades robustness for immediacy.
    MIN_DELAY_MS: 10,
    MAX_DELAY_MS: 400,
    DEFAULT_DELAY_MS: 120,
    DEFAULT_VOLUME: 80,
    // Reconnect backoff, capped at 5s per the doc's failure-mode table. The
    // UI never tears itself down between attempts.
    BACKOFF_MS: [500, 1000, 2000, 4000, 5000],
    ICE_GATHER_TIMEOUT_MS: 4000,
    STATS_INTERVAL_MS: 2000,
};

// Bluetooth costs 100-300ms and eats the entire latency budget on its own, so
// the docs make wired headphones a hard requirement. We detect and warn but
// deliberately do not block: an operator who knowingly wants to listen on
// AirPods for a soundcheck should be allowed to.
const BLUETOOTH_HINTS = [
    'bluetooth', 'airpod', 'beats', 'bose', 'jabra', 'wireless',
    'wf-', 'wh-', 'galaxy buds', 'pixel buds', 'soundcore', 'jbl',
];

function isLikelyBluetooth(label) {
    const lowered = String(label || '').toLowerCase();
    return BLUETOOTH_HINTS.some(hint => lowered.includes(hint));
}

// Mirrors modules/audio_monitor/rtc_publisher.ice_server_config(). Kept in
// sync by hand for now; the follow-up that mints ephemeral TURN credentials
// should have the venue return this in the MONITOR_STATUS payload instead.
function defaultIceServers() {
    const relay = (window.PAIO && window.PAIO.RELAY) || {};
    const host = relay.TURN_HOST || 'bridge.productionaio.com';
    return [
        { urls: ['stun:stun.l.google.com:19302', `stun:${host}:3478`] },
        {
            // NOTE: no turn:...:443 entry — coturn does not listen on 443
            // today (nginx owns it). See the README's relay follow-up list.
            urls: [
                `turn:${host}:3478?transport=udp`,
                `turn:${host}:3478?transport=tcp`,
                `turns:${host}:5349?transport=tcp`,
            ],
            username: relay.TURN_USER || 'paio',
            credential: relay.TURN_PASS || 'productionaio-turn',
        },
    ];
}

/**
 * Resolve when ICE gathering completes, or when `timeoutMs` elapses.
 *
 * Returning early on timeout is intentional: a half-gathered offer with host
 * and STUN candidates still connects on most networks, whereas waiting
 * forever on an unreachable TURN server guarantees failure.
 */
function waitForIceGathering(pc, timeoutMs) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve(true);
    return new Promise(resolve => {
        let done = false;
        const finish = (complete) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            pc.removeEventListener('icegatheringstatechange', onChange);
            resolve(complete);
        };
        const onChange = () => {
            if (pc.iceGatheringState === 'complete') finish(true);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        pc.addEventListener('icegatheringstatechange', onChange);
    });
}

function MonitorReceiver({
    monitorToken = '',
    sessionId = null,
    autoConnect = false,
    onStateChange = null,
    title = 'Audio Monitor',
}) {
    const [connState, setConnState] = React.useState('idle');   // idle|connecting|connected|reconnecting|failed
    const [errorMessage, setErrorMessage] = React.useState('');
    const [devices, setDevices] = React.useState([]);
    const [sinkId, setSinkId] = React.useState('');
    const [sinkSupported, setSinkSupported] = React.useState(true);
    const [volume, setVolume] = React.useState(MONITOR_DEFAULTS.DEFAULT_VOLUME);
    const [delayMs, setDelayMs] = React.useState(MONITOR_DEFAULTS.DEFAULT_DELAY_MS);
    const [stats, setStats] = React.useState(null);

    const audioRef = React.useRef(null);
    const pcRef = React.useRef(null);
    const receiverRef = React.useRef(null);
    const attemptRef = React.useRef(0);
    const retryTimerRef = React.useRef(null);
    const statsTimerRef = React.useRef(null);
    // Guards every async continuation: after unmount or an explicit
    // disconnect, in-flight negotiations must not resurrect the connection.
    const activeRef = React.useRef(false);
    const sessionRef = React.useRef(sessionId || `op-${Math.random().toString(36).slice(2, 10)}`);

    const selectedDevice = devices.find(d => d.deviceId === sinkId) || null;
    const bluetoothWarning = selectedDevice ? isLikelyBluetooth(selectedDevice.label) : false;

    // ── Output devices ───────────────────────────────────────────────
    const refreshDevices = React.useCallback(async () => {
        if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
            setSinkSupported(false);
            return;
        }
        try {
            const all = await navigator.mediaDevices.enumerateDevices();
            setDevices(all.filter(d => d.kind === 'audiooutput'));
        } catch (err) {
            console.error('[monitor] enumerateDevices failed:', err);
        }
    }, []);

    React.useEffect(() => {
        // setSinkId is Chromium-only; Electron has it, but guard anyway so a
        // missing API degrades to "system default output" instead of throwing.
        const el = audioRef.current;
        if (el && typeof el.setSinkId !== 'function') setSinkSupported(false);

        refreshDevices();
        if (!navigator.mediaDevices || !navigator.mediaDevices.addEventListener) return undefined;
        navigator.mediaDevices.addEventListener('devicechange', refreshDevices);
        return () => navigator.mediaDevices.removeEventListener('devicechange', refreshDevices);
    }, [refreshDevices]);

    // ── Playback controls ────────────────────────────────────────────
    React.useEffect(() => {
        if (audioRef.current) audioRef.current.volume = volume / 100;
    }, [volume]);

    React.useEffect(() => {
        const el = audioRef.current;
        if (!el || !sinkId || !sinkSupported || typeof el.setSinkId !== 'function') return;
        el.setSinkId(sinkId).catch(err => {
            console.error('[monitor] setSinkId failed:', err);
            setErrorMessage(`Could not switch output device: ${err.message}`);
        });
    }, [sinkId, sinkSupported]);

    React.useEffect(() => {
        // playoutDelayHint lives on the RTCRtpReceiver and is safe to set at
        // any time — NetEQ retargets the buffer without a glitch.
        const receiver = receiverRef.current;
        if (receiver && 'playoutDelayHint' in receiver) {
            receiver.playoutDelayHint = delayMs / 1000;
        }
    }, [delayMs, connState]);

    // ── State reporting ──────────────────────────────────────────────
    const applyState = React.useCallback((next, message = '') => {
        setConnState(next);
        setErrorMessage(message);
        if (onStateChange) onStateChange(next, message);
    }, [onStateChange]);

    // ── Teardown ─────────────────────────────────────────────────────
    const teardown = React.useCallback(() => {
        if (retryTimerRef.current) { clearTimeout(retryTimerRef.current); retryTimerRef.current = null; }
        if (statsTimerRef.current) { clearInterval(statsTimerRef.current); statsTimerRef.current = null; }
        const pc = pcRef.current;
        pcRef.current = null;
        receiverRef.current = null;
        if (pc) {
            // Null the handler first: closing fires a state change we do not
            // want to interpret as a network failure worth retrying.
            pc.onconnectionstatechange = null;
            try { pc.close(); } catch (_) { /* already closed */ }
        }
        if (audioRef.current) audioRef.current.srcObject = null;
        setStats(null);
    }, []);

    // ── Stats readout ────────────────────────────────────────────────
    const pollStats = React.useCallback(async () => {
        const pc = pcRef.current;
        if (!pc || typeof pc.getStats !== 'function') return;
        try {
            const report = await pc.getStats();
            let inbound = null;
            let rttMs = null;
            report.forEach(entry => {
                if (entry.type === 'inbound-rtp' && entry.kind === 'audio') inbound = entry;
                if (entry.type === 'candidate-pair' && entry.state === 'succeeded' &&
                    typeof entry.currentRoundTripTime === 'number') {
                    rttMs = Math.round(entry.currentRoundTripTime * 1000);
                }
            });
            if (!inbound) return;
            const received = (inbound.packetsReceived || 0) + (inbound.packetsLost || 0);
            setStats({
                rttMs,
                jitterMs: typeof inbound.jitter === 'number' ? Math.round(inbound.jitter * 1000) : null,
                lossPct: received > 0 ? ((inbound.packetsLost || 0) / received) * 100 : 0,
                // jitterBufferDelay is cumulative seconds; dividing by the
                // emitted-count gives the current average buffer depth, which
                // is what the operator is actually trading against latency.
                bufferMs: inbound.jitterBufferEmittedCount > 0
                    ? Math.round((inbound.jitterBufferDelay / inbound.jitterBufferEmittedCount) * 1000)
                    : null,
            });
        } catch (err) {
            console.error('[monitor] getStats failed:', err);
        }
    }, []);

    // ── Reconnect ────────────────────────────────────────────────────
    // `connect` and `scheduleRetry` call each other. The ref breaks the cycle
    // so neither has to be redefined when the other's identity changes.
    const connectRef = React.useRef(null);

    const scheduleRetry = React.useCallback((why) => {
        if (!activeRef.current) return;
        const backoff = MONITOR_DEFAULTS.BACKOFF_MS;
        const wait = backoff[Math.min(attemptRef.current, backoff.length - 1)];
        attemptRef.current += 1;
        applyState('reconnecting', why);
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
        retryTimerRef.current = setTimeout(() => {
            if (activeRef.current && connectRef.current) connectRef.current(true);
        }, wait);
    }, [applyState]);

    // ── Connect ──────────────────────────────────────────────────────
    const connect = React.useCallback(async (isRetry = false) => {
        if (!window.electronAPI || typeof window.electronAPI.invoke !== 'function') {
            applyState('failed', 'Backend bridge unavailable.');
            return;
        }
        if (!monitorToken) {
            applyState('failed', 'No monitor token — this operator is not authorized for the audio feed.');
            return;
        }

        activeRef.current = true;
        teardown();
        applyState(isRetry ? 'reconnecting' : 'connecting');

        let pc;
        try {
            pc = new RTCPeerConnection({ iceServers: defaultIceServers() });
        } catch (err) {
            applyState('failed', `Could not create peer connection: ${err.message}`);
            return;
        }
        pcRef.current = pc;

        pc.addEventListener('track', (event) => {
            if (!audioRef.current) return;
            audioRef.current.srcObject = event.streams[0] || new MediaStream([event.track]);
            audioRef.current.volume = volume / 100;
            receiverRef.current = event.receiver;
            if ('playoutDelayHint' in event.receiver) {
                event.receiver.playoutDelayHint = delayMs / 1000;
            }
            audioRef.current.play().catch(err => {
                console.error('[monitor] autoplay blocked:', err);
                setErrorMessage('Playback blocked by the browser — click Connect again.');
            });
        });

        pc.onconnectionstatechange = () => {
            if (!activeRef.current || pcRef.current !== pc) return;
            if (pc.connectionState === 'connected') {
                attemptRef.current = 0;
                applyState('connected');
            } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
                scheduleRetry(`Connection ${pc.connectionState}.`);
            }
        };

        // recvonly: the operator listens, never sends. Nothing should ever
        // ask this renderer for microphone permission.
        pc.addTransceiver('audio', { direction: 'recvonly' });

        try {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            await waitForIceGathering(pc, MONITOR_DEFAULTS.ICE_GATHER_TIMEOUT_MS);
            if (!activeRef.current || pcRef.current !== pc) return;

            const response = await window.electronAPI.invoke('send-command', {
                type: 'MONITOR_OFFER',
                data: {
                    sdp: pc.localDescription.sdp,
                    token: monitorToken,
                    session_id: sessionRef.current,
                },
            });
            if (!activeRef.current || pcRef.current !== pc) return;

            if (!response || response.status !== 'ok' || !response.sdp) {
                const why = (response && response.message) || 'The venue did not return an answer.';
                // An authorization refusal is terminal — retrying with the
                // same bad token just hammers the venue.
                if (/not authorized/i.test(why)) {
                    applyState('failed', why);
                } else {
                    scheduleRetry(why);
                }
                return;
            }

            await pc.setRemoteDescription({ type: 'answer', sdp: response.sdp });
        } catch (err) {
            if (!activeRef.current || pcRef.current !== pc) return;
            scheduleRetry(err.message || String(err));
            return;
        }

        statsTimerRef.current = setInterval(pollStats, MONITOR_DEFAULTS.STATS_INTERVAL_MS);
    }, [monitorToken, volume, delayMs, applyState, teardown, pollStats, scheduleRetry]);

    React.useEffect(() => { connectRef.current = connect; }, [connect]);

    const disconnect = React.useCallback(() => {
        activeRef.current = false;
        attemptRef.current = 0;
        teardown();
        applyState('idle');
        if (window.electronAPI && window.electronAPI.invoke) {
            window.electronAPI.invoke('send-command', {
                type: 'MONITOR_HANGUP',
                data: { session_id: sessionRef.current },
            }).catch(() => { /* best effort — the venue reclaims on ICE failure anyway */ });
        }
    }, [teardown, applyState]);

    React.useEffect(() => {
        if (autoConnect) connect(false);
        return () => { activeRef.current = false; teardown(); };
        // Mount-only: re-running this on every `connect` identity change would
        // renegotiate the stream each time the volume slider moved.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // ── Render ───────────────────────────────────────────────────────
    const isLive = connState === 'connected';
    const isBusy = connState === 'connecting' || connState === 'reconnecting';
    const stateLabel = {
        idle: 'Not connected',
        connecting: 'Connecting…',
        connected: 'Connected',
        reconnecting: 'Reconnecting…',
        failed: 'Failed',
    }[connState] || connState;

    return (
        <div className="monitor-receiver" data-state={connState}>
            <div className="monitor-header">
                <span className="monitor-title">{title}</span>
                <span className={`monitor-status monitor-status-${connState}`}>
                    <span className="monitor-status-dot" aria-hidden="true" />
                    {stateLabel}
                </span>
            </div>

            {errorMessage && (
                <div className="monitor-error" role="alert">{errorMessage}</div>
            )}

            <div className="monitor-controls">
                <label className="monitor-field">
                    <span className="monitor-label">Output device</span>
                    <select
                        className="monitor-select"
                        value={sinkId}
                        disabled={!sinkSupported}
                        onChange={(e) => setSinkId(e.target.value)}
                    >
                        <option value="">System default</option>
                        {devices.map((device, index) => (
                            <option key={device.deviceId || index} value={device.deviceId}>
                                {device.label || `Output ${index + 1}`}
                            </option>
                        ))}
                    </select>
                    {!sinkSupported && (
                        <span className="monitor-hint">
                            Output routing unavailable here — using the system default.
                        </span>
                    )}
                </label>

                {bluetoothWarning && (
                    <div className="monitor-warning" role="status">
                        <strong>Wired headphones recommended.</strong> “{selectedDevice.label}”
                        looks like a Bluetooth device. Bluetooth adds 100–300&nbsp;ms on its own,
                        which is most of the latency budget for mixing.
                    </div>
                )}

                <label className="monitor-field">
                    <span className="monitor-label">
                        Volume <span className="monitor-value">{volume}%</span>
                    </span>
                    <input
                        className="monitor-slider"
                        type="range"
                        min="0"
                        max="100"
                        value={volume}
                        onChange={(e) => setVolume(Number(e.target.value))}
                    />
                </label>

                <label className="monitor-field">
                    <span className="monitor-label">
                        Stability ↔ Latency <span className="monitor-value">{delayMs} ms</span>
                    </span>
                    <input
                        className="monitor-slider"
                        type="range"
                        min={MONITOR_DEFAULTS.MIN_DELAY_MS}
                        max={MONITOR_DEFAULTS.MAX_DELAY_MS}
                        step="10"
                        value={delayMs}
                        onChange={(e) => setDelayMs(Number(e.target.value))}
                    />
                    <span className="monitor-scale">
                        <span>Lower latency</span>
                        <span>More stable</span>
                    </span>
                    <span className="monitor-hint">
                        Only you can hear the trade-off — raise it if the audio breaks up.
                    </span>
                </label>
            </div>

            {isLive && stats && (
                <div className="monitor-stats">
                    <span>RTT {stats.rttMs == null ? '—' : `${stats.rttMs} ms`}</span>
                    <span>Jitter {stats.jitterMs == null ? '—' : `${stats.jitterMs} ms`}</span>
                    <span>Loss {stats.lossPct.toFixed(1)}%</span>
                    <span>Buffer {stats.bufferMs == null ? '—' : `${stats.bufferMs} ms`}</span>
                </div>
            )}

            <div className="monitor-actions">
                {(connState === 'idle' || connState === 'failed') ? (
                    <button className="monitor-btn monitor-btn-primary" onClick={() => connect(false)}>
                        Connect
                    </button>
                ) : (
                    <button className="monitor-btn" onClick={disconnect} disabled={false}>
                        {isBusy ? 'Cancel' : 'Disconnect'}
                    </button>
                )}
            </div>

            {/* Not user-visible: playback is driven entirely by the controls above. */}
            <audio ref={audioRef} autoPlay playsInline />
        </div>
    );
}

// The renderer has no module system — components are globals loaded by
// <script type="text/babel"> from index.html, same as every other component
// here. These assignments are what makes the helpers testable.
if (typeof window !== 'undefined') {
    window.MonitorReceiver = MonitorReceiver;
    window.MONITOR_DEFAULTS = MONITOR_DEFAULTS;
    window.isLikelyBluetooth = isLikelyBluetooth;
    window.monitorDefaultIceServers = defaultIceServers;
    window.waitForIceGathering = waitForIceGathering;
}
