const { ipcRenderer } = require('electron');

// ─── PTZ Animation Helpers ────────────────────────────────────────────────────

function _reverseCmd(cmd) {
    if (!cmd) return cmd;
    const FLIP = { left: 'right', right: 'left', up: 'down', down: 'up', zoom_in: 'zoom_out', zoom_out: 'zoom_in' };
    if (FLIP[cmd.direction] !== undefined) {
        return { ...cmd, direction: FLIP[cmd.direction] };
    }
    if (cmd.direction === 'pantilt') {
        const FLIPD = { left: 'right', right: 'left', up: 'down', down: 'up', stop: 'stop' };
        return {
            ...cmd,
            pan_direction: FLIPD[cmd.pan_direction] || cmd.pan_direction,
            tilt_direction: FLIPD[cmd.tilt_direction] || cmd.tilt_direction,
        };
    }
    return cmd;
}

// Reverse a keyframe sequence for bounce mode.
// Recordings always contain stop commands (when the joystick is released mid-recording
// and as a final stop marker). Including these stops when reversing causes the bounce
// pass to open with a stop at t=0, so the camera never visibly moves.
//
// Fix: extract only the actual movement segments (non-stop commands), each paired
// with the duration it runs until the NEXT keyframe. Reverse and flip those segments.
// This correctly retraces the camera's path regardless of how many stops were recorded.
function _buildBounceKeyframes(keyframes) {
    if (!keyframes || keyframes.length < 2) return keyframes || [];

    // Collect movement-only segments: each non-stop command paired with how long
    // it runs (time until the next keyframe). Stops are ignored.
    const segments = [];
    for (let i = 0; i < keyframes.length - 1; i++) {
        const kf = keyframes[i];
        if (!kf.cmd || kf.cmd.direction === 'stop') continue;
        const duration = keyframes[i + 1].t - kf.t;
        if (duration > 0) segments.push({ cmd: kf.cmd, duration });
    }

    // Nothing to bounce (recording had no real movement)
    if (segments.length === 0) return [{ t: 0, cmd: { direction: 'stop' } }];

    // Reverse the order and flip each direction so the camera retraces its path
    segments.reverse();
    let t = 0;
    const result = segments.map(seg => {
        const kf = { t, cmd: _reverseCmd(seg.cmd) };
        t += seg.duration;
        return kf;
    });
    result.push({ t, cmd: { direction: 'stop' } });
    return result;
}

