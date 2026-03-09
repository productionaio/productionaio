/**
 * PTZAnimationPresets — Record and playback PTZ movement sequences
 *
 * Records joystick/zoom commands with timestamps, then replays them.
 * 6 animation preset slots per camera, with record/stop/play controls.
 *
 * Props:
 *   cameraId            - current camera ID
 *   animationPresets    - { [slotId]: { label, duration, keyframes } }
 *   onPresetsChange     - callback(newPresets) for persistence
 *   recording           - { slot } | null — which slot is recording
 *   onStartRecording    - callback(slotId) — start recording into slot
 *   onStopRecording     - callback() — stop recording
 *   playing             - { slot } | null — which slot is playing
 *   onPlay              - callback(slotId) — start playback
 *   onStopPlayback      - callback() — cancel playback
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
}) {
    const [editingSlot, setEditingSlot] = React.useState(null);
    const [editValue, setEditValue] = React.useState('');
    const editRef = React.useRef(null);

    const presets = animationPresets || {};

    const handleSlotClick = (slotId) => {
        // If currently recording — ignore clicks on other slots
        if (recording) return;

        // If currently playing this slot — stop it
        if (playing && playing.slot === slotId) {
            onStopPlayback();
            return;
        }

        // If currently playing another slot — stop that first
        if (playing) {
            onStopPlayback();
            return;
        }

        // If slot has data — play it
        if (presets[slotId]) {
            onPlay(slotId);
        }
    };

    const handleRecord = (slotId) => {
        if (recording && recording.slot === slotId) {
            // Stop recording
            onStopRecording();
        } else if (!recording && !playing) {
            // Start recording
            onStartRecording(slotId);
        }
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
        const secs = (ms / 1000).toFixed(1);
        return `${secs}s`;
    };

    return (
        <div className="ptz-animation-presets">
            <div className="animation-preset-label">Animations</div>
            <div className="animation-preset-slots">
                {[1, 2, 3, 4, 5, 6].map((slotId) => {
                    const preset = presets[slotId];
                    const isRecording = recording && recording.slot === slotId;
                    const isPlaying = playing && playing.slot === slotId;

                    return (
                        <div key={slotId} className="animation-slot-group">
                            <button
                                className={`animation-slot-btn ${preset ? 'has-data' : ''} ${isPlaying ? 'playing' : ''} ${isRecording ? 'recording-target' : ''}`}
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
                                        {isPlaying && <span className="animation-playing-icon">▶</span>}
                                        {!isPlaying && <span className="preset-num">{slotId}</span>}
                                        {preset?.label && <span className="preset-label">{preset.label}</span>}
                                        {!preset?.label && preset && <span className="preset-label">{formatDuration(preset.duration)}</span>}
                                    </>
                                )}
                            </button>
                            <button
                                className={`animation-rec-btn ${isRecording ? 'active' : ''}`}
                                onClick={() => handleRecord(slotId)}
                                title={isRecording ? 'Stop recording' : 'Record animation'}
                                type="button"
                                disabled={playing || (recording && !isRecording)}
                            >
                                {isRecording ? '■' : '●'}
                            </button>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
