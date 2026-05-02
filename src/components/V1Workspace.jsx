// Production AIO — v1.0 Workspace
// 4-card control surface: PTZ, Video, ATEM, Mixer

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
        if (Math.abs(-y) > threshold) {
            // Screen y grows downward; flip so up = +
            tiltDir = -y > 0 ? 'up' : 'down';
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
    onAnimStartRecording, onAnimStopRecording,
    onAnimPlay, onAnimStopPlayback, onAnimSetLoopMode,
    onAnimRename,
}) {
    const [tab, setTab] = React.useState('still'); // 'still' | 'anim'
    const [afMode, setAfMode] = React.useState('auto'); // 'auto' | 'one_push' | 'manual'
    const [trackingEnabled, setTrackingEnabled] = React.useState(false);
    // Slot index that was just right-clicked; toggled on for 600ms so the
    // .recording border-pulse class lights up briefly. Without this the
    // store action is silent and feels broken.
    const [recordingFlash, setRecordingFlash] = React.useState(null);
    const flashTimerRef = React.useRef(null);
    // Inline rename state: null | { type: 'still'|'anim', slot: number, value: string }
    const [renaming, setRenaming] = React.useState(null);
    React.useEffect(() => () => { if (flashTimerRef.current) clearTimeout(flashTimerRef.current); }, []);
    const triggerStoreFlash = (slot) => {
        setRecordingFlash(slot);
        if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
        flashTimerRef.current = setTimeout(() => setRecordingFlash(null), 600);
    };

    const cam = cameras.find(c => c.id === selectedCamera) || cameras[0];
    const camStatus = cam ? deviceStatus.cameras?.[cam.id]?.status : null;
    const camDotClass = camStatus === 'connected' ? '' : (camStatus === 'reconnecting' || camStatus === 'connecting') ? 'warn' : 'lost';
    const camIp = cam?.ip || '';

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

    const presetSlots = Array.from({ length: 10 }, (_, i) => i + 1);
    const camAnimPresets = (cam && animationPresets[cam.id]) || {};
    const recState = (cam && animRecording[cam.id]) || null;
    const playState = (cam && animPlaying[cam.id]) || null;
    const lastRecalled = cam ? lastRecalledPreset[cam.id] : null;

    return (
        <div className="v1-card ptz-card">
            <div className="v1-card-head">
                <div className="v1-card-title">
                    <span className={`v1-conn-dot${camDotClass ? ' ' + camDotClass : ''}`} />
                    <span>PTZ</span>
                    {cam && (
                        <span className="v1-label-dim" style={{ marginLeft: 6 }}>
                            {cam.id.toUpperCase()}{camIp ? ` · ${camIp}` : ''}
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

            <V1Joystick
                onMove={(d) => cam && onPTZMove(cam.id, d)}
                onStop={() => cam && onPTZStop(cam.id)}
                speedMultiplier={ptzSpeed}
            />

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

            <div className="preset-area">
                <div className="preset-head">
                    <span className="v1-label">Presets</span>
                    <div className="preset-tabs">
                        <button className={`preset-tab${tab === 'still' ? ' active' : ''}`} onClick={() => setTab('still')}>STILL</button>
                        <button className={`preset-tab${tab === 'anim' ? ' active' : ''}`} onClick={() => setTab('anim')}>ANIM</button>
                    </div>
                </div>

                {tab === 'still' && (
                    <div className="preset-anim-list">
                        {presetSlots.map((n) => {
                            const label = presetLabels[n];
                            const isActive = lastRecalled === n;
                            const isFlashing = recordingFlash === n;
                            return (
                                <div
                                    key={n}
                                    className={`preset-anim-row${isActive ? ' active' : ''}${isFlashing ? ' recording' : ''}${!label ? ' empty' : ''}`}
                                    onClick={() => { if (!cam) return; onPTZRecallPreset(cam.id, n); }}
                                    title={label ? `${label} — click recall · click name to rename` : `Empty — click ⏺ to store`}
                                >
                                    <span className={`preset-anim-dot${isActive ? ' active' : ''}`} />
                                    <span className="preset-anim-n">{n}</span>
                                    {renaming?.type === 'still' && renaming?.slot === n ? (
                                        <input
                                            className="preset-rename-input"
                                            value={renaming.value}
                                            autoFocus
                                            onChange={(e) => setRenaming(r => ({ ...r, value: e.target.value }))}
                                            onBlur={() => {
                                                const v = renaming.value.trim();
                                                if (onRenamePreset) {
                                                    onRenamePreset('still', n, v || null);
                                                } else if (onPresetLabelsChange) {
                                                    const updated = { ...(presetLabels || {}) };
                                                    if (v) updated[n] = v; else delete updated[n];
                                                    onPresetLabelsChange(updated);
                                                }
                                                setRenaming(null);
                                            }}
                                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') e.target.blur(); }}
                                            onClick={(e) => e.stopPropagation()}
                                        />
                                    ) : (
                                        <span
                                            className="preset-anim-name"
                                            onClick={(e) => { e.stopPropagation(); setRenaming({ type: 'still', slot: n, value: label || '' }); }}
                                            title="Click to rename"
                                        >{label || `P${n}`}</span>
                                    )}
                                    <button
                                        className={`preset-anim-rec${isFlashing ? ' active' : ''}`}
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            if (!cam) return;
                                            onPTZStorePreset(cam.id, n);
                                            triggerStoreFlash(n);
                                        }}
                                        title={`Store current PTZ position to preset ${n}`}
                                        type="button"
                                    >⏺</button>
                                </div>
                            );
                        })}
                    </div>
                )}

                {tab === 'anim' && (
                    <div className="preset-anim-list">
                        {[1, 2, 3, 4, 5, 6].map((slot) => {
                            const preset = camAnimPresets[slot];
                            const isRec = recState && recState.slot === slot;
                            const isPlay = playState && playState.slot === slot;
                            const dur = preset?.duration ? `${(preset.duration / 1000).toFixed(1)}s` : '--';
                            const name = preset?.label || (isRec ? 'Recording…' : 'Empty');
                            return (
                                <div
                                    key={slot}
                                    className={`preset-anim-row${isPlay ? ' active' : ''}${isRec ? ' recording' : ''}${!preset && !isRec ? ' empty' : ''}`}
                                    onClick={() => {
                                        if (isRec) { onAnimStopRecording(cam.id); return; }
                                        if (isPlay) { onAnimStopPlayback(cam.id); return; }
                                        if (preset && cam) onAnimPlay(slot, cam.id);
                                    }}
                                    onContextMenu={(e) => {
                                        e.preventDefault();
                                        if (!cam) return;
                                        if (isRec) onAnimStopRecording(cam.id);
                                        else if (!playState) onAnimStartRecording(slot, cam.id);
                                    }}
                                    title={preset
                                        ? `Click play · right-click re-record · click name to rename`
                                        : 'Right-click to record'}
                                >
                                    <span className={`preset-anim-dot${isPlay ? ' active' : ''}`} />
                                    <span className="preset-anim-n">{slot}</span>
                                    <span className="preset-anim-dur">{dur}</span>
                                    {preset && onAnimSetLoopMode && (
                                        <div className="anim-mode-pick" onClick={(e) => e.stopPropagation()}>
                                            {[
                                                { key: 'none',   glyph: '▶', label: 'Once' },
                                                { key: 'loop',   glyph: '↺', label: 'Loop' },
                                                { key: 'bounce', glyph: '↔', label: 'Bounce' },
                                            ].map(({ key, glyph, label: lbl }) => (
                                                <button
                                                    key={key}
                                                    className={(preset.loopMode || 'none') === key ? 'active' : ''}
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        if (!cam) return;
                                                        onAnimSetLoopMode(slot, key, cam.id);
                                                    }}
                                                    title={lbl}
                                                    type="button"
                                                >{glyph}</button>
                                            ))}
                                        </div>
                                    )}
                                    {renaming?.type === 'anim' && renaming?.slot === slot ? (
                                        <input
                                            className="preset-rename-input"
                                            value={renaming.value}
                                            autoFocus
                                            onChange={(e) => setRenaming(r => ({ ...r, value: e.target.value }))}
                                            onBlur={() => {
                                                const v = renaming.value.trim();
                                                if (onRenamePreset) {
                                                    onRenamePreset('anim', slot, v || null);
                                                } else if (onAnimRename && cam) {
                                                    onAnimRename(slot, v || null, cam.id);
                                                }
                                                setRenaming(null);
                                            }}
                                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') e.target.blur(); }}
                                            onClick={(e) => e.stopPropagation()}
                                        />
                                    ) : (
                                        <span
                                            className="preset-anim-name"
                                            onClick={(e) => { e.stopPropagation(); setRenaming({ type: 'anim', slot, value: preset?.label || '' }); }}
                                            title="Click to rename"
                                        >{name}</span>
                                    )}
                                    <button
                                        className={`preset-anim-rec${isRec ? ' active' : ''}`}
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            if (!cam) return;
                                            if (isRec) onAnimStopRecording(cam.id);
                                            else if (!playState) onAnimStartRecording(slot, cam.id);
                                        }}
                                        title={isRec ? 'Stop recording' : `Record animation for slot ${slot}`}
                                        type="button"
                                    >{isRec ? '⏹' : '⏺'}</button>

                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        </div>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// V1ATEMCard
// ────────────────────────────────────────────────────────────────────────────
function V1ATEMCard({ atemId, atemIp, atemState, sourceLabels, onCommand, atemConnected }) {
    const me = atemState?.mes?.['0'] || {};
    const program = me.program;
    const preview = me.preview;
    const ftbActive = !!me.ftb;
    const [trans, setTrans] = React.useState('mix');
    // Transition duration in frames at 29.97fps. Backend
    // SET_TRANSITION_DURATION isn't wired yet; UI sends the command anyway so
    // it lights up when the handler lands. Default 30f ≈ 1.0s.
    const [fadeFrames, setFadeFrames] = React.useState(30);

    const sourceLabelFor = (n) => sourceLabels[n] || `IN ${n}`;
    const inputs = [1, 2, 3, 4, 5, 6, 7, 8];
    const subtitle = atemIp ? `ME1 · ${atemIp}` : 'ME1';
    const fadeSeconds = (fadeFrames / 29.97).toFixed(1);

    return (
        <div className="v1-card atem-card">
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
                    <div className="input-row">
                        {inputs.map((n) => (
                            <button
                                key={n}
                                className={`input-btn${program === n ? ' pgm' : ''}`}
                                onClick={() => onCommand({ command: 'program', input: n, me: 0 })}
                                title={sourceLabelFor(n)}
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
                                onClick={() => onCommand({ command: 'preview', input: n, me: 0 })}
                                title={sourceLabelFor(n)}
                                type="button"
                            >
                                <span className="input-btn-num">{n}</span>
                            </button>
                        ))}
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
// V1VideoCard
// ────────────────────────────────────────────────────────────────────────────
const SCENE_PRESETS = ['scene-wide', 'scene-pulpit', 'scene-choir', 'scene-prop', 'scene-media', 'scene-black'];

function V1VideoCard({ atemState, sourceLabels, onCommand, decklink, ndi, ptzCameras, isRemote, videoSources, onAddVideoSource }) {
    const [source, setSource] = React.useState('capture');
    const [mode, setMode] = React.useState('grid');
    const [focused, setFocused] = React.useState(0);
    const [captureDevices, setCaptureDevices] = React.useState([]);
    const [captureLoading, setCaptureLoading] = React.useState(false);
    const [captureError, setCaptureError] = React.useState(null);
    // showPicker: opens scan+select overlay so user can add a device to the project
    const [showPicker, setShowPicker] = React.useState(false);

    const me = atemState?.mes?.['0'] || {};
    const program = me.program;
    const preview = me.preview;

    // Fetch the list of available capture devices from the backend. Each
    // device is auto-registered as `capture_{index}` in go2rtc so we can
    // subscribe immediately without per-device config.
    const refreshCaptureDevices = React.useCallback(async () => {
        if (isRemote) {
            // Remote operators don't enumerate the bridge host's hardware here;
            // they rely on the bridge's reported capture list (future work).
            setCaptureDevices([]);
            return;
        }
        setCaptureLoading(true);
        setCaptureError(null);
        try {
            const { ipcRenderer } = require('electron');
            const resp = await ipcRenderer.invoke('send-command', { type: 'LIST_CAPTURE_DEVICES', data: {} });
            if (resp && resp.status === 'ok' && Array.isArray(resp.devices)) {
                setCaptureDevices(resp.devices);
            } else {
                setCaptureDevices([]);
                setCaptureError(resp?.message || 'Failed to list capture devices');
            }
        } catch (err) {
            setCaptureDevices([]);
            setCaptureError(err?.message || String(err));
        } finally {
            setCaptureLoading(false);
        }
    }, [isRemote]);

    React.useEffect(() => {
        // Only auto-scan when there are no project-configured sources (legacy / unconfigured profiles).
        // When videoSources is defined (even empty array), the user explicitly manages sources.
        if (source === 'capture' && videoSources == null) refreshCaptureDevices();
    }, [source, refreshCaptureDevices, videoSources]);

    // Build feed list per source. A `streamId` on a feed means we'll render a real
    // VideoPlayer; absence falls back to the CSS scene placeholder.
    let feeds = [];
    if (source === 'capture') {
        // videoSources defined → only show project-configured sources.
        // videoSources undefined → legacy auto-discover from captureDevices scan.
        const srcList = videoSources != null ? videoSources : captureDevices;
        feeds = srcList.map((dev, i) => ({
            key: `cap-${dev.index ?? i}`,
            label: dev.name || `Capture ${dev.index ?? i}`,
            subtitle: dev.subtitle || '',
            input: i + 1, // map capture slot to ATEM input number
            scene: SCENE_PRESETS[i % SCENE_PRESETS.length],
            streamId: dev.streamId || `capture_${dev.index ?? i}`,
            streamUrl: `go2rtc://${dev.streamId || `capture_${dev.index ?? i}`}`,
        }));
    } else if (source === 'ndi') {
        feeds = [];
    } else if (source === 'ptz') {
        feeds = (ptzCameras || []).map((c, i) => {
            const rtsp = (c.rtsp_url || '').trim();
            return {
                key: `ptz-${c.id}`,
                label: c.id.toUpperCase(),
                input: i + 1,
                scene: SCENE_PRESETS[i % SCENE_PRESETS.length],
                // go2rtc registers each camera under cam.id; missing rtsp_url ⇒ no live feed.
                streamId: rtsp ? c.id : null,
                streamUrl: rtsp || null,
            };
        });
    }

    // In grid mode, slice to the first 4 tiles; otherwise show all detected.
    const gridTiles = feeds.slice(0, 4);

    const tcText = () => {
        const d = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    };
    const [tc, setTc] = React.useState(tcText());
    React.useEffect(() => {
        const t = setInterval(() => setTc(tcText()), 1000);
        return () => clearInterval(t);
    }, []);

    const renderTile = (feed, isStrip) => {
        if (!feed) return null;
        const tally = program === feed.input ? 'pgm' : preview === feed.input ? 'pvw' : '';
        const cls = isStrip
            ? `video-strip-tile${tally ? ' ' + tally : ''}${focused === feed.input ? ' active' : ''}`
            : `video-tile${tally ? ' ' + tally : ''}`;
        return (
            <div
                key={feed.key}
                className={cls}
                onClick={() => {
                    if (mode === 'grid') {
                        onCommand({ command: 'preview', input: feed.input, me: 0 });
                    } else {
                        setFocused(feed.input);
                    }
                }}
                title={feed.label}
            >
                {/* Scene placeholder always present — shows behind / before the live feed lights up */}
                <div className={`feed-scene ${feed.scene || 'scene-black'}`}>
                    <span className="feed-info">{feed.label}</span>
                    {!isStrip && <span className="feed-tc">{tc}</span>}
                </div>
                {feed.streamId && (
                    <VideoPlayer
                        key={feed.streamId}
                        streamUrl={feed.streamUrl || `go2rtc://${feed.streamId}`}
                        cameraId={feed.streamId}
                        label={feed.label}
                        isRemote={isRemote}
                    />
                )}
                {!isStrip && (
                    <>
                        <div className="video-tile-meta">
                            <span>{feed.label}</span>
                        </div>
                        {tally && <div className="video-tile-tally">{tally === 'pgm' ? 'PGM' : 'PVW'}</div>}
                    </>
                )}
                {isStrip && <span className="video-strip-label">{feed.label}</span>}
            </div>
        );
    };

    const focusedFeed = feeds.find(f => f.input === focused) || feeds[0] || gridTiles[0];

    // The video card has no single device IP (it muxes capture devices, NDI,
    // and PTZ RTSP). Show the active source + feed count so the head still
    // carries the same kind of "what's plugged in" signal the other cards do.
    const headSubtitle = source === 'capture'
        ? `CAPTURE · ${videoSources != null ? videoSources.length : captureDevices.length}`
        : source === 'ptz'
            ? `PTZ · ${(ptzCameras || []).filter(c => (c.rtsp_url || '').trim()).length}`
            : 'NDI';

    return (
        <div className="v1-card video-card">
            <div className="v1-card-head">
                <div className="v1-card-title">
                    <span className="v1-conn-dot" />
                    <span>VIDEO</span>
                </div>
                <div className="v1-card-actions">
                    <span className="v1-label-dim">{headSubtitle}</span>
                </div>
            </div>
            <div className="video-tabs">
                <div className="video-tab-group">
                    <button
                        className={`video-tab${source === 'capture' ? ' active' : ''}`}
                        onClick={() => setSource('capture')}
                        type="button"
                    >
                        <span className={`v1-tdot${captureDevices.length > 0 ? '' : ' lost'}`} />
                        CAPTURE
                    </button>
                    <button
                        className={`video-tab${source === 'ndi' ? ' active' : ''}`}
                        onClick={() => setSource('ndi')}
                        type="button"
                    >
                        <span className="v1-tdot lost" />
                        NDI
                    </button>
                    <button
                        className={`video-tab${source === 'ptz' ? ' active' : ''}`}
                        onClick={() => setSource('ptz')}
                        type="button"
                    >
                        <span className={`v1-tdot${ptzCameras.length > 0 ? '' : ' lost'}`} />
                        PTZ RTSP
                    </button>
                </div>
                <div className="video-mode">
                    {source === 'capture' && (
                        <button
                            onClick={videoSources != null
                                ? () => { setShowPicker(true); refreshCaptureDevices(); }
                                : refreshCaptureDevices}
                            disabled={captureLoading}
                            title={videoSources != null ? 'Add video source to project' : 'Re-scan capture devices'}
                        >
                            {captureLoading ? '…' : videoSources != null ? '+' : '↻'}
                        </button>
                    )}
                    <button className={mode === 'grid' ? 'active' : ''} onClick={() => setMode('grid')}>GRID</button>
                    <button className={mode === 'focus' ? 'active' : ''} onClick={() => setMode('focus')}>FOCUS</button>
                </div>
            </div>
            <div className="video-stage">
                {/* Device picker overlay — shown when user clicks + to add a source to the project */}
                {showPicker && (
                    <div className="device-picker-overlay">
                        <div className="device-picker">
                            <div className="device-picker-head">Add Video Source to Project</div>
                            {captureLoading ? (
                                <span className="v1-label-dim" style={{ padding: '8px 0', fontSize: 10.5 }}>Scanning for devices…</span>
                            ) : captureDevices.length === 0 ? (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
                                    <span className="v1-label-dim" style={{ fontSize: 10.5 }}>No USB/HDMI capture devices found.</span>
                                    <span className="v1-label-dim" style={{ fontSize: 10, color: 'var(--fg-muted)' }}>Connect a capture card and rescan, or add NDI/RTSP sources via project settings.</span>
                                    <button onClick={refreshCaptureDevices} style={{ background: 'var(--card-2)', border: '1px solid var(--line)', borderRadius: 3, color: 'var(--fg-muted)', padding: '3px 10px', fontFamily: 'var(--mono-v1)', fontSize: 10, cursor: 'pointer' }}>↻ Rescan</button>
                                </div>
                            ) : (
                                <div className="device-picker-list">
                                    {captureDevices.map((dev) => {
                                        const alreadyAdded = (videoSources || []).some(s => (s.index ?? s.name) === (dev.index ?? dev.name));
                                        return (
                                            <div
                                                key={dev.index ?? dev.name}
                                                className={`device-picker-item${alreadyAdded ? ' added' : ''}`}
                                                onClick={() => {
                                                    if (alreadyAdded || !onAddVideoSource) return;
                                                    onAddVideoSource(dev);
                                                    setShowPicker(false);
                                                }}
                                            >
                                                <span>{dev.name || `Capture ${dev.index}`}</span>
                                                <span className="device-picker-badge">{alreadyAdded ? '✓ Added' : '+ Add'}</span>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                            <div className="device-picker-footer">
                                <button onClick={() => setShowPicker(false)}>Cancel</button>
                            </div>
                        </div>
                    </div>
                )}
                {source === 'capture' && feeds.length === 0 ? (
                    <div className="v1-empty">
                        {videoSources != null ? (
                            <>
                                <strong>No video sources configured</strong>
                                <span>Click <strong>+</strong> to add capture devices to this project.</span>
                            </>
                        ) : (
                            <>
                                <strong>{captureLoading ? 'Scanning for capture devices…' : 'No capture devices found'}</strong>
                                <span>{captureError || 'Plug in a USB webcam, HDMI capture, or DeckLink and click ↻ to re-scan.'}</span>
                            </>
                        )}
                    </div>
                ) : source === 'ndi' && feeds.length === 0 ? (
                    <div className="v1-empty">
                        <strong>No NDI sources configured</strong>
                        <span>Add NDI streams in Settings to see them here.</span>
                    </div>
                ) : (
                    // Both views are always mounted — toggled with display:none instead of
                    // conditional rendering so VideoPlayer streams never unmount on view switch.
                    <>
                        <div className="video-grid" style={{ display: mode === 'grid' ? '' : 'none' }}>
                            {gridTiles.map(t => renderTile(t, false))}
                        </div>
                        <div className="video-single" style={{ display: mode === 'focus' ? '' : 'none' }}>
                            <div className="video-single-stage">
                                {focusedFeed && (
                                    <div className={`feed-scene ${focusedFeed.scene || 'scene-black'}`}>
                                        <span className="feed-info">{focusedFeed.label}</span>
                                        <span className="feed-tc">{tc}</span>
                                    </div>
                                )}
                                {focusedFeed?.streamId && (
                                    <VideoPlayer
                                        key={focusedFeed.streamId}
                                        streamUrl={focusedFeed.streamUrl || `go2rtc://${focusedFeed.streamId}`}
                                        cameraId={focusedFeed.streamId}
                                        label={focusedFeed.label}
                                        isRemote={isRemote}
                                    />
                                )}
                            </div>
                            <div className="video-single-strip">
                                {(feeds.length ? feeds : gridTiles).map(t => renderTile(t, true))}
                            </div>
                        </div>
                    </>
                )}
            </div>
        </div>
    );
}

// ────────────────────────────────────────────────────────────────────────────
// V1MixerCard
// ────────────────────────────────────────────────────────────────────────────
function V1MixerCard({ mixerState, mixerConnected, meterLevels, onCommand, mixerIp, mixerModel }) {
    const [page, setPage] = React.useState('inputs1'); // inputs1 | inputs2 | fx | mixes | dca

    const channels = mixerState?.channels || {};
    const buses = mixerState?.buses || {};
    const dcas = mixerState?.dcas || {};
    const main = mixerState?.main || { fader: 0, mute: false, name: 'LR' };

    // Local meter wobble for visual interest when no real meters arriving
    const [tick, setTick] = React.useState(0);
    React.useEffect(() => {
        const t = setInterval(() => setTick(v => v + 1), 120);
        return () => clearInterval(t);
    }, []);

    const wobble = (level, idx) => {
        const base = Math.max(0, Math.min(1, level || 0));
        if (base < 0.02) return 0;
        // Pseudorandom oscillation
        const phase = (tick * 0.7 + idx * 1.3) % 6.283;
        const noise = 0.85 + 0.15 * Math.sin(phase) * Math.cos(phase * 1.7 + idx);
        return Math.max(0, Math.min(1, base * 0.92 * noise));
    };

    let strips = []; // [{ key, label, num, fader, mute, target, index, meterKey }]
    if (page === 'inputs1') {
        for (let i = 1; i <= 16; i++) {
            const ch = channels[i] || channels[String(i)];
            strips.push({
                key: `ch${i}`, num: i,
                label: ch?.name || `Ch ${i}`,
                fader: ch?.fader || 0, mute: !!ch?.mute,
                target: 'ch', index: i,
                meterKey: `ch${i}`,
            });
        }
    } else if (page === 'inputs2') {
        for (let i = 17; i <= 32; i++) {
            const ch = channels[i] || channels[String(i)];
            strips.push({
                key: `ch${i}`, num: i,
                label: ch?.name || `Ch ${i}`,
                fader: ch?.fader || 0, mute: !!ch?.mute,
                target: 'ch', index: i,
                meterKey: `ch${i}`,
            });
        }
    } else if (page === 'fx') {
        // FX returns commonly land on 29-32 in X32 setups
        for (let i = 29; i <= 32; i++) {
            const ch = channels[i] || channels[String(i)];
            strips.push({
                key: `fx${i}`, num: i,
                label: ch?.name || `FX ${i - 28}`,
                fader: ch?.fader || 0, mute: !!ch?.mute,
                target: 'ch', index: i,
                meterKey: `ch${i}`,
            });
        }
    } else if (page === 'mixes') {
        for (let i = 1; i <= 16; i++) {
            const b = buses[i] || buses[String(i)];
            strips.push({
                key: `bus${i}`, num: i,
                label: b?.name || `Mix ${i}`,
                fader: b?.fader || 0, mute: !!b?.mute,
                target: 'bus', index: i,
                meterKey: null,
            });
        }
    } else if (page === 'dca') {
        for (let i = 1; i <= 8; i++) {
            const d = dcas[i] || dcas[String(i)];
            strips.push({
                key: `dca${i}`, num: i,
                label: d?.name || `DCA ${i}`,
                fader: d?.fader || 0, mute: !!d?.mute,
                target: 'dca', index: i,
                meterKey: null,
            });
        }
    }

    const faderToDb = (f) => {
        if (f <= 0) return '-∞';
        const db = (Math.log(f) / Math.log(10)) * 20;
        return db >= 0 ? `+${db.toFixed(1)}` : db.toFixed(1);
    };

    const startFaderDrag = (e, target, index, currentFader) => {
        e.preventDefault();
        const startY = e.clientY;
        const startVal = currentFader || 0;
        const trackEl = e.currentTarget.parentElement;
        const trackHeight = trackEl ? trackEl.getBoundingClientRect().height : 200;
        const usable = Math.max(40, trackHeight - 18);

        const onMove = (ev) => {
            const dy = ev.clientY - startY;
            // Drag down = lower (subtract from value); drag up = higher
            const delta = -dy / usable;
            const newVal = Math.max(0, Math.min(1, startVal + delta));
            if (target === 'main') {
                onCommand({ command: 'fader', target: 'main', value: newVal });
            } else {
                onCommand({ command: 'fader', target, index, value: newVal });
            }
        };
        const onUp = () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
    };

    const renderStrip = (s, idx, isMaster = false) => {
        const fader = isMaster ? (main.fader || 0) : s.fader;
        // In demo/disconnected mode meterLevels is empty, so fall back to fader value
        // so meters visually track the fader position instead of showing dead silence.
        const meterLevel = s.meterKey ? (meterLevels?.[s.meterKey] || fader) : fader;
        const meterH = wobble(meterLevel, idx) * 100;
        const meterH2 = wobble(meterLevel * 0.92, idx + 7) * 100;
        // Position the cap so its bottom edge is flush with the track bottom at fader=0.
        // calc((1-fader)*100% - (1-fader)*14px) = calc((1-fader) * (100% - 14px))
        // At fader=0: top = calc(100% - 14px) → cap bottom sits exactly at 100% ✓
        // At fader=1: top = 0 → cap sits at the top of the track ✓
        return (
            <div key={isMaster ? 'master' : s.key} className={`strip${isMaster ? ' master' : ''}`}>
                <div className="strip-num">{isMaster ? 'LR' : s.num}</div>
                <div className="strip-fader-zone">
                    {/* meter-fill is a dark mask anchored to the TOP — height
                     * is the unlit portion, so as level rises the mask shrinks
                     * and reveals the gradient on the .meter container from
                     * bottom→top. See workspace.css `.meter` / `.meter-fill`. */}
                    <div className="meter">
                        <div className="meter-fill" style={{ height: `${100 - meterH}%` }} />
                    </div>
                    <div className="fader-track">
                        <div
                            className="fader-cap"
                            style={{ top: `calc(${(1 - fader) * 100}% - ${(1 - fader) * 14}px)` }}
                            onMouseDown={(e) => startFaderDrag(e, isMaster ? 'main' : s.target, isMaster ? null : s.index, fader)}
                        />
                    </div>
                    <div className="meter">
                        <div className="meter-fill" style={{ height: `${100 - meterH2}%` }} />
                    </div>
                </div>
                <div className="strip-foot">
                    <button
                        className={`mute-btn${(isMaster ? main.mute : s.mute) ? ' muted' : ''}`}
                        onClick={() => {
                            if (isMaster) {
                                onCommand({ command: 'mute', target: 'main', muted: !main.mute });
                            } else {
                                onCommand({ command: 'mute', target: s.target, index: s.index, muted: !s.mute });
                            }
                        }}
                        type="button"
                    >MUTE</button>
                    <div className="strip-name" title={isMaster ? 'Main' : s.label}>
                        {isMaster ? 'Main' : s.label}
                    </div>
                    <div className="strip-db">{faderToDb(fader)}</div>
                </div>
            </div>
        );
    };

    return (
        <div className="v1-card mixer-card">
            <div className="v1-card-head">
                <div className="v1-card-title">
                    <span className={`v1-conn-dot${mixerConnected ? '' : ' lost'}`} />
                    <span>MIXER</span>
                    <span className="v1-label-dim" style={{ marginLeft: 6 }}>
                        {mixerModel || 'X32'}{mixerIp ? ` · ${mixerIp}` : ''}
                    </span>
                </div>
            </div>
            <div className="mixer-toolbar">
                <div className="mixer-pages">
                    <button className={`mixer-page-tab${page === 'inputs1' ? ' active' : ''}`} onClick={() => setPage('inputs1')}>IN 1-16</button>
                    <button className={`mixer-page-tab${page === 'inputs2' ? ' active' : ''}`} onClick={() => setPage('inputs2')}>IN 17-32</button>
                    <button className={`mixer-page-tab${page === 'fx' ? ' active' : ''}`} onClick={() => setPage('fx')}>FX</button>
                    <button className={`mixer-page-tab${page === 'mixes' ? ' active' : ''}`} onClick={() => setPage('mixes')}>MIXES</button>
                    <button className={`mixer-page-tab${page === 'dca' ? ' active' : ''}`} onClick={() => setPage('dca')}>DCA</button>
                </div>
            </div>
            <div className="mixer-strips">
                {strips.map((s, i) => renderStrip(s, i))}
                {renderStrip({}, strips.length, true)}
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
    bridgeStatus, mixerConnected, go2rtcRunning,
    cameras, atemConnected, hasMixer, hasGo2rtc,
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
    // AI mapping — optional. When provided, render a brain icon that opens
    // the mic↔camera mapping modal in App.jsx.
    onOpenAiMapping,
    // AI production panel — optional. When handlers are provided, render an
    // AI pill button with enable/mode/hold-time popover.
    aiEnabled, aiMode, aiHoldTime,
    onAiToggleEnabled, onAiSetMode, onAiSetHoldTime,
    // Streaming — optional. When provided, renders a Go Live pill in the toolbar.
    streamOutputs, onStreamStart, onStreamStop, captureDevices,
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

    const [aiPanelOpen, setAiPanelOpen] = React.useState(false);
    const aiPanelRef = React.useRef(null);
    React.useEffect(() => {
        if (!aiPanelOpen) return;
        const onDocClick = (e) => {
            if (aiPanelRef.current && !aiPanelRef.current.contains(e.target)) setAiPanelOpen(false);
        };
        document.addEventListener('mousedown', onDocClick);
        return () => document.removeEventListener('mousedown', onDocClick);
    }, [aiPanelOpen]);

    const [goLiveOpen, setGoLiveOpen] = React.useState(false);
    const goLiveRef = React.useRef(null);
    React.useEffect(() => {
        if (!goLiveOpen) return;
        const onDocClick = (e) => {
            if (goLiveRef.current && !goLiveRef.current.contains(e.target)) setGoLiveOpen(false);
        };
        document.addEventListener('mousedown', onDocClick);
        return () => document.removeEventListener('mousedown', onDocClick);
    }, [goLiveOpen]);

    const activeStreams = Object.entries(streamOutputs || {}).filter(([, s]) => s.active);
    const isLive = activeStreams.length > 0;
    const liveUptime = isLive
        ? Math.max(...activeStreams.map(([, s]) => s.uptime || 0))
        : 0;
    const formatUptime = (sec) => {
        if (!sec) return '';
        const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
        if (h > 0) return ` ${h}h${m}m`;
        if (m > 0) return ` ${m}m${s}s`;
        return ` ${s}s`;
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
                    <div className="v1-brand-mark">
                        <span /><span /><span /><span />
                    </div>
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
                    {(onOpenAiMapping || onAiToggleEnabled) && (
                        <div className="v1-ai-btn-group">
                    {onOpenAiMapping && (
                        <button
                            className="v1-icon-btn"
                            onClick={onOpenAiMapping}
                            title="AI mic ↔ camera mapping"
                            type="button"
                        >
                            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M5 2.5a1.5 1.5 0 0 0-1.5 1.5v.6A1.8 1.8 0 0 0 2 6.5a1.8 1.8 0 0 0 1 1.6v.4A1.8 1.8 0 0 0 4.5 11h.5" />
                                <path d="M9 2.5a1.5 1.5 0 0 1 1.5 1.5v.6A1.8 1.8 0 0 1 12 6.5a1.8 1.8 0 0 1-1 1.6v.4A1.8 1.8 0 0 1 9.5 11H9" />
                                <line x1="7" y1="2.5" x2="7" y2="11" />
                            </svg>
                        </button>
                    )}
                    {onAiToggleEnabled && (
                        <div className="v1-scenes-wrap" ref={aiPanelRef} style={{ position: 'relative' }}>
                            <button
                                className={`v1-icon-btn${aiPanelOpen ? ' active' : ''}`}
                                onClick={() => setAiPanelOpen(v => !v)}
                                title="AI Production — enable / configure"
                                type="button"
                                style={{ display: 'flex', alignItems: 'center', gap: 3, padding: '0 7px', fontSize: 11, fontWeight: 600, letterSpacing: '0.04em' }}
                            >
                                <svg width="11" height="11" viewBox="0 0 11 11" fill="none" stroke={aiEnabled ? 'var(--green, #4ade80)' : 'currentColor'} strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                                    <circle cx="5.5" cy="5.5" r="3" />
                                    <line x1="5.5" y1="1" x2="5.5" y2="0" />
                                    <line x1="5.5" y1="10" x2="5.5" y2="11" />
                                    <line x1="1" y1="5.5" x2="0" y2="5.5" />
                                    <line x1="10" y1="5.5" x2="11" y2="5.5" />
                                </svg>
                                <span style={{ color: aiEnabled ? 'var(--green, #4ade80)' : 'inherit' }}>AI</span>
                            </button>
                            {aiPanelOpen && (
                                <div className="v1-scenes-pop" style={{ minWidth: 180, right: 0, left: 'auto' }}>
                                    <div className="v1-scenes-pop-head">AI PRODUCTION</div>
                                    <div style={{ padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                            <span style={{ fontSize: 11, color: 'var(--fg-dim)' }}>Enabled</span>
                                            <button
                                                onClick={() => onAiToggleEnabled(!aiEnabled)}
                                                type="button"
                                                style={{ fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 4, background: aiEnabled ? 'var(--green, #4ade80)' : 'var(--surface-2, #333)', color: aiEnabled ? '#000' : 'var(--fg)', border: 'none', cursor: 'pointer' }}
                                            >{aiEnabled ? 'ON' : 'OFF'}</button>
                                        </div>
                                        <div>
                                            <div style={{ fontSize: 10, color: 'var(--fg-dim)', marginBottom: 4 }}>MODE</div>
                                            <div style={{ display: 'flex', gap: 3 }}>
                                                {['auto', 'assist', 'override'].map((m) => (
                                                    <button
                                                        key={m}
                                                        onClick={() => onAiSetMode(m)}
                                                        type="button"
                                                        style={{ flex: 1, fontSize: 10, fontWeight: 600, padding: '3px 0', borderRadius: 4, background: aiMode === m ? 'var(--accent, #3b82f6)' : 'var(--surface-2, #333)', color: aiMode === m ? '#fff' : 'var(--fg-dim)', border: 'none', cursor: 'pointer', textTransform: 'uppercase' }}
                                                    >{m}</button>
                                                ))}
                                            </div>
                                        </div>
                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                                            <span style={{ fontSize: 11, color: 'var(--fg-dim)' }}>Hold</span>
                                            <input
                                                type="number" min="100" max="5000" step="100"
                                                value={aiHoldTime ?? 2000}
                                                onChange={(e) => onAiSetHoldTime(parseInt(e.target.value, 10))}
                                                style={{ width: 70, fontSize: 11, textAlign: 'right', background: 'var(--surface-2, #333)', border: '1px solid var(--line)', borderRadius: 4, color: 'var(--fg)', padding: '2px 4px' }}
                                            />
                                            <span style={{ fontSize: 10, color: 'var(--fg-dim)' }}>ms</span>
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}
                        </div>
                    )}
                    {(onStreamStart || isLive) && (
                        <div className="v1-go-live-wrap" ref={goLiveRef} style={{ position: 'relative' }}>
                            <button
                                className={`v1-go-live-btn${isLive ? ' live' : ''}`}
                                onClick={() => setGoLiveOpen(v => !v)}
                                type="button"
                                title={isLive ? 'Streaming — click to manage' : 'Go Live'}
                            >
                                <span className={`go-live-dot${isLive ? ' pulse' : ''}`} />
                                {isLive ? `LIVE${formatUptime(liveUptime)}` : 'GO LIVE'}
                            </button>
                            {goLiveOpen && (
                                <div className="v1-go-live-pop">
                                    <div className="v1-scenes-pop-head">STREAM OUTPUT</div>
                                    <StreamOutputPanel
                                        streamOutputs={streamOutputs}
                                        captureDevices={captureDevices || []}
                                        onStart={async (id, config) => {
                                            const r = await onStreamStart(id, config);
                                            return r;
                                        }}
                                        onStop={(id) => {
                                            if (onStreamStop) onStreamStop(id);
                                        }}
                                    />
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
                    {hasMixer && (
                        <div className={`status-item${mixerConnected ? '' : ' lost'}`}>
                            <span className="dot" />
                            <span>MIXER {mixerConnected ? 'OK' : 'OFF'}</span>
                        </div>
                    )}
                    {hasGo2rtc && (
                        <div className={`status-item${go2rtcRunning ? '' : ' warn'}`}>
                            <span className="dot" />
                            <span>VIDEO {go2rtcRunning ? 'OK' : 'WAIT'}</span>
                        </div>
                    )}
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