// Main App Component
function App() {
    const { VIEW, MODE, RELAY, POLL, SILENT_COMMANDS } = PAIO;
    const [status, setStatus] = React.useState('Ready');
    const [isModalOpen, setIsModalOpen] = React.useState(false);
    const [isWorkspaceSettingsOpen, setIsWorkspaceSettingsOpen] = React.useState(false);
    const [connectedChurch, setConnectedChurch] = React.useState(null);
    const [cameras, setCameras] = React.useState([]);
    const [selectedCamera, setSelectedCamera] = React.useState(null);
    const [atemState, setAtemState] = React.useState(null); // { mes: { "0": { program, preview } } }
    const [sourceLabels, setSourceLabels] = React.useState({}); // { inputNum: "Label" }
    const [presetLabels, setPresetLabels] = React.useState({}); // { presetId: "Label" }
    const [lastRecalledPreset, setLastRecalledPreset] = React.useState({}); // { cameraId: presetId }
    const [ptzSpeed, setPtzSpeed] = React.useState(1.0);
    const [zoomSpeed, setZoomSpeed] = React.useState(4); // VISCA zoom speed 1-7
    const [sceneNames, setSceneNames] = React.useState({}); // { sceneId: "Name" }
    const [storedSceneIds, setStoredSceneIds] = React.useState([]); // IDs of scenes that have data
    const [deviceStatus, setDeviceStatus] = React.useState({
        atem: {},      // { atem_id: { status, sim } }
        cameras: {},   // { cam_id: { status, sim } }
    });
    const [devicePings, setDevicePings] = React.useState({}); // { device_key: { latency_ms, reachable } }
    const [connectionMode, setConnectionMode] = React.useState(MODE.LOCAL);
    const [isConnecting, setIsConnecting] = React.useState(false);
    const [sceneLoading, setSceneLoading] = React.useState(null); // null | { type: 'store'|'recall', id }
    const [backendError, setBackendError] = React.useState(null); // { message, fatal }
    const [updateAvailable, setUpdateAvailable] = React.useState(null); // { version }
    const [mixerState, setMixerState] = React.useState(null); // { channels, dcas, buses, main, mix_bus, connected }

    // ─── AI Production (Phase 5a) ───────────────────────────────────────
    const [aiProdConfig, setAiProdConfig] = React.useState(null);     // { enabled, mic_camera_map, ... }
    const [aiProdState, setAiProdState] = React.useState(null);       // { active_channels, primary_speaker, ... }
    const [aiMeterLevels, setAiMeterLevels] = React.useState({});     // { ch1: 0.42, ... }
    const [showAiMappingModal, setShowAiMappingModal] = React.useState(false);

    // ─── PTZ Animation Presets ──────────────────────────────────────────
    // All animation state is keyed by cameraId so recording and playback are
    // fully independent per camera (cam2 can record while cam1 plays, etc.).
    const [animationPresets, setAnimationPresets] = React.useState({}); // { [cameraId]: { [slot]: { label, duration, keyframes } } }
    const [animRecording, setAnimRecording] = React.useState({});      // { [cameraId]: { slot, startTime, keyframes, startPresetId } }
    const [animPlaying, setAnimPlaying] = React.useState({});          // { [cameraId]: { slot } }
    const animPlaybackTimers = React.useRef({});                       // { [cameraId]: number[] } active setTimeout IDs
    const animLoopActive = React.useRef({});                           // { [cameraId]: { slot } } when looping
    const manualUpdateCheck = React.useRef(false);                     // suppress IPC toasts during manual check
    const appMountedRef = React.useRef(true);                          // guard against unmounted state updates

    // View state machine
    const [currentView, setCurrentView] = React.useState(VIEW.LOADING);
    const [profiles, setProfiles] = React.useState([]);
    const [lastConnectedProfile, setLastConnectedProfile] = React.useState(null);
    const [showWizard, setShowWizard] = React.useState(false);
    const [showFirstLaunchSetup, setShowFirstLaunchSetup] = React.useState(false);
    const [licenseStatus, setLicenseStatus] = React.useState(null);
    const [bridgeStatus, setBridgeStatus] = React.useState(null);
    const [savedBridges, setSavedBridges] = React.useState([]);
    const [connectedOperators, setConnectedOperators] = React.useState([]);
    const [localControlDisabled, setLocalControlDisabled] = React.useState(false);
    const [loadingStatus, setLoadingStatus] = React.useState('Starting up...');
    const [loadingProgress, setLoadingProgress] = React.useState(0);
    const [relayLatency, setRelayLatency] = React.useState(null); // { latency_ms } | null
    const [hostname, setHostname] = React.useState('ProductionAIO'); // Computer name for relay bridge
    const hostnameRef = React.useRef('ProductionAIO');
    const machineIdRef = React.useRef(null);
    const [streamOutputs, setStreamOutputs] = React.useState({}); // { stream_id: { active, dest, uptime } }
    const [activeSdiTab, setActiveSdiTab] = React.useState(0); // Index into active DeckLink inputs
    const [theaterMode, setTheaterMode] = React.useState(false);

    // Connection health states
    const [relayBridgeReconnecting, setRelayBridgeReconnecting] = React.useState(false);
    const [relayOperatorReconnecting, setRelayOperatorReconnecting] = React.useState(null); // null | { attempt, maxAttempts }
    const [go2rtcRunning, setGo2rtcRunning] = React.useState(false);
    const [mixerConnected, setMixerConnected] = React.useState(false);

    const handleCommand = async (type, data) => {
        try {
            const response = await ipcRenderer.invoke('send-command', { type, data });
            if (response.status === 'ok') {
                return response;
            } else {
                // Only toast for user-initiated commands, not background polls
                if (!SILENT_COMMANDS.includes(type)) {
                    toast.error('Command Failed', response.message || 'An unexpected error occurred');
                }
                return response;
            }
        } catch (error) {
            toast.error('Command Failed', 'Could not communicate with the backend');
            return { status: 'error', message: error.message };
        }
    };

    const handleConnect = (churchData, response) => {
        setIsConnecting(false);
        setConnectedChurch(churchData);
        setCurrentView(VIEW.CONTROL);

        // Determine connection mode from response or churchData
        if (response?.relay) {
            setConnectionMode(MODE.RELAY);
        } else if (response?.remote) {
            setConnectionMode(MODE.REMOTE);
        } else {
            setConnectionMode(MODE.LOCAL);
        }
        // Only include cameras that have a real IP configured
        const validCameras = (churchData.cameras || []).filter(c =>
            c.ip && c.ip.trim() !== '' && c.ip.trim() !== '0.0.0.0'
        );
        setCameras(validCameras);
        if (validCameras.length > 0) {
            setSelectedCamera(validCameras[0].id);
        }

        // Load saved labels and PTZ speed
        setSourceLabels(churchData.source_labels || {});
        setPresetLabels(churchData.preset_labels || {});
        setPtzSpeed(churchData.ptz_speed || 1.0);
        setZoomSpeed(churchData.zoom_speed || 4);
        setSceneNames(churchData.scene_names || {});
        setAnimationPresets(churchData.animation_presets || {});

        // Demo mode
        if (churchData._demo) {
            setStatus('Demo Mode');
            toast.info('Demo Mode', 'Virtual soundcheck active — all hardware simulated');
        }

        // Seed device status from connection response
        const isSim = churchData._demo;
        setDeviceStatus({
            atem: churchData.atem_ip ? {
                [churchData.atem_id || 'atem1']: { status: 'connected', sim: isSim }
            } : {},
            cameras: validCameras.reduce((acc, cam) => {
                acc[cam.id] = { status: 'connected', sim: isSim };
                return acc;
            }, {}),
        });

        // Seed mixer state from connect response (if mixer connected)
        if (response?.mixer) {
            setMixerState(response.mixer);
        }

        // Load per-project scenes
        handleCommand('LOAD_SCENES', { project_name: churchData.name || '' }).then(resp => {
            if (resp?.status === 'ok' && Array.isArray(resp.scenes)) {
                setStoredSceneIds(resp.scenes.map(s => s.id));
            }
        }).catch(() => {});

        // Seed AI production state from backend (configure() was called server-side)
        handleCommand('GET_AI_PRODUCTION_STATE', {}).then(resp => {
            if (resp?.status === 'ok') {
                if (resp.config) setAiProdConfig(resp.config);
                if (resp.state) setAiProdState(resp.state);
            }
        }).catch(() => {});

        setStatus(`Connected to ${churchData.name}`);
        toast.success('Connected', `Connected to ${churchData.name}`);

        // Push device metadata to relay (bridge is already running from startup)
        const isLocal = !response?.relay && !response?.remote;
        if (isLocal && !churchData._demo) {
            setTimeout(() => {
                handleCommand('UPDATE_RELAY_METADATA', {
                    metadata: {
                        project_name: churchData.name || 'Unnamed',
                        atem_ip: churchData.atem_ip || null,
                        atem_id: churchData.atem_id || 'atem1',
                        cameras: (churchData.cameras || []).filter(c => c.ip && c.ip.trim()),
                        mixer_ip: churchData.mixer_ip || null,
                        mixer_bus: churchData.mixer_bus || null,
                        mixer_show_main: churchData.mixer_show_main || false,
                        // Send decklink config so remote operators can see SDI feeds
                        decklink: churchData.decklink?.enabled ? {
                            enabled: true,
                            framerate: churchData.decklink.framerate || 29.97,
                            inputs: (churchData.decklink.inputs || [])
                                .filter(i => i.active !== false && (i.device_index ?? -1) >= 0)
                                .map(i => ({
                                    index: i.index,
                                    label: i.label,
                                    type: i.type,
                                })),
                        } : null,
                    },
                }).catch(() => {});
            }, 1000);
        }
    };

    const [saveFlash, setSaveFlash] = React.useState(false);
    const handleSourceLabelsChange = (newLabels) => {
        setSourceLabels(newLabels);
        if (connectedChurch) {
            setConnectedChurch(prev => ({ ...prev, source_labels: newLabels }));
            handleCommand('SAVE_PROFILE', {
                profile: { ...connectedChurch, source_labels: newLabels }
            }).catch(() => {});
        }
    };

    const handlePresetLabelsChange = (newLabels) => {
        setPresetLabels(newLabels);
        if (connectedChurch) {
            setConnectedChurch(prev => ({ ...prev, preset_labels: newLabels }));
            handleCommand('SAVE_PROFILE', {
                profile: { ...connectedChurch, preset_labels: newLabels }
            }).catch(() => {});
        }
    };

    const handlePtzSpeedChange = (speed) => {
        setPtzSpeed(speed);
        if (connectedChurch) {
            setConnectedChurch(prev => ({ ...prev, ptz_speed: speed }));
        }
    };

    const handleZoomSpeedChange = (speed) => {
        setZoomSpeed(speed);
        if (connectedChurch) {
            setConnectedChurch(prev => ({ ...prev, zoom_speed: speed }));
        }
    };

    const handleSceneNamesChange = (newNames) => {
        setSceneNames(newNames);
        if (connectedChurch) {
            setConnectedChurch(prev => ({ ...prev, scene_names: newNames }));
            handleCommand('SAVE_PROFILE', {
                profile: { ...connectedChurch, scene_names: newNames }
            }).catch(() => {});
        }
    };

    const handleSaveProject = async () => {
        if (!connectedChurch) return;
        try {
            const profileData = { ...connectedChurch, source_labels: sourceLabels, preset_labels: presetLabels, ptz_speed: ptzSpeed, zoom_speed: zoomSpeed, scene_names: sceneNames };
            const response = await ipcRenderer.invoke('send-command', {
                type: 'SAVE_PROFILE',
                data: { profile: profileData }
            });
            if (response.status === 'ok') {
                setSaveFlash(true);
                setTimeout(() => setSaveFlash(false), 1500);
                toast.success('Saved', `${connectedChurch.name} project saved`);
            } else {
                toast.error('Save Failed', response.message || 'Could not save the project');
            }
        } catch (error) {
            toast.error('Save Failed', 'Could not communicate with the backend');
        }
    };

    const handleDisconnect = async () => {
        const name = connectedChurch?.name;
        const isOperatorRelay = connectedChurch?._relay;

        if (isOperatorRelay) {
            // Operator: disconnect from relay, restart local backend
            await ipcRenderer.invoke('disconnect-relay');
        } else {
            // Client: disconnect from local hardware
            await handleCommand('DISCONNECT_CHURCH', {});
        }

        // Keep relay bridge running for clients — join code stays available across project switches
        setConnectedChurch(null);
        setCameras([]);
        setSelectedCamera(null);
        setDeviceStatus({ atem: {}, cameras: {} });
        setStoredSceneIds([]);
        setMixerState(null);
        setConnectionMode(MODE.LOCAL);
        setRelayLatency(null);
        setStatus('Ready');
        setCurrentView(VIEW.HOME);
        if (!isOperatorRelay) refreshProfiles();
        // Restart relay bridge after operator disconnect (it was killed by disconnect-relay)
        if (isOperatorRelay) {
            setTimeout(() => {
                startRelayBridge(hostnameRef.current || 'ProductionAIO', machineIdRef.current);
            }, 2000);
        }
        toast.info('Disconnected', name ? `Disconnected from ${name}` : 'Disconnected');
    };

    // Reset all app data — wipe config, clear state, return to role select
    const handleResetAll = async () => {
        const confirmed = window.confirm(
            'Reset All Data?\n\nThis will permanently delete all projects, saved bridges, scenes, and settings. The app will restart fresh.\n\nThis cannot be undone.'
        );
        if (!confirmed) return;

        try {
            // Disconnect any active connections first
            if (connectedChurch) {
                try {
                    const isOperatorRelay = connectedChurch?._relay;
                    if (isOperatorRelay) {
                        await ipcRenderer.invoke('disconnect-relay');
                    } else {
                        await handleCommand('DISCONNECT_CHURCH', {});
                    }
                } catch (e) {}
            }

            // Tell backend to wipe config.json
            await handleCommand('RESET_ALL', {});

            // Clear all React state
            setConnectedChurch(null);
            setCameras([]);
            setSelectedCamera(null);
            setAtemState(null);
            setMixerState(null);
            setSourceLabels({});
            setPresetLabels({});
            setSceneNames({});
            setStoredSceneIds([]);
            setDeviceStatus({ atem: {}, cameras: {} });
            setDevicePings({});
            setConnectionMode(MODE.LOCAL);
            setRelayLatency(null);
            setProfiles([]);
            setLastConnectedProfile(null);
            setSavedBridges([]);
            setConnectedOperators([]);
            setLocalControlDisabled(false);
            setBridgeStatus(null);

            setStatus('Ready');
            setIsConnecting(false);
            setUpdateAvailable(null);
            setBackendError(null);

            // Return to role select (fresh start)
            setCurrentView(VIEW.HOME);

            toast.success('Reset Complete', 'All data has been cleared');
        } catch (e) {
            toast.error('Reset Failed', e.message || 'Could not reset app data');
        }
    };

    const handlePTZMove = (cameraId, moveData) => {
        handleCommand('PTZ_MOVE', {
            camera_id: cameraId,
            ...moveData
        });
    };

    const handlePTZStop = (cameraId) => {
        handleCommand('PTZ_MOVE', {
            camera_id: cameraId,
            direction: 'stop'
        });
    };

    const handleATEMCommand = (atemId, commandData) => {
        // ── Optimistic UI update — show tally change instantly ──
        setAtemState(prev => {
            if (!prev?.mes) return prev;
            const me = String(commandData.me ?? 0);
            const meState = prev.mes[me];
            if (!meState) return prev;

            const next = { ...prev, mes: { ...prev.mes, [me]: { ...meState } } };
            const cmd = commandData.command;
            if (cmd === 'preview' && commandData.input != null) {
                next.mes[me].preview = commandData.input;
            } else if (cmd === 'program' && commandData.input != null) {
                next.mes[me].program = commandData.input;
            } else if (cmd === 'cut') {
                // Cut swaps program ↔ preview
                next.mes[me].program = meState.preview;
                next.mes[me].preview = meState.program;
            } else if (cmd === 'auto') {
                // No optimistic swap for AUTO — the transition is gradual (~25 frames).
                // Swapping state immediately made it look like an instant cut.
                // The backend state poll after the command completes will sync UI.
            }
            return next;
        });

        // Send to backend — poll confirms/corrects optimistic state
        handleCommand('ATEM_COMMAND', {
            atem_id: atemId,
            ...commandData
        }).then(() => {
            handleCommand('QUERY_ATEM_STATE', { atem_id: atemId }).then(resp => {
                if (resp?.status === 'ok' && resp.atem_state) {
                    setAtemState(resp.atem_state);
                }
            }).catch(() => {});
        });
    };

    const handlePTZStorePreset = (cameraId, presetId) => {
        handleCommand('PTZ_STORE_PRESET', {
            camera_id: cameraId,
            preset_id: presetId
        });
    };

    const handlePTZRecallPreset = (cameraId, presetId) => {
        handleCommand('PTZ_RECALL_PRESET', {
            camera_id: cameraId,
            preset_id: presetId
        });
        setLastRecalledPreset(prev => ({ ...prev, [cameraId]: presetId }));
    };

    // ─── PTZ Animation Recording & Playback ───────────────────────────
    // All handlers below are scoped to a specific cameraId so recording and
    // playback are fully independent per camera. cameraId defaults to the
    // currently selected camera when callers don't specify one.
    const ANIM_SETTLE_MS = 2000; // Time for camera to reach start position before playing

    const _clearCameraTimers = (cameraId) => {
        const timers = animPlaybackTimers.current[cameraId];
        if (timers && timers.length) timers.forEach(t => clearTimeout(t));
        animPlaybackTimers.current[cameraId] = [];
    };

    const _clearCameraPlaying = (cameraId) => {
        setAnimPlaying(prev => {
            if (!prev[cameraId]) return prev;
            const next = { ...prev };
            delete next[cameraId];
            return next;
        });
    };

    const handleAnimStartRecording = (slotId, cameraId) => {
        const cam = cameraId || selectedCamera;
        if (!cam) return;
        // Don't allow recording on a camera that's already recording or playing.
        // Other cameras are unaffected.
        if (animRecording[cam] || animPlaying[cam]) return;
        // Store the camera's current position to a hidden VISCA preset (101-106)
        // so playback can return to the exact starting position.
        const startPresetId = 100 + slotId;
        handlePTZStorePreset(cam, startPresetId);
        setAnimRecording(prev => ({
            ...prev,
            [cam]: { slot: slotId, startTime: Date.now(), keyframes: [], startPresetId },
        }));
    };

    const handleAnimStopRecording = (cameraId) => {
        const cam = cameraId || selectedCamera;
        if (!cam) return;
        const rec = animRecording[cam];
        if (!rec) return;
        const { slot, startTime, keyframes, startPresetId } = rec;
        const duration = Date.now() - startTime;
        const finalKeyframes = [
            ...keyframes,
            { t: duration, cmd: { direction: 'stop' } },
        ];
        setAnimationPresets(prev => {
            const camPresets = prev[cam] || {};
            const updated = {
                ...prev,
                [cam]: {
                    ...camPresets,
                    [slot]: { label: camPresets[slot]?.label || null, duration, keyframes: finalKeyframes, startPresetId },
                },
            };
            if (connectedChurch) {
                const profile = { ...connectedChurch, animation_presets: updated };
                setConnectedChurch(profile);
                handleCommand('SAVE_PROFILE', { profile }).catch(() => {});
            }
            return updated;
        });
        handlePTZStop(cam);
        setAnimRecording(prev => {
            if (!prev[cam]) return prev;
            const next = { ...prev };
            delete next[cam];
            return next;
        });
    };

    const handleAnimPlay = (slotId, cameraId) => {
        const cam = cameraId || selectedCamera;
        if (!cam) return;
        // Don't play on a camera that's currently recording. Other cameras can
        // play independently.
        if (animRecording[cam]) return;
        const camPresets = animationPresets[cam];
        const preset = camPresets?.[slotId];
        if (!preset?.keyframes?.length) return;

        // Defensive: clear any stale timers for this camera before starting.
        // Without this, a re-entrant play (e.g. user clicks while a settle
        // timer from a previous play is still pending) would leak timers
        // that later clobber animPlaybackTimers.current and cause playback
        // to stall after reaching the start position.
        _clearCameraTimers(cam);

        // Snapshot mutable values — these are referenced inside async setTimeout
        // chains, so capturing here avoids stale closure issues.
        const loopMode = preset.loopMode || 'none';
        const startPresetId = preset.startPresetId || (100 + slotId);
        const keyframesSnapshot = preset.keyframes;
        const durationSnapshot = preset.duration;

        setAnimPlaying(prev => ({ ...prev, [cam]: { slot: slotId } }));
        animLoopActive.current[cam] = loopMode !== 'none' ? { slot: slotId } : null;

        handlePTZRecallPreset(cam, startPresetId);

        const schedulePass = (keyframes, duration, onComplete) => {
            const timers = keyframes.map(kf =>
                setTimeout(() => { if (kf.cmd) handlePTZMove(cam, kf.cmd); }, kf.t)
            );
            animPlaybackTimers.current[cam] = [...timers, setTimeout(onComplete, duration + 100)];
        };

        const onForwardDone = () => {
            const loopState = animLoopActive.current[cam];
            if (!loopState || loopState.slot !== slotId) {
                animPlaybackTimers.current[cam] = [];
                _clearCameraPlaying(cam);
                return;
            }
            if (loopMode === 'loop') {
                handlePTZRecallPreset(cam, startPresetId);
                animPlaybackTimers.current[cam] = [setTimeout(() => {
                    if (!animLoopActive.current[cam]) { _clearCameraPlaying(cam); return; }
                    schedulePass(keyframesSnapshot, durationSnapshot, onForwardDone);
                }, ANIM_SETTLE_MS)];
            } else if (loopMode === 'bounce') {
                const bounceKf = _buildBounceKeyframes(keyframesSnapshot);
                // Use the actual bounce duration (sum of movement segments, may
                // differ from preset.duration which includes stops) so
                // onBounceDone fires promptly.
                const bounceDuration = bounceKf.length > 1 ? bounceKf[bounceKf.length - 1].t : 0;
                schedulePass(bounceKf, bounceDuration, onBounceDone);
            } else {
                animPlaybackTimers.current[cam] = [];
                _clearCameraPlaying(cam);
            }
        };

        const onBounceDone = () => {
            const loopState = animLoopActive.current[cam];
            if (!loopState || loopState.slot !== slotId) {
                animPlaybackTimers.current[cam] = [];
                _clearCameraPlaying(cam);
                return;
            }
            // After reverse pass, play forward again immediately (no settle
            // needed — camera is at start).
            schedulePass(keyframesSnapshot, durationSnapshot, onForwardDone);
        };

        animPlaybackTimers.current[cam] = [setTimeout(() => {
            schedulePass(keyframesSnapshot, durationSnapshot, onForwardDone);
        }, ANIM_SETTLE_MS)];
    };

    const handleAnimStopPlayback = (cameraId) => {
        const cam = cameraId || selectedCamera;
        if (!cam) return;
        _clearCameraTimers(cam);
        animLoopActive.current[cam] = null;
        if (animPlaying[cam]) {
            handlePTZStop(cam);
        }
        _clearCameraPlaying(cam);
    };

    const handleAnimSetLoopMode = (slotId, mode, cameraId) => {
        const cam = cameraId || selectedCamera;
        if (!cam) return;
        setAnimationPresets(prev => {
            const camPresets = prev[cam] || {};
            const slot = camPresets[slotId];
            if (!slot) return prev;
            const updated = {
                ...prev,
                [cam]: { ...camPresets, [slotId]: { ...slot, loopMode: mode } },
            };
            if (connectedChurch) {
                const profile = { ...connectedChurch, animation_presets: updated };
                setConnectedChurch(profile);
                handleCommand('SAVE_PROFILE', { profile }).catch(() => {});
            }
            return updated;
        });
    };

    const handleAnimPresetsChange = (newPresets, cameraId) => {
        const cam = cameraId || selectedCamera;
        if (!cam) return;
        setAnimationPresets(prev => {
            const updated = { ...prev, [cam]: newPresets };
            if (connectedChurch) {
                const profile = { ...connectedChurch, animation_presets: updated };
                setConnectedChurch(profile);
                handleCommand('SAVE_PROFILE', { profile }).catch(() => {});
            }
            return updated;
        });
    };

    // Intercept PTZ moves for animation recording
    const handlePTZMoveWithRecording = (cameraId, moveData) => {
        let cancelPlayback = false;
        setAnimRecording(prev => {
            const r = prev[cameraId];
            if (!r) return prev;
            const t = Date.now() - r.startTime;
            return {
                ...prev,
                [cameraId]: { ...r, keyframes: [...r.keyframes, { t, cmd: { ...moveData } }] },
            };
        });
        // If user manually moves during playback on this camera — cancel its playback
        setAnimPlaying(prev => {
            if (prev[cameraId]) cancelPlayback = true;
            return prev;
        });
        if (cancelPlayback) handleAnimStopPlayback(cameraId);
        handlePTZMove(cameraId, moveData);
    };

    const handlePTZStopWithRecording = (cameraId) => {
        let cancelPlayback = false;
        setAnimRecording(prev => {
            const r = prev[cameraId];
            if (!r) return prev;
            const t = Date.now() - r.startTime;
            return {
                ...prev,
                [cameraId]: { ...r, keyframes: [...r.keyframes, { t, cmd: { direction: 'stop' } }] },
            };
        });
        setAnimPlaying(prev => {
            if (prev[cameraId]) cancelPlayback = true;
            return prev;
        });
        if (cancelPlayback) handleAnimStopPlayback(cameraId);
        handlePTZStop(cameraId);
    };

    // Keep handler refs current so the keydown listener always calls the latest version.
    ptzMoveRef.current = handlePTZMoveWithRecording;
    ptzStopRef.current = handlePTZStopWithRecording;

    const handleStoreScene = async (sceneId) => {
        setSceneLoading({ type: 'store', id: sceneId });
        try {
            // Capture current ATEM state from backend
            let atemSnapshot = null;
            if (connectedChurch?.atem_ip) {
                const atemId = connectedChurch.atem_id || 'atem1';
                const resp = await handleCommand('QUERY_ATEM_STATE', { atem_id: atemId });
                if (resp?.status === 'ok' && resp.atem_state?.mes) {
                    const me0 = resp.atem_state.mes['0'];
                    atemSnapshot = {
                        atem_id: atemId,
                        program: me0?.program,
                        preview: me0?.preview,
                        me: 0
                    };
                }
            }

            // Capture PTZ: selected camera + last recalled preset per camera
            const ptzSnapshot = selectedCamera ? {
                selected_camera: selectedCamera,
                presets: { ...lastRecalledPreset }
            } : null;

            // Capture mixer mute states (channels, DCAs, buses, main)
            let mixerSnapshot = null;
            if (mixerState) {
                const mutes = {};
                if (mixerState.channels) {
                    mutes.channels = {};
                    Object.entries(mixerState.channels).forEach(([k, ch]) => {
                        mutes.channels[k] = ch.mute;
                    });
                }
                if (mixerState.dcas) {
                    mutes.dcas = {};
                    Object.entries(mixerState.dcas).forEach(([k, dca]) => {
                        mutes.dcas[k] = dca.mute;
                    });
                }
                if (mixerState.buses) {
                    mutes.buses = {};
                    Object.entries(mixerState.buses).forEach(([k, bus]) => {
                        mutes.buses[k] = bus.mute;
                    });
                }
                if (mixerState.main) {
                    mutes.main = mixerState.main.mute;
                }
                mixerSnapshot = mutes;
            }

            const sceneData = {
                atem: atemSnapshot,
                ptz: ptzSnapshot,
                mixer: mixerSnapshot,
            };

            const resp = await handleCommand('STORE_SCENE', {
                scene_id: sceneId,
                name: `Scene ${sceneId}`,
                scene_data: sceneData,
                project_name: connectedChurch?.name || ''
            });
            if (resp?.status === 'ok') {
                setStoredSceneIds(prev => prev.includes(sceneId) ? prev : [...prev, sceneId]);
                toast.success('Scene Stored', `Scene ${sceneId} saved`);
            } else {
                toast.error('Store Failed', resp?.message || 'Could not store scene');
            }
        } finally {
            setSceneLoading(null);
        }
    };

    const handleRecallScene = async (sceneId) => {
        setSceneLoading({ type: 'recall', id: sceneId });
        try {
            const resp = await handleCommand('RECALL_SCENE', { scene_id: sceneId, project_name: connectedChurch?.name || '' });
            // Restore frontend-only state from scene data
            if (resp?.status === 'ok' && resp.scene_data) {
                const sd = resp.scene_data;
                // Restore selected camera
                if (sd.ptz?.selected_camera) {
                    setSelectedCamera(sd.ptz.selected_camera);
                }
                // Restore last-recalled-preset tracking
                if (sd.ptz?.presets) {
                    setLastRecalledPreset(prev => ({ ...prev, ...sd.ptz.presets }));
                }
                // Restore mixer mute states (optimistic — backend also sets them)
                if (sd.mixer && mixerState) {
                    setMixerState(prev => {
                        if (!prev) return prev;
                        const next = { ...prev };
                        if (sd.mixer.channels && next.channels) {
                            const chs = { ...next.channels };
                            Object.entries(sd.mixer.channels).forEach(([k, muted]) => {
                                if (chs[k]) chs[k] = { ...chs[k], mute: muted };
                            });
                            next.channels = chs;
                        }
                        if (sd.mixer.dcas && next.dcas) {
                            const dcas = { ...next.dcas };
                            Object.entries(sd.mixer.dcas).forEach(([k, muted]) => {
                                if (dcas[k]) dcas[k] = { ...dcas[k], mute: muted };
                            });
                            next.dcas = dcas;
                        }
                        if (sd.mixer.buses && next.buses) {
                            const buses = { ...next.buses };
                            Object.entries(sd.mixer.buses).forEach(([k, muted]) => {
                                if (buses[k]) buses[k] = { ...buses[k], mute: muted };
                            });
                            next.buses = buses;
                        }
                        if (sd.mixer.main !== undefined && next.main) {
                            next.main = { ...next.main, mute: sd.mixer.main };
                        }
                        return next;
                    });
                }
                toast.success('Scene Recalled', `Scene ${sceneId} loaded`);
            } else {
                toast.error('Recall Failed', resp?.message || 'Could not recall scene');
            }
        } finally {
            setSceneLoading(null);
        }
    };

    // Clear animation timers on unmount to prevent PTZ commands firing after teardown
    React.useEffect(() => {
        return () => {
            appMountedRef.current = false;
            Object.values(animPlaybackTimers.current).forEach(timers => {
                (timers || []).forEach(t => clearTimeout(t));
            });
            animPlaybackTimers.current = {};
            animLoopActive.current = {};
        };
    }, []);

    // Listen for device status updates and menu actions
    React.useEffect(() => {
        const handleDeviceStatusAll = (event, devices) => {
            // Full status snapshot from health check polling
            if (devices) {
                setDeviceStatus(prev => ({
                    atem: devices.atem || prev.atem,
                    cameras: devices.cameras || prev.cameras,
                }));
                if (devices.mixer) setMixerConnected(!!devices.mixer.connected);
                if (devices.go2rtc) setGo2rtcRunning(!!devices.go2rtc.running);
            }
        };

        // Menu bar actions from main process
        const handleMenuAction = (event, action) => {
            switch (action) {
                case 'settings':
                    if (connectedChurch && currentView === VIEW.CONTROL) {
                        setIsWorkspaceSettingsOpen(true);
                    } else {
                        setIsModalOpen(true);
                    }
                    break;
                case 'new-project':
                    setIsModalOpen(true);
                    break;
                case 'disconnect':
                    if (connectedChurch) handleDisconnect();
                    break;
                case 'dashboard':
                    if (connectedChurch) handleDisconnect();
                    else setCurrentView(VIEW.HOME);
                    break;
                case 'check-updates':
                    manualUpdateCheck.current = true;
                    toast.info('Checking...', 'Looking for updates');
                    ipcRenderer.invoke('check-for-updates').then(result => {
                        if (result.status === 'update-available') {
                            setUpdateAvailable({ version: result.version });
                            toast.success('Update Available', `v${result.version} is ready to download`);
                        } else if (result.status === 'up-to-date') {
                            toast.info('Up to Date', `v${result.currentVersion} is the latest version`);
                        } else {
                            toast.info('Up to Date', 'You\'re running the latest version');
                        }
                    }).catch(() => {
                        toast.error('Update Check Failed', 'Could not reach update server');
                    }).finally(() => {
                        manualUpdateCheck.current = false;
                    });
                    break;
                case 'reset-all':
                    handleResetAll();
                    break;
                case 'redo-setup':
                    setShowFirstLaunchSetup(true);
                    break;
            }
        };

        const handleUpdateNotAvailable = () => {
            if (manualUpdateCheck.current) return; // manual check shows its own toast
            toast.info('Up to Date', 'You\'re running the latest version');
        };

        const handleUpdateError = (event, data) => {
            if (manualUpdateCheck.current) return; // manual check shows its own toast
            const msg = data?.message || 'Update failed';
            if (msg.includes('code requirement') || msg.includes('signature')) {
                // macOS code signing validation failed — offer manual download
                toast.error('Update Error', 'Code signature error. Download manually from Releases.');
                setUpdateAvailable(prev => prev ? { ...prev, installFailed: true } : null);
            } else {
                toast.error('Update Error', msg);
            }
        };

        const handleBackendError = (event, data) => {
            setBackendError({ message: data.message || 'Backend error', fatal: !!data.fatal });
        };

        // Bridge/remote disconnection handler
        const handleBackendStatus = (event, data) => {
            if (data.status === 'bridge_disconnected' || (data.status === 'disconnected' && (data.relay || data.remote))) {
                const msg = data.relay ? 'The remote bridge has gone offline' : 'Remote connection lost — switched to local mode';
                toast.error('Disconnected', msg);
                // Clean up operator/remote state
                setConnectedChurch(null);
                setCameras([]);
                setSelectedCamera(null);
                setDeviceStatus({ atem: {}, cameras: {} });
                setMixerState(null);
                setConnectionMode(MODE.LOCAL);
                setRelayLatency(null);
                setStatus('Ready');
                setCurrentView(VIEW.HOME);
            } else if (data.status === 'reconnecting') {
                setStatus('Reconnecting...');
            }
        };

        // Operator presence handlers
        const handleOperatorJoined = (event, data) => {
            setConnectedOperators(prev => [
                ...prev.filter(o => o.operatorId !== data.operatorId),
                { operatorId: data.operatorId, name: data.name, connectedAt: Date.now() }
            ]);
            toast.info('Operator Connected', `${data.name} joined`);
        };
        const handleOperatorLeft = (event, data) => {
            setConnectedOperators(prev =>
                prev.filter(o => o.operatorId !== data.operatorId)
            );
            if (data.totalOperators === 0) {
                setLocalControlDisabled(false);
            }
            toast.info('Operator Disconnected', `${data.name} left`);
        };
        const handleOperatorListSync = (event, data) => {
            // Periodic sync from heartbeat — reconcile operator list
            const syncList = (data.operators || []).map(o => ({
                operatorId: o.operatorId, name: o.name, connectedAt: Date.now()
            }));
            setConnectedOperators(syncList);
            if (syncList.length === 0) setLocalControlDisabled(false);
        };
        const handleConfigPushed = (event, data) => {
            // Remote operator pushed a config — auto-connect on the client side
            const config = data.config;
            const response = data.response;
            if (config && response?.status === 'ok') {
                handleConnect(config, response);
                toast.success('Remote Setup', `${config.name || 'Project'} configured by operator`);
            }
        };

        // Listen for updates from main process
        const handleUpdateAvailable = (event, data) => setUpdateAvailable(data);
        const handleRelayLatency = (event, data) => setRelayLatency(data);

        // Project connected/disconnected — handles both bridge-side and operator-side
        const handleProjectConnected = (event, data) => {
            if (connectedChurch?._relay) {
                // Operator side: update our virtualChurch with the new project details
                setConnectedChurch(prev => ({
                    ...prev,
                    name: data.name,
                    atem_ip: data.atem_ip || '',
                    atem_id: data.atem_id || 'atem1',
                    mixer_ip: data.mixer_ip || '',
                }));
                // Query for full state since we're remote
                if (data.atem_ip) {
                    handleCommand('QUERY_ATEM_STATE', { atem_id: data.atem_id || 'atem1' }).catch(() => {});
                }
                setDeviceStatus({
                    atem: data.atem_ip ? { [data.atem_id || 'atem1']: { status: data.atem_connected ? 'connected' : 'disconnected' } } : {},
                    cameras: {},
                });
                setStatus(`Remote: ${data.name}`);
                toast.info('Project Changed', `"${data.name}" is now active`);
            } else if (!connectedChurch || currentView === VIEW.HOME) {
                // Bridge side: a remote operator connected a project
                const churchData = {
                    name: data.name,
                    atem_ip: data.atem_ip || '',
                    atem_id: data.atem_id || 'atem1',
                    mixer_ip: data.mixer_ip || '',
                    cameras: [],
                };
                handleConnect(churchData, {
                    status: 'ok',
                    atem_connected: data.atem_connected,
                    mixer_connected: data.mixer_connected,
                    cameras: data.cameras || {},
                });
                toast.info('Remote Action', `Operator connected "${data.name}"`);
            }
        };
        const handleProjectDisconnected = (event, data) => {
            if (connectedChurch?._relay) {
                // Operator side: bridge disconnected its project, clear our state
                setConnectedChurch(prev => prev ? ({
                    ...prev,
                    atem_ip: '', mixer_ip: '', cameras: [],
                }) : null);
                setCameras([]);
                setSelectedCamera(null);
                setDeviceStatus({ atem: {}, cameras: {} });
                setMixerState(null);
                setStatus(`Remote: No Project`);
                // Refresh project list so operator can pick another
                handleCommand('LOAD_PROFILES', {}).then(resp => {
                    if (resp?.profiles) setProfiles(resp.profiles);
                }).catch(() => {});
                toast.info('Project Closed', 'Bridge disconnected from project');
            } else if (connectedChurch) {
                // Bridge side: a remote operator disconnected the project
                const name = connectedChurch.name;
                setConnectedChurch(null);
                setCameras([]);
                setSelectedCamera(null);
                setDeviceStatus({ atem: {}, cameras: {} });
                setMixerState(null);
                setCurrentView(VIEW.HOME);
                setStatus('Ready');
                refreshProfiles();
                toast.info('Remote Action', `Operator disconnected "${name}"`);
            }
        };
        const handleUpdateDownloaded = () => {
            setUpdateAvailable(prev => prev ? { ...prev, downloaded: true } : null);
            toast.success('Update Ready', 'Restart the app to apply the update');
        };
        const handleDownloadProgress = (event, data) => {
            if (data?.percent) {
                setUpdateAvailable(prev => prev ? { ...prev, progress: data.percent } : null);
            }
        };

        // Mixer state updates from ZMQ via main process
        const handleMixerUpdate = (event, data) => {
            if (!data) return;
            if (data.type === 'MIXER_STATE') {
                // Full state snapshot
                setMixerState(data.data || data);
            } else if (data.type === 'MIXER_FADER_CHANGE') {
                // Delta update — merge fader value
                const { target, index, value } = data.data || data;
                setMixerState(prev => {
                    if (!prev) return prev;
                    const next = { ...prev };
                    if (target === 'main') {
                        next.main = { ...next.main, fader: value };
                    } else {
                        const section = target === 'dca' ? 'dcas' : target === 'bus' ? 'buses' : 'channels';
                        if (next[section] && next[section][index]) {
                            next[section] = { ...next[section], [index]: { ...next[section][index], fader: value } };
                        }
                    }
                    return next;
                });
            } else if (data.type === 'MIXER_MUTE_CHANGE') {
                // Delta update — merge mute state
                const { target, index, muted } = data.data || data;
                setMixerState(prev => {
                    if (!prev) return prev;
                    const next = { ...prev };
                    if (target === 'main') {
                        next.main = { ...next.main, mute: muted };
                    } else {
                        const section = target === 'dca' ? 'dcas' : target === 'bus' ? 'buses' : 'channels';
                        if (next[section] && next[section][index]) {
                            next[section] = { ...next[section], [index]: { ...next[section][index], mute: muted } };
                        }
                    }
                    return next;
                });
            }
        };

        // Relay bridge status (bridge-side relay connection)
        const handleRelayBridgeStatus = (event, data) => {
            if (data.connected) {
                setRelayBridgeReconnecting(false);
                // Update bridgeStatus with fresh join code if present
                if (data.join_code) {
                    setBridgeStatus(prev => ({
                        ...prev,
                        relay: { connected: true, join_code: data.join_code }
                    }));
                }
            } else if (data.reconnecting) {
                setRelayBridgeReconnecting(true);
            }
        };

        // Operator relay reconnect events (Electron operator mode)
        const handleRelayReconnecting = (event, data) => {
            setRelayOperatorReconnecting({ attempt: data.attempt, maxAttempts: data.maxAttempts });
        };
        const handleRelayReconnected = () => {
            setRelayOperatorReconnecting(null);
        };

        // ATEM status updates (reconnect loop)
        const handleAtemStatus = (event, data) => {
            setDeviceStatus(prev => ({
                ...prev,
                atem: {
                    ...prev.atem,
                    [data.atem_id]: { ...(prev.atem[data.atem_id] || {}), status: data.status },
                },
            }));
        };

        // AI Production events arrive on a single channel — discriminate by inner type.
        const handleAiProductionEvent = (event, msg) => {
            if (!msg || typeof msg !== 'object') return;
            const inner = msg.data || {};
            if (msg.type === 'AI_PRODUCTION_CONFIG') {
                setAiProdConfig(inner);
            } else if (msg.type === 'AI_PRODUCTION_STATE') {
                setAiProdState(inner);
            } else if (msg.type === 'SPEAKER_CHANGE') {
                setAiProdState(prev => ({
                    ...(prev || {}),
                    primary_speaker: inner.primary_speaker,
                    active_channels: inner.active_channels || [],
                }));
            }
            // AI_PRODUCTION_SWITCH is informational; the resulting ATEM/PTZ state
            // will arrive through the existing channels.
        };

        // Throttle meter updates to ~10fps in the UI — avoid React thrash at 20Hz.
        let _meterLastTs = 0;
        const handleMeterUpdate = (event, data) => {
            const now = Date.now();
            if (now - _meterLastTs < 100) return;
            _meterLastTs = now;
            if (data && data.levels) setAiMeterLevels(data.levels);
        };

        if (ipcRenderer) {
            ipcRenderer.on('device-status-update-all', handleDeviceStatusAll);
            ipcRenderer.on('menu-action', handleMenuAction);
            ipcRenderer.on('backend-status', handleBackendStatus);
            ipcRenderer.on('backend-error', handleBackendError);
            ipcRenderer.on('update-available', handleUpdateAvailable);
            ipcRenderer.on('update-not-available', handleUpdateNotAvailable);
            ipcRenderer.on('mixer-state-update', handleMixerUpdate);
            ipcRenderer.on('update-downloaded', handleUpdateDownloaded);
            ipcRenderer.on('update-error', handleUpdateError);
            ipcRenderer.on('update-download-progress', handleDownloadProgress);
            ipcRenderer.on('operator-joined', handleOperatorJoined);
            ipcRenderer.on('operator-left', handleOperatorLeft);
            ipcRenderer.on('operator-list-sync', handleOperatorListSync);
            ipcRenderer.on('config-pushed', handleConfigPushed);
            ipcRenderer.on('relay-latency', handleRelayLatency);
            ipcRenderer.on('project-connected', handleProjectConnected);
            ipcRenderer.on('project-disconnected', handleProjectDisconnected);
            ipcRenderer.on('relay-bridge-status', handleRelayBridgeStatus);
            ipcRenderer.on('relay-reconnecting', handleRelayReconnecting);
            ipcRenderer.on('relay-reconnected', handleRelayReconnected);
            ipcRenderer.on('atem-status', handleAtemStatus);
            ipcRenderer.on('ai-production-event', handleAiProductionEvent);
            ipcRenderer.on('meter-update', handleMeterUpdate);
        }

        return () => {
            if (ipcRenderer) {
                ipcRenderer.removeListener('device-status-update-all', handleDeviceStatusAll);
                ipcRenderer.removeListener('menu-action', handleMenuAction);
                ipcRenderer.removeListener('backend-status', handleBackendStatus);
                ipcRenderer.removeListener('backend-error', handleBackendError);
                ipcRenderer.removeListener('update-available', handleUpdateAvailable);
                ipcRenderer.removeListener('update-not-available', handleUpdateNotAvailable);
                ipcRenderer.removeListener('mixer-state-update', handleMixerUpdate);
                ipcRenderer.removeListener('update-downloaded', handleUpdateDownloaded);
                ipcRenderer.removeListener('update-error', handleUpdateError);
                ipcRenderer.removeListener('update-download-progress', handleDownloadProgress);
                ipcRenderer.removeListener('operator-joined', handleOperatorJoined);
                ipcRenderer.removeListener('operator-left', handleOperatorLeft);
                ipcRenderer.removeListener('operator-list-sync', handleOperatorListSync);
                ipcRenderer.removeListener('config-pushed', handleConfigPushed);
                ipcRenderer.removeListener('relay-latency', handleRelayLatency);
                ipcRenderer.removeListener('project-connected', handleProjectConnected);
                ipcRenderer.removeListener('project-disconnected', handleProjectDisconnected);
                ipcRenderer.removeListener('relay-bridge-status', handleRelayBridgeStatus);
                ipcRenderer.removeListener('relay-reconnecting', handleRelayReconnecting);
                ipcRenderer.removeListener('relay-reconnected', handleRelayReconnected);
                ipcRenderer.removeListener('atem-status', handleAtemStatus);
                ipcRenderer.removeListener('ai-production-event', handleAiProductionEvent);
                ipcRenderer.removeListener('meter-update', handleMeterUpdate);
            }
        };
    }, []);

    // Build source map from camera configs: [{ atem_input, id, label }, ...]
    const sourceMap = React.useMemo(() => {
        return cameras.map(c => ({
            atem_input: c.atem_input || null,
            id: c.id,
            label: c.id
        })).filter(s => s.atem_input);
    }, [cameras]);

    const ptzKeysHeld = React.useRef(new Set()); // Track held arrow keys for smooth PTZ

    // Refs that always point at the latest recording/move handlers. The keydown
    // useEffect below is registered with a narrow deps array so it doesn't re-bind
    // every time keyframes are appended; we route through these refs so arrow keys
    // pressed mid-recording reach the current handler with current state.
    const ptzMoveRef = React.useRef();
    const ptzStopRef = React.useRef();
    const [gamepadTransStyle, setGamepadTransStyle] = React.useState('mix'); // Tracked for gamepad cycling
    const [gamepadME, setGamepadME] = React.useState(0); // Current M/E for gamepad

    // Poll ATEM state when connected
    React.useEffect(() => {
        if (!connectedChurch?.atem_ip) return;
        const atemId = connectedChurch.atem_id || 'atem1';

        const poll = () => {
            handleCommand('QUERY_ATEM_STATE', { atem_id: atemId }).then(resp => {
                if (resp?.status === 'ok' && resp.atem_state) {
                    setAtemState(resp.atem_state);
                }
            }).catch(() => {});
        };

        poll(); // initial
        const rate = connectionMode === MODE.RELAY ? POLL.ATEM_RELAY : POLL.ATEM;
        const interval = setInterval(poll, rate);
        return () => clearInterval(interval);
    }, [connectedChurch?.atem_ip, connectedChurch?.atem_id, connectionMode]);


    // Device ping monitoring
    React.useEffect(() => {
        if (!connectedChurch) return;
        if (connectedChurch._demo) return; // Skip ping in demo mode

        const pingDevices = () => {
            handleCommand('PING_DEVICES', {
                atem_ip: connectedChurch.atem_ip || '',
                cameras: connectedChurch.cameras || []
            }).then(resp => {
                if (resp?.status === 'ok' && resp.devices) {
                    setDevicePings(resp.devices);
                }
            }).catch(() => {});
        };

        pingDevices();
        const interval = setInterval(pingDevices, POLL.DEVICE_PING);
        return () => clearInterval(interval);
    }, [connectedChurch]);

    // Mixer command handler with optimistic updates (X32 no-echo workaround)
    const handleMixerCommand = (cmd) => {
        // Optimistic update — apply locally immediately
        setMixerState(prev => {
            if (!prev) return prev;
            const next = { ...prev };

            if (cmd.command === 'fader') {
                if (cmd.target === 'main') {
                    next.main = { ...next.main, fader: cmd.value };
                } else if (cmd.bus) {
                    const section = cmd.target === 'dca' ? 'dcas' : cmd.target === 'bus' ? 'buses' : 'channels';
                    if (next[section] && next[section][cmd.index]) {
                        const ch = { ...next[section][cmd.index] };
                        const sends = { ...(ch.sends || {}) };
                        const busIdx = parseInt(cmd.bus, 10);
                        sends[busIdx] = { ...(sends[busIdx] || {}), level: cmd.value };
                        ch.sends = sends;
                        next[section] = { ...next[section], [cmd.index]: ch };
                    }
                } else {
                    const section = cmd.target === 'dca' ? 'dcas' : cmd.target === 'bus' ? 'buses' : 'channels';
                    if (next[section] && next[section][cmd.index]) {
                        next[section] = { ...next[section], [cmd.index]: { ...next[section][cmd.index], fader: cmd.value } };
                    }
                }
            } else if (cmd.command === 'mute') {
                if (cmd.target === 'main') {
                    next.main = { ...next.main, mute: cmd.muted };
                } else if (cmd.bus) {
                    const section = cmd.target === 'dca' ? 'dcas' : cmd.target === 'bus' ? 'buses' : 'channels';
                    if (next[section] && next[section][cmd.index]) {
                        const ch = { ...next[section][cmd.index] };
                        const sends = { ...(ch.sends || {}) };
                        const busIdx = parseInt(cmd.bus, 10);
                        sends[busIdx] = { ...(sends[busIdx] || {}), on: !cmd.muted };
                        ch.sends = sends;
                        next[section] = { ...next[section], [cmd.index]: ch };
                    }
                } else {
                    const section = cmd.target === 'dca' ? 'dcas' : cmd.target === 'bus' ? 'buses' : 'channels';
                    if (next[section] && next[section][cmd.index]) {
                        next[section] = { ...next[section], [cmd.index]: { ...next[section][cmd.index], mute: cmd.muted } };
                    }
                }
            } else if (cmd.command === 'pan') {
                const section = cmd.target === 'bus' ? 'buses' : 'channels';
                if (next[section] && next[section][cmd.index]) {
                    next[section] = { ...next[section], [cmd.index]: { ...next[section][cmd.index], pan: cmd.value } };
                }
            } else if (cmd.command === 'rename') {
                const section = cmd.target === 'dca' ? 'dcas' : cmd.target === 'bus' ? 'buses' : 'channels';
                if (next[section] && next[section][cmd.index]) {
                    next[section] = { ...next[section], [cmd.index]: { ...next[section][cmd.index], name: cmd.name } };
                }
            } else if (cmd.command === 'eq' && next.channels?.[cmd.channel]) {
                const ch = { ...next.channels[cmd.channel] };
                const eq = { ...(ch.eq || { on: true, bands: {} }) };
                if (cmd.param === 'on') {
                    eq.on = cmd.value;
                } else {
                    const bands = { ...eq.bands };
                    bands[cmd.band] = { ...(bands[cmd.band] || {}), [cmd.param]: cmd.value };
                    eq.bands = bands;
                }
                ch.eq = eq;
                next.channels = { ...next.channels, [cmd.channel]: ch };
            } else if (cmd.command === 'gate' && next.channels?.[cmd.channel]) {
                const ch = { ...next.channels[cmd.channel] };
                ch.gate = { ...(ch.gate || {}), [cmd.param]: cmd.value };
                next.channels = { ...next.channels, [cmd.channel]: ch };
            } else if (cmd.command === 'dyn' && next.channels?.[cmd.channel]) {
                const ch = { ...next.channels[cmd.channel] };
                ch.dyn = { ...(ch.dyn || {}), [cmd.param]: cmd.value };
                next.channels = { ...next.channels, [cmd.channel]: ch };
            }

            return next;
        });

        // Send to backend
        const CMD_MAP = {
            fader: 'MIXER_FADER',
            mute: 'MIXER_MUTE',
            pan: 'MIXER_SET_PAN',
            rename: 'MIXER_RENAME',
            eq: 'MIXER_SET_EQ',
            gate: 'MIXER_SET_GATE',
            dyn: 'MIXER_SET_DYN',
        };
        const type = CMD_MAP[cmd.command] || 'MIXER_FADER';
        handleCommand(type, cmd);
    };

    // Poll mixer state as fallback (primary updates come via ZMQ push)
    React.useEffect(() => {
        if (!connectedChurch?.mixer_ip) return;

        const pollMixer = () => {
            handleCommand('QUERY_MIXER_STATE', {
                mix_bus: connectedChurch.mixer_bus || null
            }).then(resp => {
                if (resp?.status === 'ok' && resp.mixer) {
                    setMixerState(resp.mixer);
                }
            }).catch(() => {});
        };

        pollMixer(); // initial fetch
        const interval = setInterval(pollMixer, POLL.MIXER || 5000);
        return () => clearInterval(interval);
    }, [connectedChurch?.mixer_ip]);

    // Keyboard Shortcuts
    React.useEffect(() => {
        const handleKeyDown = (e) => {
            // Cmd/Ctrl+, : Open Settings
            if ((e.metaKey || e.ctrlKey) && e.key === ',') {
                e.preventDefault();
                if (connectedChurch && currentView === VIEW.CONTROL) {
                    setIsWorkspaceSettingsOpen(prev => !prev);
                } else if (!isModalOpen) {
                    setIsModalOpen(true);
                }
            }
            
            // Cmd/Ctrl+D: Disconnect
            if ((e.metaKey || e.ctrlKey) && (e.key === 'd' || e.key === 'D')) {
                e.preventDefault();
                if (connectedChurch) {
                    handleDisconnect();
                }
            }
            
            // Escape: Close modal
            if (e.key === 'Escape' && isModalOpen) {
                setIsModalOpen(false);
            }
            
            // Skip shortcuts when typing in an input/select/textarea
            const tag = document.activeElement?.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

            // Ctrl+1-8: Scene recall
            if (connectedChurch && e.key >= '1' && e.key <= '8' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
                e.preventDefault();
                const sceneId = parseInt(e.key);
                if (storedSceneIds.includes(sceneId) && !sceneLoading) {
                    handleRecallScene(sceneId);
                }
                return;
            }

            // Number keys 1-8: ATEM preview (or fader focus if no ATEM)
            if (connectedChurch && e.key >= '1' && e.key <= '8' && !e.metaKey && !e.ctrlKey && !e.altKey) {
                const num = parseInt(e.key);
                if (connectedChurch.atem_ip) {
                    e.preventDefault();
                    if (e.shiftKey) {
                        // Shift+1-8: direct program (rarely used, but available)
                        handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                            command: 'program', input: num, me: 0
                        });
                    } else {
                        // 1-8: set preview
                        handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                            command: 'preview', input: num, me: 0
                        });
                    }
                }
            }

            // Space: CUT
            if (e.key === ' ' && connectedChurch?.atem_ip && !e.metaKey && !e.ctrlKey) {
                e.preventDefault();
                handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                    command: 'cut', me: 0
                });
            }

            // Enter: AUTO
            if (e.key === 'Enter' && connectedChurch?.atem_ip && !e.metaKey && !e.ctrlKey) {
                e.preventDefault();
                handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                    command: 'auto', me: 0
                });
            }

            // F: Fade to Black
            if ((e.key === 'f' || e.key === 'F') && connectedChurch?.atem_ip && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                    command: 'ftb', me: 0
                });
            }

            // Arrow keys for PTZ control (when connected and camera selected)
            // Note: up/down are swapped — VISCA 'up' tilts the camera body up,
            // which moves the image DOWN. ArrowUp should move the view up = VISCA down.
            if (connectedChurch && selectedCamera && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
                const arrowMap = {
                    'ArrowLeft': 'left',
                    'ArrowRight': 'right',
                    'ArrowUp': 'down',     // Inverted: ArrowUp → tilt down (view goes up)
                    'ArrowDown': 'up',     // Inverted: ArrowDown → tilt up (view goes down)
                };
                const direction = arrowMap[e.key];

                if (direction) {
                    e.preventDefault();
                    // Track held key — only send move if this is a new press
                    if (!ptzKeysHeld.current.has(e.key)) {
                        ptzKeysHeld.current.add(e.key);
                        ptzMoveRef.current?.(selectedCamera, { direction, speed: 5 });
                    }
                }
            }
        };

        const handleKeyUp = (e) => {
            if (ptzKeysHeld.current.has(e.key)) {
                ptzKeysHeld.current.delete(e.key);
                // Only send stop if no other arrow keys are held
                if (ptzKeysHeld.current.size === 0 && selectedCamera) {
                    ptzStopRef.current?.(selectedCamera);
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        window.addEventListener('keyup', handleKeyUp);
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            window.removeEventListener('keyup', handleKeyUp);
            // Clean up any held keys on unmount
            ptzKeysHeld.current.clear();
        };
    }, [isModalOpen, connectedChurch, selectedCamera]);

    // ─── AI Production handlers ─────────────────────────────────────────
    const handleAiToggleEnabled = async (enabled) => {
        const resp = await handleCommand('SET_AI_PRODUCTION_ENABLED', {
            enabled,
            project_name: connectedChurch?.name || '',
        });
        if (resp?.status === 'ok') {
            if (resp.config) setAiProdConfig(resp.config);
            if (resp.state) setAiProdState(resp.state);
            // Mirror the change into the local profile cache so a reconnect picks it up.
            if (connectedChurch) {
                const merged = {
                    ...(connectedChurch.ai_production || {}),
                    ...(resp.config || {}),
                };
                setConnectedChurch(prev => prev ? { ...prev, ai_production: merged } : prev);
            }
        }
    };

    const _saveAiConfig = async (patch) => {
        const merged = { ...(aiProdConfig || {}), ...patch };
        const resp = await handleCommand('SET_AI_PRODUCTION_CONFIG', {
            config: merged,
            project_name: connectedChurch?.name || '',
        });
        if (resp?.status === 'ok' && resp.config) {
            setAiProdConfig(resp.config);
            if (connectedChurch) {
                setConnectedChurch(prev => prev ? { ...prev, ai_production: resp.config } : prev);
            }
        }
    };

    const handleAiSetMode = (mode) => _saveAiConfig({ cut_mode: mode });
    const handleAiSetHoldTime = (ms) => _saveAiConfig({ hold_time_ms: ms });

    const handleAiOverride = async (durationS) => {
        const resp = await handleCommand('AI_PRODUCTION_OVERRIDE', { duration_s: durationS });
        if (resp?.status === 'ok' && resp.state) setAiProdState(resp.state);
    };

    const handleAiSaveMapping = async (patch) => {
        await _saveAiConfig(patch);
        setShowAiMappingModal(false);
    };

    // Start relay bridge and poll for join code — registers this machine
    // with bridge.productionaio.com so remote operators can connect.
    const startRelayBridge = React.useCallback(async (bridgeName, persistentId) => {
        try {
            console.log(`🔗 Starting relay bridge: "${bridgeName}"`);
            const bridgeData = {
                relay_url: RELAY.WS,
                relay_token: RELAY.TOKEN,
                bridge_name: bridgeName || 'ProductionAIO',
                metadata: {},
            };
            if (persistentId) bridgeData.persistent_id = persistentId;
            const resp = await handleCommand('START_RELAY_BRIDGE', bridgeData);
            console.log('🔗 Relay bridge response:', resp);
            // Poll for join code with retries (relay connection takes a moment)
            const pollJoinCode = async (retries) => {
                try {
                    const codeResp = await handleCommand('GET_JOIN_CODE', {});
                    if (codeResp.status === 'ok' && codeResp.join_code) {
                        console.log(`🔑 Relay join code: ${codeResp.join_code}`);
                        setBridgeStatus({
                            relay: { connected: true, join_code: codeResp.join_code }
                        });
                        return;
                    }
                } catch (e) { /* ignore */ }
                if (retries > 0 && appMountedRef.current) {
                    setTimeout(() => pollJoinCode(retries - 1), POLL.JOIN_CODE);
                } else if (retries <= 0) {
                    console.warn('🔗 Relay: no join code after retries — relay may still be connecting');
                }
            };
            // Give the relay thread a moment to connect, then poll with more retries
            setTimeout(() => pollJoinCode(8), POLL.JOIN_CODE);
        } catch (e) {
            console.error('🔗 Relay bridge start failed:', e);
        }
    }, []);

    // Startup: load profiles, start relay, show home screen
    React.useEffect(() => {
        const startup = async () => {
            setLoadingStatus('Starting backend...');
            setLoadingProgress(10);

            // Retry LOAD_PROFILES while backend starts up (ZMQ may not be ready yet)
            let response = null;
            const MAX_RETRIES = 20;
            for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
                try {
                    response = await ipcRenderer.invoke('send-command', {
                        type: 'LOAD_PROFILES', data: {}
                    });
                    if (response && response.status === 'ok') break;
                } catch (e) {
                    response = null;
                }
                setLoadingStatus(attempt < 5 ? 'Starting backend...' : 'Waiting for backend...');
                setLoadingProgress(10 + Math.min(attempt * 4, 40));
                await new Promise(r => setTimeout(r, 1000));
            }

            if (!response || response.status !== 'ok') {
                console.warn('Backend not ready after retries, showing home');
                setCurrentView(VIEW.HOME);
                return;
            }

            setLoadingStatus('Loading profiles...');
            setLoadingProgress(55);

            const loadedProfiles = response.profiles || [];
            const lastProfile = response.last_connected_profile || null;

            setProfiles(loadedProfiles);
            setLastConnectedProfile(lastProfile);

            // Load saved bridges for operator join
            setLoadingProgress(65);
            try {
                const obResp = await ipcRenderer.invoke('send-command', {
                    type: 'LOAD_OPERATOR_BRIDGES', data: {}
                });
                if (obResp?.status === 'ok') {
                    setSavedBridges(obResp.bridges || []);
                }
            } catch (e) { /* best effort */ }

            // Fetch hostname + machine ID, then start relay bridge immediately
            setLoadingStatus('Connecting to relay...');
            setLoadingProgress(75);
            try {
                const cfgResp = await ipcRenderer.invoke('send-command', {
                    type: 'GET_CONFIG_PATH', data: {}
                });
                if (cfgResp?.hostname) {
                    hostnameRef.current = cfgResp.hostname;
                    setHostname(cfgResp.hostname);
                }
                if (cfgResp?.machine_id) {
                    machineIdRef.current = cfgResp.machine_id;
                }
            } catch (e) { /* best effort */ }

            // Start relay bridge on launch — always available for operators to connect
            startRelayBridge(
                hostnameRef.current || 'ProductionAIO',
                machineIdRef.current
            );

            // Fetch license/trial status — banner reads from this
            try {
                const lic = await ipcRenderer.invoke('license:get-status');
                if (lic) setLicenseStatus(lic);
            } catch (e) { /* best effort */ }

            // Check for first-launch setup
            try {
                const flResp = await ipcRenderer.invoke('check-first-launch');
                if (flResp?.isFirstLaunch) {
                    setLoadingProgress(100);
                    setCurrentView(VIEW.HOME);
                    setShowFirstLaunchSetup(true);
                    return;
                }
            } catch (e) { /* best effort — proceed normally if check fails */ }

            // Always show home screen — no auto-reconnect
            setLoadingProgress(100);
            setCurrentView(VIEW.HOME);
        };
        startup();
    }, []);

    // Setup wizard completion handler
    const handleWizardComplete = async (profileData) => {
        setShowWizard(false);

        // Save the profile (best effort — CONNECT_CHURCH also auto-saves as fallback)
        try {
            await handleCommand('SAVE_PROFILE', { profile: profileData });
        } catch (e) {
            console.warn('SAVE_PROFILE failed, will auto-save on connect:', e.message || e);
        }

        // Connect with the new profile
        setIsConnecting(true);
        setCurrentView(VIEW.CONTROL);
        try {
            const response = await handleCommand('CONNECT_CHURCH', profileData);
            if (response.status === 'ok') {
                handleConnect(profileData, response);
                toast.success('Connected', `Connected to ${profileData.name}`);
            } else {
                setIsConnecting(false);
                setCurrentView(VIEW.HOME);
            }
        } catch (e) {
            setIsConnecting(false);
            setCurrentView(VIEW.HOME);
            toast.error('Connection Failed', 'Could not connect to devices');
        }

        // Refresh profiles list
        refreshProfiles();
    };

    // First-launch setup completion — write flag, save profile, connect
    const handleFirstLaunchComplete = async (profileData) => {
        setShowFirstLaunchSetup(false);
        try {
            await ipcRenderer.invoke('complete-setup');
        } catch (e) { /* best effort */ }
        await handleWizardComplete(profileData);
    };

    // First-launch setup skipped — write flag so it won't show again
    const handleFirstLaunchSkip = async () => {
        setShowFirstLaunchSetup(false);
        try {
            await ipcRenderer.invoke('complete-setup');
        } catch (e) { /* best effort */ }
    };

    // Remote wizard complete — operator pushes config to bridge via relay
    const handleRemoteWizardComplete = async (profileData) => {
        setShowWizard(false);
        toast.info('Pushing Config', `Sending configuration to ${connectedChurch?.name || 'bridge'}...`);
        await handlePushConfig(profileData);
    };

    // Refresh profiles and operator bridges from backend
    const refreshProfiles = async () => {
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'LOAD_PROFILES', data: {}
            });
            if (response.status === 'ok') {
                setProfiles(response.profiles || []);
                setLastConnectedProfile(response.last_connected_profile || null);
            }
            // Also refresh operator bridges
            const obResp = await ipcRenderer.invoke('send-command', {
                type: 'LOAD_OPERATOR_BRIDGES', data: {}
            });
            if (obResp?.status === 'ok') {
                setSavedBridges(obResp.bridges || []);
            }
        } catch (e) {
            // Best effort
        }
    };

    // Navigate back to home screen
    const handleGoHome = () => {
        setCurrentView(VIEW.HOME);
    };

    // Dashboard: select/connect to a profile
    const handleSelectProfile = async (profile) => {
        setIsConnecting(true);
        setCurrentView(VIEW.CONTROL);
        try {
            const response = await handleCommand('CONNECT_CHURCH', profile);
            if (response.status === 'ok') {
                handleConnect(profile, response);
            } else {
                setIsConnecting(false);
                setCurrentView(VIEW.HOME);
                toast.error('Connection Failed', response.message || 'Could not connect');
            }
        } catch (e) {
            setIsConnecting(false);
            setCurrentView(VIEW.HOME);
            toast.error('Connection Failed', 'Could not communicate with backend');
        }
    };

    // Dashboard: delete a profile
    const handleDeleteProfile = async (profileName) => {
        try {
            await handleCommand('DELETE_PROFILE', { name: profileName });
            toast.success('Deleted', `${profileName} removed`);
            refreshProfiles();
        } catch (e) {
            toast.error('Delete Failed', 'Could not delete the profile');
        }
    };

    // Dashboard: edit a profile (open settings pre-populated)
    const [editingProfile, setEditingProfile] = React.useState(null);
    const handleEditProfile = (profile) => {
        setEditingProfile(profile);
        setIsModalOpen(true);
    };

    // Dashboard: operator join via relay
    const handleOperatorJoin = async (joinCode, operatorName, persistentId) => {
        try {
            const result = await ipcRenderer.invoke('connect-relay', {
                relayUrl: RELAY.URL,
                token: '',
                bridgeId: null,
                operatorName: operatorName || 'Operator',
                joinCode: joinCode || null,
                persistentId: persistentId || null,
            });
            if (result && result.status === 'ok') {
                // Build virtual connectedChurch from relay metadata
                const meta = result.metadata || {};
                const virtualChurch = {
                    name: result.bridgeName || 'Remote Bridge',
                    atem_ip: meta.atem_ip || null,
                    atem_id: meta.atem_id || 'atem1',
                    cameras: meta.cameras || [],
                    decklink: meta.decklink || null,
                    mixer_ip: meta.mixer_ip || null,
                    mixer_bus: meta.mixer_bus || null,
                    _remote: true,
                    _relay: true,
                    _bridgeId: result.bridgeId,
                    _persistentId: result.persistentId,
                };

                setConnectionMode(MODE.RELAY);

                // Save this bridge for future reconnection (persisted via backend)
                try {
                    const meta = result.metadata || {};
                    const camCount = (meta.cameras || []).filter(c => c.ip && c.ip.trim() !== '').length;
                    const newBridge = {
                        name: result.bridgeName,
                        persistentId: result.persistentId,
                        lastJoinCode: joinCode,
                        lastConnected: new Date().toISOString(),
                        deviceSummary: {
                            cameras: camCount,
                            hasAtem: !!(meta.atem_ip),
                        },
                    };
                    handleCommand('SAVE_OPERATOR_BRIDGE', { bridge: newBridge });
                    // Update local state optimistically
                    setSavedBridges(prev => {
                        const filtered = prev.filter(b =>
                            (newBridge.persistentId && b.persistentId !== newBridge.persistentId) ||
                            (!newBridge.persistentId && b.name !== newBridge.name)
                        );
                        return [newBridge, ...filtered].slice(0, 20);
                    });
                } catch (e) { /* best effort */ }

                // Check if bridge has a project configured
                if (result.hasProject === false) {
                    // No project on bridge — fetch project list so operator can pick one
                    setConnectedChurch(virtualChurch);
                    setCurrentView(VIEW.CONTROL);
                    setStatus('Remote: No Project');
                    // Fetch bridge's project list
                    handleCommand('LOAD_PROFILES', {}).then(resp => {
                        if (resp?.profiles?.length > 0) {
                            setProfiles(resp.profiles);
                            toast.info('Select Project', `"${result.bridgeName}" has ${resp.profiles.length} project(s) — choose one to connect`);
                        } else {
                            // No projects at all — show wizard for remote config
                            setShowWizard(true);
                            toast.info('Remote Setup', `"${result.bridgeName}" needs configuration`);
                        }
                    }).catch(() => {
                        setShowWizard(true);
                        toast.info('Remote Setup', `"${result.bridgeName}" needs configuration`);
                    });
                    return;
                }

                // Bridge has a project — go straight to control surface
                setConnectedChurch(virtualChurch);

                // Set up cameras from metadata
                const validCameras = (virtualChurch.cameras || []).filter(c =>
                    c.ip && c.ip.trim() !== '' && c.ip.trim() !== '0.0.0.0'
                );
                setCameras(validCameras);
                if (validCameras.length > 0) setSelectedCamera(validCameras[0].id);

                // Seed device status from metadata
                setDeviceStatus({
                    atem: virtualChurch.atem_ip ? { [virtualChurch.atem_id]: { status: 'connected' } } : {},
                    cameras: validCameras.reduce((acc, cam) => { acc[cam.id] = { status: 'connected' }; return acc; }, {}),
                });

                setCurrentView(VIEW.CONTROL);
                setStatus(`Remote: ${virtualChurch.name}`);
                toast.success('Connected', `Joined "${result.bridgeName}" as operator`);

                // Query live state from remote bridge
                if (virtualChurch.atem_ip) {
                    handleCommand('QUERY_ATEM_STATE', { atem_id: virtualChurch.atem_id })
                        .catch(() => {});
                }

            } else {
                throw new Error(result?.message || result?.error || 'Connection failed');
            }
        } catch (e) {
            throw e; // Let HomeScreen handle the error
        }
    };

    // Push config from operator to remote bridge via relay
    const handlePushConfig = async (config) => {
        try {
            const result = await ipcRenderer.invoke('push-config', { config });
            if (result && result.status === 'ok') {
                // Config pushed successfully — bridge will connect hardware
                // The response includes device metadata from the bridge
                const updatedChurch = {
                    ...connectedChurch,
                    name: config.name || connectedChurch?.name || 'Remote Bridge',
                    atem_ip: config.atem_ip || null,
                    atem_id: config.atem_id || 'atem1',
                    cameras: config.cameras || [],
                    decklink: config.decklink || null,
                };
                setConnectedChurch(updatedChurch);

                const validCameras = (updatedChurch.cameras || []).filter(c =>
                    c.ip && c.ip.trim() !== '' && c.ip.trim() !== '0.0.0.0'
                );
                setCameras(validCameras);
                if (validCameras.length > 0) setSelectedCamera(validCameras[0].id);

                setDeviceStatus({
                    atem: updatedChurch.atem_ip ? { [updatedChurch.atem_id]: { status: 'connected' } } : {},
                    cameras: validCameras.reduce((acc, cam) => { acc[cam.id] = { status: 'connected' }; return acc; }, {}),
                });

                setShowWizard(false);
                setStatus(`Remote: ${updatedChurch.name}`);
                toast.success('Setup Complete', `${updatedChurch.name} configured and connected`);

                // Query initial ATEM state
                if (updatedChurch.atem_ip) {
                    handleCommand('QUERY_ATEM_STATE', { atem_id: updatedChurch.atem_id }).catch(() => {});
                }
            } else {
                toast.error('Setup Failed', result?.message || 'Could not configure remote bridge');
            }
        } catch (e) {
            toast.error('Setup Failed', e.message || 'Push config error');
        }
    };

    // Poll bridge status periodically (role select, dashboard, and control screens)
    React.useEffect(() => {
        if (currentView !== VIEW.HOME && currentView !== VIEW.CONTROL) return;
        const pollBridge = async () => {
            try {
                const resp = await handleCommand('GET_JOIN_CODE', {});
                if (resp.status === 'ok') {
                    setBridgeStatus({
                        relay: {
                            connected: resp.relay_connected || false,
                            join_code: resp.join_code || null,
                        }
                    });
                }
            } catch (e) { /* best effort */ }
        };
        pollBridge();
        const interval = setInterval(pollBridge, POLL.BRIDGE);
        return () => clearInterval(interval);
    }, [currentView]);

    const handleLicenseActivated = async () => {
        try {
            const lic = await ipcRenderer.invoke('license:get-status');
            if (lic) setLicenseStatus(lic);
            toast.success('License activated', 'Thanks for purchasing Production AIO.');
        } catch (e) { /* best effort */ }
    };

    return (
        <div className="app">
            {/* Trial Banner — only shows during the 30-day trial */}
            <TrialBanner status={licenseStatus} onActivated={handleLicenseActivated} />

            {/* Update Available Banner */}
            {updateAvailable && (
                <div className="update-banner">
                    <span>v{updateAvailable.version} {updateAvailable.installFailed ? '— download manually' : updateAvailable.downloaded ? 'ready' : 'available'}</span>
                    {updateAvailable.installFailed ? (
                        <button onClick={() => require('electron').shell.openExternal(
                            `https://updates.productionaio.com/Production-AIO-${updateAvailable.version}-Mac-arm64.dmg`
                        )}>Download</button>
                    ) : updateAvailable.downloaded ? (
                        <button onClick={() => {
                            ipcRenderer.invoke('install-update').then(result => {
                                if (result && result.status === 'error') {
                                    // Code signing or install failed — offer manual download
                                    toast.error('Update Error', 'Auto-install failed. Opening download page...');
                                    setUpdateAvailable(prev => prev ? { ...prev, installFailed: true } : null);
                                }
                            });
                        }}>Restart &amp; Update</button>
                    ) : updateAvailable.progress ? (
                        <button disabled>{updateAvailable.progress}%</button>
                    ) : (
                        <button onClick={() => {
                            ipcRenderer.invoke('download-update').then(result => {
                                if (result.status === 'downloading') {
                                    toast.info('Downloading', 'Update is downloading...');
                                } else if (result.status === 'error') {
                                    toast.error('Download Failed', result.message || 'Could not download update');
                                } else if (result.status === 'no-updater') {
                                    require('electron').shell.openExternal('https://updates.productionaio.com/');
                                }
                            });
                        }}>Update</button>
                    )}
                    <button className="update-dismiss" onClick={() => setUpdateAvailable(null)}>×</button>
                </div>
            )}

            {/* Relay Bridge Reconnecting Banner */}
            {relayBridgeReconnecting && connectionMode !== MODE.RELAY && (
                <div className="reconnecting-banner">
                    <span className="reconnecting-spinner" />
                    <span>Relay reconnecting… PTZ and ATEM controls remain active</span>
                    <button onClick={() => setRelayBridgeReconnecting(false)}>×</button>
                </div>
            )}

            {/* Operator Relay Reconnecting Banner */}
            {relayOperatorReconnecting && (
                <div className="reconnecting-banner">
                    <span className="reconnecting-spinner" />
                    <span>Reconnecting to bridge… (attempt {relayOperatorReconnecting.attempt}/{relayOperatorReconnecting.maxAttempts})</span>
                </div>
            )}

            {/* Backend Error Banner */}
            {backendError && (
                <div className={`backend-error-banner ${backendError.fatal ? 'fatal' : ''}`}>
                    <div className="backend-error-content">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <circle cx="12" cy="12" r="10" />
                            <line x1="12" y1="8" x2="12" y2="12" />
                            <line x1="12" y1="16" x2="12.01" y2="16" />
                        </svg>
                        <span>{backendError.message}</span>
                    </div>
                    <div className="backend-error-actions">
                        <button onClick={() => {
                            setBackendError(null);
                            ipcRenderer.invoke('restart-backend').catch(() => {});
                        }}>Retry</button>
                        <button onClick={() => setBackendError(null)}>Dismiss</button>
                    </div>
                </div>
            )}

            {/* Loading Screen */}
            {currentView === VIEW.LOADING && (
                <div className="loading-screen">
                    <div className="loading-logo">
                        <span className="brand-mark"><span/><span/><span/><span/></span>
                    </div>
                    <h2>Production AIO</h2>
                    <div className="loading-progress-container">
                        <div className="loading-progress-bar" style={{ width: `${loadingProgress}%` }}></div>
                    </div>
                    <p className="loading-status-text">{loadingStatus}</p>
                </div>
            )}

            {/* Role Selection Screen */}
            {/* Home Screen */}
            {currentView === VIEW.HOME && (
                <HomeScreen
                    profiles={profiles}
                    lastConnectedProfile={lastConnectedProfile}
                    onSelectProfile={handleSelectProfile}
                    onDeleteProfile={handleDeleteProfile}
                    onEditProfile={handleEditProfile}
                    onNewProject={() => setIsModalOpen(true)}
                    onOperatorJoin={handleOperatorJoin}
                    bridgeStatus={bridgeStatus}
                    savedBridges={savedBridges}
                    connectedOperators={connectedOperators}
                />
            )}

            {/* Control Surface */}
            {currentView === VIEW.CONTROL && (
            <>
            <header className="control-header">
                <div className="control-header-left">
                    <button className="btn-back-dashboard" onClick={handleDisconnect} title="Back to Home">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <polyline points="15 18 9 12 15 6" />
                        </svg>
                    </button>
                    <span className="control-project-name">{connectedChurch?.name || 'Not Connected'}</span>
                    <span className={`control-mode-pill mode-${connectionMode}`}>
                        {connectionMode === MODE.RELAY ? 'Cloud' : connectionMode === MODE.REMOTE ? 'Bridge' : 'Local'}
                    </span>
                    {relayLatency && connectionMode === MODE.RELAY && (
                        <span className={`relay-latency-badge ${
                            relayLatency.latency_ms > 300 ? 'latency-red' :
                            relayLatency.latency_ms > 100 ? 'latency-yellow' : 'latency-green'
                        }`} title={`Round-trip: ${relayLatency.latency_ms}ms`}>
                            {relayLatency.latency_ms}ms
                        </span>
                    )}
                </div>
                <div className="control-header-right">
                    {connectedChurch && (
                        <>
                            {/* Operator presence */}
                            {connectedOperators.length > 0 && (
                                <span className="operator-badge" title={connectedOperators.map(o => o.name).join(', ')}>
                                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                                        <circle cx="12" cy="7" r="4" />
                                    </svg>
                                    {connectedOperators.length} {connectedOperators.length === 1 ? 'Op' : 'Ops'}
                                </span>
                            )}
                            {/* Handoff toggle */}
                            {connectedOperators.length > 0 && !connectedChurch._relay && (
                                <button
                                    className={`btn-handoff ${localControlDisabled ? 'handed-off' : ''}`}
                                    onClick={() => setLocalControlDisabled(prev => !prev)}
                                    title={localControlDisabled ? 'Resume local control' : 'Hand off control to remote operator'}
                                >
                                    {localControlDisabled ? 'Resume' : 'Hand Off'}
                                </button>
                            )}
                            {/* Join code */}
                            {!connectedChurch._relay && bridgeStatus?.relay?.join_code && (
                                <span className="join-code-badge" title="Share this code with a remote operator">
                                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                                        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                                    </svg>
                                    {bridgeStatus.relay.join_code}
                                </span>
                            )}
                            {!connectedChurch._relay && bridgeStatus?.relay?.connected === false && (
                                <span className="join-code-badge relay-connecting" title="Connecting to relay...">Relay...</span>
                            )}
                            {/* Save */}
                            {!connectedChurch._relay && (
                                <button className={`btn-header-action ${saveFlash ? 'saved' : ''}`} onClick={handleSaveProject} title="Save project">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z" />
                                        <polyline points="17 21 17 13 7 13 7 21" />
                                        <polyline points="7 3 7 8 15 8" />
                                    </svg>
                                </button>
                            )}
                            {/* Settings */}
                            {!connectedChurch._relay && (
                                <button className="btn-header-action" onClick={() => setIsWorkspaceSettingsOpen(true)} title="Settings">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <circle cx="12" cy="12" r="3"></circle>
                                        <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"></path>
                                    </svg>
                                </button>
                            )}
                            {/* Connection status strip */}
                            {(() => {
                                const atemEntries = Object.entries(deviceStatus.atem || {});
                                const atemStatus = atemEntries.length === 0 ? null
                                    : atemEntries.some(([, v]) => v.status === 'connected') ? 'ok'
                                    : atemEntries.some(([, v]) => v.status === 'reconnecting' || v.status === 'connecting') ? 'warn'
                                    : 'error';
                                const relayStatus = connectedChurch?._relay
                                    ? (relayOperatorReconnecting ? 'warn' : 'ok')
                                    : bridgeStatus?.relay?.connected
                                    ? (relayBridgeReconnecting ? 'warn' : 'ok')
                                    : 'warn';
                                const showMixer = !!connectedChurch?.mixer_ip;
                                const showGo2rtc = !!(connectedChurch?.decklink?.enabled || (connectedChurch?.cameras || []).length > 0);
                                return (
                                    <div className="conn-status-strip">
                                        <span className={`conn-dot conn-dot-${relayStatus}`} title={`Relay: ${relayStatus === 'ok' ? 'connected' : relayStatus === 'warn' ? 'reconnecting' : 'offline'}`} />
                                        {atemStatus && connectedChurch?.atem_ip && (
                                            <span className={`conn-dot conn-dot-${atemStatus}`} title={`ATEM: ${atemStatus === 'ok' ? 'connected' : atemStatus === 'warn' ? 'connecting' : 'offline'}`} />
                                        )}
                                        {showMixer && (
                                            <span className={`conn-dot conn-dot-${mixerConnected ? 'ok' : 'error'}`} title={`X32: ${mixerConnected ? 'connected' : 'offline'}`} />
                                        )}
                                        {showGo2rtc && (
                                            <span className={`conn-dot conn-dot-${go2rtcRunning ? 'ok' : 'warn'}`} title={`go2rtc: ${go2rtcRunning ? 'running' : 'stopped'}`} />
                                        )}
                                    </div>
                                );
                            })()}
                            {/* Disconnect */}
                            <button className="btn-disconnect" onClick={handleDisconnect}>Disconnect</button>
                        </>
                    )}
                    {!connectedChurch && (
                        <button className="btn-connect" onClick={() => setIsModalOpen(true)} disabled={isConnecting}>
                            {isConnecting ? 'Connecting...' : 'Connect'}
                        </button>
                    )}
                </div>
            </header>
            <main className="control-workspace">
                {/* Handoff banner */}
                {localControlDisabled && (
                    <div className="handoff-banner">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                            <circle cx="12" cy="7" r="4" />
                        </svg>
                        Control Handed Off — {connectedOperators.length} remote {connectedOperators.length === 1 ? 'operator' : 'operators'} active
                        <button className="btn-resume-inline" onClick={() => setLocalControlDisabled(false)}>Resume</button>
                    </div>
                )}
                {/* ─── Remote Project Picker (operator, no project loaded) ─── */}
                {connectedChurch?._relay && !connectedChurch.atem_ip && cameras.length === 0 && !connectedChurch.mixer_ip && !showWizard && (
                    <div className="remote-project-picker">
                        <div className="remote-picker-header">
                            <h3>Select a project on "{connectedChurch.name}"</h3>
                            <p>Choose a project to connect, or create a new one.</p>
                        </div>
                        {profiles.length > 0 ? (
                            <div className="remote-picker-list">
                                {profiles.map(p => (
                                    <button
                                        key={p.persistent_id || p.name}
                                        className="remote-picker-item"
                                        onClick={() => {
                                            toast.info('Connecting...', `Opening "${p.name}" on bridge`);
                                            handleCommand('CONNECT_CHURCH', p).then(resp => {
                                                if (resp?.status === 'ok') {
                                                    // Update our virtualChurch with project details
                                                    setConnectedChurch(prev => ({
                                                        ...prev,
                                                        name: p.name,
                                                        atem_ip: p.atem_ip || '',
                                                        atem_id: p.atem_id || 'atem1',
                                                        cameras: p.cameras || [],
                                                        mixer_ip: p.mixer_ip || '',
                                                    }));
                                                    const validCams = (p.cameras || []).filter(c => c.ip && c.ip.trim() !== '');
                                                    setCameras(validCams);
                                                    if (validCams.length > 0) setSelectedCamera(validCams[0].id);
                                                    setDeviceStatus({
                                                        atem: p.atem_ip ? { [p.atem_id || 'atem1']: { status: 'connected' } } : {},
                                                        cameras: validCams.reduce((acc, cam) => { acc[cam.id] = { status: 'connected' }; return acc; }, {}),
                                                    });
                                                    if (resp.mixer) setMixerState(resp.mixer);
                                                    setStatus(`Remote: ${p.name}`);
                                                    toast.success('Connected', `"${p.name}" is now active`);
                                                }
                                            });
                                        }}
                                    >
                                        <span className="remote-picker-name">{p.name}</span>
                                        <span className="remote-picker-devices">
                                            {[
                                                p.atem_ip && 'ATEM',
                                                (p.cameras || []).length > 0 && `${p.cameras.length} PTZ`,
                                                p.mixer_ip && 'Mixer',
                                            ].filter(Boolean).join(' \u2022 ') || 'No devices'}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : (
                            <div className="remote-picker-empty">No projects found on this bridge.</div>
                        )}
                        <button className="btn-secondary" onClick={() => setShowWizard(true)} style={{marginTop: '12px'}}>
                            + New Project
                        </button>
                    </div>
                )}
                {/* ─── Adaptive Command Center ────────────────────── */}
                {connectedChurch && (
                <div className={`workspace-grid${localControlDisabled ? ' controls-disabled' : ''}${cameras.length > 0 ? ' has-ptz' : ''}${connectedChurch?.atem_ip ? ' has-atem' : ''}${connectedChurch?.mixer_ip ? ' has-mixer' : ''}${connectedChurch?.decklink?.enabled && (connectedChurch.decklink.inputs || []).some(i => i.active !== false) ? ' has-multiview' : ''}${theaterMode ? ' theater-mode' : ''}`}>

                    {/* ─── PTZ Panel ─── */}
                    {cameras.length > 0 && (
                        <div className="panel panel-ptz">
                            <div className="panel-header"><span className="panel-accent accent-ptz"></span><span className="panel-title">Cameras</span></div>
                            <div className="panel-body">
                                {cameras.length > 1 && (
                                    <div className="ptz-cam-selector">
                                        {cameras.map((camera) => {
                                            const camStatus = deviceStatus.cameras?.[camera.id]?.status;
                                            const dotClass = camStatus === 'connected' ? 'ok'
                                                : camStatus === 'reconnecting' || camStatus === 'connecting' ? 'warn'
                                                : camStatus === 'disconnected' ? 'error'
                                                : '';
                                            const ping = devicePings[camera.id];
                                            const tipStatus = camStatus === 'connected' ? 'Connected'
                                                : camStatus === 'reconnecting' || camStatus === 'connecting' ? 'Connecting'
                                                : camStatus === 'disconnected' ? 'Disconnected'
                                                : 'No status';
                                            const tip = ping?.reachable ? `${tipStatus} · ${ping.latency_ms}ms` : tipStatus;
                                            return (
                                                <button
                                                    key={camera.id}
                                                    className={`ptz-cam-btn ${selectedCamera === camera.id ? 'active' : ''}`}
                                                    onClick={() => setSelectedCamera(camera.id)}
                                                    type="button"
                                                    title={tip}
                                                >
                                                    <span className={`ptz-cam-dot ${dotClass}`} />
                                                    <span className="ptz-cam-name">{camera.id}</span>
                                                </button>
                                            );
                                        })}
                                    </div>
                                )}
                                {(() => {
                                    const cam = cameras.find(c => c.id === selectedCamera);
                                    if (!cam) return null;
                                    return (
                                        <>
                                            <div className="ptz-joystick-wrap">
                                                <PTZJoystick
                                                    cameraId={cam.id}
                                                    onMove={(moveData) => handlePTZMoveWithRecording(cam.id, moveData)}
                                                    onStop={() => handlePTZStopWithRecording(cam.id)}
                                                    speedMultiplier={ptzSpeed}
                                                    zoomSpeed={zoomSpeed}
                                                />
                                                <div className="ptz-speed-control">
                                                    <label>Speed</label>
                                                    <input
                                                        type="range"
                                                        min="0.2"
                                                        max="2"
                                                        step="0.1"
                                                        value={ptzSpeed}
                                                        onChange={(e) => handlePtzSpeedChange(parseFloat(e.target.value))}
                                                        className="ptz-speed-slider"
                                                    />
                                                    <span className="ptz-speed-value">{ptzSpeed.toFixed(1)}x</span>
                                                </div>
                                                <div className="ptz-speed-control">
                                                    <label>Zoom</label>
                                                    <input
                                                        type="range"
                                                        min="1"
                                                        max="7"
                                                        step="1"
                                                        value={zoomSpeed}
                                                        onChange={(e) => handleZoomSpeedChange(parseInt(e.target.value, 10))}
                                                        className="ptz-speed-slider"
                                                    />
                                                    <span className="ptz-speed-value">{zoomSpeed}</span>
                                                </div>
                                            </div>
                                            <PTZPresets
                                                cameraId={cam.id}
                                                onRecall={handlePTZRecallPreset}
                                                onStore={handlePTZStorePreset}
                                                presetLabels={presetLabels}
                                                onPresetLabelsChange={handlePresetLabelsChange}
                                            />
                                            <PTZAnimationPresets
                                                cameraId={cam.id}
                                                animationPresets={animationPresets[cam.id] || {}}
                                                onPresetsChange={(newPresets) => handleAnimPresetsChange(newPresets, cam.id)}
                                                recording={animRecording[cam.id] || null}
                                                onStartRecording={(slotId) => handleAnimStartRecording(slotId, cam.id)}
                                                onStopRecording={() => handleAnimStopRecording(cam.id)}
                                                playing={animPlaying[cam.id] || null}
                                                onPlay={(slotId) => handleAnimPlay(slotId, cam.id)}
                                                onStopPlayback={() => handleAnimStopPlayback(cam.id)}
                                                onLoopModeChange={(slotId, mode) => handleAnimSetLoopMode(slotId, mode, cam.id)}
                                            />
                                        </>
                                    );
                                })()}
                            </div>
                        </div>
                    )}

                    {/* ─── SDI Video Panel (tabbed) ─── */}
                    {connectedChurch?.decklink?.enabled && (() => {
                        const activeInputs = (connectedChurch.decklink.inputs || []).filter(i => i.active !== false);
                        if (activeInputs.length === 0) return null;
                        const tabIdx = Math.min(activeSdiTab, activeInputs.length - 1);
                        const current = activeInputs[tabIdx];
                        // Map type+index to go2rtc stream ID (matches Python _stream_id_for_input)
                        const streamId = current.type === 'multiview' ? 'decklink-multiview'
                            : current.type === 'program' ? 'decklink-program'
                            : `decklink-iso-${current.index}`;
                        return (
                            <div className="panel panel-multiview">
                                <div className="panel-header">
                                    <span className="panel-accent accent-multiview"></span>
                                    {activeInputs.length > 1 ? (
                                        <div className="sdi-tabs">
                                            {activeInputs.map((inp, i) => (
                                                <button
                                                    key={inp.index}
                                                    className={`sdi-tab ${i === tabIdx ? 'active' : ''}`}
                                                    onClick={() => setActiveSdiTab(i)}
                                                >
                                                    {inp.label || `SDI ${inp.index + 1}`}
                                                </button>
                                            ))}
                                        </div>
                                    ) : (
                                        <span className="panel-title">{current.label || 'SDI'}</span>
                                    )}
                                    <button
                                        className={`theater-toggle${theaterMode ? ' active' : ''}`}
                                        onClick={() => setTheaterMode(t => !t)}
                                        title={theaterMode ? 'Exit theater mode' : 'Theater mode'}
                                    >
                                        {theaterMode ? '⊡' : '⊞'}
                                    </button>
                                </div>
                                <div className="panel-body panel-body-flush">
                                    <VideoPlayer
                                        key={streamId}
                                        streamUrl={`decklink://${current.type}`}
                                        label={current.label || `SDI ${current.index + 1}`}
                                        cameraId={streamId}
                                        isRemote={!!connectedChurch?._relay}
                                    />
                                </div>
                            </div>
                        );
                    })()}

                    {/* ─── ATEM Panel ─── */}
                    {connectedChurch?.atem_ip && (
                        <div className="panel panel-atem">
                            <div className="panel-body">
                                <ATEMControl
                                    atemId={connectedChurch?.atem_id || 'atem1'}
                                    connected={true}
                                    onCommand={(cmd) => handleATEMCommand(connectedChurch?.atem_id || 'atem1', cmd)}
                                    sourceMap={sourceMap}
                                    atemState={atemState}
                                    sourceLabels={sourceLabels}
                                    onSourceLabelsChange={handleSourceLabelsChange}
                                    compact={theaterMode}
                                />
                            </div>
                        </div>
                    )}

                    {/* ─── Mixer Panel ─── */}
                    {connectedChurch?.mixer_ip && (
                        <div className="panel panel-mixer">
                            <div className="panel-header"><span className="panel-accent accent-mixer"></span><span className="panel-title">Audio Mixer</span></div>
                            <div className="panel-body">
                                <MixerControl
                                    mixerState={mixerState}
                                    connected={!!mixerState}
                                    onCommand={handleMixerCommand}
                                    mixBus={connectedChurch?.mixer_bus || null}
                                    showMainMix={connectedChurch?.mixer_show_main !== false}
                                    compact={true}
                                />
                            </div>
                        </div>
                    )}

                    {/* ─── AI Production Panel (Phase 5a) ─── */}
                    {connectedChurch?.mixer_ip && (cameras.length > 0 || connectedChurch?.atem_ip) && (
                        <div className="panel panel-ai-production">
                            <div className="panel-header">
                                <span className="panel-accent accent-ai-production"></span>
                                <span className="panel-title">AI Production</span>
                            </div>
                            <div className="panel-body">
                                <AIProductionPanel
                                    config={aiProdConfig}
                                    state={aiProdState}
                                    meterLevels={aiMeterLevels}
                                    cameras={cameras}
                                    channelNames={
                                        mixerState?.channels
                                            ? Object.fromEntries(
                                                Object.entries(mixerState.channels).map(([k, v]) => [k, v?.name])
                                            )
                                            : (connectedChurch?.channel_names || {})
                                    }
                                    onToggleEnabled={handleAiToggleEnabled}
                                    onSetMode={handleAiSetMode}
                                    onSetHoldTime={handleAiSetHoldTime}
                                    onOverride={handleAiOverride}
                                    onOpenConfig={() => setShowAiMappingModal(true)}
                                />
                            </div>
                        </div>
                    )}

                    {/* ─── Empty Workspace State ─── */}
                    {cameras.length === 0 && !connectedChurch?.atem_ip && !connectedChurch?.mixer_ip && !connectedChurch?.decklink?.enabled && (
                        <div className="workspace-empty">
                            <div className="workspace-empty-inner">
                                <span className="label">No devices configured</span>
                                <h3>Add a camera, switcher, or mixer to start producing.</h3>
                                <p className="empty-hint">
                                    Open <strong>Settings</strong> to add an ATEM switcher, PTZ camera, X32/SQ mixer, or DeckLink capture device. Once you connect one, it will appear here as a control panel.
                                </p>
                                <button className="btn-secondary" onClick={() => setIsWorkspaceSettingsOpen(true)}>
                                    Open Settings
                                </button>
                            </div>
                        </div>
                    )}

                </div>
                )}

                {/* ─── Persistent Status Bar ─────────────────────── */}
                {connectedChurch && (
                    <div className="status-bar-bottom">
                        <span className="sb-section-label">Devices</span>
                        {Object.entries(deviceStatus.atem || {}).map(([id, s]) => {
                            const ping = devicePings.atem;
                            return (
                                <div key={id} className={`sb-device sb-${s.status}`}>
                                    <span className={`sb-dot status-${s.status}`}>{'\u25CF'}</span>
                                    <span className="sb-name">ATEM</span>
                                    {ping && (
                                        <span className={`sb-ping ${!ping.reachable ? 'ping-lost' : ping.latency_ms > 50 ? 'ping-high' : 'ping-ok'}`}>
                                            {ping.reachable ? `${ping.latency_ms}ms` : 'LOST'}
                                        </span>
                                    )}
                                </div>
                            );
                        })}
                        {Object.entries(deviceStatus.cameras || {}).map(([id, s]) => {
                            const ping = devicePings[id];
                            return (
                                <div key={id} className={`sb-device sb-${s.status}`}>
                                    <span className={`sb-dot status-${s.status}`}>{'\u25CF'}</span>
                                    <span className="sb-name">{id}</span>
                                    {ping && (
                                        <span className={`sb-ping ${!ping.reachable ? 'ping-lost' : ping.latency_ms > 50 ? 'ping-high' : 'ping-ok'}`}>
                                            {ping.reachable ? `${ping.latency_ms}ms` : 'LOST'}
                                        </span>
                                    )}
                                </div>
                            );
                        })}
                        {connectedChurch?.mixer_ip && (
                            <div className={`sb-device sb-${mixerState ? 'connected' : 'disconnected'}`}>
                                <span className={`sb-dot status-${mixerState ? 'connected' : 'disconnected'}`}>{'\u25CF'}</span>
                                <span className="sb-name">Mixer</span>
                            </div>
                        )}
                        {connectionMode === MODE.RELAY && (
                            <div className="sb-device sb-connected">
                                <span className="sb-dot status-connected">{'\u25CF'}</span>
                                <span className="sb-name">Relay</span>
                                {relayLatency && (
                                    <span className={`sb-ping ${relayLatency.latency_ms > 300 ? 'ping-lost' : relayLatency.latency_ms > 100 ? 'ping-high' : 'ping-ok'}`}>
                                        {relayLatency.latency_ms}ms
                                    </span>
                                )}
                            </div>
                        )}
                        <div className="sb-spacer" />
                        <ScenesMenu onRecall={handleRecallScene} onStore={handleStoreScene} storedSceneIds={storedSceneIds} sceneLoading={sceneLoading} sceneNames={sceneNames} onSceneNamesChange={handleSceneNamesChange} />
                        <span className="sb-status-text">{status}</span>
                    </div>
                )}
            </main>
            </>
            )}

            {/* Settings Drawer — available from any view */}
            <SystemSetupDrawer
                isOpen={isModalOpen}
                onClose={() => {
                    setIsModalOpen(false);
                    setEditingProfile(null);
                    // If we were editing from dashboard, clear temporary connectedChurch
                    if (currentView === VIEW.HOME && connectedChurch && !connectedChurch._connected) {
                        setConnectedChurch(null);
                    }
                }}
                onConnect={(churchData, response) => {
                    handleConnect(churchData, response);
                }}
                onConnecting={() => setIsConnecting(true)}
                isConnected={!!connectedChurch && currentView === VIEW.CONTROL}
                editProfile={editingProfile}
                onSaved={refreshProfiles}
            />
            {/* Workspace Settings — app settings when connected */}
            <WorkspaceSettings
                isOpen={isWorkspaceSettingsOpen}
                onClose={() => setIsWorkspaceSettingsOpen(false)}
                connectedChurch={connectedChurch}
                bridgeStatus={bridgeStatus}
                connectedOperators={connectedOperators}
                hostname={hostname}
                relayLatency={relayLatency}
                ioSection={connectedChurch && currentView === VIEW.CONTROL ? {
                    mixerState,
                    streamOutputs,
                    onMixerSetSource: (channel, source) => handleCommand('MIXER_SET_SOURCE', { channel, source }),
                    onStreamStart: (id, config) => handleCommand('START_STREAM', { stream_id: id, ...config })
                        .then(r => { if (r?.status === 'ok') handleCommand('STREAM_STATUS').then(s => s?.streams && setStreamOutputs(s.streams)); return r; }),
                    onStreamStop: (id) => handleCommand('STOP_STREAM', { stream_id: id })
                        .then(r => { handleCommand('STREAM_STATUS').then(s => s?.streams && setStreamOutputs(s.streams)); return r; }),
                } : null}
                onCheckUpdates={() => {
                    manualUpdateCheck.current = true;
                    toast.info('Checking...', 'Looking for updates');
                    ipcRenderer.invoke('check-for-updates').then(result => {
                        if (result.status === 'update-available') {
                            setUpdateAvailable({ version: result.version });
                            toast.success('Update Available', `v${result.version} is ready to download`);
                        } else if (result.status === 'up-to-date') {
                            toast.info('Up to Date', `v${result.currentVersion} is the latest version`);
                        } else {
                            toast.info('Up to Date', 'You\'re running the latest version');
                        }
                    }).catch(() => {
                        toast.error('Update Check Failed', 'Could not reach update server');
                    }).finally(() => {
                        manualUpdateCheck.current = false;
                    });
                }}
                onDisconnect={handleDisconnect}
                onResetAll={handleResetAll}
                onGoHome={() => { handleDisconnect(); }}
            />
            {/* Gamepad Controller — always mounted when in control view */}
            {currentView === VIEW.CONTROL && connectedChurch && (
                <GamepadController
                    enabled={!isModalOpen && !isWorkspaceSettingsOpen && !showWizard}
                    atemInputCount={connectedChurch?.atem_ip ? 8 : 0}
                    currentPreview={atemState?.mes?.['0']?.preview}
                    currentME={gamepadME}
                    maxME={1}
                    transitionStyles={['mix', 'dip', 'wipe']}
                    currentTransitionStyle={gamepadTransStyle}
                    cameras={cameras}
                    selectedCamera={selectedCamera}
                    mixerChannelCount={mixerState?.channels ? Object.keys(mixerState.channels).length : 0}
                    onCut={() => {
                        if (!connectedChurch?.atem_ip) return;
                        handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                            command: 'cut', me: gamepadME
                        });
                    }}
                    onAuto={() => {
                        if (!connectedChurch?.atem_ip) return;
                        handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                            command: 'auto', me: gamepadME, style: gamepadTransStyle
                        });
                    }}
                    onSetPreview={(input) => {
                        if (!connectedChurch?.atem_ip) return;
                        handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                            command: 'preview', input, me: gamepadME
                        });
                    }}
                    onSetTransitionStyle={(style) => setGamepadTransStyle(style)}
                    onFTB={() => {
                        if (!connectedChurch?.atem_ip) return;
                        handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                            command: 'ftb', me: gamepadME
                        });
                    }}
                    onSetME={(me) => setGamepadME(me)}
                    onPTZMove={(moveData) => {
                        if (selectedCamera) handlePTZMoveWithRecording(selectedCamera, moveData);
                    }}
                    onPTZStop={() => {
                        if (selectedCamera) handlePTZStopWithRecording(selectedCamera);
                    }}
                    onPTZZoom={(zoomDir) => {
                        if (!selectedCamera) return;
                        if (zoomDir === 'zoom_stop') {
                            handlePTZMoveWithRecording(selectedCamera, { direction: 'stop' });
                        } else {
                            handlePTZMoveWithRecording(selectedCamera, { direction: zoomDir, speed: 4 });
                        }
                    }}
                    onPTZHome={() => {
                        if (selectedCamera) handlePTZRecallPreset(selectedCamera, 1);
                    }}
                    onCyclePTZCamera={() => {
                        if (cameras.length === 0) return;
                        const currentIdx = cameras.findIndex(c => c.id === selectedCamera);
                        const nextIdx = (currentIdx + 1) % cameras.length;
                        setSelectedCamera(cameras[nextIdx].id);
                    }}
                    onMixerFader={(channelIdx, delta) => {
                        if (!mixerState?.channels) return;
                        const keys = Object.keys(mixerState.channels).sort((a, b) => a - b);
                        const key = keys[channelIdx];
                        if (key == null) return;
                        const ch = mixerState.channels[key];
                        if (!ch) return;
                        const newVal = Math.max(0, Math.min(1, (ch.fader || 0) + delta));
                        handleMixerCommand({ command: 'fader', target: 'ch', index: parseInt(key), value: newVal });
                    }}
                    onMixerMute={(channelIdx) => {
                        if (!mixerState?.channels) return;
                        const keys = Object.keys(mixerState.channels).sort((a, b) => a - b);
                        const key = keys[channelIdx];
                        if (key == null) return;
                        const ch = mixerState.channels[key];
                        if (!ch) return;
                        handleMixerCommand({ command: 'mute', target: 'ch', index: parseInt(key), muted: !ch.mute });
                    }}
                    onRecallScene={() => {
                        if (storedSceneIds.length > 0) {
                            handleRecallScene(storedSceneIds[0]);
                        }
                    }}
                />
            )}
            <ToastContainer />

            {/* First-Launch Setup — shown on first install or via File → Setup Wizard */}
            {showFirstLaunchSetup && (
                <FirstLaunchSetup
                    onComplete={handleFirstLaunchComplete}
                    onSkip={handleFirstLaunchSkip}
                />
            )}

            {/* Setup Wizard — overlay on any view */}
            {showWizard && (
                <SetupWizard
                    onComplete={connectedChurch?._relay ? handleRemoteWizardComplete : handleWizardComplete}
                    onCancel={() => setShowWizard(false)}
                    isRemote={!!connectedChurch?._relay}
                />
            )}

            {showAiMappingModal && (
                <MicCameraMappingModal
                    config={aiProdConfig}
                    cameras={cameras}
                    channelNames={
                        mixerState?.channels
                            ? Object.fromEntries(
                                Object.entries(mixerState.channels).map(([k, v]) => [k, v?.name])
                            )
                            : (connectedChurch?.channel_names || {})
                    }
                    atemInputCount={connectedChurch?.atem_inputs || 8}
                    onSave={handleAiSaveMapping}
                    onClose={() => setShowAiMappingModal(false)}
                />
            )}
        </div>
    );
}

