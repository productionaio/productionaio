// Production AIO — Workspace
// Two-card control surface (PTZ + ATEM) over a full-width Scenes rail.
// PTZ card embeds the optional HLS / HTTP MP4 stream preview alongside the
// joystick when a camera has stream_url set; otherwise the controls take
// the full card width.

const ipcRenderer = window.electronAPI;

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

    // Knob travel has to track the dish size — the overlay renders a smaller
    // dish than the old inline control did, and a fixed 56px throw would send
    // the knob outside the rim. 1/3 of the width keeps the knob tangent to the
    // rim at full deflection at any size (56/168 in the original layout).
    const [dishSize, setDishSize] = React.useState(168);
    React.useEffect(() => {
        const el = containerRef.current;
        if (!el) return;
        const measure = () => setDishSize(el.getBoundingClientRect().width || 168);
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver(measure);
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    const travel = dishSize / 3;
    const knobX = pos.x * travel;
    const knobY = pos.y * travel;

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
// PtzJoystickOverlay — floats V1Joystick on top of the live preview so the
// operator watches the frame they're composing instead of looking away to a
// separate control panel.
//
// Two pointer behaviours share one surface, so they get separate targets:
//   · the dish drives the camera (V1Joystick's own handlers)
//   · the grip bar above it repositions the overlay
// The wrapper is pointer-events:none so clicks anywhere else on the preview
// still reach the video underneath; only the puck itself opts back in.
//
// Position is session-local React state, deliberately not persisted — the
// on-disk profile format must not change.
// ────────────────────────────────────────────────────────────────────────────
function PtzJoystickOverlay({ onMove, onStop, speedMultiplier }) {
    // Offset from the preview's bottom-right corner, in px. Default sits the
    // puck just inside the corner where it covers the least of a typical
    // centre-weighted shot.
    const DEFAULT_POS = { right: 16, bottom: 16 };
    const [pos, setPos] = React.useState(DEFAULT_POS);
    const [dragging, setDragging] = React.useState(false);
    const wrapRef = React.useRef(null);

    const startReposition = (e) => {
        const wrap = wrapRef.current;
        const host = wrap?.offsetParent;
        if (!wrap || !host) return;
        e.preventDefault();
        e.stopPropagation();
        setDragging(true);
        const startX = e.clientX, startY = e.clientY;
        const base = { ...pos };
        const hostRect = host.getBoundingClientRect();
        const wrapRect = wrap.getBoundingClientRect();
        const MARGIN = 6;

        const move = (ev) => {
            // Right/bottom offsets grow as the pointer moves up and left.
            const nextRight = base.right - (ev.clientX - startX);
            const nextBottom = base.bottom - (ev.clientY - startY);
            setPos({
                right: Math.max(MARGIN, Math.min(hostRect.width - wrapRect.width - MARGIN, nextRight)),
                bottom: Math.max(MARGIN, Math.min(hostRect.height - wrapRect.height - MARGIN, nextBottom)),
            });
        };
        const up = () => {
            setDragging(false);
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
    };

    return (
        <div className="ptz-joy-overlay" aria-hidden="false">
            <div
                ref={wrapRef}
                className={`ptz-joy-float${dragging ? ' dragging' : ''}`}
                style={{ right: pos.right, bottom: pos.bottom }}
            >
                <div
                    className="ptz-joy-grip"
                    onPointerDown={startReposition}
                    onDoubleClick={() => setPos(DEFAULT_POS)}
                    title="Drag to move the joystick · double-click to reset"
                    role="separator"
                    aria-label="Move joystick"
                >
                    <span /><span /><span />
                </div>
                <V1Joystick onMove={onMove} onStop={onStop} speedMultiplier={speedMultiplier} />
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

// ────────────────────────────────────────────────────────────────────────────
// Panel chrome — shared by every workspace module (PTZ, switchers, scenes).
//
// Header reads: status dot · NAME · tag pills · spacer · extras · minimize.
// Everything here is presentation only. Collapse state and gutter splits are
// deliberately session-local React state — none of it is persisted, so the
// on-disk workspace/preset format is byte-for-byte unaffected by the redesign.
//
// The mockup's drag-grip dots are deliberately NOT ported: panels can't be
// reordered or torn off in this build, and a grab handle that does nothing is
// a promise the UI can't keep. The gutters are real (they resize), so those
// stay.
// ────────────────────────────────────────────────────────────────────────────

// Tone: 'red' = program/live, 'grn' = preview/ok, 'amb' = warning, '' = neutral.
function V1Tag({ tone, title, children }) {
    return <span className={`v1-p-tag${tone ? ' ' + tone : ''}`} title={title}>{children}</span>;
}

function V1Panel({
    className = '', dotClass, name, tags, headExtra,
    collapsedDefault = false, bodyStyle, children,
}) {
    const [collapsed, setCollapsed] = React.useState(!!collapsedDefault);
    return (
        <section className={`v1-card v1-panel${collapsed ? ' collapsed' : ''}${className ? ' ' + className : ''}`}>
            <div className="v1-card-head">
                {dotClass !== undefined && (
                    <span className={`v1-conn-dot${dotClass ? ' ' + dotClass : ''}`} />
                )}
                <span className="v1-p-name">{name}</span>
                {tags}
                <span className="v1-p-spacer" />
                {headExtra}
                <button
                    type="button"
                    className="v1-p-btn v1-p-min"
                    onClick={() => setCollapsed(c => !c)}
                    title={collapsed ? 'Expand panel' : 'Minimize panel'}
                    aria-expanded={!collapsed}
                    aria-label={collapsed ? 'Expand panel' : 'Minimize panel'}
                >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="m18 15-6-6-6 6" />
                    </svg>
                </button>
            </div>
            <div className="v1-panel-body" style={bodyStyle}>{children}</div>
        </section>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// V1Gutter — draggable splitter between two deck children.
//
// The split is stored as a RATIO (flex-grow on a zero basis), never as pixels.
// An earlier version wrote `flex: 0 0 <px>` on each sibling, which froze the
// deck: once you dragged the splitter the columns held those absolute widths
// forever, so widening the window left dead space on the right and narrowing
// it pushed the switcher column straight out under the deck's overflow:hidden.
// Proportions re-divide whatever width the deck currently has, so the layout
// stays fluid across window resizes and across repeated drags.
//
// Session-only: nothing is written to the profile, and a reload restores the
// default split.
// ────────────────────────────────────────────────────────────────────────────
function V1Gutter({ axis = 'v' }) {
    const ref = React.useRef(null);
    const [dragging, setDragging] = React.useState(false);

    const onPointerDown = (e) => {
        const g = ref.current;
        if (!g) return;
        const prev = g.previousElementSibling;
        const next = g.nextElementSibling;
        if (!prev || !next) return;
        e.preventDefault();
        setDragging(true);
        const horiz = axis === 'v';
        const start = horiz ? e.clientX : e.clientY;
        const pr = prev.getBoundingClientRect();
        const nr = next.getBoundingClientRect();
        const pS = horiz ? pr.width : pr.height;
        const nS = horiz ? nr.width : nr.height;
        const total = pS + nS;

        // Respect each side's real CSS floor rather than a made-up constant.
        // The old fixed MIN=160 happily dragged the switcher column below its
        // own min-width, at which point the two columns summed past the deck
        // and the card on the right was clipped on the spot.
        const floor = (el) => {
            const v = parseFloat(getComputedStyle(el)[horiz ? 'minWidth' : 'minHeight']);
            return Number.isFinite(v) && v > 0 ? v : 120;
        };
        const pMin = floor(prev);
        const nMin = floor(next);

        const move = (ev) => {
            if (total <= 0) return;
            const d = (horiz ? ev.clientX : ev.clientY) - start;
            // Clamp inside both floors, and bail out entirely if the deck is
            // currently too small to honour them (nothing sensible to do).
            const lo = pMin;
            const hi = total - nMin;
            if (hi <= lo) return;
            const np = Math.max(lo, Math.min(hi, pS + d));
            const ratio = np / total;
            // flex-basis 0 + grow ratio => the pair always divides exactly the
            // space the deck has right now, whatever that is.
            prev.style.flex = `${ratio} 1 0%`;
            next.style.flex = `${1 - ratio} 1 0%`;
        };
        const up = () => {
            setDragging(false);
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
    };

    return (
        <div
            ref={ref}
            className={`v1-gut ${axis}${dragging ? ' drag' : ''}`}
            onPointerDown={onPointerDown}
            onDoubleClick={() => {
                // Double-click resets the split back to the CSS default.
                const g = ref.current;
                if (!g) return;
                if (g.previousElementSibling) g.previousElementSibling.style.flex = '';
                if (g.nextElementSibling) g.nextElementSibling.style.flex = '';
            }}
            role="separator"
            aria-orientation={axis === 'v' ? 'vertical' : 'horizontal'}
            title="Drag to resize · double-click to reset"
        />
    );
}

// ────────────────────────────────────────────────────────────────────────────
// V1PTZCard
// ────────────────────────────────────────────────────────────────────────────
function V1PTZCard({
    cameras, selectedCamera, setSelectedCamera, deviceStatus, devicePings,
    isRemote,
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
    // recorderTarget removed — animation recording now starts directly on tile click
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
    // Don't apply the offline dim while the camera is still initialising.
    // handleConnect seeds cameras as 'connecting', so this prevents the 0.45→1.0
    // opacity snap that made video and thumbnails appear dark on first load.
    const camInitializing = !camStatus || camStatus === 'connecting' || camStatus === 'reconnecting';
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
        <V1Panel
            className={`ptz-card${!camConnected && !camInitializing ? ' offline' : ''}`}
            dotClass={camDotClass}
            name="PTZ Control"
            tags={cam && (
                // Device identity + IP stays in the panel header, exactly as before.
                <V1Tag
                    tone={camConnected ? '' : 'amb'}
                    title={camConnected ? `${cam.id} · ${camIp}` : camStatusLabel}
                >
                    {cam.id.toUpperCase()}{camStatusLabel ? ` · ${camStatusLabel}` : ''}
                </V1Tag>
            )}
        >
            {cameras.length > 1 && (
                <div className="cam-pills">
                    {cameras.map((c) => {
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

            {/* Stage — the preview is the anchor of the whole workspace now. It
                fills the card's width, stays 16:9, and carries the joystick as a
                floating overlay so the operator frames the shot while watching
                the shot. The remaining controls sit in a compact bar beneath. */}
            <div className={`ptz-stage${(cam && cam.stream_url) || (cam && isRemote) ? ' has-preview' : ''}`}>
                <div className="ptz-viewport-wrap">
                    {cam && isRemote ? (
                        // Relay mode: stream video through relay via WebRTC (VideoPlayer handles SDP offer via relay)
                        <div className="ptz-viewport" style={{ position: 'relative', background: '#000', borderRadius: 4, overflow: 'hidden', aspectRatio: '16/9', width: '100%' }}>
                            <VideoPlayer
                                key={`${cam.id}-remote`}
                                streamUrl={`go2rtc://${cam.id}`}
                                cameraId={cam.id}
                                label={cam.id.toUpperCase()}
                                isRemote={true}
                            />
                        </div>
                    ) : cam && cam.stream_url ? (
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

                    <PtzJoystickOverlay
                        onMove={(d) => cam && onPTZMove(cam.id, d)}
                        onStop={() => cam && onPTZStop(cam.id)}
                        speedMultiplier={ptzSpeed}
                    />
                </div>

                <div className="ptz-controls">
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
                    {/* Removed in v1.4.15 — hardware Auto Track never worked reliably; AI Track replaces it in a future release. See https://github.com/productionaio/productionaio/pull/39
                        Root cause since found: send_raw_visca looked for a `.conn` attribute the
                        VISCA library has never had, so every frame this button sent was dropped
                        before it hit the wire. That is fixed, and the tracking opcode is now
                        brand-routed (Datavideo uses 81 0A 11 54, not the PTZOptics 81 01 04 3F).
                        Re-enabling this needs a hardware pass on a camera that actually tracks.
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
                    */}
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
            />
        </V1Panel>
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

    // Inline recording elapsed timer — ticks every 100ms when a slot is
    // actively recording so the tile shows live elapsed time without a modal.
    const [recElapsed, setRecElapsed] = React.useState(0);
    React.useEffect(() => {
        if (!recState) { setRecElapsed(0); return; }
        const id = setInterval(() => setRecElapsed((Date.now() - (recState.startTime || Date.now())) / 1000), 100);
        return () => clearInterval(id);
    }, [recState]);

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
                            {isRec && (
                                <div className="preset-tile-rec-overlay" onClick={(e) => e.stopPropagation()}>
                                    <div className="preset-tile-rec-row">
                                        <span className="preset-tile-rec-dot" />
                                        <span className="preset-tile-rec-time">{recElapsed.toFixed(1)}s</span>
                                    </div>
                                    <button
                                        type="button"
                                        className="preset-tile-rec-stop"
                                        onClick={(e) => { e.stopPropagation(); if (onAnimStopRecording && cam) onAnimStopRecording(cam.id); }}
                                    >■ STOP</button>
                                </div>
                            )}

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
                                            if (onAnimStartRecording && cam) onAnimStartRecording(n, cam.id);
                                            setActionMenuSlot(null);
                                        }}
                                        title="Start recording a manual animation for this slot"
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
                        else if (ctxMenu.kind === 'anim') onAnimStartRecording && onAnimStartRecording(ctxMenu.slot, cam.id);
                    }}
                    onRecapture={() => {
                        if (!cam || !onCaptureStillThumb) return;
                        if (ctxMenu.kind === 'still') onCaptureStillThumb(cam.id, ctxMenu.slot);
                    }}
                    onRename={() => setRenaming({ type: ctxMenu.kind, slot: ctxMenu.slot, value: '' })}
                    onDelete={() => cam && onDeletePreset && onDeletePreset(cam.id, ctxMenu.slot, ctxMenu.kind)}
                    onRecordAnim={() => onAnimStartRecording && cam && onAnimStartRecording(ctxMenu.slot, cam.id)}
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
        <V1Panel
            className={`atem-card${atemConnected ? '' : ' offline'}`}
            dotClass={atemConnected ? '' : 'lost'}
            name="ATEM Switcher"
            tags={
                <>
                    {/* Device IP stays in the panel header — unchanged from before. */}
                    <V1Tag tone={atemConnected ? '' : 'amb'}>{subtitle}</V1Tag>
                    {atemConnected && (
                        <>
                            <V1Tag tone="red" title="Program bus">PGM {program ?? '–'}</V1Tag>
                            <V1Tag tone="grn" title="Preview bus">PVW {preview ?? '–'}</V1Tag>
                        </>
                    )}
                </>
            }
        >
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
        </V1Panel>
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
    // TODO: restore when streaming ships — tally drives the ON AIR indicator.
    // Shape: { connected, program, label, ftb } | null, derived from the
    // connected switcher's real program bus (never faked). Removed from the
    // UI for now because streaming isn't wired yet; App.jsx still computes
    // and passes it, so restoring is uncommenting the block below.
    tally,
    // Which shortcut families are actually live for this project — drives the
    // status-bar legend so it never advertises a dead key.
    hasAtem, hasCameras,
    children,
}) {
    const operators = connectedOperators?.length || 0;
    const [scenesOpen, setScenesOpen] = React.useState(false);
    // The session clock is gone — display, state and its 1s interval all
    // removed. Nothing else read it. When streaming ships and there's a real
    // stream/recording uptime to show, that timer should be driven by the
    // stream's own start time rather than by when the workspace happened to
    // open, so there is deliberately nothing left here to revive.
    // TODO: restore when streaming ships
    // const onAir = !!(tally && tally.connected && !tally.ftb && tally.program != null);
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
            {/* The OS draws a native title bar for this window, so the old
                in-app titlebar strip was pure duplication — folded into this
                single top bar, reclaiming 36px of vertical space. */}
            <header className="v1-topbar">
                <div className="v1-brand-row">
                    <img src="assets/brand/logo-mark.svg" alt="" className="v1-brand-mark" width="18" height="18" />
                    <span className="v1-brand-name">Production AIO</span>
                    {projectName && (
                        <>
                            <span className="v1-tb-div" />
                            <span className="v1-svc" title={projectName}>
                                {projectName}
                                {projectSubtitle && <span className="v1-svc-sub"> · {projectSubtitle}</span>}
                            </span>
                        </>
                    )}
                </div>

                {/* TODO: restore when streaming ships — the ON AIR / STANDBY
                    indicator lived here, in a .v1-livegrp wrapper centred in the
                    bar. Pulled because streaming isn't wired yet and a
                    live-looking badge not tied to a real stream is worse than no
                    badge. `tally` is still computed in App.jsx and passed in.
                <div className="v1-livegrp">
                    {tally && (
                        onAir ? (
                            <span className="v1-onair" title={`Program: ${tally.label || `input ${tally.program}`}`}>
                                <span className="v1-bdot" />
                                ON AIR
                                {tally.label && <span className="v1-onair-src">{tally.label}</span>}
                            </span>
                        ) : (
                            <span className="v1-offair" title={tally.ftb ? 'Faded to black' : (tally.connected ? 'No program source' : 'Switcher offline')}>
                                {tally.ftb ? 'FTB' : tally.connected ? 'STANDBY' : 'NO SWITCHER'}
                            </span>
                        )
                    )}
                </div>
                */}

                <div className="v1-brand-row v1-tb-right">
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
            </header>
            <div className="v1-liveline" aria-hidden="true" />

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
                {/* Shortcut legend — every binding listed here is a real one
                    registered in App.jsx's handleKeyDown, and each is shown
                    only when it actually fires. Space/Enter/F/1–8 are all
                    guarded by `connectedChurch?.atem_ip` in the handler, so on
                    a TriCaster- or GoStream-only project they do nothing and
                    advertising them would send an operator hunting for a key
                    that never worked. */}
                <div className="status-hints">
                    {hasAtem && (
                        <>
                            <span><kbd className="v1-kbd">Space</kbd> Cut</span>
                            <span><kbd className="v1-kbd">Enter</kbd> Auto</span>
                            <span><kbd className="v1-kbd">F</kbd> FTB</span>
                            <span><kbd className="v1-kbd">1–8</kbd> Preview</span>
                        </>
                    )}
                    {hasCameras && <span><kbd className="v1-kbd">↑↓←→</kbd> PTZ</span>}
                    <span><kbd className="v1-kbd">⌃1–8</kbd> Scenes</span>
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
        <section className={`scenes-rail v1-panel${expanded ? ' expanded' : ' collapsed'}`}>
            <button
                type="button"
                className="scenes-rail-head"
                onClick={() => setExpanded(v => !v)}
                aria-expanded={expanded}
                title={expanded ? 'Hide scenes' : 'Show scenes'}
            >
                <span className="v1-p-name">Scenes</span>
                <V1Tag tone={storedCount > 0 ? 'grn' : ''}>
                    {storedCount > 0 ? `${storedCount} saved` : 'None saved yet'}
                </V1Tag>
                <span className="v1-p-spacer" />
                {expanded && (
                    <span className="scenes-rail-hint">Click recall · right-click store · double-click rename</span>
                )}
                <span className="v1-kbd">⌃1–8</span>
                <span className="scenes-rail-chevron" aria-hidden="true">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="m18 15-6-6-6 6" />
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
                            title={stored ? `Recall ${name || `Scene ${id}`} (Ctrl+${id})` : `Empty slot — right-click to store`}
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
        </section>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// V1TriCasterCard — NewTek/Vizrt TriCaster video switcher control card
// MVP: PGM row, PVW row, TAKE (cut), AUTO. T-bar / audio / macros are TODO.
// ────────────────────────────────────────────────────────────────────────────
function V1TriCasterCard({ tcIp, tcState, onCommand, tcConnected, tcStatus }) {
    const program = tcState?.program;
    const preview = tcState?.preview;
    const labels = tcState?.labels || {};
    const inputCount = Math.max(8, tcState?.input_count || 8);
    const inputs = Array.from({ length: inputCount }, (_, i) => i + 1);
    const isReconnecting = !tcConnected && tcStatus === 'reconnecting';
    const subtitle = tcConnected
        ? (tcIp ? `${tcIp}` : 'ONLINE')
        : isReconnecting
            ? (tcIp ? `CONNECTING · ${tcIp}` : 'CONNECTING...')
            : (tcIp ? `OFFLINE · ${tcIp}` : 'OFFLINE');

    const labelFor = (n) => labels[String(n)] || `Input ${n}`;

    return (
        <V1Panel
            className={`atem-card${tcConnected ? '' : ' offline'}`}
            dotClass={tcConnected ? '' : 'lost'}
            name="TriCaster"
            tags={
                <>
                    <V1Tag tone={tcConnected ? '' : 'amb'}>{subtitle}</V1Tag>
                    {tcConnected && (
                        <>
                            <V1Tag tone="red" title="Program bus">PGM {program ?? '–'}</V1Tag>
                            <V1Tag tone="grn" title="Preview bus">PVW {preview ?? '–'}</V1Tag>
                        </>
                    )}
                </>
            }
        >
            <div className="atem-body">
                <div className="atem-section">
                    <div className="atem-section-label" style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>PROGRAM</span>
                        <span style={{ color: 'var(--fg-dim)' }}>{`PGM ${program ?? '–'} · PVW ${preview ?? '–'}`}</span>
                    </div>
                    <div className="input-row">
                        {inputs.map((n) => (
                            <button
                                key={n}
                                className={`input-btn${program === n ? ' pgm' : ''}`}
                                onClick={() => tcConnected && onCommand({ command: 'program', input: n })}
                                title={tcConnected ? labelFor(n) : 'TriCaster offline'}
                                disabled={!tcConnected}
                                type="button"
                            >
                                <span className="input-btn-num">{n}</span>
                            </button>
                        ))}
                    </div>
                </div>
                <div className="atem-section">
                    <div className="atem-section-label">PREVIEW</div>
                    <div className="input-row">
                        {inputs.map((n) => (
                            <button
                                key={n}
                                className={`input-btn${preview === n ? ' pvw' : ''}`}
                                onClick={() => tcConnected && onCommand({ command: 'preview', input: n })}
                                title={tcConnected ? labelFor(n) : 'TriCaster offline'}
                                disabled={!tcConnected}
                                type="button"
                            >
                                <span className="input-btn-num">{n}</span>
                            </button>
                        ))}
                    </div>
                </div>
                <div className="atem-action-row">
                    <button className="atem-btn cut" onClick={() => tcConnected && onCommand({ command: 'cut' })} disabled={!tcConnected} type="button">TAKE</button>
                    <button className="atem-btn" onClick={() => tcConnected && onCommand({ command: 'auto' })} disabled={!tcConnected} type="button">AUTO</button>
                </div>
            </div>
        </V1Panel>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// V1GoStreamCard — OSEE GoStream video switcher control card
// ────────────────────────────────────────────────────────────────────────────
function V1GoStreamCard({ gsIp, gsState, onCommand, gsConnected, gsStatus }) {
    const program = gsState?.program;
    const preview = gsState?.preview;
    const inputs = [1, 2, 3, 4, 5, 6, 7, 8];
    const isReconnecting = !gsConnected && gsStatus === 'reconnecting';
    const subtitle = gsConnected
        ? (gsIp ? `${gsIp}` : 'ONLINE')
        : isReconnecting
            ? (gsIp ? `CONNECTING · ${gsIp}` : 'CONNECTING...')
            : (gsIp ? `OFFLINE · ${gsIp}` : 'OFFLINE');

    return (
        <V1Panel
            className={`atem-card${gsConnected ? '' : ' offline'}`}
            dotClass={gsConnected ? '' : 'lost'}
            name="GoStream"
            tags={
                <>
                    <V1Tag tone={gsConnected ? '' : 'amb'}>{subtitle}</V1Tag>
                    {gsConnected && (
                        <>
                            <V1Tag tone="red" title="Program bus">PGM {program ?? '–'}</V1Tag>
                            <V1Tag tone="grn" title="Preview bus">PVW {preview ?? '–'}</V1Tag>
                        </>
                    )}
                </>
            }
        >
            <div className="atem-body">
                <div className="atem-section">
                    <div className="atem-section-label" style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>PROGRAM</span>
                        <span style={{ color: 'var(--fg-dim)' }}>{`PGM ${program ?? '–'} · PVW ${preview ?? '–'}`}</span>
                    </div>
                    <div className="input-row">
                        {inputs.map((n) => (
                            <button
                                key={n}
                                className={`input-btn${program === n ? ' pgm' : ''}`}
                                onClick={() => gsConnected && onCommand({ command: 'program', input: n })}
                                title={gsConnected ? `Input ${n}` : 'GoStream offline'}
                                disabled={!gsConnected}
                                type="button"
                            >
                                <span className="input-btn-num">{n}</span>
                            </button>
                        ))}
                    </div>
                </div>
                <div className="atem-section">
                    <div className="atem-section-label">PREVIEW</div>
                    <div className="input-row">
                        {inputs.map((n) => (
                            <button
                                key={n}
                                className={`input-btn${preview === n ? ' pvw' : ''}`}
                                onClick={() => gsConnected && onCommand({ command: 'preview', input: n })}
                                title={gsConnected ? `Input ${n}` : 'GoStream offline'}
                                disabled={!gsConnected}
                                type="button"
                            >
                                <span className="input-btn-num">{n}</span>
                            </button>
                        ))}
                    </div>
                </div>
                <div className="atem-action-row">
                    <button className="atem-btn cut" onClick={() => gsConnected && onCommand({ command: 'cut' })} disabled={!gsConnected} type="button">CUT</button>
                    <button className="atem-btn" onClick={() => gsConnected && onCommand({ command: 'auto' })} disabled={!gsConnected} type="button">AUTO</button>
                </div>
            </div>
        </V1Panel>
    );
}
