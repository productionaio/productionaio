const ipcRenderer = window.electronAPI;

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
    const [showGlobalSettings, setShowGlobalSettings] = React.useState(false);
    const [connectedChurch, setConnectedChurch] = React.useState(null);
    const [cameras, setCameras] = React.useState([]);
    const [selectedCamera, setSelectedCamera] = React.useState(null);
    const [atemState, setAtemState] = React.useState(null); // { mes: { "0": { program, preview } } }
    const [gsState, setGsState] = React.useState(null);   // { program, preview, connected }
    const [tcState, setTcState] = React.useState(null);   // { program, preview, labels, input_count, connected }
    const [sourceLabels, setSourceLabels] = React.useState({}); // { inputNum: "Label" }
    const [presetLabels, setPresetLabels] = React.useState({}); // { presetId: "Label" }
    const [lastRecalledPreset, setLastRecalledPreset] = React.useState({}); // { cameraId: presetId }
    const [ptzSpeed, setPtzSpeed] = React.useState(1.0);
    const [zoomSpeed, setZoomSpeed] = React.useState(7); // VISCA zoom speed 1-7 (max)
    const [sceneNames, setSceneNames] = React.useState({}); // { sceneId: "Name" }
    const [storedSceneIds, setStoredSceneIds] = React.useState([]); // IDs of scenes that have data
    const [deviceStatus, setDeviceStatus] = React.useState({
        atem: {},       // { atem_id: { status, sim } }
        cameras: {},    // { cam_id: { status, sim } }
        gostream: {},   // { gs_id: { status } }
        tricaster: {},  // { tc_id: { status } }
    });
    const [devicePings, setDevicePings] = React.useState({}); // { device_key: { latency_ms, reachable } }
    const [connectionMode, setConnectionMode] = React.useState(MODE.LOCAL);
    const [isConnecting, setIsConnecting] = React.useState(false);
    const [sceneLoading, setSceneLoading] = React.useState(null); // null | { type: 'store'|'recall', id }
    const [backendError, setBackendError] = React.useState(null); // { message, fatal }
    const [updateAvailable, setUpdateAvailable] = React.useState(null); // { version }

    // ─── PTZ Animation Presets ──────────────────────────────────────────
    // All animation state is keyed by cameraId so recording and playback are
    // fully independent per camera (cam2 can record while cam1 plays, etc.).
    const [animationPresets, setAnimationPresets] = React.useState({}); // { [cameraId]: { [slot]: { label, duration, keyframes, thumb? } } }
    const [animRecording, setAnimRecording] = React.useState({});      // { [cameraId]: { slot, startTime, keyframes, startPresetId } }
    const [animPlaying, setAnimPlaying] = React.useState({});          // { [cameraId]: { slot, startTime, duration } }
    // Still-preset thumbnails keyed per camera. Each value is either a
    // legacy data-URL string (older profiles, accepted for read-back) or an
    // object { path, captured } where path is relative to the userData
    // thumb root (preferred — much smaller in profile JSON).
    const [stillPresetThumbs, setStillPresetThumbs] = React.useState({}); // { [cameraId]: { [slot]: dataUrl|{path,...} } }
    // Display order per camera. Slot IDs stay sticky (P3 is always VISCA
    // preset 3 on the camera) but the visual position in the grid can be
    // rearranged via drag-and-drop. Missing slots fall back to numeric order.
    const [presetOrder, setPresetOrder] = React.useState({}); // { [cameraId]: [slotId, ...] }
    // file:// base URL for resolving on-disk thumb paths; loaded once from
    // main.js when the app starts so the renderer can build <img src=...>.
    const [thumbBaseUrl, setThumbBaseUrl] = React.useState('');
    React.useEffect(() => {
        ipcRenderer.invoke('preset-thumb-base-url').then(setThumbBaseUrl).catch(() => {});
    }, []);
    // Backend-reported set of preset slots that have positions stored on each
    // camera. The backend is authoritative because VISCA itself has no
    // inquiry for preset state — we track every store_preset() call and
    // persist it. Used to drive the HW-preset marker on slots that have a
    // stored position but no app-side label or thumbnail.
    const [savedPresetSlots, setSavedPresetSlots] = React.useState({}); // { [cameraId]: number[] }
    const animPlaybackTimers = React.useRef({});                       // { [cameraId]: number[] } active setTimeout IDs
    const animLoopActive = React.useRef({});                           // { [cameraId]: { slot } } when looping
    // Thumbnail capture during animation recording: store frame DataURLs and interval IDs
    const animCaptureFrames = React.useRef({});                        // { [cameraId]: string[] }
    const animCaptureInterval = React.useRef({});                      // { [cameraId]: intervalId }
    const manualUpdateCheck = React.useRef(false);                     // suppress IPC toasts during manual check
    const appMountedRef = React.useRef(true);                          // guard against unmounted state updates
    // Refs that always point at the latest recording/move handlers. The keydown
    // useEffect below is registered with a narrow deps array so it doesn't re-bind
    // every time keyframes are appended; we route through these refs so arrow keys
    // pressed mid-recording reach the current handler with current state.
    const ptzMoveRef = React.useRef();
    const ptzStopRef = React.useRef();
    const ptzSpeedRef = React.useRef(1.0);

    // View state machine
    const [currentView, setCurrentView] = React.useState(VIEW.LOADING);
    const [profiles, setProfiles] = React.useState([]);
    const [lastConnectedProfile, setLastConnectedProfile] = React.useState(null);

    const [showFirstLaunchSetup, setShowFirstLaunchSetup] = React.useState(false);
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
    // Connection health states
    const [relayBridgeReconnecting, setRelayBridgeReconnecting] = React.useState(false);
    const [relayOperatorReconnecting, setRelayOperatorReconnecting] = React.useState(null); // null | { attempt, maxAttempts }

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
        setZoomSpeed(churchData.zoom_speed || 7);
        setSceneNames(churchData.scene_names || {});
        setAnimationPresets(churchData.animation_presets || {});
        setStillPresetThumbs(churchData.still_preset_thumbs || {});
        setPresetOrder(churchData.preset_order || {});
        // Reset the in-memory saved-presets cache and re-seed from the
        // backend. The backend persists its own copy across restarts but a
        // fresh app session has nothing yet; we ask each camera explicitly.
        setSavedPresetSlots({});
        validCameras.forEach(c => { refreshSavedPresets(c.id); });

        // Demo mode
        if (churchData._demo) {
            setStatus('Demo Mode');
            toast.info('Demo Mode', 'Virtual soundcheck active — all hardware simulated');
        }

        // Seed device status conservatively. Demo mode is fully simulated so it
        // reports 'connected'. Otherwise, trust the connect response's device
        // states if present (relay bridge path); fall back to 'disconnected'
        // until the backend health-check pushes the real status — the cards
        // must never optimistically claim 'connected' before the backend has
        // reached the hardware.
        const isSim = churchData._demo;
        const respCams = (response && response.cameras) || {};
        const seedAtemStatus = isSim
            ? 'connected'
            : (response && 'atem_connected' in response)
                ? (response.atem_connected ? 'connected' : 'disconnected')
                : 'disconnected';
        setDeviceStatus({
            atem: churchData.atem_ip ? {
                [churchData.atem_id || 'atem1']: { status: seedAtemStatus, sim: isSim }
            } : {},
            cameras: validCameras.reduce((acc, cam) => {
                const respStatus = respCams[cam.id]?.status;
                // Use 'connecting' instead of 'disconnected' as the default seed so the
                // PTZ card doesn't start at 0.45 opacity and snap bright when the first
                // backend status poll comes back. The card treats 'connecting' as a
                // neutral initialising state (no offline dim).
                acc[cam.id] = {
                    status: isSim ? 'connected' : (respStatus || 'connecting'),
                    sim: isSim,
                };
                return acc;
            }, {}),
        });

        // Load per-project scenes
        handleCommand('LOAD_SCENES', { project_name: churchData.name || '' }).then(resp => {
            if (resp?.status === 'ok' && Array.isArray(resp.scenes)) {
                setStoredSceneIds(resp.scenes.map(s => s.id));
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

    // Unified preset rename handler: dispatches to still-preset label update
    // or animation-preset label update depending on `type`, then persists.
    const handleRenamePreset = (type, slotId, newLabel) => {
        if (type === 'still') {
            const updated = { ...(presetLabels || {}) };
            if (newLabel) updated[slotId] = newLabel;
            else delete updated[slotId];
            handlePresetLabelsChange(updated);
        } else if (type === 'anim') {
            handleAnimRename(slotId, newLabel, selectedCamera);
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
            // Operator: disconnect from the booth, restart local backend
            await ipcRenderer.invoke(connectedChurch._direct ? 'disconnect-remote-bridge' : 'disconnect-relay');
        } else {
            // Client: disconnect from local hardware
            await handleCommand('DISCONNECT_CHURCH', {});
        }

        // Keep relay bridge running for clients — join code stays available across project switches
        setConnectedChurch(null);
        setCameras([]);
        setSelectedCamera(null);
        setDeviceStatus({ atem: {}, cameras: {}, gostream: {}, tricaster: {} });
        setStoredSceneIds([]);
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
                        await ipcRenderer.invoke(connectedChurch._direct ? 'disconnect-remote-bridge' : 'disconnect-relay');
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
            setSourceLabels({});
            setPresetLabels({});
            setSceneNames({});
            setStoredSceneIds([]);
            setDeviceStatus({ atem: {}, cameras: {}, gostream: {}, tricaster: {} });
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

    // GoStream command handler — optimistic UI update + backend sync
    const handleGoStreamCommand = (gsId, commandData) => {
        // Optimistic UI update
        setGsState(prev => {
            if (!prev) return prev;
            const next = { ...prev };
            const cmd = commandData.command;
            if (cmd === 'cut') {
                next.program = prev.preview;
                next.preview = prev.program;
            } else if (cmd === 'program' && commandData.input != null) {
                next.program = commandData.input;
            } else if (cmd === 'preview' && commandData.input != null) {
                next.preview = commandData.input;
            }
            return next;
        });

        // Map command to ipcMain handler
        const ipcChannel = {
            cut: 'gostream:cut',
            auto: 'gostream:auto',
            program: 'gostream:set-program',
            preview: 'gostream:set-preview',
        }[commandData.command];

        if (ipcChannel) {
            ipcRenderer.invoke(ipcChannel, { gsId, input: commandData.input })
                .catch(() => {});
        }
    };

    // TriCaster command handler — optimistic UI update + backend sync.
    // Mirror handleGoStreamCommand: TriCaster's shortcut API is fire-and-forget
    // so we update local tally immediately and let the backend's tally swap
    // (in send_tricaster_command) catch up on the next QUERY_TRICASTER_STATE.
    const handleTriCasterCommand = (tcId, commandData) => {
        setTcState(prev => {
            if (!prev) return prev;
            const next = { ...prev };
            const cmd = commandData.command;
            if (cmd === 'cut' || cmd === 'auto') {
                next.program = prev.preview;
                next.preview = prev.program;
            } else if (cmd === 'program' && commandData.input != null) {
                next.program = commandData.input;
            } else if (cmd === 'preview' && commandData.input != null) {
                next.preview = commandData.input;
            }
            return next;
        });

        const ipcChannel = {
            cut: 'tricaster:cut',
            auto: 'tricaster:auto',
            program: 'tricaster:set-program',
            preview: 'tricaster:set-preview',
        }[commandData.command];

        if (ipcChannel) {
            ipcRenderer.invoke(ipcChannel, { tcId, input: commandData.input })
                .catch(() => {});
        }
    };

    // Ask the backend for the authoritative set of preset slots known to
    // hold positions on this camera. The backend tracks every store_preset
    // call and persists the set; this is the only reliable way to detect
    // "HW preset exists but app has no metadata for it" since VISCA itself
    // exposes no inquiry.
    const refreshSavedPresets = React.useCallback(async (cameraId) => {
        if (!cameraId) return;
        try {
            const resp = await handleCommand('GET_PRESETS', { camera_id: cameraId });
            if (resp?.status === 'ok' && Array.isArray(resp.preset_slots)) {
                setSavedPresetSlots(prev => ({ ...prev, [cameraId]: resp.preset_slots }));
            }
        } catch (_) {}
    // handleCommand is stable enough — we deliberately don't re-create on every render
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const handlePTZStorePreset = (cameraId, presetId) => {
        handleCommand('PTZ_STORE_PRESET', {
            camera_id: cameraId,
            preset_id: presetId
        }).then(() => {
            // Refresh the saved set so the HW marker / saved-count badges
            // reflect the new slot without waiting for a full reconnect.
            refreshSavedPresets(cameraId);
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
        // Begin capturing frames from the live stream for the animated thumbnail.
        // We sample at ~5 fps; frames are collected in a ref and attached to the
        // preset when recording stops. Using a ref avoids React state overhead
        // and keeps the capture entirely off the render path.
        animCaptureFrames.current[cam] = [];
        animCaptureInterval.current[cam] = setInterval(() => {
            const grab = window.__captureVideoFrame;
            if (!grab) return;
            const frame = grab(cam, { width: 240, height: 135, quality: 0.5 });
            if (frame) animCaptureFrames.current[cam].push(frame);
        }, 200);
    };

    // Abort an in-flight recording without committing keyframes. Used by the
    // recorder modal's Cancel button so a half-pressed REC doesn't leave an
    // unlabeled stub behind in the user's preset library.
    const handleAnimCancelRecording = (cameraId) => {
        const cam = cameraId || selectedCamera;
        if (!cam) return;
        if (!animRecording[cam]) return;
        // Clean up any in-progress frame capture.
        clearInterval(animCaptureInterval.current[cam]);
        delete animCaptureInterval.current[cam];
        delete animCaptureFrames.current[cam];
        handlePTZStop(cam);
        setAnimRecording(prev => {
            if (!prev[cam]) return prev;
            const next = { ...prev };
            delete next[cam];
            return next;
        });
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

        // Stop frame capture and grab whatever we collected.
        clearInterval(animCaptureInterval.current[cam]);
        delete animCaptureInterval.current[cam];
        const rawFrames = animCaptureFrames.current[cam] || [];
        delete animCaptureFrames.current[cam];

        // Downsample to at most 12 frames so the inline preset JSON stays small.
        const MAX_FRAMES = 12;
        let thumbFrames = rawFrames;
        if (thumbFrames.length > MAX_FRAMES) {
            const step = (thumbFrames.length - 1) / (MAX_FRAMES - 1);
            thumbFrames = Array.from({ length: MAX_FRAMES }, (_, i) =>
                rawFrames[Math.round(i * step)] || rawFrames[rawFrames.length - 1]
            );
        }
        // Inline thumb (shown immediately before the async disk save finishes).
        const inlineThumb = thumbFrames.length >= 2
            ? { frames: thumbFrames, fps: 5 }
            : null;

        setAnimationPresets(prev => {
            const camPresets = prev[cam] || {};
            const existing = camPresets[slot] || {};
            const updated = {
                ...prev,
                [cam]: {
                    ...camPresets,
                    // Preserve the prior label and loopMode so re-recording the same
                    // slot keeps the user's name and loop/bounce setting intact.
                    [slot]: {
                        label: existing.label || null,
                        loopMode: existing.loopMode || 'none',
                        duration,
                        keyframes: finalKeyframes,
                        startPresetId,
                        ...(inlineThumb ? { thumb: inlineThumb } : {}),
                    },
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

        // Async: persist inline frames to disk, then swap the thumb for a path
        // reference so the profile JSON stays small on subsequent saves.
        if (inlineThumb && connectedChurch) {
            (async () => {
                try {
                    const resp = await ipcRenderer.invoke('preset-thumb-save', {
                        profileName: connectedChurch.name,
                        cameraId: cam,
                        slot,
                        kind: 'anim-frames',
                        frames: thumbFrames,
                        fps: 5,
                    });
                    if (resp?.status === 'ok' && resp.path) {
                        const pathThumb = { kind: 'gif-frames', path: resp.path, fps: 5, captured: resp.mtime };
                        setAnimationPresets(prev => {
                            const camPresets = prev[cam] || {};
                            const existing2 = camPresets[slot];
                            if (!existing2) return prev;
                            const updated = {
                                ...prev,
                                [cam]: { ...camPresets, [slot]: { ...existing2, thumb: pathThumb } },
                            };
                            _patchProfile({ animation_presets: updated });
                            return updated;
                        });
                    }
                } catch (_) {}
            })();
        }
    };

    const handleAnimPlay = async (slotId, cameraId) => {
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

        // Scrubber-friendly play state: capture when the camera actually
        // starts moving (after settle) plus the cycle duration. Loop/bounce
        // restarts will reset startTime on each pass so the bar resets.
        const playStartTime = Date.now() + ANIM_SETTLE_MS;
        setAnimPlaying(prev => ({
            ...prev,
            [cam]: { slot: slotId, startTime: playStartTime, duration: durationSnapshot },
        }));
        animLoopActive.current[cam] = loopMode !== 'none' ? { slot: slotId } : null;

        // For guided animations, push the chosen preset-recall speed to the
        // camera before the first recall so both start and end recalls move
        // at the operator-selected pace. Cameras that don't support VISCA
        // CAM_PresetSpeed silently ignore it. Mapping: 0.2-2.0 UI multiplier
        // → 1-24 VISCA preset speed (12 ≈ 1.0x default).
        // IMPORTANT: await the speed command before recalling — the recall
        // races ahead and executes at the old speed if we don't wait.
        if (preset.recordingMode === 'guided' && preset.presetSpeed != null) {
            const viscaSpeed = Math.max(1, Math.min(24, Math.round(12 * preset.presetSpeed)));
            await handleCommand('PTZ_SET_PRESET_SPEED', { camera_id: cam, speed: viscaSpeed }).catch(() => {});
        }

        handlePTZRecallPreset(cam, startPresetId);

        const runKeyframe = (cmd) => {
            if (!cmd) return;
            // Guided animations encode keyframes as recall_preset references;
            // manual animations encode them as direct move commands.
            if (cmd.recall_preset !== undefined) {
                handlePTZRecallPreset(cam, cmd.recall_preset);
            } else {
                handlePTZMove(cam, cmd);
            }
        };

        const schedulePass = (keyframes, duration, onComplete) => {
            const timers = keyframes.map(kf => setTimeout(() => runKeyframe(kf.cmd), kf.t));
            animPlaybackTimers.current[cam] = [...timers, setTimeout(onComplete, duration + 100)];
        };

        // Guided's reverse pass is a single keyframe recalling the START preset.
        // _buildBounceKeyframes expects move-style keyframes and short-circuits
        // on single-frame inputs, so we build the guided bounce frame here.
        // Match the forward pass's "pause then move" delay so bounce feels
        // symmetric with the original recording.
        const isGuided = preset.recordingMode === 'guided';
        const guidedReverseDelay = isGuided
            ? Math.min(600, Math.max(80, Math.floor(durationSnapshot * 0.1)))
            : 0;
        const guidedReversePass = isGuided
            ? [{ t: guidedReverseDelay, cmd: { recall_preset: startPresetId } }]
            : null;

        const onForwardDone = () => {
            const loopState = animLoopActive.current[cam];
            if (!loopState || loopState.slot !== slotId) {
                animPlaybackTimers.current[cam] = [];
                _clearCameraPlaying(cam);
                return;
            }
            if (loopMode === 'loop') {
                handlePTZRecallPreset(cam, startPresetId);
                setAnimPlaying(prev => prev[cam]?.slot === slotId
                    ? { ...prev, [cam]: { ...prev[cam], startTime: Date.now() + ANIM_SETTLE_MS } }
                    : prev);
                animPlaybackTimers.current[cam] = [setTimeout(() => {
                    if (!animLoopActive.current[cam]) { _clearCameraPlaying(cam); return; }
                    schedulePass(keyframesSnapshot, durationSnapshot, onForwardDone);
                }, ANIM_SETTLE_MS)];
            } else if (loopMode === 'bounce') {
                const bounceKf = guidedReversePass || _buildBounceKeyframes(keyframesSnapshot);
                const bounceDuration = isGuided
                    ? durationSnapshot
                    : (bounceKf.length > 1 ? bounceKf[bounceKf.length - 1].t : 0);
                setAnimPlaying(prev => prev[cam]?.slot === slotId
                    ? { ...prev, [cam]: { ...prev[cam], startTime: Date.now() } }
                    : prev);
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
            setAnimPlaying(prev => prev[cam]?.slot === slotId
                ? { ...prev, [cam]: { ...prev[cam], startTime: Date.now() } }
                : prev);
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

    // Rename a single animation preset slot. Used by V1Workspace's shift-click
    // rename handler. Persists via SAVE_PROFILE so the label survives reload.
    const handleAnimRename = (slotId, newLabel, cameraId) => {
        const cam = cameraId || selectedCamera;
        if (!cam) return;
        setAnimationPresets(prev => {
            const camPresets = prev[cam] || {};
            const slot = camPresets[slotId];
            if (!slot) return prev;
            const updated = {
                ...prev,
                [cam]: { ...camPresets, [slotId]: { ...slot, label: newLabel || null } },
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

    // Persist a partial profile patch in one shot. setState on multiple
    // top-level keys was racing in the handlers below — committing both
    // animation_presets and still_preset_thumbs from the same callback only
    // saved whichever fired second, dropping the other.
    const _patchProfile = (patch) => {
        if (!connectedChurch) return;
        const profile = { ...connectedChurch, ...patch };
        setConnectedChurch(profile);
        handleCommand('SAVE_PROFILE', { profile }).catch(() => {});
    };

    // Unified save handler invoked by the AnimRecorderModal. With
    // { mergeExisting: true } it patches a freshly-recorded preset (manual
    // mode) — otherwise it replaces the slot wholesale (guided mode).
    // Frames are written to disk via main.js's preset-thumb-save IPC and
    // the resulting relative path replaces the inline frames array.
    const handleSaveAnimPreset = async (cameraId, slotId, preset, opts) => {
        const cam = cameraId || selectedCamera;
        if (!cam) return;
        const merge = !!(opts && opts.mergeExisting);
        let presetToWrite = preset;
        // If frames came in attached to the thumb, persist them as files and
        // swap them out for a path reference before storing in the profile.
        if (preset?.thumb?.frames?.length) {
            try {
                const resp = await ipcRenderer.invoke('preset-thumb-save', {
                    profileName: connectedChurch?.name,
                    cameraId: cam,
                    slot: slotId,
                    kind: 'anim-frames',
                    frames: preset.thumb.frames,
                    fps: preset.thumb.fps || 8,
                });
                if (resp?.status === 'ok' && resp.path) {
                    presetToWrite = { ...preset, thumb: { kind: 'gif-frames', path: resp.path, fps: preset.thumb.fps || 8, captured: resp.mtime } };
                }
            } catch (_) {}
        }
        setAnimationPresets(prev => {
            const camPresets = prev[cam] || {};
            const base = merge ? (camPresets[slotId] || {}) : {};
            const next = { ...base, ...presetToWrite };
            Object.keys(presetToWrite).forEach((k) => {
                if (presetToWrite[k] === undefined) delete next[k];
            });
            const updated = { ...prev, [cam]: { ...camPresets, [slotId]: next } };
            _patchProfile({ animation_presets: updated });
            return updated;
        });
    };

    const handleDeletePreset = async (cameraId, slotId, kind) => {
        const cam = cameraId || selectedCamera;
        if (!cam) return;
        if (kind === 'anim') {
            const existing = (animationPresets[cam] || {})[slotId];
            const thumbPath = existing?.thumb?.path;
            if (thumbPath) {
                try { await ipcRenderer.invoke('preset-thumb-delete', { path: thumbPath }); } catch (_) {}
            }
            // Free the hidden VISCA slots this animation reserved on the
            // camera (startPresetId = 100+N for both modes, endPresetId =
            // 110+N for guided only) so the backend's saved set doesn't
            // accumulate orphan entries each time the user records over.
            const startPresetId = existing?.startPresetId || (100 + slotId);
            handleCommand('CLEAR_PRESET', { camera_id: cam, preset_id: startPresetId }).catch(() => {});
            if (existing?.endPresetId) {
                handleCommand('CLEAR_PRESET', { camera_id: cam, preset_id: existing.endPresetId }).catch(() => {});
            }
            // Don't refresh here — the saved-set changes don't affect any
            // user-visible slot (100/110+N are out of range), so we can
            // skip the round-trip.
            setAnimationPresets(prev => {
                const camPresets = { ...(prev[cam] || {}) };
                if (!camPresets[slotId]) return prev;
                delete camPresets[slotId];
                const updated = { ...prev, [cam]: camPresets };
                _patchProfile({ animation_presets: updated });
                return updated;
            });
        } else if (kind === 'still') {
            const thumbEntry = (stillPresetThumbs[cam] || {})[slotId];
            const thumbPath = thumbEntry && typeof thumbEntry === 'object' ? thumbEntry.path : null;
            if (thumbPath) {
                try { await ipcRenderer.invoke('preset-thumb-delete', { path: thumbPath }); } catch (_) {}
            }
            // Tell the backend to drop this slot from its saved set so
            // GET_PRESETS doesn't keep reporting it as a HW preset. VISCA
            // itself has no "clear preset" command on most cameras — the
            // position stays in firmware until something overwrites it —
            // but for app-side bookkeeping this keeps state honest.
            handleCommand('CLEAR_PRESET', { camera_id: cam, preset_id: slotId })
                .then(() => refreshSavedPresets(cam))
                .catch(() => {});
            // Compute both updates together so a single _patchProfile commit
            // captures the new labels + new thumbs without one clobbering the
            // other (top-level keys would otherwise race through SAVE_PROFILE).
            const nextLabels = { ...presetLabels };
            delete nextLabels[slotId];
            const camThumbs = { ...(stillPresetThumbs[cam] || {}) };
            delete camThumbs[slotId];
            const nextThumbs = { ...stillPresetThumbs, [cam]: camThumbs };
            setPresetLabels(nextLabels);
            setStillPresetThumbs(nextThumbs);
            _patchProfile({ preset_labels: nextLabels, still_preset_thumbs: nextThumbs });
        }
    };

    // Capture a single frame from the live video element registered by
    // PtzStreamPreview and persist it to disk via main.js. The grab function
    // lives in V1Workspace.jsx; we look it up via a global so App.jsx doesn't
    // have to import from the JSX component module.
    const handleCaptureStillThumb = (cameraId, slotId) => {
        const cam = cameraId || selectedCamera;
        if (!cam) return;
        const grab = window.__captureVideoFrame;
        if (!grab) return;
        // Slight delay so the camera has time to settle on the recalled
        // position before we sample the frame.
        setTimeout(async () => {
            const dataUrl = grab(cam, { width: 240, height: 135, quality: 0.7 });
            if (!dataUrl) return;
            let entry = { path: null, captured: Date.now(), dataUrl };
            try {
                const resp = await ipcRenderer.invoke('preset-thumb-save', {
                    profileName: connectedChurch?.name,
                    cameraId: cam,
                    slot: slotId,
                    kind: 'still',
                    dataUrl,
                });
                if (resp?.status === 'ok' && resp.path) {
                    // Drop the inline dataUrl once the disk write succeeds so
                    // profile JSON stays small; the renderer reads from file://.
                    entry = { path: resp.path, captured: resp.mtime };
                }
            } catch (_) {}
            setStillPresetThumbs(prev => {
                const camThumbs = { ...(prev[cam] || {}) };
                camThumbs[slotId] = entry;
                const updated = { ...prev, [cam]: camThumbs };
                _patchProfile({ still_preset_thumbs: updated });
                return updated;
            });
        }, 300);
    };

    // Apply a new visual display order to a camera's preset grid. Slot IDs
    // remain anchored to their VISCA preset slots — only the rendering
    // order changes — so on-camera recalls keep working unchanged.
    const handleReorderPresets = (cameraId, newOrder) => {
        const cam = cameraId || selectedCamera;
        if (!cam || !Array.isArray(newOrder)) return;
        setPresetOrder(prev => {
            const updated = { ...prev, [cam]: newOrder };
            _patchProfile({ preset_order: updated });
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
    ptzSpeedRef.current = ptzSpeed;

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

            const sceneData = {
                atem: atemSnapshot,
                ptz: ptzSnapshot,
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
                    gostream: devices.gostream || prev.gostream,
                    tricaster: devices.tricaster || prev.tricaster,
                }));
            }
        };

        // Menu bar actions from main process
        const handleMenuAction = (event, action) => {
            switch (action) {
                case 'settings':
                    setShowGlobalSettings(true);
                    break;
                case 'project-settings':
                    setIsModalOpen(true);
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
                            const notice = PaioUpdates.resultNotice(result);
                            toast[notice.type](notice.title, notice.message);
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
            const notice = PaioUpdates.failure(data, window.electronAPI?.appVersion);
            if (notice.quietStartup) return;
            toast[notice.type](notice.title, notice.message);
            if (notice.code === 'UPDATE_SIGNATURE') {
                setUpdateAvailable(prev => prev ? { ...prev, installFailed: true } : null);
            }
        };

        const handleBackendError = (event, data) => {
            setBackendError({ message: data.message || 'Backend error', fatal: !!data.fatal });
        };

        // Bridge/remote disconnection handler
        const handleBackendStatus = (event, data) => {
            if (data.status === 'bridge_disconnected' || (data.status === 'disconnected' && (data.relay || data.remote))) {
                const isClean = data.status === 'bridge_disconnected';
                const msg = data.relay ? 'The remote bridge has gone offline' : 'Remote connection lost — switched to local mode';
                if (isClean) {
                    toast.warning('Bridge Offline', msg);
                } else {
                    toast.error('Disconnected', msg);
                }
                // Clean up operator/remote state
                setConnectedChurch(null);
                setCameras([]);
                setSelectedCamera(null);
                setDeviceStatus({ atem: {}, cameras: {}, gostream: {}, tricaster: {} });
                setConnectionMode(MODE.LOCAL);
                setRelayLatency(null);
                setStatus('Ready');
                setCurrentView(VIEW.HOME);
                // A dropped direct session restarts this machine's backend;
                // bring its relay bridge back too, as handleDisconnect does.
                if (data.remote) {
                    setTimeout(() => {
                        startRelayBridge(hostnameRef.current || 'ProductionAIO', machineIdRef.current);
                    }, 2000);
                }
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
            setLocalControlDisabled(true);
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
                const newCameras = Array.isArray(data.cameras) ? data.cameras : [];
                const validCams = newCameras.filter(c => c.ip && c.ip.trim() !== '' && c.ip.trim() !== '0.0.0.0');
                setConnectedChurch(prev => ({
                    ...prev,
                    name: data.name,
                    atem_ip: data.atem_ip || '',
                    atem_id: data.atem_id || 'atem1',
                    cameras: newCameras,
                    gostream_ip: data.gostream_ip || null,
                    gostream_id: data.gostream_id || 'gostream1',
                    tricaster_ip: data.tricaster_ip || null,
                    tricaster_id: data.tricaster_id || 'tricaster1',
                    tricaster_port: data.tricaster_port || 5952,
                }));
                if (validCams.length > 0) {
                    setCameras(validCams);
                    setSelectedCamera(validCams[0].id);
                }
                // Query for full state since we're remote
                if (data.atem_ip) {
                    handleCommand('QUERY_ATEM_STATE', { atem_id: data.atem_id || 'atem1' }).catch(() => {});
                }
                setDeviceStatus({
                    atem: data.atem_ip ? { [data.atem_id || 'atem1']: { status: data.atem_connected ? 'connected' : 'disconnected' } } : {},
                    cameras: validCams.reduce((acc, cam) => { acc[cam.id] = { status: 'disconnected' }; return acc; }, {}),
                    gostream: data.gostream_ip ? { [data.gostream_id || 'gostream1']: { status: data.gostream_connected ? 'connected' : 'disconnected' } } : {},
                    tricaster: data.tricaster_ip ? { [data.tricaster_id || 'tricaster1']: { status: data.tricaster_connected ? 'connected' : 'disconnected' } } : {},
                });
                setStatus(`Remote: ${data.name}`);
                toast.info('Project Changed', `"${data.name}" is now active`);

                // Load labels/presets from bridge profile so they autofill
                handleCommand('LOAD_PROFILES', {}).then(resp => {
                    if (resp?.profiles) {
                        const profile = resp.profiles.find(p => p.name === data.name);
                        if (profile) {
                            setSourceLabels(profile.source_labels || {});
                            setPresetLabels(profile.preset_labels || {});
                            setPtzSpeed(profile.ptz_speed || 1.0);
                            setZoomSpeed(profile.zoom_speed || 7);
                            setSceneNames(profile.scene_names || {});
                            setAnimationPresets(profile.animation_presets || {});
                            setStillPresetThumbs(profile.still_preset_thumbs || {});
                            setPresetOrder(profile.preset_order || {});
                        }
                    }
                }).catch(() => {});
            } else if (!connectedChurch || currentView === VIEW.HOME) {
                // Bridge side: a remote operator connected a project
                const churchData = {
                    name: data.name,
                    atem_ip: data.atem_ip || '',
                    atem_id: data.atem_id || 'atem1',
                    cameras: [],
                };
                handleConnect(churchData, {
                    status: 'ok',
                    atem_connected: data.atem_connected,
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
                    atem_ip: '', cameras: [],
                }) : null);
                setCameras([]);
                setSelectedCamera(null);
                setDeviceStatus({ atem: {}, cameras: {}, gostream: {}, tricaster: {} });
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
                setDeviceStatus({ atem: {}, cameras: {}, gostream: {}, tricaster: {} });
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

        // TriCaster status / state updates
        const handleTriCasterStatus = (event, data) => {
            if (data.status === 'state_update' || data.status === 'connected') {
                ipcRenderer.invoke('send-command', { type: 'QUERY_TRICASTER_STATE', data: { tc_id: data.tc_id || 'tricaster1' } })
                    .then(resp => {
                        if (resp?.tc_state) setTcState(resp.tc_state);
                    }).catch(() => {});
            }
            if (data.tc_id) {
                setDeviceStatus(prev => ({
                    ...prev,
                    tricaster: {
                        ...prev.tricaster,
                        [data.tc_id]: { ...(prev.tricaster[data.tc_id] || {}), status: data.status },
                    },
                }));
            }
        };

        // GoStream status / state updates
        const handleGoStreamStatus = (event, data) => {
            if (data.status === 'state_update' || data.status === 'connected') {
                // Fetch fresh state from backend
                ipcRenderer.invoke('send-command', { type: 'QUERY_GOSTREAM_STATE', data: { gs_id: data.gs_id || 'gostream1' } })
                    .then(resp => {
                        if (resp?.gs_state) setGsState(resp.gs_state);
                    }).catch(() => {});
            }
            if (data.gs_id) {
                setDeviceStatus(prev => ({
                    ...prev,
                    gostream: {
                        ...prev.gostream,
                        [data.gs_id]: { ...(prev.gostream[data.gs_id] || {}), status: data.status },
                    },
                }));
            }
        };

        const unsubs = [];
        if (ipcRenderer) {
            unsubs.push(ipcRenderer.on('device-status-update-all', handleDeviceStatusAll));
            unsubs.push(ipcRenderer.on('menu-action', handleMenuAction));
            unsubs.push(ipcRenderer.on('backend-status', handleBackendStatus));
            unsubs.push(ipcRenderer.on('backend-error', handleBackendError));
            unsubs.push(ipcRenderer.on('update-available', handleUpdateAvailable));
            unsubs.push(ipcRenderer.on('update-not-available', handleUpdateNotAvailable));
            unsubs.push(ipcRenderer.on('update-downloaded', handleUpdateDownloaded));
            unsubs.push(ipcRenderer.on('update-error', handleUpdateError));
            unsubs.push(ipcRenderer.on('update-download-progress', handleDownloadProgress));
            unsubs.push(ipcRenderer.on('operator-joined', handleOperatorJoined));
            unsubs.push(ipcRenderer.on('operator-left', handleOperatorLeft));
            unsubs.push(ipcRenderer.on('operator-list-sync', handleOperatorListSync));
            unsubs.push(ipcRenderer.on('config-pushed', handleConfigPushed));
            unsubs.push(ipcRenderer.on('relay-latency', handleRelayLatency));
            unsubs.push(ipcRenderer.on('project-connected', handleProjectConnected));
            unsubs.push(ipcRenderer.on('project-disconnected', handleProjectDisconnected));
            unsubs.push(ipcRenderer.on('relay-bridge-status', handleRelayBridgeStatus));
            unsubs.push(ipcRenderer.on('relay-reconnecting', handleRelayReconnecting));
            unsubs.push(ipcRenderer.on('relay-reconnected', handleRelayReconnected));
            unsubs.push(ipcRenderer.on('atem-status', handleAtemStatus));
            unsubs.push(ipcRenderer.on('gostream-status', handleGoStreamStatus));
            unsubs.push(ipcRenderer.on('tricaster-status', handleTriCasterStatus));
        }

        return () => {
            unsubs.forEach(fn => fn && fn());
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
                    // Merge live labels (read from inputProperties.shortName)
                    // into sourceLabels so the input buttons show "CAM1",
                    // "GFX", etc. without the user having to enter them
                    // manually. Live labels overwrite anything saved with
                    // the project — the ATEM is authoritative.
                    const live = resp.atem_state.labels;
                    if (live && typeof live === 'object') {
                        setSourceLabels(prev => ({ ...prev, ...live }));
                    }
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

    // Keyboard Shortcuts
    React.useEffect(() => {
        // Compute combined VISCA pan/tilt move from the currently-held arrow keys.
        // Returns null if no arrows are held. Up/down are inverted so that ArrowUp
        // moves the view up (VISCA tilt down on the body). Pan/tilt magnitude is
        // derived from the user's configured ptzSpeed (same multiplier the
        // on-screen joystick applies at full deflection) so keyboard moves match
        // the speed slider instead of the old hard-coded "5".
        const computePtzMoveFromHeldKeys = () => {
            const keys = ptzKeysHeld.current;
            let panDir = null, tiltDir = null;
            if (keys.has('ArrowLeft')) panDir = 'left';
            else if (keys.has('ArrowRight')) panDir = 'right';
            if (keys.has('ArrowUp')) tiltDir = 'down';
            else if (keys.has('ArrowDown')) tiltDir = 'up';
            const scale = ptzSpeedRef.current || 1.0;
            const v = Math.max(1, Math.min(24, Math.floor(24 * scale)));
            if (panDir && tiltDir) {
                return {
                    direction: 'pantilt',
                    pan_direction: panDir,
                    tilt_direction: tiltDir,
                    pan_speed: v,
                    tilt_speed: v,
                };
            }
            if (panDir) return { direction: panDir, pan_speed: v };
            if (tiltDir) return { direction: tiltDir, tilt_speed: v };
            return null;
        };

        const handleKeyDown = (e) => {
            // Cmd/Ctrl+, : Open Global Settings
            if ((e.metaKey || e.ctrlKey) && e.key === ',') {
                e.preventDefault();
                setShowGlobalSettings(prev => !prev);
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
                const isArrow = e.key === 'ArrowLeft' || e.key === 'ArrowRight'
                    || e.key === 'ArrowUp' || e.key === 'ArrowDown';
                if (isArrow) {
                    e.preventDefault();
                    if (!ptzKeysHeld.current.has(e.key)) {
                        ptzKeysHeld.current.add(e.key);
                        const move = computePtzMoveFromHeldKeys();
                        if (move) ptzMoveRef.current?.(selectedCamera, move);
                    }
                }
            }
        };

        const handleKeyUp = (e) => {
            if (ptzKeysHeld.current.has(e.key)) {
                ptzKeysHeld.current.delete(e.key);
                if (!selectedCamera) return;
                if (ptzKeysHeld.current.size === 0) {
                    ptzStopRef.current?.(selectedCamera);
                } else {
                    // Other arrows still held — recompute and send updated move so
                    // releasing one direction in a diagonal smoothly drops to the
                    // remaining axis instead of stopping.
                    const move = computePtzMoveFromHeldKeys();
                    if (move) ptzMoveRef.current?.(selectedCamera, move);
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

    // Start relay bridge and poll for join code — registers this machine
    // with bridge.productionaio.com so remote operators can connect.
    const startRelayBridge = React.useCallback(async (bridgeName, persistentId) => {
        try {
            console.log(`🔗 Starting relay bridge: "${bridgeName}"`);
            // Main owns both JWT acquisition and permitted migration fallback.
            // An empty credential is a denial, never permission to reuse a secret.
            const cred = await window.electronAPI?.getRelayToken?.();
            if (!cred?.token) throw new Error(cred?.reason || 'Relay authorization required. Sign in and try again.');
            const relayToken = cred.token;
            const bridgeData = {
                relay_url: RELAY.WS,
                relay_token: relayToken,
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


    // First-launch setup completion — write flag, then open project drawer
    const handleFirstLaunchComplete = async () => {
        setShowFirstLaunchSetup(false);
        try {
            await ipcRenderer.invoke('complete-setup');
        } catch (e) { /* best effort */ }
        setIsModalOpen(true);
    };

    // First-launch setup skipped — write flag so it won't show again
    const handleFirstLaunchSkip = async () => {
        setShowFirstLaunchSetup(false);
        try {
            await ipcRenderer.invoke('complete-setup');
        } catch (e) { /* best effort */ }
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
                // The relay now requires the secret on EVERY operator-join
                // shape, including join-by-code and join-by-persistent-ID.
                // This used to be '' and the relay let it through anyway.
                token: RELAY.TOKEN,
                bridgeId: null,
                operatorName: operatorName || 'Operator',
                joinCode: joinCode || null,
                persistentId: persistentId || null,
            });
            if (result && result.status === 'ok') {
                enterOperatorSession(result, { joinCode });
            } else {
                throw new Error(result?.message || result?.error || 'Connection failed');
            }
        } catch (e) {
            throw e; // Let HomeScreen handle the error
        }
    };

    // Dashboard: operator connects straight to a booth's bridge over the
    // tailnet (Settings -> Connections -> Remote Access on the booth).
    const handleDirectBridgeConnect = async (address, token) => {
        const url = window.PaioDirectBridge.bridgeUrl(address);
        if (!url) throw new Error('Enter the booth address, e.g. 100.101.102.103:8765');
        if (!token || !token.trim()) throw new Error('Paste the booth\'s bridge token');
        const result = await ipcRenderer.invoke('connect-remote-bridge', { url, authToken: token });
        if (!result || result.status !== 'ok') {
            // Connecting stops this machine's backend first; main restarts it
            // when the attempt fails. Bring the relay bridge back with it, as
            // handleDisconnect does after a session.
            setTimeout(() => {
                startRelayBridge(hostnameRef.current || 'ProductionAIO', machineIdRef.current);
            }, 2000);
            throw new Error(result?.message || 'Could not reach the booth');
        }
        enterOperatorSession(result, { direct: true });
    };

    // Shared by relay joins and direct bridge connects: both hand back the
    // booth's name, project state and device metadata in the same shape.
    // Direct sessions keep `_relay` (it means "operating a remote booth"
    // throughout the UI) and add `_direct` where the transport differs.
    const enterOperatorSession = (result, { joinCode = null, direct = false } = {}) => {
        // Build virtual connectedChurch from relay metadata
        const meta = result.metadata || {};
        const virtualChurch = {
            name: result.bridgeName || 'Remote Bridge',
            atem_ip: meta.atem_ip || null,
            atem_id: meta.atem_id || 'atem1',
            cameras: meta.cameras || [],
            gostream_ip: meta.gostream_ip || null,
            gostream_id: meta.gostream_id || 'gostream1',
            tricaster_ip: meta.tricaster_ip || null,
            tricaster_id: meta.tricaster_id || 'tricaster1',
            tricaster_port: meta.tricaster_port || 5952,
            _remote: true,
            _relay: true,
            _direct: direct,
            _bridgeId: result.bridgeId,
            _persistentId: result.persistentId,
        };

        setConnectionMode(direct ? MODE.REMOTE : MODE.RELAY);
        // Clear any stale local bridgeStatus so the home screen's "Your Relay Code"
        // never displays the joined bridge's code. Once we're in relay mode the
        // local Python backend (and its host join_code) is gone — re-mounting home
        // would otherwise leave the last polled value visible.
        setBridgeStatus(null);

        // Save this bridge for future reconnection (persisted via backend).
        // Relay bridges only: recent connections rejoin by relay ID.
        if (!direct) try {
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
                    // No projects at all — open project drawer for remote config
                    setIsModalOpen(true);
                    toast.info('Remote Setup', `"${result.bridgeName}" needs configuration`);
                }
            }).catch(() => {
                setIsModalOpen(true);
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

        // Seed device status as 'disconnected'. The bridge will push
        // the real status via the device-status channel once the relay
        // session is up — until then, cards must show offline.
        setDeviceStatus({
            atem: virtualChurch.atem_ip ? { [virtualChurch.atem_id]: { status: 'disconnected' } } : {},
            cameras: validCameras.reduce((acc, cam) => { acc[cam.id] = { status: 'disconnected' }; return acc; }, {}),
        });

        setCurrentView(VIEW.CONTROL);
        setStatus(`Remote: ${virtualChurch.name}`);
        toast.success('Connected', `Joined "${virtualChurch.name}" as operator`);

        // Query live state from remote bridge
        if (virtualChurch.atem_ip) {
            handleCommand('QUERY_ATEM_STATE', { atem_id: virtualChurch.atem_id })
                .catch(() => {});
        }

        // Fetch live device connection statuses from the bridge.
        // The bridge only pushes DEVICE_STATUS on *changes*, so a
        // newly joined operator would stay stuck at 'disconnected'
        // unless we explicitly poll once on join.
        handleCommand('QUERY_DEVICE_STATUS', {}).then(resp => {
            if (resp?.status === 'ok' && resp.devices) {
                setDeviceStatus(prev => ({
                    atem:      Object.keys(resp.devices.atem      || {}).length ? resp.devices.atem      : prev.atem,
                    cameras:   Object.keys(resp.devices.cameras   || {}).length ? resp.devices.cameras   : prev.cameras,
                    gostream:  Object.keys(resp.devices.gostream  || {}).length ? resp.devices.gostream  : prev.gostream,
                    tricaster: Object.keys(resp.devices.tricaster || {}).length ? resp.devices.tricaster : prev.tricaster,
                }));
            }
        }).catch(() => {});

        // Load saved scenes/presets from the remote bridge
        handleCommand('LOAD_SCENES', { project_name: virtualChurch.name || '' }).then(resp => {
            if (resp?.status === 'ok' && Array.isArray(resp.scenes)) {
                setStoredSceneIds(resp.scenes.map(s => s.id));
            }
        }).catch(() => {});

        // Load labels/presets from the bridge profile so they autofill.
        // Prefer result.projectName (the active project) over bridgeName
        // (the relay display name) — they differ when the bridge was
        // started before a project was connected.
        const profileLookupName = result.projectName || virtualChurch.name;
        handleCommand('LOAD_PROFILES', {}).then(resp => {
            if (resp?.profiles) {
                const profile = resp.profiles.find(p =>
                    p.name === profileLookupName || p.name === virtualChurch.name
                );
                if (profile) {
                    setSourceLabels(profile.source_labels || {});
                    setPresetLabels(profile.preset_labels || {});
                    setPtzSpeed(profile.ptz_speed || 1.0);
                    setZoomSpeed(profile.zoom_speed || 7);
                    setSceneNames(profile.scene_names || {});
                    setAnimationPresets(profile.animation_presets || {});
                    setStillPresetThumbs(profile.still_preset_thumbs || {});
                    setPresetOrder(profile.preset_order || {});
                }
            }
        }).catch(() => {});
    };

    // Push config from operator to remote bridge via relay
    const handlePushConfig = async (config) => {
        try {
            // The relay has its own push_config message; a direct bridge just
            // runs the same two commands the relay bridge runs for it.
            const result = connectedChurch?._direct
                ? await handleCommand('SAVE_PROFILE', { profile: config })
                    .then(() => handleCommand('CONNECT_CHURCH', config))
                : await ipcRenderer.invoke('push-config', { config });
            if (result && result.status === 'ok') {
                // Config pushed successfully — bridge will connect hardware
                // The response includes device metadata from the bridge
                const updatedChurch = {
                    ...connectedChurch,
                    name: config.name || connectedChurch?.name || 'Remote Bridge',
                    atem_ip: config.atem_ip || null,
                    atem_id: config.atem_id || 'atem1',
                    cameras: config.cameras || [],
                };
                setConnectedChurch(updatedChurch);

                const validCameras = (updatedChurch.cameras || []).filter(c =>
                    c.ip && c.ip.trim() !== '' && c.ip.trim() !== '0.0.0.0'
                );
                setCameras(validCameras);
                if (validCameras.length > 0) setSelectedCamera(validCameras[0].id);

                setDeviceStatus({
                    atem: updatedChurch.atem_ip ? { [updatedChurch.atem_id]: { status: 'disconnected' } } : {},
                    cameras: validCameras.reduce((acc, cam) => { acc[cam.id] = { status: 'disconnected' }; return acc; }, {}),
                });

                setIsModalOpen(false);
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

    // Poll bridge status periodically (role select, dashboard, and control screens).
    // Only poll in LOCAL mode — when we're connected as a relay operator, send-command
    // routes through the remote bridge socket, so GET_JOIN_CODE would return the *joined*
    // bridge's code and overwrite the host's "Your Relay Code" display with the typed code.
    React.useEffect(() => {
        if (currentView !== VIEW.HOME && currentView !== VIEW.CONTROL) return;
        if (connectionMode !== MODE.LOCAL) return;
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
    }, [currentView, connectionMode]);

    return (
        <div className="app">
            {/* Update Available Banner */}
            {updateAvailable && (
                <div className="update-banner">
                    <span>v{updateAvailable.version} {updateAvailable.installFailed ? '— download manually' : updateAvailable.downloaded ? 'ready' : 'available'}</span>
                    {updateAvailable.installFailed ? (
                        <button onClick={() => window.electronAPI.openExternal(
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
                                    window.electronAPI.openExternal('https://updates.productionaio.com/');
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
                        <img src="assets/brand/logo-mark.svg" alt="" className="brand-mark" width="64" height="64" />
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
                    onDirectBridgeConnect={handleDirectBridgeConnect}
                    bridgeStatus={bridgeStatus}
                    savedBridges={savedBridges}
                    connectedOperators={connectedOperators}
                />
            )}

            {/* Control Surface */}
            {currentView === VIEW.CONTROL && (
                <V1Shell
                    projectName={connectedChurch?.name || ''}
                    projectSubtitle={connectionMode === MODE.RELAY ? 'Cloud' : connectionMode === MODE.REMOTE ? 'Bridge' : 'Local'}
                    connectionMode={connectionMode}
                    MODE={MODE}
                    relayLatency={relayLatency}
                    deviceStatus={deviceStatus}
                    devicePings={devicePings}
                    bridgeStatus={bridgeStatus}
                    connectedOperators={connectedOperators}
                    isRelay={!!connectedChurch?._relay}
                    joinCode={bridgeStatus?.relay?.join_code}
                    relayBridgeReconnecting={relayBridgeReconnecting}
                    relayOperatorReconnecting={relayOperatorReconnecting}
                    onSettings={() => setIsWorkspaceSettingsOpen(true)}
                    onSave={connectedChurch && !connectedChurch._relay ? handleSaveProject : null}
                    onDisconnect={handleDisconnect}
                    onHandoff={() => setLocalControlDisabled(prev => !prev)}
                    handoffActive={localControlDisabled}
                    saveFlash={saveFlash}
                    appVersion={window.electronAPI?.appVersion || ''}
                    storedSceneIds={storedSceneIds}
                    sceneNames={sceneNames}
                    sceneLoading={sceneLoading}
                    onStoreScene={connectedChurch && !connectedChurch._relay ? handleStoreScene : null}
                    onRecallScene={connectedChurch ? handleRecallScene : null}
                    onSceneNamesChange={connectedChurch && !connectedChurch._relay ? handleSceneNamesChange : null}
                    hasAtem={!!connectedChurch?.atem_ip}
                    hasCameras={cameras.length > 0}
                    tally={(() => {
                        // ON AIR is derived from the connected switcher's real
                        // program bus — never faked. ATEM wins when configured,
                        // otherwise whichever switcher the project uses.
                        if (connectedChurch?.atem_ip) {
                            const me = atemState?.mes?.['0'] || {};
                            const connected = !!atemState && Object.values(deviceStatus.atem || {}).some(v => v.status === 'connected');
                            return {
                                connected,
                                program: me.program ?? null,
                                label: me.program != null ? (sourceLabels[me.program] || `IN ${me.program}`) : '',
                                ftb: !!me.ftb,
                            };
                        }
                        if (connectedChurch?.tricaster_ip) {
                            const tcId = connectedChurch?.tricaster_id || 'tricaster1';
                            const connected = !!tcState?.connected || deviceStatus.tricaster?.[tcId]?.status === 'connected';
                            const pgm = tcState?.program ?? null;
                            return {
                                connected,
                                program: pgm,
                                label: pgm != null ? ((tcState?.labels || {})[String(pgm)] || `Input ${pgm}`) : '',
                                ftb: false,
                            };
                        }
                        if (connectedChurch?.gostream_ip) {
                            const gsId = connectedChurch?.gostream_id || 'gostream1';
                            const connected = !!gsState?.connected || deviceStatus.gostream?.[gsId]?.status === 'connected';
                            const pgm = gsState?.program ?? null;
                            return {
                                connected,
                                program: pgm,
                                label: pgm != null ? `Input ${pgm}` : '',
                                ftb: false,
                            };
                        }
                        return null;
                    })()}
                >
                    {/* ─── Remote Project Picker (operator, no project loaded) ─── */}
                    {connectedChurch?._relay && !connectedChurch.atem_ip && cameras.length === 0 && !showWizard ? (
                        <div className="remote-project-picker" style={{ flex: 1, overflow: 'auto', padding: '24px' }}>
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
                                                        setConnectedChurch(prev => ({
                                                            ...prev,
                                                            name: p.name,
                                                            atem_ip: p.atem_ip || '',
                                                            atem_id: p.atem_id || 'atem1',
                                                            cameras: p.cameras || [],
                                                        }));
                                                        const validCams = (p.cameras || []).filter(c => c.ip && c.ip.trim() !== '');
                                                        setCameras(validCams);
                                                        if (validCams.length > 0) setSelectedCamera(validCams[0].id);
                                                        setDeviceStatus({
                                                            atem: p.atem_ip ? { [p.atem_id || 'atem1']: { status: 'disconnected' } } : {},
                                                            cameras: validCams.reduce((acc, cam) => { acc[cam.id] = { status: 'disconnected' }; return acc; }, {}),
                                                        });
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
                                                ].filter(Boolean).join(' \u2022 ') || 'No devices'}
                                            </span>
                                        </button>
                                    ))}
                                </div>
                            ) : (
                                <div className="remote-picker-empty">No projects found on this bridge.</div>
                            )}
                            <button className="btn-secondary" onClick={() => setIsModalOpen(true)} style={{marginTop: '12px'}}>
                                + New Project
                            </button>
                        </div>
                    ) : !connectedChurch ? null : (
                        <div className="v1-workspace-wrap">
                            {localControlDisabled && (
                                <div className="v1-workspace-banner">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                                        <circle cx="12" cy="7" r="4" />
                                    </svg>
                                    <span>Control Handed Off — {connectedOperators.length} remote {connectedOperators.length === 1 ? 'operator' : 'operators'} active</span>
                                    <button className="btn-resume" onClick={() => setLocalControlDisabled(false)}>RESUME</button>
                                </div>
                            )}
                        <div className={`v1-workspace${localControlDisabled ? ' controls-disabled' : ''}`}>

                          {/* Deck column A — PTZ. Column B holds every configured
                              switcher, stacked. The old CSS grid pinned all three
                              switcher cards to the same cell (grid-column:2 /
                              grid-row:1), so a project with both an ATEM and a
                              TriCaster rendered them on top of each other; the
                              flex deck stacks them instead. */}
                          <div className="v1-dcol v1-dcol-ptz">

                            {/* PTZ Card */}
                            {cameras.length > 0 ? (
                                <V1PTZCard
                                    cameras={cameras}
                                    selectedCamera={selectedCamera}
                                    setSelectedCamera={setSelectedCamera}
                                    deviceStatus={deviceStatus}
                                    devicePings={devicePings}
                                    isRemote={!!connectedChurch?._relay}
                                    ptzSpeed={ptzSpeed}
                                    onPtzSpeedChange={handlePtzSpeedChange}
                                    zoomSpeed={zoomSpeed}
                                    onZoomSpeedChange={handleZoomSpeedChange}
                                    onPTZMove={handlePTZMoveWithRecording}
                                    onPTZStop={handlePTZStopWithRecording}
                                    onSendCommand={handleCommand}
                                    presetLabels={presetLabels}
                                    lastRecalledPreset={lastRecalledPreset}
                                    onPTZRecallPreset={handlePTZRecallPreset}
                                    onPTZStorePreset={handlePTZStorePreset}
                                    onPresetLabelsChange={connectedChurch && !connectedChurch._relay ? handlePresetLabelsChange : null}
                                    onRenamePreset={connectedChurch && !connectedChurch._relay ? handleRenamePreset : null}
                                    onAnimRename={connectedChurch && !connectedChurch._relay ? handleAnimRename : null}
                                    animationPresets={animationPresets}
                                    animRecording={animRecording}
                                    animPlaying={animPlaying}
                                    onAnimStartRecording={handleAnimStartRecording}
                                    onAnimStopRecording={handleAnimStopRecording}
                                    onAnimCancelRecording={handleAnimCancelRecording}
                                    onAnimPlay={handleAnimPlay}
                                    onAnimStopPlayback={handleAnimStopPlayback}
                                    onAnimSetLoopMode={handleAnimSetLoopMode}
                                    stillPresetThumbs={stillPresetThumbs}
                                    thumbBaseUrl={thumbBaseUrl}
                                    savedPresetSlots={savedPresetSlots}
                                    presetOrder={presetOrder}
                                    onReorderPresets={connectedChurch && !connectedChurch._relay ? handleReorderPresets : null}
                                    onCaptureStillThumb={connectedChurch && !connectedChurch._relay ? handleCaptureStillThumb : null}
                                    onSaveAnimPreset={connectedChurch && !connectedChurch._relay ? handleSaveAnimPreset : null}
                                    onDeletePreset={connectedChurch && !connectedChurch._relay ? handleDeletePreset : null}
                                />
                            ) : (
                                <div className="v1-card ptz-card">
                                    <div className="v1-card-head">
                                        <div className="v1-card-title"><span className="v1-conn-dot lost" /><span>PTZ</span></div>
                                    </div>
                                    <div className="v1-empty">
                                        <strong>No cameras configured</strong>
                                        <span>Add a PTZ camera in Settings to enable this card.</span>
                                    </div>
                                </div>
                            )}

                          </div>

                          <V1Gutter axis="v" />

                          <div className="v1-dcol v1-dcol-switchers">

                            {/* ATEM Card */}
                            {connectedChurch?.atem_ip ? (
                                <V1ATEMCard
                                    atemId={connectedChurch?.atem_id || 'atem1'}
                                    atemIp={connectedChurch?.atem_ip}
                                    atemState={atemState}
                                    sourceLabels={sourceLabels}
                                    atemConnected={!!atemState && Object.values(deviceStatus.atem || {}).some(v => v.status === 'connected')}
                                    inputCount={atemState?.input_count || connectedChurch?.atem_inputs}
                                    onCommand={(cmd) => handleATEMCommand(connectedChurch?.atem_id || 'atem1', cmd)}
                                />
                            ) : (
                                <div className="v1-card atem-card">
                                    <div className="v1-card-head">
                                        <div className="v1-card-title"><span className="v1-conn-dot lost" /><span>ATEM</span></div>
                                    </div>
                                    <div className="v1-empty">
                                        <strong>No switcher configured</strong>
                                        <span>Add an ATEM switcher in Settings.</span>
                                    </div>
                                </div>
                            )}

                            {/* GoStream Card — only shown when gostream_ip is configured */}
                            {connectedChurch?.gostream_ip && (() => {
                                const gsId = connectedChurch?.gostream_id || 'gostream1';
                                const gsDevStatus = deviceStatus.gostream?.[gsId] || {};
                                const gsConn = !!gsState?.connected || gsDevStatus.status === 'connected';
                                return (
                                    <V1GoStreamCard
                                        gsId={gsId}
                                        gsIp={connectedChurch?.gostream_ip}
                                        gsState={gsState}
                                        gsConnected={gsConn}
                                        gsStatus={gsDevStatus.status || 'disconnected'}
                                        onCommand={(cmd) => handleGoStreamCommand(gsId, cmd)}
                                    />
                                );
                            })()}

                            {/* TriCaster Card — only shown when tricaster_ip is configured */}
                            {connectedChurch?.tricaster_ip && (() => {
                                const tcId = connectedChurch?.tricaster_id || 'tricaster1';
                                const tcDevStatus = deviceStatus.tricaster?.[tcId] || {};
                                const tcConn = !!tcState?.connected || tcDevStatus.status === 'connected';
                                return (
                                    <V1TriCasterCard
                                        tcId={tcId}
                                        tcIp={connectedChurch?.tricaster_ip}
                                        tcState={tcState}
                                        tcConnected={tcConn}
                                        tcStatus={tcDevStatus.status || 'disconnected'}
                                        onCommand={(cmd) => handleTriCasterCommand(tcId, cmd)}
                                    />
                                );
                            })()}

                          </div>
                        </div>
                        {/* Scenes rail is a *sibling* of .v1-workspace inside the wrap so it
                            always renders — moving it out of the grid means the wrap's
                            overflow:hidden can't clip it when the cards take their full
                            min-content height. */}
                        <V1ScenesRail
                            storedSceneIds={storedSceneIds}
                            sceneNames={sceneNames}
                            sceneLoading={sceneLoading}
                            onStoreScene={connectedChurch && !connectedChurch._relay ? handleStoreScene : null}
                            onRecallScene={connectedChurch ? handleRecallScene : null}
                            onSceneNamesChange={connectedChurch && !connectedChurch._relay ? handleSceneNamesChange : null}
                        />
                        </div>
                    )}
                </V1Shell>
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
                            const notice = PaioUpdates.resultNotice(result);
                            toast[notice.type](notice.title, notice.message);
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
            {/* Global Settings Modal — accessible from menu bar Settings item, always available */}
            <GlobalSettingsModal
                isOpen={showGlobalSettings}
                onClose={() => setShowGlobalSettings(false)}
                connectedChurch={connectedChurch}
                bridgeStatus={bridgeStatus}
                appVersion={window.electronAPI?.appVersion || ''}
                onCheckUpdates={() => {
                    manualUpdateCheck.current = true;
                    toast.info('Checking...', 'Looking for updates');
                    return ipcRenderer.invoke('check-for-updates').then(result => {
                        if (result.status === 'update-available') {
                            setUpdateAvailable({ version: result.version });
                            toast.success('Update Available', `v${result.version} is ready to download`);
                        } else if (result.status === 'up-to-date') {
                            toast.info('Up to Date', `v${result.currentVersion} is the latest version`);
                        } else {
                            const notice = PaioUpdates.resultNotice(result);
                            toast[notice.type](notice.title, notice.message);
                        }
                    }).catch(() => {
                        toast.error('Update Check Failed', 'Could not reach update server');
                    }).finally(() => {
                        manualUpdateCheck.current = false;
                    });
                }}
                onOpenProjectSettings={() => setIsModalOpen(true)}
            />
            {/* Gamepad Controller — always mounted when in control view */}
            {currentView === VIEW.CONTROL && connectedChurch && (
                <GamepadController
                    enabled={!isModalOpen && !isWorkspaceSettingsOpen && !showGlobalSettings}
                    atemInputCount={connectedChurch?.atem_ip ? (atemState?.input_count || connectedChurch?.atem_inputs || 8) : 0}
                    currentPreview={atemState?.mes?.['0']?.preview}
                    currentME={gamepadME}
                    maxME={1}
                    transitionStyles={['mix', 'dip', 'wipe']}
                    currentTransitionStyle={gamepadTransStyle}
                    cameras={cameras}
                    selectedCamera={selectedCamera}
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
                            handlePTZMoveWithRecording(selectedCamera, { direction: zoomDir, speed: zoomSpeed });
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
            window.electronAPI.invoke('send-command', {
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