// Error Boundary — catches component crashes and shows recovery UI
class ErrorBoundary extends React.Component {
    constructor(props) {
        super(props);
        this.state = { hasError: false, error: null, errorInfo: null };
    }

    static getDerivedStateFromError(error) {
        return { hasError: true, error };
    }

    componentDidCatch(error, errorInfo) {
        this.setState({ errorInfo });
        // Log to main process for diagnostics
        try {
            const { ipcRenderer } = require('electron');
            ipcRenderer.invoke('send-command', {
                type: 'LOG',
                data: {
                    level: 'error',
                    message: `[ErrorBoundary] ${error?.message || error}`,
                    stack: error?.stack,
                    componentStack: errorInfo?.componentStack
                }
            }).catch(() => {});
        } catch (e) {}
        console.error('[ProductionAIO] UI Crash:', error, errorInfo);
    }

    handleReload() {
        window.location.reload();
    }

    handleReset() {
        this.setState({ hasError: false, error: null, errorInfo: null });
    }

    render() {
        if (this.state.hasError) {
            return (
                <div className="error-boundary">
                    <div className="error-boundary-content">
                        <div className="error-boundary-icon">!</div>
                        <h2>Something went wrong</h2>
                        <p className="error-boundary-message">
                            {this.state.error?.message || 'An unexpected error occurred'}
                        </p>
                        <div className="error-boundary-actions">
                            <button
                                className="error-boundary-btn primary"
                                onClick={() => this.handleReload()}
                            >
                                Reload App
                            </button>
                            <button
                                className="error-boundary-btn secondary"
                                onClick={() => this.handleReset()}
                            >
                                Try Again
                            </button>
                        </div>
                        {this.state.errorInfo && (
                            <details className="error-boundary-details">
                                <summary>Technical Details</summary>
                                <pre>{this.state.error?.stack}</pre>
                                <pre>{this.state.errorInfo.componentStack}</pre>
                            </details>
                        )}
                    </div>
                </div>
            );
        }
        return this.props.children;
    }
}

// Render the app
const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(<ErrorBoundary><App /></ErrorBoundary>);
