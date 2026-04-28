/**
 * PTZAnimationPresets — Record and playback PTZ movement sequences
 *
 * Records joystick/zoom commands with timestamps, then replays them.
 * 6 animation preset slots per camera, with record/stop/play/loop controls.
 *
 * Props:
 *   cameraId            - current camera ID
 *   animationPresets    - { [slotId]: { label, duration, keyframes, loopMode } }
 *   onPresetsChange     - callback(newPresets) for persistence
 *   recording           - { slot } | null — which slot is recording
 *   onStartRecording    - callback(slotId) — start recording into slot
 *   onStopRecording     - callback() — stop recording
 *   playing             - { slot } | null — which slot is playing
 *   onPlay              - callback(slotId) — start playback
 *   onStopPlayback      - callback() — cancel playback
 *   onLoopModeChange    - callback(slotId, mode) — set loop mode ('none'|'loop'|'bounce')
 */
function PTZAnimationPresets({
    cameraId,
    animationPresets,
    onPresetsChange,
    recording,
    onStartRecording,
    onStopRecording,
    playing,
    onPlay,
    onStopPlayback,
    onLoopModeChange,
}) {
    const [editingSlot, setEditingSlot] = React.useState(null);
    const [editValue, setEditValue] = React.useState('');
    const editRef = React.useRef(null);

    const presets = animationPresets || {};

    const handleSlotClick = (slotId) => {
        if (recording) return;
        if (playing && playing.slot === slotId) { onStopPlayback(); return; }
        if (playing) { onStopPlayback(); return; }
        if (presets[slotId]) onPlay(slotId);
    };

    const handleRecord = (slotId) => {
        if (recording && recording.slot === slotId) {
            onStopRecording();
        } else if (!recording && !playing) {
            onStartRecording(slotId);
        }
    };

    const handleLoopToggle = (e, slotId, mode) => {
        e.stopPropagation();
        if (recording || !presets[slotId] || !onLoopModeChange) return;
        const current = presets[slotId]?.loopMode || 'none';
        onLoopModeChange(slotId, current === mode ? 'none' : mode);
    };

    const handleClear = (e, slotId) => {
        e.stopPropagation();
        if (recording || playing) return;
        const updated = { ...presets };
        delete updated[slotId];
        onPresetsChange(updated);
    };

    const startEditing = (e, slotId) => {
        e.preventDefault();
        e.stopPropagation();
        if (recording || playing) return;
        setEditingSlot(slotId);
        setEditValue(presets[slotId]?.label || '');
    };

    const commitEdit = () => {
        if (editingSlot !== null && presets[editingSlot] && onPresetsChange) {
            const updated = {
                ...presets,
                [editingSlot]: { ...presets[editingSlot], label: editValue.trim() || null },
            };
            onPresetsChange(updated);
        }
        setEditingSlot(null);
    };

    const handleEditKeyDown = (e) => {
        if (e.key === 'Enter') commitEdit();
        if (e.key === 'Escape') setEditingSlot(null);
    };

    React.useEffect(() => {
        if (editingSlot !== null && editRef.current) {
            editRef.current.focus();
            editRef.current.select();
        }
    }, [editingSlot]);

    const formatDuration = (ms) => {
        if (!ms) return '';
        return `${(ms / 1000).toFixed(1)}s`;
    };

    const hasAnyPreset = Object.keys(presets).length > 0;
    const activeSlot = recording?.slot ?? playing?.slot ?? null;
    const activePreset = activeSlot ? presets[activeSlot] : null;
    const activeLoopMode = activePreset?.loopMode || 'none';
    const activeName = activePreset?.label ? `"${activePreset.label}"` : `slot ${activeSlot}`;
    const statusText = recording
        ? `Recording ${activeName}…`
        : playing
            ? `Playing ${activeName}${activeLoopMode === 'loop' ? ' · loop' : activeLoopMode === 'bounce' ? ' · bounce' : ''}`
            : hasAnyPreset
                ? 'Tap a slot to play'
                : '';
    const statusClass = recording ? 'recording' : playing ? 'playing' : '';
    const stopActive = !!recording || !!playing;
    const handleStop = () => {
        if (recording) onStopRecording();
        else if (playing) onStopPlayback();
    };

    return (
        <div className="ptz-animation-presets">
            <div className="animation-preset-header">
                <span className="animation-preset-label">Animations</span>
                <span className={`animation-preset-status ${statusClass}`}>{statusText}</span>
                <button
                    type="button"
                    className={`animation-stop-btn ${stopActive ? 'active' : ''}`}
                    onClick={handleStop}
                    disabled={!stopActive}
                    title={recording ? 'Stop recording' : playing ? 'Stop playback' : 'Nothing to stop'}
                >
                    <span className="animation-stop-glyph">■</span>
                    Stop
                </button>
            </div>
            <div className="animation-preset-slots">
                {[1, 2, 3, 4, 5, 6].map((slotId) => {
                    const preset = presets[slotId];
                    const isRecording = recording && recording.slot === slotId;
                    const isPlaying = playing && playing.slot === slotId;
                    const loopMode = preset?.loopMode || 'none';
                    const isLoopActive = isPlaying && loopMode !== 'none';

                    return (
                        <div key={slotId} className="animation-slot-group">
                            <button
                                className={[
                                    'animation-slot-btn',
                                    preset ? 'has-data' : '',
                                    isPlaying ? 'playing' : '',
                                    isRecording ? 'recording-target' : '',
                                    isLoopActive ? 'loop-active' : '',
                                ].filter(Boolean).join(' ')}
                                onClick={() => handleSlotClick(slotId)}
                                onDoubleClick={(e) => preset && startEditing(e, slotId)}
                                onContextMenu={(e) => { e.preventDefault(); preset && handleClear(e, slotId); }}
                                title={
                                    isPlaying ? 'Click to stop' :
                                    isRecording ? 'Recording...' :
                                    preset ? `${preset.label || 'Animation ' + slotId} (${formatDuration(preset.duration)}) — Right-click to clear` :
                                    'Empty'
                                }
                                type="button"
                                disabled={recording && !isRecording}
                            >
                                {editingSlot === slotId ? (
                                    <input
                                        ref={editRef}
                                        type="text"
                                        className="preset-edit-input"
                                        value={editValue}
                                        onChange={(e) => setEditValue(e.target.value)}
                                        onBlur={commitEdit}
                                        onKeyDown={handleEditKeyDown}
                                        onClick={(e) => e.stopPropagation()}
                                        maxLength={6}
                                    />
                                ) : (
                                    <>
                                        {isPlaying && <span className="animation-playing-icon">{isLoopActive ? (loopMode === 'bounce' ? '⇌' : '↻') : '▶'}</span>}
                                        {!isPlaying && <span className="preset-num">{slotId}</span>}
                                        {preset?.label && <span className="preset-label">{preset.label}</span>}
                                        {!preset?.label && preset && <span className="preset-label">{formatDuration(preset.duration)}</span>}
                                    </>
                                )}
                            </button>
                            <div className="animation-controls-row">
                                <button
                                    className={`animation-rec-btn ${isRecording ? 'active' : ''}`}
                                    onClick={() => handleRecord(slotId)}
                                    title={isRecording ? 'Stop recording' : 'Record animation'}
                                    type="button"
                                    disabled={playing || (recording && !isRecording)}
                                >
                                    {isRecording ? '■' : '●'}
                                </button>
                                <button
                                    className={`animation-loop-btn ${loopMode === 'loop' ? 'active' : ''}`}
                                    onClick={(e) => handleLoopToggle(e, slotId, 'loop')}
                                    title={loopMode === 'loop' ? 'Loop on — click to turn off' : 'Loop: repeat from start'}
                                    type="button"
                                    disabled={!preset || recording}
                                >
                                    ↻
                                </button>
                                <button
                                    className={`animation-loop-btn animation-bounce-btn ${loopMode === 'bounce' ? 'active' : ''}`}
                                    onClick={(e) => handleLoopToggle(e, slotId, 'bounce')}
                                    title={loopMode === 'bounce' ? 'Bounce on — click to turn off' : 'Bounce: ping-pong back and forth'}
                                    type="button"
                                    disabled={!preset || recording}
                                >
                                    ⇌
                                </button>
                            </div>
                        </div>
                    );
                })}
            </div>
            {!hasAnyPreset && !recording && (
                <div className="animation-empty-hint">
                    <p className="empty-hint">
                        Hold <strong style={{color: 'var(--program)'}}>REC</strong> on a slot, move the camera, then press <strong>Stop</strong> to save the path. Tap the slot to replay it.
                    </p>
                </div>
            )}
        </div>
    );
}
