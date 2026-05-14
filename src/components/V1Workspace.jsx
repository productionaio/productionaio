// Production AIO — Workspace
// Two-card control surface (PTZ + ATEM) over a full-width Scenes rail.
// PTZ card embeds the optional HLS / HTTP MP4 stream preview alongside the
// joystick when a camera has stream_url set; otherwise the controls take
// the full card width.

const { ipcRenderer } = require('electron');

// ────────────────────────────────────────────────────────────────────────────
// V1Joystick — visual joystick that emits the same move commands as PTZJoystick.
// Pure pan/tilt; zoom is controlled separately via slider in this design.
// ────────────────────────────────────────────────────────────────────────────
function V1Joystick({ onMove, onStop, speedMultiplier }) {
    const speedScale = speedMultiplier || 1.0;
    const [active, setActive] = React.useState(false);
    const [pos, setPos] = React.useState({ x: 0, y: 0 });
    const containerRef = React.useRef(null);
    const lastCmdRef = React.useRef(null);
    const movingRef = React.useRef(false);
    const stopTimerRef = React.useRef(null);

    const sendStop = () => {
        if (movingRef.current) {
            movingRef.current = false;
            lastCmdRef.current = null;
            if (onStop) onStop();
        }
    };

    const updatePos = (clientX, clientY) => {
        const el = containerRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        let x = (clientX - cx) / (rect.width / 2);
        let y = (clientY - cy) / (rect.height / 2);
        const d = Math.sqrt(x * x + y * y);
        if (d > 1) { x = x / d; y = y / d; }
        setPos({ x, y });

        const threshold = 0.15;
        let panDir = null, tiltDir = null, panSpeed = 0, tiltSpeed = 0;
        if (Math.abs(x) > threshold) {
            panDir = x > 0 ? 'right' : 'left';
            panSpeed = Math.max(1, Math.min(24, Math.floor(Math.abs(x) * 24 * speedScale)));
        }
        if (Math.abs(y) > threshold) {
            // VISCA convention: joystick up sends 'down' so the camera physically tilts up.
            tiltDir = y > 0 ? 'up' : 'down';
            tiltSpeed = Math.max(1, Math.min(24, Math.floor(Math.abs(y) * 24 * speedScale)));
        }

        if (panDir || tiltDir) {
            const key = `${panDir || ''}_${tiltDir || ''}_${panSpeed}_${tiltSpeed}`;
            if (lastCmdRef.current !== key) {
                lastCmdRef.current = key;
                movingRef.current = true;
                const moveData = {};
                if (panDir && tiltDir) {
                    moveData.direction = 'pantilt';
                    moveData.pan_direction = panDir;
                    moveData.tilt_direction = tiltDir;
                    moveData.pan_speed = panSpeed;
                    moveData.tilt_speed = tiltSpeed;
                } else if (panDir) {
                    moveData.direction = panDir;
                    moveData.pan_speed = panSpeed;
                } else if (tiltDir) {
                    moveData.direction = tiltDir;
                    moveData.tilt_speed = tiltSpeed;
                }
                if (onMove) onMove(moveData);
            }
        } else {
            lastCmdRef.current = null;
        }
    };

    const startDrag = (clientX, clientY) => {
        setActive(true);
        if (stopTimerRef.current) { clearTimeout(stopTimerRef.current); stopTimerRef.current = null; }
        updatePos(clientX, clientY);
    };

    const endDrag = () => {
        setActive(false);
        setPos({ x: 0, y: 0 });
        lastCmdRef.current = null;
        if (stopTimerRef.current) clearTimeout(stopTimerRef.current);
        stopTimerRef.current = setTimeout(() => { sendStop(); stopTimerRef.current = null; }, 50);
    };

    React.useEffect(() => {
        if (!active) return;
        const onMouseMove = (e) => updatePos(e.clientX, e.clientY);
        const onMouseUp = () => endDrag();
        const onTouchMove = (e) => {
            e.preventDefault();
            if (e.touches.length > 0) updatePos(e.touches[0].clientX, e.touches[0].clientY);
        };
        const onTouchEnd = () => endDrag();
        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
        window.addEventListener('touchmove', onTouchMove, { passive: false });
        window.addEventListener('touchend', onTouchEnd);
        return () => {
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('mouseup', onMouseUp);
            window.removeEventListener('touchmove', onTouchMove);
            window.removeEventListener('touchend', onTouchEnd);
        };
    }, [active]);

    React.useEffect(() => () => {
        if (stopTimerRef.current) clearTimeout(stopTimerRef.current);
    }, []);

    const knobX = pos.x * 56;
    const knobY = pos.y * 56;

    return (
        <div className="joystick-zone">
            <div
                ref={containerRef}
                className="joystick"
                onMouseDown={(e) => startDrag(e.clientX, e.clientY)}
                onTouchStart={(e) => {
                    e.preventDefault();
                    if (e.touches.length > 0) startDrag(e.touches[0].clientX, e.touches[0].clientY);
                }}
            >
                <div className="joystick-ring" />
                <div
                    className={`joystick-knob${active ? ' active' : ''}`}
                    style={{ transform: `translate(${knobX}px, ${knobY}px)` }}
                />
            </div>
        </div>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// Video-element registry. PtzStreamPreview registers its <video> on mount so
// the preset module can grab a frame for thumbnail capture without lifting
// state up through props. Multi-instance — the recorder modal mounts its
// own PtzStreamPreview alongside the main workspace one, so we keep a Set
// of live <video> elements per camera rather than overwriting on each mount.
// ────────────────────────────────────────────────────────────────────────────
const ptzVideos = new Map(); // cameraId → Set<HTMLVideoElement>

function captureVideoFrame(cameraId, { width = 240, height = 135, quality = 0.7 } = {}) {
    const videos = ptzVideos.get(cameraId);
    if (!videos || !videos.size) return null;
    // Pick the first <video> that's actually streaming. With multiple
    // mounted instances this lets us fall back to whichever one go2rtc
    // has wired up.
    for (const v of videos) {
        if (!v || v.readyState < 2 || !v.videoWidth) continue;
        try {
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(v, 0, 0, width, height);
            return canvas.toDataURL('image/jpeg', quality);
        } catch (_) { /* try next */ }
    }
    return null;
}

// Exposed so App.jsx's handleCaptureStillThumb can grab a frame without
// importing the JSX component module directly.
if (typeof window !== 'undefined') window.__captureVideoFrame = captureVideoFrame;

// ────────────────────────────────────────────────────────────────────────────
// PtzStreamPreview — HTML5 video element for HLS / HTTP MP4 / RTSP URLs.
// HTTP(S) URLs are passed through; RTSP / RTMP get resolved through the
// Registers an RTSP stream with the bundled go2rtc subprocess and plays it
// back via WebRTC — the only reliable path in Electron/Chromium (HLS m3u8
// via <video src> is not supported in Chromium without a JS decoder library).
// Renders nothing when streamUrl is empty.
// ────────────────────────────────────────────────────────────────────────────
function PtzStreamPreview({ streamUrl, cameraId, rtspUser, rtspPassword }) {
    const videoRef = React.useRef(null);
    const pcRef = React.useRef(null);
    const retryRef = React.useRef(null);
    const mountedRef = React.useRef(true);
    const [status, setStatus] = React.useState('idle'); // idle | registering | connecting | connected | error
    const [errMsg, setErrMsg] = React.useState('');

    const doCleanup = () => {
        if (retryRef.current) { clearTimeout(retryRef.current); retryRef.current = null; }
        if (pcRef.current) { try { pcRef.current.close(); } catch (_) {} pcRef.current = null; }
        const v = videoRef.current;
        if (v && v.srcObject) { v.srcObject.getTracks().forEach(t => t.stop()); v.srcObject = null; }
    };

    const connect = React.useCallback(async () => {
        if (!streamUrl || !cameraId || !mountedRef.current) return;
        doCleanup();
        setStatus('registering');
        setErrMsg('');

        // Step 1 — register RTSP stream in go2rtc via the Python backend.
        // The IPC handler injects credentials into the URL and calls go2rtc's
        // PUT /api/streams endpoint. We only need confirmation it worked.
        let registered = false;
        try {
            const lower = streamUrl.toLowerCase();
            if (lower.startsWith('rtsp://') || lower.startsWith('rtmp://')) {
                const res = await ipcRenderer.invoke('get-ptz-hls-url', {
                    stream_name: cameraId,
                    rtsp_url: streamUrl,
                    rtsp_user: rtspUser || '',
                    rtsp_password: rtspPassword || '',
                });
                registered = !!(res && res.hls_url);
            } else {
                // HTTP(S) direct — go2rtc not needed; treat as already registered
                // so we fall through to the WebRTC path using the URL as-is.
                registered = true;
            }
        } catch (_) {}

        if (!registered) {
            if (!mountedRef.current) return;
            setStatus('error');
            setErrMsg('go2rtc unavailable');
            retryRef.current = setTimeout(() => { if (mountedRef.current) connect(); }, 6000);
            return;
        }

        // Step 2 — WebRTC signaling with go2rtc's /api/webrtc endpoint.
        // Chromium supports WebRTC natively; HLS m3u8 via <video src> does not
        // work in Chromium without an external JS decoder library.
        if (!mountedRef.current) return;
        setStatus('connecting');
        try {
            const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
            pcRef.current = pc;
            pc.addTransceiver('video', { direction: 'recvonly' });
            pc.addTransceiver('audio', { direction: 'recvonly' });

            pc.ontrack = (e) => {
                if (!mountedRef.current) return;
                const v = videoRef.current;
                if (v && e.streams[0]) { v.srcObject = e.streams[0]; setStatus('connected'); }
            };

            pc.oniceconnectionstatechange = () => {
                if (!mountedRef.current) return;
                const s = pc.iceConnectionState;
                if (s === 'failed' || s === 'disconnected') {
                    setStatus('error');
                    setErrMsg('Connection lost');
                    retryRef.current = setTimeout(() => { if (mountedRef.current) connect(); }, 4000);
                }
            };

            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);

            // Wait for ICE gathering (go2rtc /api/webrtc is a one-shot exchange, no trickle)
            await new Promise(resolve => {
                if (pc.iceGatheringState === 'complete') { resolve(); return; }
                const t = setTimeout(resolve, 5000);
                pc.onicegatheringstatechange = () => {
                    if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
                };
            });

            const resp = await fetch(
                `http://localhost:1984/api/webrtc?src=${encodeURIComponent(cameraId)}`,
                { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: pc.localDescription.sdp }
            );
            if (!resp.ok) throw new Error(`go2rtc ${resp.status}`);
            const answerSdp = await resp.text();
            await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
        } catch (e) {
            if (!mountedRef.current) return;
            setStatus('error');
            setErrMsg(e.message || 'WebRTC failed');
            retryRef.current = setTimeout(() => { if (mountedRef.current) connect(); }, 6000);
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [streamUrl, cameraId, rtspUser, rtspPassword]);

    React.useEffect(() => {
        mountedRef.current = true;
        if (streamUrl) connect();
        return () => { mountedRef.current = false; doCleanup(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [connect]);

    React.useEffect(() => {
        if (!cameraId || !videoRef.current) return;
        const v = videoRef.current;
        if (!ptzVideos.has(cameraId)) ptzVideos.set(cameraId, new Set());
        ptzVideos.get(cameraId).add(v);
        return () => {
            const set = ptzVideos.get(cameraId);
            if (set) {
                set.delete(v);
                if (set.size === 0) ptzVideos.delete(cameraId);
            }
        };
    }, [cameraId]);

    if (!streamUrl) return null;
    return (
        <div className="ptz-preview" data-camera-id={cameraId}>
            <video
                ref={videoRef}
                className="ptz-preview-video"
                autoPlay
                muted
                playsInline
                style={{ display: status === 'connected' ? 'block' : 'none' }}
            />
            {status !== 'connected' && (
                <div className="ptz-preview-overlay">
                    {(status === 'registering' || status === 'connecting') ? 'Connecting…' : 'No signal'}
                    {errMsg && status === 'error' && (
                        <div style={{ fontSize: '10px', opacity: 0.7, marginTop: 4 }}>{errMsg}</div>
                    )}
                </div>
            )}
        </div>
    );
}

// PtzStreamMirror — lightweight mirror of an existing PtzStreamPreview stream.
// Instead of opening a second WebRTC connection (which takes 2-3 s for ICE
// gathering), this component reads the MediaStream that the main workspace
// preview already negotiated from the shared ptzVideos registry and assigns
// the same srcObject to a new <video> element. MediaStream objects can be
// shared across multiple video elements with no cost. Falls back to showing
// "No stream" if the main preview isn't connected yet.
// ────────────────────────────────────────────────────────────────────────────
function PtzStreamMirror({ cameraId }) {
    const videoRef = React.useRef(null);
    const [ready, setReady] = React.useState(false);

    React.useEffect(() => {
        const video = videoRef.current;
        if (!video || !cameraId) return;

        let intervalId = null;

        const tryClone = () => {
            const set = ptzVideos.get(cameraId);
            if (set) {
                for (const v of set) {
                    if (v.srcObject) {
                        video.srcObject = v.srcObject;
                        setReady(true);
                        return true;
                    }
                }
            }
            return false;
        };

        if (!tryClone()) {
            // Main stream not ready yet — poll until it is
            intervalId = setInterval(() => { if (tryClone()) clearInterval(intervalId); }, 300);
        }

        return () => {
            if (intervalId) clearInterval(intervalId);
            if (video.srcObject) video.srcObject = null;
        };
    }, [cameraId]);

    return (
        <div className="ptz-preview">
            <video
                ref={videoRef}
                className="ptz-preview-video"
                autoPlay muted playsInline
                style={{ display: ready ? 'block' : 'none' }}
            />
            {!ready && (
                <div className="ptz-preview-overlay">Waiting for stream…</div>
            )}
        </div>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// V1PTZCard
// ────────────────────────────────────────────────────────────────────────────
function V1PTZCard({
    cameras, selectedCamera, setSelectedCamera, deviceStatus, devicePings,
    ptzSpeed, onPtzSpeedChange,
    zoomSpeed, onZoomSpeedChange,
    onPTZMove, onPTZStop,
    onSendCommand,
    presetLabels, lastRecalledPreset,
    onPTZRecallPreset, onPTZStorePreset,
    onPresetLabelsChange,
    onRenamePreset,
    animationPresets, animRecording, animPlaying,
    onAnimStartRecording, onAnimStopRecording, onAnimCancelRecording,
    onAnimPlay, onAnimStopPlayback, onAnimSetLoopMode,
    onAnimRename,
    stillPresetThumbs, thumbBaseUrl, onCaptureStillThumb,
    presetOrder, onReorderPresets,
    savedPresetSlots,
    onSaveAnimPreset, onDeletePreset,
}) {
    const [afMode, setAfMode] = React.useState('auto'); // 'auto' | 'one_push' | 'manual'
    const [trackingEnabled, setTrackingEnabled] = React.useState(false);
    // Inline rename state: null | { type: 'still'|'anim', slot: number, value: string }
    const [renaming, setRenaming] = React.useState(null);
    // Recorder modal state: null | { slot, cameraId }
    const [recorderTarget, setRecorderTarget] = React.useState(null);
    // Right-click context menu: null | { slot, x, y, kind: 'empty'|'still'|'anim' }
    const [ctxMenu, setCtxMenu] = React.useState(null);
    React.useEffect(() => {
        if (!ctxMenu) return;
        const close = () => setCtxMenu(null);
        window.addEventListener('click', close);
        window.addEventListener('contextmenu', close);
        return () => { window.removeEventListener('click', close); window.removeEventListener('contextmenu', close); };
    }, [ctxMenu]);

    const cam = cameras.find(c => c.id === selectedCamera) || cameras[0];
    const camStatus = cam ? deviceStatus.cameras?.[cam.id]?.status : null;
    const camConnected = camStatus === 'connected';
    const camDotClass = camConnected ? '' : (camStatus === 'reconnecting' || camStatus === 'connecting') ? 'warn' : 'lost';
    const camIp = cam?.ip || '';
    const camStatusLabel = camConnected
        ? camIp
        : camStatus === 'reconnecting' || camStatus === 'connecting' ? 'CONNECTING' : 'OFFLINE';

    const selectAfMode = (mode) => {
        if (!cam) return;
        setAfMode(mode);
        if (mode === 'auto') {
            onSendCommand('PTZ_FOCUS', { camera_id: cam.id, mode: 'auto' });
        } else if (mode === 'one_push') {
            onSendCommand('PTZ_FOCUS', { camera_id: cam.id, mode: 'one_push' });
        } else if (mode === 'manual') {
            onSendCommand('PTZ_FOCUS', { camera_id: cam.id, mode: 'manual_lock' });
        }
    };

    const sendFocusDir = (dir, releasing) => {
        if (!cam || afMode !== 'manual') return;
        if (releasing) {
            onSendCommand('PTZ_FOCUS', { camera_id: cam.id, direction: 'stop' });
        } else {
            onSendCommand('PTZ_FOCUS', { camera_id: cam.id, direction: dir });
        }
    };

    const toggleTracking = () => {
        if (!cam) return;
        const next = !trackingEnabled;
        setTrackingEnabled(next);
        onSendCommand('PTZ_TRACKING', { camera_id: cam.id, enabled: next });
    };

    // 8 total slots fills exactly 2 pages of 4 at the new paged layout.
    // The visible grid only shows one page at a time so tiles stay large and
    // the preset-area's vertical footprint stays compact; the user pages
    // through with the inline arrow/dot controls inside PtzPresetGrid.
    const presetSlots = Array.from({ length: 8 }, (_, i) => i + 1);
    const camAnimPresets = (cam && animationPresets[cam.id]) || {};
    const recState = (cam && animRecording[cam.id]) || null;
    const playState = (cam && animPlaying[cam.id]) || null;
    const lastRecalled = cam ? lastRecalledPreset[cam.id] : null;

    return (
        <div className={`v1-card ptz-card${camConnected ? '' : ' offline'}`}>
            <div className="v1-card-head">
                <div className="v1-card-title">
                    <span className={`v1-conn-dot${camDotClass ? ' ' + camDotClass : ''}`} />
                    <span>PTZ</span>
                    {cam && (
                        <span className="v1-label-dim" style={{ marginLeft: 6 }}>
                            {cam.id.toUpperCase()}{camStatusLabel ? ` · ${camStatusLabel}` : ''}
                        </span>
                    )}
                </div>
            </div>

            {cameras.length > 1 && (
                <div className="cam-pills">
                    {cameras.slice(0, 4).map((c) => {
                        const s = deviceStatus.cameras?.[c.id]?.status;
                        const dotCls = s === 'connected' ? '' : (s === 'reconnecting' || s === 'connecting') ? 'warn' : 'lost';
                        const ping = devicePings[c.id];
                        const tip = ping?.reachable ? `${c.id} · ${ping.latency_ms}ms` : c.id;
                        return (
                            <button
                                key={c.id}
                                className={`cam-pill${selectedCamera === c.id ? ' active' : ''}`}
                                onClick={() => setSelectedCamera(c.id)}
                                title={tip}
                                type="button"
                            >
                                <span className={`v1-tdot${dotCls ? ' ' + dotCls : ''}`} />
                                <span>{c.id.toUpperCase()}</span>
                            </button>
                        );
                    })}
                </div>
            )}

            <div className={`ptz-stage${cam && cam.stream_url ? ' has-preview' : ''}`}>
                {cam && cam.stream_url ? (
                    <PtzStreamPreview
                        streamUrl={cam.stream_url}
                        cameraId={cam.id}
                        rtspUser={cam.rtsp_user}
                        rtspPassword={cam.rtsp_password}
                    />
                ) : (
                    <div className="ptz-preview ptz-preview-placeholder">
                        <div className="ptz-preview-overlay">
                            <span>No preview configured</span>
                            <span className="ptz-preview-hint">Set Stream URL in Settings → Cameras</span>
                        </div>
                    </div>
                )}

                <div className="ptz-controls">
                    <V1Joystick
                        onMove={(d) => cam && onPTZMove(cam.id, d)}
                        onStop={() => cam && onPTZStop(cam.id)}
                        speedMultiplier={ptzSpeed}
                    />

                    <div className="ptz-zoom-controls" style={{ justifyContent: 'center', marginTop: 4, marginBottom: 4 }}>
                        <span className="ptz-zoom-label">Zoom</span>
                        <button
                            type="button"
                            className="ptz-zoom-btn"
                            title="Zoom out (wide)"
                            onMouseDown={() => cam && onPTZMove(cam.id, { direction: 'zoom_out', speed: zoomSpeed })}
                            onMouseUp={() => cam && onPTZStop(cam.id)}
                            onMouseLeave={(e) => { if (e.buttons) cam && onPTZStop(cam.id); }}
                            onTouchStart={(e) => { e.preventDefault(); cam && onPTZMove(cam.id, { direction: 'zoom_out', speed: zoomSpeed }); }}
                            onTouchEnd={(e) => { e.preventDefault(); cam && onPTZStop(cam.id); }}
                        >−</button>
                        <button
                            type="button"
                            className="ptz-zoom-btn"
                            title="Zoom in (tele)"
                            onMouseDown={() => cam && onPTZMove(cam.id, { direction: 'zoom_in', speed: zoomSpeed })}
                            onMouseUp={() => cam && onPTZStop(cam.id)}
                            onMouseLeave={(e) => { if (e.buttons) cam && onPTZStop(cam.id); }}
                            onTouchStart={(e) => { e.preventDefault(); cam && onPTZMove(cam.id, { direction: 'zoom_in', speed: zoomSpeed }); }}
                            onTouchEnd={(e) => { e.preventDefault(); cam && onPTZStop(cam.id); }}
                        >+</button>
                    </div>

                    <div className="slider-row">
                        <div className="slider-head">
                            <span className="v1-label">Zoom Speed</span>
                            <span className="slider-val">{zoomSpeed}</span>
                        </div>
                        <input
                            type="range" min="1" max="7" step="1"
                            value={zoomSpeed}
                            onChange={(e) => onZoomSpeedChange(parseInt(e.target.value, 10))}
                            className="v1-slider"
                        />
                    </div>
                    <div className="slider-row">
                        <div className="slider-head">
                            <span className="v1-label">Pan/Tilt Speed</span>
                            <span className="slider-val">{ptzSpeed.toFixed(1)}x</span>
                        </div>
                        <input
                            type="range" min="0.2" max="2" step="0.1"
                            value={ptzSpeed}
                            onChange={(e) => onPtzSpeedChange(parseFloat(e.target.value))}
                            className="v1-slider"
                        />
                    </div>

                    <div className="focus-row">
                        <div className="af-mode-pick">
                            {[['auto', 'AF'], ['one_push', 'One-Push'], ['manual', 'Manual']].map(([m, label]) => (
                                <button
                                    key={m}
                                    className={`focus-btn${afMode === m ? ' active' : ''}`}
                                    onClick={() => selectAfMode(m)}
                                    type="button"
                                >{label}</button>
                            ))}
                        </div>
                        {afMode === 'manual' && (
                            <div className="focus-drive-row">
                                <button
                                    className="focus-btn"
                                    onMouseDown={() => sendFocusDir('near', false)}
                                    onMouseUp={() => sendFocusDir('near', true)}
                                    onMouseLeave={() => sendFocusDir('near', true)}
                                    type="button"
                                >NEAR</button>
                                <button
                                    className="focus-btn"
                                    onMouseDown={() => sendFocusDir('far', false)}
                                    onMouseUp={() => sendFocusDir('far', true)}
                                    onMouseLeave={() => sendFocusDir('far', true)}
                                    type="button"
                                >FAR</button>
                            </div>
                        )}
                    </div>
                    <div className="tracking-row" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
                        <button
                            className={`focus-btn${trackingEnabled ? ' active' : ''}`}
                            onClick={toggleTracking}
                            type="button"
                            title="Toggle onboard auto-tracking (PTZOptics / BirdDog / Lumens)"
                            style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}
                        >
                            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
                                <circle cx="6" cy="6" r="2" />
                                <circle cx="6" cy="6" r="4.5" />
                                <line x1="6" y1="1" x2="6" y2="0" />
                                <line x1="6" y1="11" x2="6" y2="12" />
                                <line x1="1" y1="6" x2="0" y2="6" />
                                <line x1="11" y1="6" x2="12" y2="6" />
                            </svg>
                            <span>Auto-track</span>
                        </button>
                    </div>
                </div>
            </div>

            <PtzPresetGrid
                cam={cam}
                presetSlots={presetSlots}
                presetLabels={presetLabels}
                lastRecalled={lastRecalled}
                animPresets={camAnimPresets}
                recState={recState}
                playState={playState}
                stillThumbs={(cam && stillPresetThumbs?.[cam.id]) || {}}
                thumbBaseUrl={thumbBaseUrl}
                savedSlots={(cam && savedPresetSlots?.[cam.id]) || []}
                order={(cam && presetOrder?.[cam.id]) || null}
                onReorder={onReorderPresets}
                renaming={renaming}
                setRenaming={setRenaming}
                ctxMenu={ctxMenu}
                setCtxMenu={setCtxMenu}
                onPTZRecallPreset={onPTZRecallPreset}
                onPTZStorePreset={onPTZStorePreset}
                onCaptureStillThumb={onCaptureStillThumb}
                onPresetLabelsChange={onPresetLabelsChange}
                onRenamePreset={onRenamePreset}
                onAnimSetLoopMode={onAnimSetLoopMode}
                onAnimRename={onAnimRename}
                onAnimPlay={onAnimPlay}
                onAnimStopPlayback={onAnimStopPlayback}
                onAnimStartRecording={onAnimStartRecording}
                onAnimStopRecording={onAnimStopRecording}
                onDeletePreset={onDeletePreset}
                onOpenRecorder={(slot) => cam && setRecorderTarget({ slot, cameraId: cam.id })}
            />
            {recorderTarget && (
                <AnimRecorderModal
                    slot={recorderTarget.slot}
                    cam={cam}
                    existing={(animationPresets[recorderTarget.cameraId] || {})[recorderTarget.slot]}
                    recState={animRecording[recorderTarget.cameraId] || null}
                    onClose={() => setRecorderTarget(null)}
                    onSendCommand={onSendCommand}
                    onPTZMove={onPTZMove}
                    onPTZStop={onPTZStop}
                    onPTZRecallPreset={onPTZRecallPreset}
                    ptzSpeed={ptzSpeed}
                    zoomSpeed={zoomSpeed}
                    onAnimStartRecording={onAnimStartRecording}
                    onAnimStopRecording={onAnimStopRecording}
                    onAnimCancelRecording={onAnimCancelRecording}
                    onSaveAnimPreset={onSaveAnimPreset}
                />
            )}
        </div>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// PtzPresetGrid — 6-tile thumbnail grid with Save Bar on top.
// ────────────────────────────────────────────────────────────────────────────
function PtzPresetGrid({
    cam, presetSlots, presetLabels, lastRecalled, animPresets, recState, playState,
    stillThumbs, thumbBaseUrl, order, onReorder,
    savedSlots,
    renaming, setRenaming, ctxMenu, setCtxMenu,
    onPTZRecallPreset, onPTZStorePreset, onCaptureStillThumb,
    onPresetLabelsChange, onRenamePreset, onAnimSetLoopMode, onAnimRename,
    onAnimPlay, onAnimStopPlayback, onAnimStartRecording, onAnimStopRecording, onDeletePreset,
    onOpenRecorder,
}) {
    // Fast lookup for "is this slot saved on the camera?" — backend tells us
    // via GET_PRESETS. Internal anim start/end slots (100+N, 110+N) end up
    // in this set too but we filter them out by only considering visible
    // preset slots when rendering.
    const savedSet = React.useMemo(() => new Set(savedSlots || []), [savedSlots]);
    // Slot type: anim takes precedence over still since recording it is the
    // more intentional action. A slot the backend reports as saved (but with
    // no app-side label) renders as a "still" of the HW-preset variety.
    const slotKind = (n) => {
        if (animPresets[n]) return 'anim';
        if (presetLabels[n] || savedSet.has(n)) return 'still';
        return 'empty';
    };
    // Math.min is a defensive guard — the filter result can never exceed
    // presetSlots.length by construction, but clamping makes the displayed
    // ratio strictly impossible to render as "8/6"-style garbage if some
    // future code path mutates presetSlots or savedSlots unexpectedly.
    const savedCount = Math.min(
        presetSlots.length,
        presetSlots.filter(n => slotKind(n) !== 'empty').length,
    );
    // Visual order: persisted array (drag-reordered) falls back to numeric.
    // Any saved order is reconciled against the canonical slot list so newly
    // added slots show up at the end and removed slots drop out cleanly.
    const visualOrder = React.useMemo(() => {
        if (!Array.isArray(order) || !order.length) return presetSlots;
        const seen = new Set();
        const out = [];
        for (const n of order) {
            if (presetSlots.includes(n) && !seen.has(n)) { out.push(n); seen.add(n); }
        }
        for (const n of presetSlots) if (!seen.has(n)) out.push(n);
        return out;
    }, [order, presetSlots]);

    // Paged layout: 4 tiles per page (2×2). The visible page is session-only
    // local state — when the slot count changes (or the visualOrder shrinks),
    // we clamp so we never render an out-of-range page.
    const PAGE_SIZE = 4;
    const pageCount = Math.max(1, Math.ceil(visualOrder.length / PAGE_SIZE));
    const [page, setPage] = React.useState(0);
    React.useEffect(() => {
        if (page > pageCount - 1) setPage(pageCount - 1);
    }, [page, pageCount]);
    const visiblePageSlots = visualOrder.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    // Drag-and-drop state — tracks which slot is being dragged so we can
    // show drop indicators and commit the reorder on drop.
    const [dragSlot, setDragSlot] = React.useState(null);
    const [dropTarget, setDropTarget] = React.useState(null);
    // Long-press timers per slot (empty tiles only). Cleared on pointer-up or
    // leave; if the timer fires we record which slot triggered so the
    // companion click handler can swallow the upcoming click.
    const longPressTimers = React.useRef({});
    const longPressFiredRef = React.useRef(null);
    React.useEffect(() => () => {
        Object.values(longPressTimers.current).forEach(clearTimeout);
        longPressTimers.current = {};
    }, []);
    // Inline action menu shown on an empty tile after click. Two options
    // (Still / Anim) rendered inside the tile itself — no floating popover,
    // no clipping issues, dismissed by clicking outside the menu.
    const [actionMenuSlot, setActionMenuSlot] = React.useState(null);
    React.useEffect(() => {
        if (actionMenuSlot == null) return;
        const close = (e) => {
            // Bail if the click landed on a menu button — those have their
            // own handlers that close after firing the action.
            if (e.target.closest && e.target.closest('.preset-tile-action-menu')) return;
            setActionMenuSlot(null);
        };
        window.addEventListener('click', close);
        return () => window.removeEventListener('click', close);
    }, [actionMenuSlot]);
    // Hover state — anim tiles play back their captured frame sequence on
    // hover, respecting the tile's loopMode (once / loop / bounce). Still
    // tiles are static — no live-feed peek (the captured JPEG is the
    // permanent representation of the saved view).
    const [hoverAnimSlot, setHoverAnimSlot] = React.useState(null);

    const handleSaveStill = (targetSlot) => {
        if (!cam) return;
        onPTZStorePreset(cam.id, targetSlot);
        // Renaming label is preserved by App.jsx's separate label map; we just
        // need to ensure an entry exists so the slot renders as "saved".
        if (onPresetLabelsChange && !presetLabels[targetSlot]) {
            const updated = { ...(presetLabels || {}) };
            updated[targetSlot] = `P${targetSlot}`;
            onPresetLabelsChange(updated);
        }
        if (onCaptureStillThumb) onCaptureStillThumb(cam.id, targetSlot);
    };

    const handleTileClick = (slot, kind) => {
        if (!cam) return;
        if (kind === 'empty') {
            // Open the inline action menu instead of saving silently — the
            // user gets to choose Still vs Anim, and it's always clear
            // which slot the action targets.
            setActionMenuSlot(slot);
            return;
        }
        if (kind === 'anim') {
            const anim = animPresets[slot];
            const isPlayingThis = playState && playState.slot === slot;
            if (isPlayingThis) { onAnimStopPlayback(cam.id); return; }
            if (anim) onAnimPlay(slot, cam.id);
            return;
        }
        // still — recall. Stop any animation first so the preset position sticks.
        if (playState && onAnimStopPlayback) onAnimStopPlayback(cam.id);
        onPTZRecallPreset(cam.id, slot);
    };

    return (
        <div className="preset-area">
            <div className="preset-head">
                <span className="v1-label">Presets</span>
                <span className="pcount">{savedCount}/{presetSlots.length}</span>
                {pageCount > 1 && (
                    <div className="preset-pager" role="group" aria-label="Preset page">
                        <button
                            type="button"
                            className="preset-pager-btn"
                            onClick={() => setPage(p => Math.max(0, p - 1))}
                            disabled={page === 0}
                            title="Previous page"
                            aria-label="Previous preset page"
                        >
                            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M6.5 2 L 3.5 5 L 6.5 8"/></svg>
                        </button>
                        <div className="preset-pager-dots" aria-hidden="true">
                            {Array.from({ length: pageCount }, (_, i) => (
                                <button
                                    key={i}
                                    type="button"
                                    className={`preset-pager-dot${i === page ? ' active' : ''}`}
                                    onClick={() => setPage(i)}
                                    title={`Page ${i + 1}`}
                                    aria-label={`Page ${i + 1}`}
                                />
                            ))}
                        </div>
                        <button
                            type="button"
                            className="preset-pager-btn"
                            onClick={() => setPage(p => Math.min(pageCount - 1, p + 1))}
                            disabled={page === pageCount - 1}
                            title="Next page"
                            aria-label="Next preset page"
                        >
                            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 2 L 6.5 5 L 3.5 8"/></svg>
                        </button>
                    </div>
                )}
            </div>

            {/* No global STILL/ANIM buttons — recording is initiated per-slot:
                  click empty tile        → save still
                  long-press empty tile   → start MANUAL animation recording
                  right-click empty tile  → context menu with both options
                so it's always clear which slot will hold the result. */}

            <div className="preset-grid">
                {visiblePageSlots.map((n) => {
                    const kind = slotKind(n);
                    const anim = animPresets[n];
                    const stillLabel = presetLabels[n];
                    const isRec = recState && recState.slot === n;
                    const isPlay = playState && playState.slot === n;
                    const isSelected = kind === 'still' && lastRecalled === n && !isPlay;
                    const stillThumb = stillThumbs[n] || null;
                    const stillThumbUrl = _resolveStillThumb(stillThumb, thumbBaseUrl);
                    const animThumb = anim?.thumb || null;
                    const isRenaming = renaming?.slot === n && renaming?.type === kind;
                    const name = (kind === 'anim'
                        ? (anim?.label || `P${n}`)
                        : (kind === 'still' ? (stillLabel || `P${n}`) : 'Empty'));
                    // Anim tiles "preview" by playing their stored frame
                    // sequence on hover; still tiles do nothing on hover (the
                    // JPEG is permanent and shown statically).
                    const isAnimHovering = hoverAnimSlot === n && kind === 'anim' && !isRec;
                    const isDropTarget = dropTarget === n && dragSlot != null && dragSlot !== n;
                    // HW-preset state — backend confirms the slot holds a real
                    // position on the camera AND we have no thumbnail to render.
                    // Spec wants a camera-glyph + slot-number visual here so
                    // the operator knows the recall will work even without a
                    // preview image. Falls through to the diagonal "NO PREVIEW"
                    // only when the backend can't confirm the slot is saved.
                    const isHwLike = kind === 'still' && !stillThumbUrl && savedSet.has(n);

                    const isActionMenuOpen = kind === 'empty' && actionMenuSlot === n;
                    let className = 'preset-tile';
                    if (kind === 'empty' && !isRec) className += ' empty';
                    if (isActionMenuOpen) className += ' menu-open';
                    if (isRec) className += ' recording';
                    else if (isPlay) className += ' playing';
                    else if (isSelected) className += ' selected';
                    if (isDropTarget) className += ' drop-target';
                    if (dragSlot === n) className += ' dragging';

                    const draggable = kind !== 'empty' && !isRec && !!onReorder;

                    return (
                        <div
                            key={n}
                            className={className}
                            draggable={draggable}
                            onDragStart={(e) => {
                                if (!draggable) return;
                                e.dataTransfer.effectAllowed = 'move';
                                try { e.dataTransfer.setData('text/plain', String(n)); } catch (_) {}
                                setDragSlot(n);
                            }}
                            onDragOver={(e) => {
                                if (dragSlot == null || dragSlot === n) return;
                                e.preventDefault();
                                e.dataTransfer.dropEffect = 'move';
                                if (dropTarget !== n) setDropTarget(n);
                            }}
                            onDragLeave={() => { if (dropTarget === n) setDropTarget(null); }}
                            onDrop={(e) => {
                                e.preventDefault();
                                if (dragSlot == null || dragSlot === n) { setDragSlot(null); setDropTarget(null); return; }
                                if (onReorder && cam) {
                                    const next = visualOrder.slice();
                                    const fromIdx = next.indexOf(dragSlot);
                                    const toIdx = next.indexOf(n);
                                    if (fromIdx >= 0 && toIdx >= 0) {
                                        next.splice(fromIdx, 1);
                                        next.splice(toIdx, 0, dragSlot);
                                        onReorder(cam.id, next);
                                    }
                                }
                                setDragSlot(null);
                                setDropTarget(null);
                            }}
                            onDragEnd={() => { setDragSlot(null); setDropTarget(null); }}
                            onPointerDown={(e) => {
                                // Long-press on an empty tile starts MANUAL recording immediately,
                                // bypassing the modal — matches the spec's "long-press empty"
                                // shortcut for users who already know what they want.
                                if (kind !== 'empty' || !cam || !onAnimStartRecording) return;
                                if (e.button !== 0) return;
                                const slotN = n;
                                const timer = setTimeout(() => {
                                    onAnimStartRecording(slotN, cam.id);
                                    // Suppress the click that would otherwise fire on pointerup.
                                    longPressFiredRef.current = slotN;
                                }, 600);
                                longPressTimers.current[slotN] = timer;
                            }}
                            onPointerUp={() => { const t = longPressTimers.current[n]; if (t) { clearTimeout(t); delete longPressTimers.current[n]; } }}
                            onPointerLeave={() => { const t = longPressTimers.current[n]; if (t) { clearTimeout(t); delete longPressTimers.current[n]; } }}
                            onMouseEnter={() => kind === 'anim' && setHoverAnimSlot(n)}
                            onMouseLeave={() => setHoverAnimSlot(prev => (prev === n ? null : prev))}
                            onClick={() => {
                                if (isRenaming) return;
                                if (longPressFiredRef.current === n) { longPressFiredRef.current = null; return; }
                                handleTileClick(n, kind);
                            }}
                            onContextMenu={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                setCtxMenu({ slot: n, x: e.clientX, y: e.clientY, kind });
                            }}
                            title={kind === 'empty'
                                ? 'Click → save still · long-press → record animation · right-click → menu'
                                : (kind === 'anim'
                                    ? `${name} · ${(anim.duration/1000).toFixed(1)}s — click play · drag to reorder · right-click for options`
                                    : `${name} — click recall · drag to reorder · right-click for options`)}
                        >
                            {isRec && <div className="preset-tile-rec-dot" />}

                            {/* Empty tiles keep their own visual treatment (centred + or
                                inline action menu); saved tiles (still/anim) share an
                                identical 3-row structure: 16:9 thumbnail → name → foot. */}
                            {kind === 'empty' && actionMenuSlot === n ? (
                                <div className="preset-tile-action-menu" onClick={(e) => e.stopPropagation()}>
                                    <button
                                        type="button"
                                        className="preset-tile-action still"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            handleSaveStill(n);
                                            setActionMenuSlot(null);
                                        }}
                                        title="Save the current PTZ position as a still preset"
                                    >
                                        <PresetIcon name="still" size={11} />
                                        <span>Still</span>
                                    </button>
                                    <button
                                        type="button"
                                        className="preset-tile-action anim"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            onOpenRecorder(n);
                                            setActionMenuSlot(null);
                                        }}
                                        title="Record a motion path as an animation preset"
                                    >
                                        <PresetIcon name="rec" size={10} />
                                        <span>Anim</span>
                                    </button>
                                </div>
                            ) : kind === 'empty' ? (
                                <div className="preset-tile-add"><PresetIcon name="plus" size={14} /></div>
                            ) : (
                                <>
                                    {/* Type badge — top-right corner overlay so it doesn't
                                        take any layout space; the rest of the tile (thumb,
                                        name, foot) stays identical across still and anim. */}
                                    <span className={`preset-tile-type ${kind}`}>{kind === 'anim' ? 'ANIM' : 'STILL'}</span>
                                    <div className="preset-tile-thumb">
                                        {kind === 'anim' && animThumb ? (
                                            <AnimThumbResolved
                                                thumb={animThumb}
                                                baseUrl={thumbBaseUrl}
                                                playing={isAnimHovering || isPlay}
                                                mode={anim?.loopMode || 'none'}
                                            />
                                        ) : kind === 'still' && stillThumbUrl ? (
                                            <img src={stillThumbUrl} alt={name} />
                                        ) : isHwLike ? (
                                            <HwPresetMarker />
                                        ) : (
                                            <div className="nosig">NO PREVIEW</div>
                                        )}
                                    </div>

                                    {isRenaming ? (
                                        <input
                                            className="preset-rename-input"
                                            value={renaming.value}
                                            autoFocus
                                            onChange={(e) => setRenaming(r => ({ ...r, value: e.target.value }))}
                                            onBlur={() => {
                                                const v = renaming.value.trim();
                                                if (kind === 'still') {
                                                    if (onRenamePreset) onRenamePreset('still', n, v || null);
                                                    else if (onPresetLabelsChange) {
                                                        const updated = { ...(presetLabels || {}) };
                                                        if (v) updated[n] = v; else delete updated[n];
                                                        onPresetLabelsChange(updated);
                                                    }
                                                } else if (kind === 'anim') {
                                                    if (onRenamePreset) onRenamePreset('anim', n, v || null);
                                                    else if (onAnimRename && cam) onAnimRename(n, v || null, cam.id);
                                                }
                                                setRenaming(null);
                                            }}
                                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') e.target.blur(); }}
                                            onClick={(e) => e.stopPropagation()}
                                        />
                                    ) : (
                                        <div
                                            className="preset-tile-name"
                                            onDoubleClick={(e) => {
                                                e.stopPropagation();
                                                setRenaming({ type: kind, slot: n, value: (kind === 'anim' ? anim?.label : stillLabel) || '' });
                                            }}
                                        >{isRec ? 'Recording…' : name}</div>
                                    )}

                                    {/* Foot strip is always rendered on saved tiles so still and
                                        anim share identical height; anim populates it with the
                                        mode pill + duration, still leaves it empty for parity. */}
                                    <div className="preset-tile-foot">
                                        {kind === 'anim' && !isRec && (
                                            <>
                                                <ModePicker
                                                    value={anim?.loopMode || 'none'}
                                                    onChange={(m) => cam && onAnimSetLoopMode(n, m, cam.id)}
                                                />
                                                <span className="preset-tile-duration">{(anim.duration/1000).toFixed(1)}s</span>
                                            </>
                                        )}
                                    </div>
                                </>
                            )}

                            {isPlay && playState?.duration && (
                                <PlayScrubber startTime={playState.startTime} duration={playState.duration} />
                            )}
                        </div>
                    );
                })}
            </div>

            {ctxMenu && (
                <PresetContextMenu
                    menu={ctxMenu}
                    onClose={() => setCtxMenu(null)}
                    onRecall={() => {
                        if (!cam) return;
                        const k = ctxMenu.kind;
                        if (k === 'still') onPTZRecallPreset(cam.id, ctxMenu.slot);
                        else if (k === 'anim') onAnimPlay(ctxMenu.slot, cam.id);
                    }}
                    onOverwrite={() => {
                        if (!cam) return;
                        if (ctxMenu.kind === 'still') handleSaveStill(ctxMenu.slot);
                        else if (ctxMenu.kind === 'anim') onOpenRecorder(ctxMenu.slot);
                    }}
                    onRecapture={() => {
                        if (!cam || !onCaptureStillThumb) return;
                        if (ctxMenu.kind === 'still') onCaptureStillThumb(cam.id, ctxMenu.slot);
                    }}
                    onRename={() => setRenaming({ type: ctxMenu.kind, slot: ctxMenu.slot, value: '' })}
                    onDelete={() => cam && onDeletePreset && onDeletePreset(cam.id, ctxMenu.slot, ctxMenu.kind)}
                    onRecordAnim={() => onOpenRecorder(ctxMenu.slot)}
                />
            )}
        </div>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// Inline SVG icons — local to the preset module.
// ────────────────────────────────────────────────────────────────────────────
function PresetIcon({ name, size = 10 }) {
    const s = size;
    switch (name) {
        case 'play':
            return (<svg width={s} height={s} viewBox="0 0 9 9" fill="currentColor"><path d="M2.4 1.7 7 4.5 2.4 7.3z"/></svg>);
        case 'stop':
            return (<svg width={s} height={s} viewBox="0 0 9 9" fill="currentColor"><rect x="2" y="2" width="5" height="5" rx="0.5"/></svg>);
        case 'rec':
            return (<svg width={s} height={s} viewBox="0 0 9 9" fill="currentColor"><circle cx="4.5" cy="4.5" r="2.5"/></svg>);
        case 'plus':
            return (<svg width={s} height={s} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"><path d="M5 2 V 8 M 2 5 H 8"/></svg>);
        case 'still':
            return (<svg width={s} height={s} viewBox="0 0 9 9" fill="none" stroke="currentColor" strokeWidth="1.1"><rect x="1.5" y="1.5" width="6" height="6" rx="0.5"/><circle cx="4.5" cy="4.5" r="0.7" fill="currentColor"/></svg>);
        case 'once':
            return (<svg width={s} height={s} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round"><path d="M2 5 H 7"/><path d="M5.5 3 L 7.5 5 L 5.5 7"/></svg>);
        case 'loop':
            return (<svg width={s} height={s} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 3.5 A 2 2 0 1 1 2.5 6.5"/><path d="M1.2 2.8 L 2.5 3.5 L 1.8 4.8"/><path d="M7.5 6.5 A 2 2 0 1 1 7.5 3.5"/><path d="M8.8 7.2 L 7.5 6.5 L 8.2 5.2"/></svg>);
        case 'bounce':
            return (<svg width={s} height={s} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round"><path d="M2 5 H 8"/><path d="M3.5 3 L 2 5 L 3.5 7"/><path d="M6.5 3 L 8 5 L 6.5 7"/></svg>);
        case 'capture':
            return (<svg width={s} height={s} viewBox="0 0 11 11" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"><path d="M2 4 V 9 H 9 V 4 H 7.5 L 6.5 2.5 H 4.5 L 3.5 4 Z"/><circle cx="5.5" cy="6.5" r="1.4"/></svg>);
        case 'close':
            return (<svg width={s} height={s} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"><path d="M2.5 2.5 L 7.5 7.5 M 7.5 2.5 L 2.5 7.5"/></svg>);
        default:
            return null;
    }
}

function ModePicker({ value, onChange }) {
    // Storage uses 'none' for legacy compatibility; UI surface label is "Once".
    const modes = [
        { key: 'none',   icon: 'once',   label: 'Once'   },
        { key: 'loop',   icon: 'loop',   label: 'Loop'   },
        { key: 'bounce', icon: 'bounce', label: 'Bounce' },
    ];
    const current = modes.find(m => m.key === value) || modes[0];
    // Whole pill is one button — bordered/backgrounded so it reads as a
    // tappable control rather than a label. Click cycles through the three
    // modes; the change persists immediately via onAnimSetLoopMode upstream.
    return (
        <button
            type="button"
            className={`preset-tile-mode mode-${current.key}`}
            onClick={(e) => {
                e.stopPropagation();
                const i = modes.findIndex(m => m.key === value);
                const next = modes[(i + 1) % modes.length];
                onChange(next.key);
            }}
            title={`Playback: ${current.label} — click to change (Once → Loop → Bounce)`}
            aria-label={`Playback mode: ${current.label}. Click to cycle.`}
        >
            <PresetIcon name={current.icon} size={9} />
            <span>{current.label}</span>
        </button>
    );
}

function PlayScrubber({ startTime, duration }) {
    const [pct, setPct] = React.useState(0);
    React.useEffect(() => {
        if (!startTime || !duration) return;
        let raf;
        const tick = () => {
            const elapsed = Date.now() - startTime;
            // Loop visually inside one cycle so the bar resets each pass.
            const p = (elapsed % duration) / duration;
            setPct(p);
            raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(raf);
    }, [startTime, duration]);
    return (
        <div className="preset-tile-scrub"><i style={{ width: `${pct * 100}%` }} /></div>
    );
}

function AnimThumb({ frames, fps, playing, mode }) {
    const [idx, setIdx] = React.useState(0);
    const dirRef = React.useRef(1);
    // Reset to the first frame whenever playback stops or the source frame
    // list changes — so the user always sees a consistent "thumbnail" when
    // not actively hovering.
    React.useEffect(() => {
        if (!playing) { setIdx(0); dirRef.current = 1; }
    }, [playing, frames]);
    React.useEffect(() => {
        if (!playing || frames.length < 2) return;
        const ms = Math.max(60, Math.floor(1000 / (fps || 8)));
        const id = setInterval(() => {
            setIdx((i) => {
                if (mode === 'bounce') {
                    // Ping-pong: advance by dir, flip dir at either end.
                    let next = i + dirRef.current;
                    if (next >= frames.length) { dirRef.current = -1; next = frames.length - 2; }
                    else if (next < 0) { dirRef.current = 1; next = 1; }
                    return Math.max(0, Math.min(frames.length - 1, next));
                }
                if (mode === 'once') {
                    // Stop on the last frame; further interval ticks no-op.
                    if (i >= frames.length - 1) return i;
                    return i + 1;
                }
                // 'loop' and 'none' both wrap continuously — 'none' (the
                // default stored mode) still loops on hover because the
                // operator's intent is "show me the move", not "play once".
                return (i + 1) % frames.length;
            });
        }, ms);
        return () => clearInterval(id);
    }, [frames, fps, playing, mode]);
    const src = frames[idx] || frames[0];
    return <img src={src} alt="" />;
}

// Resolves an animation thumb (either a legacy { frames: [dataURL...] } or
// a new { path } reference) into the frame list the cycling component needs.
// For path-based thumbs we ask main.js for the manifest once, then build
// file:// URLs the renderer can plug straight into <img>.
function AnimThumbResolved({ thumb, baseUrl, playing, mode }) {
    const [frames, setFrames] = React.useState(thumb?.frames || []);
    const [fps, setFps] = React.useState(thumb?.fps || 8);
    React.useEffect(() => {
        if (thumb?.frames?.length) { setFrames(thumb.frames); setFps(thumb.fps || 8); return; }
        if (!thumb?.path || !baseUrl) { setFrames([]); return; }
        let cancelled = false;
        ipcRenderer.invoke('preset-thumb-load-anim', { path: thumb.path }).then((resp) => {
            if (cancelled || !resp || resp.status !== 'ok') return;
            const urls = (resp.frames || []).map(name => `${baseUrl}${thumb.path}/${name}`);
            setFrames(urls);
            setFps(resp.fps || 8);
        }).catch(() => {});
        return () => { cancelled = true; };
    }, [thumb, baseUrl]);
    if (!frames.length) return <div className="nosig">NO PREVIEW</div>;
    return <AnimThumb frames={frames} fps={fps} playing={!!playing} mode={mode || 'loop'} />;
}

// Hardware-preset marker — used when a still preset has a slot label but no
// captured thumbnail (the actual position lives in the camera's firmware
// and we have no way to render it). The preset's name still shows below
// the thumb area; the camera glyph alone signals "stored on-camera, no
// preview available".
function HwPresetMarker() {
    return (
        <div className="preset-tile-hw">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 7 H 7 L 8.5 5 H 15.5 L 17 7 H 21 V 19 H 3 Z" />
                <circle cx="12" cy="13" r="3.6" />
                <circle cx="18" cy="9.5" r="0.6" fill="currentColor" />
            </svg>
        </div>
    );
}

// Pulls the best available still-thumb URL out of whatever's stored in the
// profile: a legacy data-URL string, or an object with either a disk path
// (preferred — we build a file:// URL) or an inline data-URL fallback.
function _resolveStillThumb(thumb, baseUrl) {
    if (!thumb) return null;
    if (typeof thumb === 'string') return thumb;
    if (thumb.path && baseUrl) return baseUrl + thumb.path;
    if (thumb.dataUrl) return thumb.dataUrl;
    return null;
}

function PresetContextMenu({ menu, onClose, onRecall, onOverwrite, onRecapture, onRename, onDelete, onRecordAnim }) {
    // Clamp menu inside the viewport so it never spawns off-screen.
    const style = {
        left: Math.min(menu.x, window.innerWidth - 180),
        top: Math.min(menu.y, window.innerHeight - 220),
    };
    const wrap = (fn) => (e) => { e.stopPropagation(); onClose(); fn && fn(); };
    return (
        <div className="preset-ctx-menu" style={style} onClick={(e) => e.stopPropagation()}>
            {menu.kind !== 'empty' && (
                <button type="button" onClick={wrap(onRecall)}>
                    {menu.kind === 'anim' ? 'Play' : 'Recall'}
                </button>
            )}
            {menu.kind === 'still' && (
                <button type="button" onClick={wrap(onOverwrite)}>Overwrite position</button>
            )}
            {menu.kind === 'anim' && (
                <button type="button" onClick={wrap(onOverwrite)}>Re-record</button>
            )}
            {menu.kind === 'empty' && (
                <>
                    <button type="button" onClick={wrap(onOverwrite)}>Save still here</button>
                    <button type="button" onClick={wrap(onRecordAnim)}>Record animation</button>
                </>
            )}
            {menu.kind === 'still' && (
                <button type="button" onClick={wrap(onRecapture)}>Recapture thumbnail</button>
            )}
            {menu.kind !== 'empty' && (
                <>
                    <button type="button" onClick={wrap(onRename)}>Rename</button>
                    <hr />
                    <button type="button" className="danger" onClick={wrap(onDelete)}>Delete</button>
                </>
            )}
        </div>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// AnimRecorderModal — opens when user starts a new animation recording.
// Two modes: GUIDED (default, captures start/end positions) and MANUAL
// (records joystick freehand at 30Hz via the existing animRecording pipeline).
// ────────────────────────────────────────────────────────────────────────────
function AnimRecorderModal({
    slot, cam, existing, recState,
    onClose, onSendCommand,
    onPTZMove, onPTZStop, onPTZRecallPreset,
    ptzSpeed, zoomSpeed,
    onAnimStartRecording, onAnimStopRecording, onAnimCancelRecording,
    onSaveAnimPreset,
}) {
    const cameraId = cam?.id;
    // Remember last-used mode for this session.
    const [mode, setMode] = React.useState(() => window.__paioLastRecMode || 'guided');
    React.useEffect(() => { window.__paioLastRecMode = mode; }, [mode]);

    const [name, setName] = React.useState(existing?.label || '');
    // Guided animations now use a PTZ-speed slider instead of a raw duration
    // input. 0.2–2.0 mirrors the main workspace pan/tilt slider; the
    // estimated total duration is derived (4 s baseline at 1.0×). The slider
    // value is also serialised on the preset so handleAnimPlay can push it
    // back to the camera as VISCA preset-speed before each recall.
    const [speed, setSpeed] = React.useState(() => existing?.presetSpeed || 1.0);
    const estDurationMs = Math.max(500, Math.round(4000 / speed));
    // Playback mode lives on the tile after save; the modal only carries
    // through whatever the existing preset had so a re-record doesn't
    // accidentally reset Loop/Bounce back to Once.
    const loopMode = existing?.loopMode || 'none';

    // Guided substate.
    const [startCaptured, setStartCaptured] = React.useState(false);
    const [endCaptured, setEndCaptured] = React.useState(false);
    const startPresetId = 100 + slot;
    const endPresetId = 110 + slot;

    // Local AF + tracking state for the embedded PTZ controls. Independent
    // of the main card's state — both surfaces just dispatch VISCA
    // commands; the camera holds the canonical state.
    const [afMode, setAfMode] = React.useState('auto');
    const [trackingEnabled, setTrackingEnabled] = React.useState(false);
    const selectAfMode = (m) => {
        if (!cameraId) return;
        setAfMode(m);
        if (m === 'auto') onSendCommand('PTZ_FOCUS', { camera_id: cameraId, mode: 'auto' });
        else if (m === 'one_push') onSendCommand('PTZ_FOCUS', { camera_id: cameraId, mode: 'one_push' });
        else if (m === 'manual') onSendCommand('PTZ_FOCUS', { camera_id: cameraId, mode: 'manual_lock' });
    };
    const toggleTracking = () => {
        if (!cameraId) return;
        const next = !trackingEnabled;
        setTrackingEnabled(next);
        onSendCommand('PTZ_TRACKING', { camera_id: cameraId, enabled: next });
    };

    // Live-preview replay: once both positions are captured we automatically
    // replay the move (recall start → settle → recall end) so the operator
    // can judge the chosen speed against what the camera actually does. The
    // preview re-runs whenever speed changes; the setSpeed setter is debounced
    // so dragging the slider doesn't spam VISCA commands.
    //
    // IMPORTANT: onSendCommand and onPTZRecallPreset are prop functions that
    // get a new reference on every parent render (e.g. whenever the camera
    // stream state updates). Including them in useCallback deps causes
    // runPreview to re-create each render → the useEffect below fires again
    // → camera bounces back and forth in a loop. Fix: stable refs so
    // runPreview itself has a stable identity.
    const speedRef = React.useRef(speed);
    speedRef.current = speed;
    const onSendCommandRef = React.useRef(onSendCommand);
    onSendCommandRef.current = onSendCommand;
    const onPTZRecallPresetRef = React.useRef(onPTZRecallPreset);
    onPTZRecallPresetRef.current = onPTZRecallPreset;
    const previewTimerRef = React.useRef(null);
    const previewEndTimerRef = React.useRef(null);
    const runPreview = React.useCallback(() => {
        if (!cameraId || !startCaptured || !endCaptured) return;
        // Cancel any in-flight end-recall from a previous preview run.
        if (previewEndTimerRef.current) clearTimeout(previewEndTimerRef.current);
        const viscaSpeed = Math.max(1, Math.min(24, Math.round(12 * speedRef.current)));
        // Send speed command first, then wait 80ms for the camera to latch it
        // before issuing the recall. Without the delay the recall races ahead
        // and executes at the previous speed.
        onSendCommandRef.current('PTZ_SET_PRESET_SPEED', { camera_id: cameraId, speed: viscaSpeed });
        previewEndTimerRef.current = setTimeout(() => {
            onPTZRecallPresetRef.current && onPTZRecallPresetRef.current(cameraId, startPresetId);
            previewEndTimerRef.current = setTimeout(() => {
                previewEndTimerRef.current = null;
                onPTZRecallPresetRef.current && onPTZRecallPresetRef.current(cameraId, endPresetId);
            }, 1500);
        }, 80);
    }, [cameraId, startCaptured, endCaptured, startPresetId, endPresetId]);
    // Clean up end-recall timer on unmount.
    React.useEffect(() => () => {
        if (previewEndTimerRef.current) clearTimeout(previewEndTimerRef.current);
    }, []);
    React.useEffect(() => {
        if (!startCaptured || !endCaptured) return;
        // Debounce so slider drags don't fire a recall per pixel.
        if (previewTimerRef.current) clearTimeout(previewTimerRef.current);
        previewTimerRef.current = setTimeout(runPreview, 400);
        return () => { if (previewTimerRef.current) clearTimeout(previewTimerRef.current); };
    }, [speed, startCaptured, endCaptured, runPreview]);

    // Manual substate — driven by App.jsx's animRecording state plus a
    // synthetic timer for the displayed elapsed seconds.
    const isManualRecording = !!recState && recState.slot === slot;
    const [manualElapsed, setManualElapsed] = React.useState(0);
    React.useEffect(() => {
        if (!isManualRecording) { setManualElapsed(0); return; }
        const t0 = recState.startTime || Date.now();
        const id = setInterval(() => setManualElapsed((Date.now() - t0) / 1000), 100);
        return () => clearInterval(id);
    }, [isManualRecording, recState]);

    // Capture an 8-frame thumbnail strip during a manual recording. Sampling
    // starts when recording begins and stops when it ends or when we hit 48
    // frames (6 s at 8 fps). Kept renderer-side so we can use the existing
    // <video> registry instead of plumbing through Python.
    const thumbFramesRef = React.useRef([]);
    React.useEffect(() => {
        if (!isManualRecording) return;
        thumbFramesRef.current = [];
        const id = setInterval(() => {
            if (thumbFramesRef.current.length >= 48) return;
            const f = captureVideoFrame(cameraId, { width: 160, height: 90, quality: 0.6 });
            if (f) thumbFramesRef.current.push(f);
        }, 125); // ≈ 8 fps
        return () => clearInterval(id);
    }, [isManualRecording, cameraId]);

    const captureStart = () => {
        onSendCommand('PTZ_STORE_PRESET', { camera_id: cameraId, preset_id: startPresetId });
        setStartCaptured(true);
    };
    const captureEnd = () => {
        onSendCommand('PTZ_STORE_PRESET', { camera_id: cameraId, preset_id: endPresetId });
        setEndCaptured(true);
    };

    const handleManualToggle = () => {
        if (isManualRecording) {
            onAnimStopRecording(cameraId);
        } else {
            onAnimStartRecording(slot, cameraId);
        }
    };

    // "Has something to save" — true once a manual recording exists OR is
    // actively in progress (in which case clicking SAVE stops AND saves).
    const hasManualRecording = !!(existing && existing.keyframes?.length);
    const canSave = mode === 'guided'
        ? (startCaptured && endCaptured)
        : (isManualRecording || hasManualRecording);

    const handleSave = () => {
        if (mode === 'guided') {
            if (!startCaptured || !endCaptured) return;
            // Guided animations are 2-keyframe recall-based: settle on start,
            // then recall end. The chosen `speed` is stored on the preset and
            // pushed to the camera as VISCA preset-speed before each recall
            // at playback time (handleAnimPlay in App.jsx). Duration is
            // derived from speed (4 s baseline at 1.0×) and drives the
            // scrubber + loop/bounce cycle timing.
            const duration = estDurationMs;
            const endDelay = Math.min(600, Math.max(80, Math.floor(duration * 0.1)));
            const guidedThumb = captureVideoFrame(cameraId, { width: 160, height: 90, quality: 0.7 });
            const preset = {
                label: name.trim() || null,
                duration,
                presetSpeed: speed,
                loopMode,
                startPresetId,
                endPresetId,
                recordingMode: 'guided',
                keyframes: [{ t: endDelay, cmd: { recall_preset: endPresetId } }],
                thumb: guidedThumb
                    ? { kind: 'still-fallback', frames: [guidedThumb], fps: 1 }
                    : null,
            };
            onSaveAnimPreset(cameraId, slot, preset);
            onClose();
            return;
        }
        // Manual mode — if still recording, stop first so the base preset is
        // committed before we merge the modal's label/loop/thumb on top.
        if (isManualRecording) onAnimStopRecording(cameraId);
        const frames = thumbFramesRef.current.slice();
        onSaveAnimPreset(cameraId, slot, {
            label: name.trim() || null,
            loopMode,
            recordingMode: 'manual',
            thumb: frames.length ? { kind: 'gif-frames', frames, fps: 8 } : null,
        }, { mergeExisting: true });
        onClose();
    };

    const handleCancel = () => {
        if (isManualRecording && onAnimCancelRecording) onAnimCancelRecording(cameraId);
        onClose();
    };

    return (
        <div className="rec-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) handleCancel(); }}>
            <div className="rec-modal" onMouseDown={(e) => e.stopPropagation()}>
                <div className="rec-head">
                    <div className="rec-head-title">
                        <span className="rec-dot" />
                        <span>RECORD ANIMATION · SLOT {slot}</span>
                    </div>
                    <button className="rec-close" type="button" onClick={handleCancel} title="Cancel">
                        <PresetIcon name="close" size={10} />
                    </button>
                </div>

                <div className="rec-mode-tabs">
                    <div className={`rec-mode-tab${mode === 'guided' ? ' on' : ''}`} onClick={() => setMode('guided')}>
                        <div className="t-title"><PresetIcon name="capture" size={10} /> GUIDED</div>
                        <div className="t-desc">Capture start &amp; end positions. Camera glides between them.</div>
                    </div>
                    <div className={`rec-mode-tab${mode === 'manual' ? ' on' : ''}`} onClick={() => setMode('manual')}>
                        <div className="t-title"><PresetIcon name="rec" size={10} /> MANUAL</div>
                        <div className="t-desc">Hit record, fly the joystick, hit stop.</div>
                    </div>
                </div>

                <div className="rec-body">
                    {/* Left column: camera mirror + PTZ controls */}
                    <div className="rec-left-col">
                        {cam?.stream_url && cameraId ? (
                            <div className="rec-stage">
                                <PtzStreamMirror cameraId={cameraId} />
                            </div>
                        ) : (
                            <div className="rec-stage rec-stage-empty">No stream configured</div>
                        )}

                    <div className="rec-controls">
                        <V1Joystick
                            onMove={(d) => cameraId && onPTZMove && onPTZMove(cameraId, d)}
                            onStop={() => cameraId && onPTZStop && onPTZStop(cameraId)}
                            speedMultiplier={ptzSpeed}
                        />
                        <div className="rec-controls-right">
                            <div className="rec-zoom">
                                <span className="rec-ctrl-label">ZOOM</span>
                                <button
                                    type="button" className="rec-zoom-btn"
                                    onMouseDown={() => cameraId && onPTZMove && onPTZMove(cameraId, { direction: 'zoom_out', speed: zoomSpeed })}
                                    onMouseUp={() => cameraId && onPTZStop && onPTZStop(cameraId)}
                                    onMouseLeave={(e) => { if (e.buttons) cameraId && onPTZStop && onPTZStop(cameraId); }}
                                >−</button>
                                <button
                                    type="button" className="rec-zoom-btn"
                                    onMouseDown={() => cameraId && onPTZMove && onPTZMove(cameraId, { direction: 'zoom_in', speed: zoomSpeed })}
                                    onMouseUp={() => cameraId && onPTZStop && onPTZStop(cameraId)}
                                    onMouseLeave={(e) => { if (e.buttons) cameraId && onPTZStop && onPTZStop(cameraId); }}
                                >+</button>
                            </div>
                            <div className="rec-af-row">
                                <span className="rec-ctrl-label">FOCUS</span>
                                <div className="af-mode-pick">
                                    {[['auto', 'AF'], ['one_push', 'One'], ['manual', 'Man']].map(([m, lbl]) => (
                                        <button
                                            key={m}
                                            type="button"
                                            className={`focus-btn${afMode === m ? ' active' : ''}`}
                                            onClick={() => selectAfMode(m)}
                                        >{lbl}</button>
                                    ))}
                                </div>
                                <button
                                    type="button"
                                    className={`focus-btn${trackingEnabled ? ' active' : ''} rec-track-btn`}
                                    onClick={toggleTracking}
                                    title="Toggle onboard auto-tracking"
                                >TRACK</button>
                            </div>
                        </div>
                    </div>
                    </div>{/* end rec-left-col */}

                    {/* Right column: capture steps, speed, name */}
                    <div className="rec-right-col">
                    {mode === 'guided' ? (
                        <>
                            <div className={`rec-step${startCaptured ? ' done' : ' active'}`}>
                                <div className="rec-step-n">1</div>
                                <div>
                                    <div className="rec-step-lbl">START POSITION</div>
                                    <span className="rec-step-sub">
                                        {startCaptured ? `Captured · slot ${startPresetId}` : 'Position the camera, then capture'}
                                    </span>
                                </div>
                                <button
                                    type="button"
                                    className={`rec-step-btn${startCaptured ? ' ghost' : ' primary'}`}
                                    onClick={captureStart}
                                >{startCaptured ? 'RECAPTURE' : 'CAPTURE'}</button>
                            </div>
                            <div className={`rec-step${endCaptured ? ' done' : (startCaptured ? ' active' : '')}`}>
                                <div className="rec-step-n">2</div>
                                <div>
                                    <div className="rec-step-lbl">END POSITION</div>
                                    <span className="rec-step-sub">
                                        {endCaptured
                                            ? `Captured · slot ${endPresetId}`
                                            : startCaptured ? 'Move camera with joystick, then capture' : 'Capture START first'}
                                    </span>
                                </div>
                                <button
                                    type="button"
                                    className={`rec-step-btn${endCaptured ? ' ghost' : ' primary'}`}
                                    disabled={!startCaptured}
                                    onClick={captureEnd}
                                >{endCaptured ? 'RECAPTURE' : 'CAPTURE'}</button>
                            </div>

                            {/* Speed slider — replaces the old fixed-duration input. The
                                estimated total duration is derived (4 s baseline at 1.0×)
                                so the operator can see what their move will feel like
                                before saving. Live preview re-runs on change. */}
                            <div className="rec-speed">
                                <div className="rec-speed-head">
                                    <span className="rec-ctrl-label">PTZ SPEED</span>
                                    <span className="rec-speed-est">
                                        <span className="rec-speed-val">{speed.toFixed(1)}×</span>
                                        <span className="rec-speed-dur">~{(estDurationMs / 1000).toFixed(1)}s</span>
                                    </span>
                                </div>
                                <input
                                    type="range" min="0.2" max="2" step="0.1"
                                    value={speed}
                                    onChange={(e) => setSpeed(parseFloat(e.target.value))}
                                    className="v1-slider"
                                />
                                {startCaptured && endCaptured && (
                                    <button
                                        type="button"
                                        className="rec-step-btn rec-preview-btn"
                                        onClick={runPreview}
                                        title="Re-run the move at the current speed"
                                    >▶ PREVIEW MOVE</button>
                                )}
                            </div>
                        </>
                    ) : (
                        <div className="rec-manual-stage">
                            <div className="rec-manual-rec">
                                <button
                                    type="button"
                                    className={`rec-manual-rec-btn${isManualRecording ? ' recording' : ''}`}
                                    onClick={handleManualToggle}
                                    title={isManualRecording ? 'Stop recording' : 'Start recording'}
                                >
                                    <div className={`inner${isManualRecording ? ' recording' : ' idle'}`} />
                                </button>
                                <div className="rec-manual-status">
                                    <span className={`lbl${isManualRecording ? '' : ' idle'}`}>
                                        {isManualRecording ? '● REC · move the joystick' : 'PRESS TO RECORD'}
                                    </span>
                                    <span className="sub">Captures pan/tilt/zoom · saves an 8 fps GIF preview from the live stream</span>
                                </div>
                                <span className="rec-manual-time">{manualElapsed.toFixed(1)}s</span>
                            </div>
                        </div>
                    )}

                    {/* Playback mode (Once / Loop / Bounce) lives on the saved
                        preset tile, not here — the cycle pill in the tile's
                        foot updates the stored mode immediately. The modal
                        keeps the prior mode in state so re-recording an
                        existing slot doesn't silently reset it. */}

                    <div className="rec-meta">
                        <div className="rec-meta-row rec-meta-row-name">
                            <label>NAME</label>
                            <input
                                className="rec-input"
                                value={name}
                                onChange={(e) => setName(e.target.value)}
                                placeholder={`Preset ${slot}`}
                            />
                        </div>
                    </div>
                    </div>{/* end rec-right-col */}
                </div>{/* end rec-body */}

                <div className="rec-foot">
                    <button type="button" className="rec-foot-btn" onClick={handleCancel}>CANCEL</button>
                    <button
                        type="button"
                        className="rec-foot-btn primary"
                        disabled={!canSave}
                        onClick={handleSave}
                    >
                        {mode === 'manual'
                            ? (isManualRecording ? 'STOP & SAVE' : `SAVE TO SLOT ${slot}`)
                            : `SAVE TO SLOT ${slot}`}
                    </button>
                </div>
            </div>
        </div>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// V1ATEMCard
// ────────────────────────────────────────────────────────────────────────────
function V1ATEMCard({ atemIp, atemState, sourceLabels, onCommand, atemConnected, inputCount }) {
    const me = atemState?.mes?.['0'] || {};
    const program = me.program;
    const preview = me.preview;
    const ftbActive = !!me.ftb;
    const [trans, setTrans] = React.useState('mix');
    // Transition duration in frames at 29.97fps. Default 30f ≈ 1.0s.
    const [fadeFrames, setFadeFrames] = React.useState(30);

    const sourceLabelFor = (n) => sourceLabels[n] || `IN ${n}`;
    // Render the actual number of inputs the connected ATEM exposes
    // (Mini=4, Television Studio=8, 2 M/E=20, Constellation=40). Falls
    // back to 8 until the backend reports a count.
    const resolvedCount = Math.max(1, Math.min(40, inputCount || atemState?.input_count || 8));
    const inputs = Array.from({ length: resolvedCount }, (_, i) => i + 1);
    const subtitle = atemConnected
        ? (atemIp ? `ME1 · ${atemIp}` : 'ME1')
        : (atemIp ? `OFFLINE · ${atemIp}` : 'OFFLINE');
    const fadeSeconds = (fadeFrames / 29.97).toFixed(1);

    return (
        <div className={`v1-card atem-card${atemConnected ? '' : ' offline'}`}>
            <div className="v1-card-head">
                <div className="v1-card-title">
                    <span className={`v1-conn-dot${atemConnected ? '' : ' lost'}`} />
                    <span>ATEM</span>
                </div>
                <div className="v1-card-actions">
                    <span className="v1-label-dim">{subtitle}</span>
                </div>
            </div>
            <div className="atem-body">
                <div className="atem-section">
                    <div className="atem-section-label" style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>PROGRAM</span>
                        <span style={{ color: 'var(--fg-dim)' }}>{`PGM ${program ?? '–'} · PVW ${preview ?? '–'}`}</span>
                    </div>
                    <div className="input-row" style={{ gridTemplateColumns: `repeat(${Math.min(resolvedCount, 10)}, 1fr)` }}>
                        {inputs.map((n) => {
                            const label = sourceLabelFor(n);
                            const showLabel = label !== `IN ${n}` && label !== `Input ${n}`;
                            return (
                                <button
                                    key={n}
                                    className={`input-btn${program === n ? ' pgm' : ''}`}
                                    onClick={() => onCommand({ command: 'program', input: n, me: 0 })}
                                    title={label}
                                    type="button"
                                >
                                    <span className="input-btn-num">{n}</span>
                                    {showLabel && <span className="input-btn-label">{label}</span>}
                                </button>
                            );
                        })}
                    </div>
                </div>
                <div className="atem-section">
                    <div className="atem-section-label">PREVIEW</div>
                    <div className="input-row" style={{ gridTemplateColumns: `repeat(${Math.min(resolvedCount, 10)}, 1fr)` }}>
                        {inputs.map((n) => {
                            const label = sourceLabelFor(n);
                            const showLabel = label !== `IN ${n}` && label !== `Input ${n}`;
                            return (
                                <button
                                    key={n}
                                    className={`input-btn${preview === n ? ' pvw' : ''}`}
                                    onClick={() => onCommand({ command: 'preview', input: n, me: 0 })}
                                    title={label}
                                    type="button"
                                >
                                    <span className="input-btn-num">{n}</span>
                                    {showLabel && <span className="input-btn-label">{label}</span>}
                                </button>
                            );
                        })}
                    </div>
                </div>
                <div className="transition-row">
                    <span className="v1-label" style={{ marginRight: 4 }}>TRANS</span>
                    <div className="atem-trans-pick" style={{ flex: 1 }}>
                        {['mix', 'dip', 'wipe'].map((t) => (
                            <button
                                key={t}
                                className={trans === t ? 'active' : ''}
                                onClick={() => setTrans(t)}
                                style={{ flex: 1 }}
                                type="button"
                            >{t.toUpperCase()}</button>
                        ))}
                    </div>
                </div>
                <div className="atem-fade-row">
                    <span className="v1-label" style={{ marginRight: 4 }}>FADE TIME</span>
                    <input
                        type="range" min="1" max="250" step="1"
                        value={fadeFrames}
                        onChange={(e) => setFadeFrames(parseInt(e.target.value, 10))}
                        onPointerUp={(e) => onCommand({ command: 'SET_TRANSITION_DURATION', me: 0, duration: parseInt(e.target.value, 10) })}
                    />
                    <span className="fade-readout">{fadeFrames}f · {fadeSeconds}s</span>
                </div>
                <div className="atem-action-row">
                    <button className="atem-btn cut" onClick={() => onCommand({ command: 'cut', me: 0 })} type="button">CUT</button>
                    <button className="atem-btn" onClick={() => onCommand({ command: 'auto', me: 0, style: trans })} type="button">AUTO</button>
                    <button
                        className={`atem-btn ftb${ftbActive ? ' active' : ''}`}
                        onClick={() => onCommand({ command: 'ftb', me: 0 })}
                        type="button"
                    >FTB</button>
                </div>
            </div>
        </div>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// V1Shell — titlebar, toolbar, statusbar around the workspace grid
// ────────────────────────────────────────────────────────────────────────────
function V1Shell({
    projectName, projectSubtitle, connectionMode, MODE,
    relayLatency,
    deviceStatus, devicePings,
    bridgeStatus,
    connectedOperators, isRelay, joinCode,
    relayBridgeReconnecting, relayOperatorReconnecting,
    onSettings, onSave, onDisconnect, onHandoff,
    handoffActive, saveFlash,
    appVersion,
    // Scenes — optional. When all five are present, the toolbar renders a
    // Scenes pill with a popover for click-to-recall / right-click-to-store.
    // onSceneNamesChange: (newNamesObj) => void — enables inline rename.
    storedSceneIds, sceneNames, sceneLoading,
    onStoreScene, onRecallScene, onSceneNamesChange,
    children,
}) {
    const operators = connectedOperators?.length || 0;
    const titleSuffix = projectName ? ` — ${projectName}` : '';
    const [scenesOpen, setScenesOpen] = React.useState(false);
    const scenesRef = React.useRef(null);
    // Inline scene rename: { id: number, value: string } | null
    const [renamingScene, setRenamingScene] = React.useState(null);
    React.useEffect(() => {
        if (!scenesOpen) { setRenamingScene(null); return; }
        const onDocClick = (e) => {
            if (scenesRef.current && !scenesRef.current.contains(e.target)) {
                setScenesOpen(false);
                setRenamingScene(null);
            }
        };
        document.addEventListener('mousedown', onDocClick);
        return () => document.removeEventListener('mousedown', onDocClick);
    }, [scenesOpen]);

    const commitSceneRename = (id, value) => {
        if (!onSceneNamesChange) return;
        const trimmed = (value || '').trim();
        const updated = { ...(sceneNames || {}) };
        if (trimmed) updated[id] = trimmed; else delete updated[id];
        onSceneNamesChange(updated);
        setRenamingScene(null);
    };

    // Aggregate device statuses for status bar
    const atemEntries = Object.entries(deviceStatus.atem || {});
    const camEntries = Object.entries(deviceStatus.cameras || {});
    const camLost = camEntries.filter(([, v]) => v.status !== 'connected').length;

    const relayStatus = isRelay
        ? (relayOperatorReconnecting ? 'warn' : 'ok')
        : bridgeStatus?.relay?.connected
        ? (relayBridgeReconnecting ? 'warn' : 'ok')
        : 'warn';

    return (
        <div className="v1-shell">
            <div className="v1-titlebar">
                <div className="v1-traffic" style={{ visibility: 'hidden' }}>
                    <span /><span /><span />
                </div>
                <div className="v1-title">Production AIO — Workspace{titleSuffix}</div>
                <div style={{ width: 33, visibility: 'hidden' }} />
            </div>
            <div className="v1-toolbar">
                <div className="v1-brand-row">
                    <img src="assets/brand/logo-mark.svg" alt="" className="v1-brand-mark" width="18" height="18" />
                    <span className="v1-brand-name">PRODUCTION AIO</span>
                    {projectName && (
                        <span className="v1-project-pill">
                            <span className="v1-tdot" />
                            <span>{projectName}</span>
                            {projectSubtitle && (
                                <>
                                    <span className="v1-pill-sep">·</span>
                                    <span className="v1-pill-sub">{projectSubtitle}</span>
                                </>
                            )}
                        </span>
                    )}
                </div>
                <div className="v1-brand-row">
                    {operators > 0 && (
                        <span className="v1-project-pill" title={connectedOperators.map(o => o.name).join(', ')}>
                            <span className="v1-tdot" />
                            <span>{operators} OP{operators === 1 ? '' : 'S'}</span>
                        </span>
                    )}
                    {!isRelay && joinCode && (
                        <span className="v1-project-pill" title="Operator join code">
                            <span className="v1-tdot" />
                            <span>{joinCode}</span>
                        </span>
                    )}
                    {!isRelay && operators > 0 && onHandoff && (
                        <button
                            className={`v1-icon-btn${handoffActive ? ' active' : ''}`}
                            onClick={onHandoff}
                            title={handoffActive ? 'Resume local control' : 'Hand off to remote operator'}
                            type="button"
                        >
                            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                                <circle cx="7" cy="4" r="2" />
                                <path d="M2 12c0-2.5 2-4.5 5-4.5s5 2 5 4.5" />
                            </svg>
                        </button>
                    )}
                    {onSave && !isRelay && (
                        <button
                            className={`v1-icon-btn${saveFlash ? ' active' : ''}`}
                            onClick={onSave}
                            title="Save project"
                            type="button"
                        >
                            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M2.5 2h7l2 2v8h-9V2z" />
                                <path d="M4 2v3h5V2" />
                                <path d="M4 8h6" />
                            </svg>
                        </button>
                    )}
                    {onRecallScene && onStoreScene && (
                        <div className="v1-scenes-wrap" ref={scenesRef} style={{ position: 'relative' }}>
                            <button
                                className={`v1-icon-btn${scenesOpen ? ' active' : ''}`}
                                onClick={() => setScenesOpen(v => !v)}
                                title="Scenes — click a slot to recall, right-click to store"
                                type="button"
                            >
                                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                                    <rect x="1.5" y="2.5" width="11" height="9" rx="1.2" />
                                    <line x1="1.5" y1="5.5" x2="12.5" y2="5.5" />
                                    <line x1="4" y1="2.5" x2="4" y2="11.5" />
                                </svg>
                            </button>
                            {scenesOpen && (
                                <div className="v1-scenes-pop">
                                    <div className="v1-scenes-pop-head">SCENES</div>
                                    <div className="v1-scenes-grid">
                                        {[1, 2, 3, 4, 5, 6, 7, 8].map((id) => {
                                            const stored = (storedSceneIds || []).includes(id);
                                            const name = (sceneNames || {})[id];
                                            const isLoading = sceneLoading && sceneLoading.id === id;
                                            const isRenaming = renamingScene?.id === id;
                                            return (
                                                <div
                                                    key={id}
                                                    className={`v1-scene-slot${stored ? ' stored' : ''}${isLoading ? ' loading' : ''}`}
                                                    onClick={() => !isRenaming && stored && !isLoading && onRecallScene(id)}
                                                    onContextMenu={(e) => {
                                                        e.preventDefault();
                                                        if (!isLoading && !isRenaming) onStoreScene(id);
                                                    }}
                                                    onDoubleClick={(e) => {
                                                        e.stopPropagation();
                                                        if (onSceneNamesChange && !isLoading)
                                                            setRenamingScene({ id, value: name || '' });
                                                    }}
                                                    title={stored ? `Recall ${name || `Scene ${id}`} (right-click store · double-click rename)` : `Empty slot — right-click to store`}
                                                    style={{ cursor: stored ? 'pointer' : 'default' }}
                                                >
                                                    <span className="v1-scene-n">{id}</span>
                                                    {isRenaming ? (
                                                        <input
                                                            className="v1-scene-rename-input"
                                                            value={renamingScene.value}
                                                            autoFocus
                                                            onChange={(e) => setRenamingScene(r => ({ ...r, value: e.target.value }))}
                                                            onBlur={() => commitSceneRename(id, renamingScene.value)}
                                                            onKeyDown={(e) => {
                                                                e.stopPropagation();
                                                                if (e.key === 'Enter') commitSceneRename(id, renamingScene.value);
                                                                if (e.key === 'Escape') setRenamingScene(null);
                                                            }}
                                                            onClick={(e) => e.stopPropagation()}
                                                            maxLength={16}
                                                        />
                                                    ) : (
                                                        name && <span className="v1-scene-name">{name}</span>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                    <div className="v1-scenes-pop-foot">Click recall · right-click store · double-click rename · Ctrl+1-8</div>
                                </div>
                            )}
                        </div>
                    )}
                    <div style={{ width: 1, height: 18, background: 'var(--line)', margin: '0 4px' }} />
                    {onSettings && (
                        <button className="v1-icon-btn" onClick={onSettings} title="Settings" type="button">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.1a2 2 0 0 1-1-1.72v-.51a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                                <circle cx="12" cy="12" r="3" />
                            </svg>
                        </button>
                    )}
                    {onDisconnect && (
                        <button className="v1-icon-btn" onClick={onDisconnect} title="Disconnect" type="button">
                            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M5 12H3a1 1 0 01-1-1V3a1 1 0 011-1h2" />
                                <path d="M9 9.5L11.5 7 9 4.5" />
                                <path d="M11.5 7H5" />
                            </svg>
                        </button>
                    )}
                </div>
            </div>

            {children}

            <div className="v1-statusbar">
                <div className="status-group">
                    <div className={`status-item${relayStatus === 'ok' ? '' : relayStatus === 'warn' ? ' warn' : ' lost'}`}>
                        <span className="dot" />
                        <span>RELAY {relayStatus === 'ok' ? 'OK' : 'WAIT'}</span>
                        {relayLatency && connectionMode === MODE.RELAY && (
                            <span style={{ marginLeft: 6 }}>{relayLatency.latency_ms}ms</span>
                        )}
                    </div>
                    {atemEntries.length > 0 && (() => {
                        const ok = atemEntries.some(([, v]) => v.status === 'connected');
                        const ping = devicePings.atem;
                        return (
                            <div className={`status-item${ok ? '' : ' lost'}`}>
                                <span className="dot" />
                                <span>ATEM {ok ? 'OK' : 'OFF'}</span>
                                {ping?.reachable && <span style={{ marginLeft: 6 }}>{ping.latency_ms}ms</span>}
                            </div>
                        );
                    })()}
                    {camEntries.length > 0 && (
                        <div className={`status-item${camLost === 0 ? '' : ' lost'}`}>
                            <span className="dot" />
                            <span>CAM {camLost === 0 ? `${camEntries.length}/${camEntries.length}` : `${camEntries.length - camLost}/${camEntries.length}`}</span>
                        </div>
                    )}
                </div>
                <div className="status-group">
                    <div className="status-item">
                        <span>OPS {operators}</span>
                    </div>
                    {appVersion && (
                        <div className="status-item">
                            <span>v{appVersion}</span>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// V1ScenesRail — full-width row of 8 scene slots integrated into the
// workspace (replaces the old "tacked on" toolbar popover behavior). Click a
// stored slot to recall, right-click any slot to store the current state,
// double-click the name to rename.
// ────────────────────────────────────────────────────────────────────────────
function V1ScenesRail({
    storedSceneIds, sceneNames, sceneLoading,
    onStoreScene, onRecallScene, onSceneNamesChange,
}) {
    const [renaming, setRenaming] = React.useState(null); // { id, value } | null
    // Collapsed by default — the workspace's preset grid now claims real
    // vertical space, so we surface scenes on demand instead of always inline.
    // Session-local only (no persistence) per spec.
    const [expanded, setExpanded] = React.useState(false);
    if (!onStoreScene || !onRecallScene) return null;

    const storedCount = (storedSceneIds || []).length;

    const commit = (id, value) => {
        if (!onSceneNamesChange) { setRenaming(null); return; }
        const trimmed = (value || '').trim();
        const updated = { ...(sceneNames || {}) };
        if (trimmed) updated[id] = trimmed; else delete updated[id];
        onSceneNamesChange(updated);
        setRenaming(null);
    };

    return (
        <div className={`scenes-rail${expanded ? ' expanded' : ' collapsed'}`}>
            <button
                type="button"
                className="scenes-rail-head"
                onClick={() => setExpanded(v => !v)}
                aria-expanded={expanded}
                title={expanded ? 'Hide scenes' : 'Show scenes'}
            >
                <span className="v1-label">Scenes</span>
                {expanded ? (
                    <span className="v1-label-dim">Click recall · Right-click store · Double-click rename · Ctrl+1-8</span>
                ) : (
                    <span className="v1-label-dim">
                        {storedCount > 0 ? `${storedCount} saved` : 'None saved yet'}
                    </span>
                )}
                <span className="scenes-rail-chevron" aria-hidden="true">
                    <svg width="11" height="11" viewBox="0 0 11 11" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M2.5 4 L 5.5 7 L 8.5 4" />
                    </svg>
                </span>
            </button>
            {expanded && (
            <div className="scenes-rail-grid">
                {[1, 2, 3, 4, 5, 6, 7, 8].map((id) => {
                    const stored = (storedSceneIds || []).includes(id);
                    const name = (sceneNames || {})[id];
                    const isLoading = sceneLoading && sceneLoading.id === id;
                    const isRenaming = renaming?.id === id;
                    return (
                        <div
                            key={id}
                            className={`scene-slot${stored ? ' stored' : ''}${isLoading ? ' loading' : ''}`}
                            onClick={() => !isRenaming && stored && !isLoading && onRecallScene(id)}
                            onContextMenu={(e) => {
                                e.preventDefault();
                                if (!isLoading && !isRenaming) onStoreScene(id);
                            }}
                            onDoubleClick={(e) => {
                                e.stopPropagation();
                                if (onSceneNamesChange && !isLoading) setRenaming({ id, value: name || '' });
                            }}
                            title={stored ? `Recall ${name || `Scene ${id}`}` : `Empty slot — right-click to store`}
                        >
                            <span className="scene-slot-n">{id}</span>
                            {isRenaming ? (
                                <input
                                    className="scene-slot-rename"
                                    value={renaming.value}
                                    autoFocus
                                    onChange={(e) => setRenaming(r => ({ ...r, value: e.target.value }))}
                                    onBlur={() => commit(id, renaming.value)}
                                    onKeyDown={(e) => {
                                        e.stopPropagation();
                                        if (e.key === 'Enter') commit(id, renaming.value);
                                        if (e.key === 'Escape') setRenaming(null);
                                    }}
                                    onClick={(e) => e.stopPropagation()}
                                    maxLength={16}
                                />
                            ) : (
                                <span className="scene-slot-name">{name || (stored ? `Scene ${id}` : 'Empty')}</span>
                            )}
                        </div>
                    );
                })}
            </div>
            )}
        </div>
    );
}
