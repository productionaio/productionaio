const { ipcRenderer } = require('electron');

// Main App Component
function App() {
    const { VIEW, ROLE, MODE, RELAY, POLL, SILENT_COMMANDS } = PAIO;
    const [status, setStatus] = React.useState('Ready');
    const [isModalOpen, setIsModalOpen] = React.useState(false);
    const [connectedChurch, setConnectedChurch] = React.useState(null);
    const [cameras, setCameras] = React.useState([]);
    const [selectedCamera, setSelectedCamera] = React.useState(null);
    const [atemState, setAtemState] = React.useState(null); // { mes: { "0": { program, preview } } }
    const [sourceLabels, setSourceLabels] = React.useState({}); // { inputNum: "Label" }
    const [presetLabels, setPresetLabels] = React.useState({}); // { presetId: "Label" }
    const [ptzSpeed, setPtzSpeed] = React.useState(1.0);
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

    // ─── PTZ Animation Presets ──────────────────────────────────────────
    const [animationPresets, setAnimationPresets] = React.useState({}); // { [cameraId]: { [slot]: { label, duration, keyframes } } }
    const [animRecording, setAnimRecording] = React.useState(null);    // { slot, cameraId, startTime, keyframes: [] } | null
    const [animPlaying, setAnimPlaying] = React.useState(null);        // { slot, cameraId } | null
    const animPlaybackTimers = React.useRef([]);                       // active setTimeout IDs for playback
    const manualUpdateCheck = React.useRef(false);                     // suppress IPC toasts during manual check
    const appMountedRef = React.useRef(true);                          // guard against unmounted state updates

    // ─── Workspace Tab (persistent) ───────────────────────────────────
    const [activeTab, setActiveTab] = React.useState(() => {
        return localStorage.getItem('paio-active-tab') || 'ptz';
    });

    // View state machine
    const [currentView, setCurrentView] = React.useState(VIEW.LOADING);
    const [appRole, setAppRole] = React.useState(null);
    const [profiles, setProfiles] = React.useState([]);
    const [lastConnectedProfile, setLastConnectedProfile] = React.useState(null);
    const [showWizard, setShowWizard] = React.useState(false);
    const [bridgeStatus, setBridgeStatus] = React.useState(null);
    const [savedBridges, setSavedBridges] = React.useState([]);
    const [connectedOperators, setConnectedOperators] = React.useState([]);
    const [localControlDisabled, setLocalControlDisabled] = React.useState(false);
    const [loadingStatus, setLoadingStatus] = React.useState('Starting up...');
    const [loadingProgress, setLoadingProgress] = React.useState(0);
    const [relayLatency, setRelayLatency] = React.useState(null); // { latency_ms } | null
    const [hostname, setHostname] = React.useState('ProductionAIO'); // Computer name for relay bridge
    const hostnameRef = React.useRef('ProductionAIO');
    const [streamOutputs, setStreamOutputs] = React.useState({}); // { stream_id: { active, dest, uptime } }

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

        setStatus(`Connected to ${churchData.name}`);
        toast.success('Connected', `Connected to ${churchData.name}`);

        // Start relay bridge when connected locally — this machine IS the bridge,
        // regardless of role. Relay bridge registers with bridge.productionaio.com
        // so remote operators can connect via join code.
        // Skip relay in demo mode — no real hardware to share.
        const isLocal = !response?.relay && !response?.remote;
        if (isLocal && !churchData._demo) {
            startRelayBridge(
                hostnameRef.current || 'ProductionAIO',
                churchData.persistent_id
            );
            // Push device metadata + project name to relay after a short delay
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
                    },
                }).catch(() => {}); // Best effort — relay may not be connected yet
            }, 3000);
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
            const profileData = { ...connectedChurch, source_labels: sourceLabels, preset_labels: presetLabels, ptz_speed: ptzSpeed, scene_names: sceneNames };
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
        setCurrentView(VIEW.DASHBOARD);
        if (!isOperatorRelay) refreshProfiles();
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
            setAppRole(null);
            setStatus('Ready');
            setIsConnecting(false);
            setUpdateAvailable(null);
            setBackendError(null);

            // Return to role select (fresh start)
            setCurrentView(VIEW.ROLE_SELECT);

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
                // Auto transition moves preview → program
                next.mes[me].program = meState.preview;
                next.mes[me].preview = meState.program;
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
    };

    // ─── PTZ Animation Recording & Playback ───────────────────────────
    const handleAnimStartRecording = (slotId) => {
        if (!selectedCamera || animPlaying) return;
        // Store the camera's current position to a hidden VISCA preset (101-106)
        // so playback can return to the exact starting position
        const startPresetId = 100 + slotId;
        handlePTZStorePreset(selectedCamera, startPresetId);
        setAnimRecording({
            slot: slotId,
            cameraId: selectedCamera,
            startTime: Date.now(),
            keyframes: [],
            startPresetId,
        });
    };

    const handleAnimStopRecording = () => {
        if (!animRecording) return;
        const { slot, cameraId, startTime, keyframes, startPresetId } = animRecording;
        // Add a final stop command
        const duration = Date.now() - startTime;
        const finalKeyframes = [
            ...keyframes,
            { t: duration, cmd: { direction: 'stop' } },
        ];
        setAnimationPresets(prev => {
            const camPresets = prev[cameraId] || {};
            const updated = {
                ...prev,
                [cameraId]: {
                    ...camPresets,
                    [slot]: { label: camPresets[slot]?.label || null, duration, keyframes: finalKeyframes, startPresetId },
                },
            };
            // Persist
            if (connectedChurch) {
                const profile = { ...connectedChurch, animation_presets: updated };
                setConnectedChurch(profile);
                handleCommand('SAVE_PROFILE', { profile }).catch(() => {});
            }
            return updated;
        });
        // Send stop to camera
        handlePTZStop(animRecording.cameraId);
        setAnimRecording(null);
    };

    const ANIM_SETTLE_MS = 2000; // Time for camera to reach start position before playing

    const handleAnimPlay = (slotId) => {
        if (!selectedCamera || animRecording) return;
        const camPresets = animationPresets[selectedCamera];
        const preset = camPresets && camPresets[slotId];
        if (!preset || !preset.keyframes || preset.keyframes.length === 0) return;

        setAnimPlaying({ slot: slotId, cameraId: selectedCamera });

        // Recall start position first (hidden VISCA preset 101-106)
        const startPresetId = preset.startPresetId || (100 + slotId);
        handlePTZRecallPreset(selectedCamera, startPresetId);

        // Wait for camera to settle at start position, then play keyframes
        const settleTimer = setTimeout(() => {
            // Schedule each keyframe (offset by settle time)
            const timers = preset.keyframes.map((kf) => {
                return setTimeout(() => {
                    if (kf.cmd) {
                        handlePTZMove(selectedCamera, kf.cmd);
                    }
                }, kf.t);
            });

            // Schedule end
            timers.push(setTimeout(() => {
                setAnimPlaying(null);
                animPlaybackTimers.current = [];
            }, preset.duration + 100));

            animPlaybackTimers.current = timers;
        }, ANIM_SETTLE_MS);

        animPlaybackTimers.current = [settleTimer];
    };

    const handleAnimStopPlayback = () => {
        // Cancel all scheduled commands
        animPlaybackTimers.current.forEach(t => clearTimeout(t));
        animPlaybackTimers.current = [];
        // Stop the camera
        if (animPlaying) {
            handlePTZStop(animPlaying.cameraId);
        }
        setAnimPlaying(null);
    };

    const handleAnimPresetsChange = (newPresets) => {
        if (!selectedCamera) return;
        setAnimationPresets(prev => {
            const updated = { ...prev, [selectedCamera]: newPresets };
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
        // Record the command if we're recording for this camera
        if (animRecording && animRecording.cameraId === cameraId) {
            const t = Date.now() - animRecording.startTime;
            setAnimRecording(prev => ({
                ...prev,
                keyframes: [...prev.keyframes, { t, cmd: { ...moveData } }],
            }));
        }
        // If user manually moves during playback — cancel playback
        if (animPlaying && animPlaying.cameraId === cameraId) {
            handleAnimStopPlayback();
        }
        handlePTZMove(cameraId, moveData);
    };

    const handlePTZStopWithRecording = (cameraId) => {
        if (animRecording && animRecording.cameraId === cameraId) {
            const t = Date.now() - animRecording.startTime;
            setAnimRecording(prev => ({
                ...prev,
                keyframes: [...prev.keyframes, { t, cmd: { direction: 'stop' } }],
            }));
        }
        if (animPlaying && animPlaying.cameraId === cameraId) {
            handleAnimStopPlayback();
        }
        handlePTZStop(cameraId);
    };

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

            // Capture PTZ: which camera is selected
            const ptz = selectedCamera ? { selected_camera: selectedCamera } : null;

            const sceneData = {
                atem: atemSnapshot,
                ptz,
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
                if (sd.ptz?.selected_camera) {
                    setSelectedCamera(sd.ptz.selected_camera);
                }
                toast.success('Scene Recalled', `Scene ${sceneId} loaded`);
            } else {
                toast.error('Recall Failed', resp?.message || 'Could not recall scene');
            }
        } finally {
            setSceneLoading(null);
        }
    };

    // Listen for device status updates and menu actions
    React.useEffect(() => {
        const handleDeviceStatusAll = (event, devices) => {
            // Full status snapshot from health check polling
            if (devices) {
                setDeviceStatus(prev => ({
                    atem: devices.atem || prev.atem,
                    cameras: devices.cameras || prev.cameras,
                }));
            }
        };

        // Menu bar actions from main process
        const handleMenuAction = (event, action) => {
            switch (action) {
                case 'settings':
                    setIsModalOpen(true);
                    break;
                case 'new-project':
                    setShowWizard(true);
                    break;
                case 'disconnect':
                    if (connectedChurch) handleDisconnect();
                    break;
                case 'dashboard':
                    if (connectedChurch) handleDisconnect();
                    else setCurrentView(VIEW.DASHBOARD);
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
                setCurrentView(VIEW.DASHBOARD);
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
                // If client has no role yet (first-time setup), set it to Client
                if (!appRole) {
                    setAppRole(ROLE.CLIENT);
                    ipcRenderer.invoke('send-command', {
                        type: 'SET_APP_CONFIG', data: { role: ROLE.CLIENT }
                    }).catch(() => {});
                }
                handleConnect(config, response);
                toast.success('Remote Setup', `${config.name || 'Project'} configured by operator`);
            }
        };

        // Listen for updates from main process
        const handleUpdateAvailable = (event, data) => setUpdateAvailable(data);
        const handleRelayLatency = (event, data) => setRelayLatency(data);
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

    // Persist active tab to localStorage
    React.useEffect(() => {
        try { localStorage.setItem('paio-active-tab', activeTab); }
        catch (e) {}
    }, [activeTab]);

    // Keyboard Shortcuts
    React.useEffect(() => {
        const handleKeyDown = (e) => {
            // Cmd/Ctrl+, : Open Settings
            if ((e.metaKey || e.ctrlKey) && e.key === ',') {
                e.preventDefault();
                if (!isModalOpen) {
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

            // Number keys 1-8: ATEM preview (or fader focus if no ATEM)
            if (connectedChurch && e.key >= '1' && e.key <= '8' && !e.metaKey && !e.ctrlKey && !e.altKey) {
                const num = parseInt(e.key);
                if (connectedChurch.atem_ip) {
                    e.preventDefault();
                    if (e.shiftKey) {
                        // Shift+1-8: direct program (rarely used, but available)
                        handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                            command: 'program', input: num, me: 0, flip_flop: false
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
                    command: 'cut', me: 0, flip_flop: true
                });
            }

            // Enter: AUTO
            if (e.key === 'Enter' && connectedChurch?.atem_ip && !e.metaKey && !e.ctrlKey) {
                e.preventDefault();
                handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                    command: 'auto', me: 0, flip_flop: true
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
                        handlePTZMoveWithRecording(selectedCamera, { direction, speed: 5 });
                    }
                }
            }
        };

        const handleKeyUp = (e) => {
            if (ptzKeysHeld.current.has(e.key)) {
                ptzKeysHeld.current.delete(e.key);
                // Only send stop if no other arrow keys are held
                if (ptzKeysHeld.current.size === 0 && selectedCamera) {
                    handlePTZStopWithRecording(selectedCamera);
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

    // Startup: load profiles + role, decide initial view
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
                // Backend not ready — wait 1s and retry
                setLoadingStatus(attempt < 5 ? 'Starting backend...' : 'Waiting for backend...');
                setLoadingProgress(10 + Math.min(attempt * 4, 40));
                await new Promise(r => setTimeout(r, 1000));
            }

            // Backend never responded — show role select so user isn't stuck
            if (!response || response.status !== 'ok') {
                console.warn('Backend not ready after retries, showing role select');
                setCurrentView(VIEW.ROLE_SELECT);
                return;
            }

            setLoadingStatus('Loading profiles...');
            setLoadingProgress(55);

            const loadedProfiles = response.profiles || [];
            const role = response.role || null;
            const lastProfile = response.last_connected_profile || null;

            setProfiles(loadedProfiles);
            setAppRole(role);
            setLastConnectedProfile(lastProfile);

            // Load operator bridges from backend
            setLoadingStatus('Loading saved bridges...');
            setLoadingProgress(65);
            try {
                const obResp = await ipcRenderer.invoke('send-command', {
                    type: 'LOAD_OPERATOR_BRIDGES', data: {}
                });
                if (obResp?.status === 'ok') {
                    setSavedBridges(obResp.bridges || []);
                }
            } catch (e) { /* best effort */ }

            // Fetch computer hostname for relay bridge naming
            try {
                const cfgResp = await ipcRenderer.invoke('send-command', {
                    type: 'GET_CONFIG_PATH', data: {}
                });
                if (cfgResp?.hostname) {
                    hostnameRef.current = cfgResp.hostname;
                    setHostname(cfgResp.hostname);
                }
            } catch (e) { /* best effort */ }

            // Relay bridge starts later — only after Client connects to a project
            // (inside handleConnect). No need to connect to relay on startup.
            setLoadingProgress(80);

            // First time — no role set
            if (!role) {
                setLoadingProgress(100);
                setCurrentView(VIEW.ROLE_SELECT);
                return;
            }

            // Auto-connect: find the best profile to connect
            // (relay bridge now starts inside handleConnect after successful local connection)
            let autoProfile = null;
            if (lastProfile && loadedProfiles.length > 0) {
                autoProfile = loadedProfiles.find(p => p.name === lastProfile);
            }
            // For clients: if no last profile but only one exists, use it
            if (!autoProfile && role === ROLE.CLIENT && loadedProfiles.length === 1) {
                autoProfile = loadedProfiles[0];
            }

            if (autoProfile) {
                setLoadingStatus(`Connecting to ${autoProfile.name}...`);
                setLoadingProgress(85);
                setIsConnecting(true);
                setCurrentView(VIEW.CONTROL);
                try {
                    const connectResp = await ipcRenderer.invoke('send-command', {
                        type: 'CONNECT_CHURCH', data: autoProfile
                    });
                    if (connectResp.status === 'ok') {
                        handleConnect(autoProfile, connectResp);
                    } else {
                        setIsConnecting(false);
                        setCurrentView(VIEW.DASHBOARD);
                    }
                } catch (e) {
                    setIsConnecting(false);
                    setCurrentView(VIEW.DASHBOARD);
                }
                return;
            }

            // Role set but no profile to auto-connect — show dashboard
            setLoadingProgress(100);
            setCurrentView(VIEW.DASHBOARD);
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
                setCurrentView(VIEW.DASHBOARD);
            }
        } catch (e) {
            setIsConnecting(false);
            setCurrentView(VIEW.DASHBOARD);
            toast.error('Connection Failed', 'Could not connect to devices');
        }

        // Refresh profiles list
        refreshProfiles();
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

    // Role selection handler
    const handleRoleSelect = async (role) => {
        setAppRole(role);
        try {
            await handleCommand('SET_APP_CONFIG', { role });
        } catch (e) {
            // Best effort
        }
        // Relay bridge starts in handleConnect after connecting to a profile
        setCurrentView(VIEW.DASHBOARD);
    };

    // Change role (from dashboard header)
    const handleChangeRole = async () => {
        setCurrentView(VIEW.ROLE_SELECT);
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
                setCurrentView(VIEW.DASHBOARD);
                toast.error('Connection Failed', response.message || 'Could not connect');
            }
        } catch (e) {
            setIsConnecting(false);
            setCurrentView(VIEW.DASHBOARD);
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
                    // No project on bridge — show setup wizard for remote configuration
                    setConnectedChurch(virtualChurch);
                    setShowWizard(true);
                    setCurrentView(VIEW.CONTROL);
                    setStatus('Remote Setup');
                    toast.info('Remote Setup', `"${result.bridgeName}" needs configuration — fill in the setup wizard`);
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
            throw e; // Let DashboardScreen handle the error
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
        if (currentView !== VIEW.ROLE_SELECT && currentView !== VIEW.DASHBOARD && currentView !== VIEW.CONTROL) return;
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

    return (
        <div className="app">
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
                        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                            <circle cx="12" cy="12" r="10" />
                            <polygon points="10,8 16,12 10,16" fill="currentColor" stroke="none" />
                        </svg>
                    </div>
                    <h2>ProductionAIO</h2>
                    <div className="loading-progress-container">
                        <div className="loading-progress-bar" style={{ width: `${loadingProgress}%` }}></div>
                    </div>
                    <p className="loading-status-text">{loadingStatus}</p>
                </div>
            )}

            {/* Role Selection Screen */}
            {currentView === VIEW.ROLE_SELECT && (
                <div className="role-select-screen">
                    <div className="role-select-hero">
                        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                            <circle cx="12" cy="12" r="10" />
                            <polygon points="10,8 16,12 10,16" fill="currentColor" stroke="none" />
                        </svg>
                        <h1>Welcome to ProductionAIO</h1>
                        <p>How will you use this app?</p>
                    </div>
                    <div className="role-select-cards">
                        <button className="role-card" onClick={() => handleRoleSelect(ROLE.CLIENT)}>
                            <div className="role-card-icon role-icon-client">
                                <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                                    <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                                    <polyline points="9,22 9,12 15,12 15,22" />
                                </svg>
                            </div>
                            <h3>Client</h3>
                            <p>I'm at the venue. Set up and control devices locally. Operators can connect remotely to help.</p>
                        </button>
                        <button className="role-card" onClick={() => handleRoleSelect(ROLE.OPERATOR)}>
                            <div className="role-card-icon role-icon-operator">
                                <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                                    <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
                                    <path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
                                    <path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0" />
                                    <path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" />
                                </svg>
                            </div>
                            <h3>Operator</h3>
                            <p>I'm remote. Connect to a client's system via join code and control their devices.</p>
                        </button>
                    </div>
                </div>
            )}

            {/* Dashboard Screen */}
            {currentView === VIEW.DASHBOARD && (
                <DashboardScreen
                    profiles={profiles}
                    role={appRole}
                    lastConnectedProfile={lastConnectedProfile}
                    onSelectProfile={handleSelectProfile}
                    onDeleteProfile={handleDeleteProfile}
                    onEditProfile={handleEditProfile}
                    onNewProject={() => setShowWizard(true)}
                    onManualSetup={() => setIsModalOpen(true)}
                    onOperatorJoin={handleOperatorJoin}
                    onChangeRole={handleChangeRole}
                    bridgeStatus={bridgeStatus}
                    savedBridges={savedBridges}
                    platformLocked={false}
                />
            )}

            {/* Control Surface */}
            {currentView === VIEW.CONTROL && (
            <>
            <header className="control-header">
                <div className="control-header-left">
                    <button className="btn-back-dashboard" onClick={handleDisconnect} title="Back to Dashboard">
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
                                <button className="btn-header-action" onClick={() => setIsModalOpen(true)} title="Settings">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <circle cx="12" cy="12" r="3"></circle>
                                        <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"></path>
                                    </svg>
                                </button>
                            )}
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
                {/* ─── Stacked Workspace ────────────────────────── */}
                <div className={`workspace-stack ${localControlDisabled ? 'controls-disabled' : ''}`}>
                    {/* Zone 1: Multiview */}
                    {connectedChurch && (
                        <div className="workspace-zone zone-multiview">
                            <div className="multiview-single">
                                <div className="mv-feed mv-feed-full">
                                    <VideoPlayer streamUrl={`decklink://multiview`} label="ATEM Multiview" cameraId="decklink-multiview" />
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Zone 2: ATEM Switcher (always visible when connected) */}
                    {connectedChurch?.atem_ip && (
                        <div className="workspace-zone zone-atem">
                            <ATEMControl
                                atemId={connectedChurch?.atem_id || 'atem1'}
                                connected={true}
                                onCommand={(cmd) => handleATEMCommand(connectedChurch?.atem_id || 'atem1', cmd)}
                                sourceMap={sourceMap}
                                atemState={atemState}
                                sourceLabels={sourceLabels}
                                onSourceLabelsChange={handleSourceLabelsChange}
                            />
                        </div>
                    )}

                    {/* Zone 3: Tabbed control area */}
                    {connectedChurch && (
                        <div className="workspace-zone zone-tabs">
                            <div className="workspace-tab-bar">
                                {cameras.length > 0 && (
                                    <button
                                        className={`workspace-tab ${activeTab === 'ptz' ? 'active' : ''}`}
                                        onClick={() => setActiveTab('ptz')}
                                    >PTZ</button>
                                )}
                                {connectedChurch.mixer_ip && (
                                    <button
                                        className={`workspace-tab ${activeTab === 'mixer' ? 'active' : ''}`}
                                        onClick={() => setActiveTab('mixer')}
                                    >Mixer</button>
                                )}
                                <button
                                    className={`workspace-tab ${activeTab === 'scenes' ? 'active' : ''}`}
                                    onClick={() => setActiveTab('scenes')}
                                >Scenes</button>
                                <button
                                    className={`workspace-tab ${activeTab === 'io' ? 'active' : ''}`}
                                    onClick={() => setActiveTab('io')}
                                >I/O</button>
                            </div>

                            <div className="workspace-tab-content">
                                {/* PTZ Tab */}
                                {activeTab === 'ptz' && cameras.length > 0 && (
                                    <div className="ptz-tabbed">
                                        <div className="ptz-tabs">
                                            {cameras.map((camera) => (
                                                <button
                                                    key={camera.id}
                                                    className={`ptz-tab ${selectedCamera === camera.id ? 'active' : ''}`}
                                                    onClick={() => setSelectedCamera(camera.id)}
                                                    type="button"
                                                >
                                                    {camera.id}
                                                </button>
                                            ))}
                                        </div>
                                        {(() => {
                                            const cam = cameras.find(c => c.id === selectedCamera);
                                            if (!cam) return null;
                                            return (
                                                <div className="ptz-active-control">
                                                    <PTZJoystick
                                                        cameraId={cam.id}
                                                        onMove={(moveData) => handlePTZMoveWithRecording(cam.id, moveData)}
                                                        onStop={() => handlePTZStopWithRecording(cam.id)}
                                                        speedMultiplier={ptzSpeed}
                                                    />
                                                    <div className="ptz-right-controls">
                                                        <PTZPresets
                                                            cameraId={cam.id}
                                                            onRecall={handlePTZRecallPreset}
                                                            onStore={handlePTZStorePreset}
                                                            presetLabels={presetLabels}
                                                            onPresetLabelsChange={handlePresetLabelsChange}
                                                        />
                                                        <div className="ptz-speed-control">
                                                            <label>Speed</label>
                                                            <input
                                                                type="range"
                                                                min="0.25"
                                                                max="2"
                                                                step="0.25"
                                                                value={ptzSpeed}
                                                                onChange={(e) => handlePtzSpeedChange(parseFloat(e.target.value))}
                                                                className="ptz-speed-slider"
                                                            />
                                                            <span className="ptz-speed-value">{ptzSpeed}x</span>
                                                        </div>
                                                        <PTZAnimationPresets
                                                            cameraId={cam.id}
                                                            animationPresets={animationPresets[cam.id] || {}}
                                                            onPresetsChange={handleAnimPresetsChange}
                                                            recording={animRecording && animRecording.cameraId === cam.id ? animRecording : null}
                                                            onStartRecording={handleAnimStartRecording}
                                                            onStopRecording={handleAnimStopRecording}
                                                            playing={animPlaying && animPlaying.cameraId === cam.id ? animPlaying : null}
                                                            onPlay={handleAnimPlay}
                                                            onStopPlayback={handleAnimStopPlayback}
                                                        />
                                                    </div>
                                                </div>
                                            );
                                        })()}
                                    </div>
                                )}

                                {/* Mixer Tab */}
                                {activeTab === 'mixer' && connectedChurch.mixer_ip && (
                                    <MixerControl
                                        mixerState={mixerState}
                                        connected={!!mixerState}
                                        onCommand={handleMixerCommand}
                                        mixBus={connectedChurch?.mixer_bus || null}
                                        showMainMix={connectedChurch?.mixer_show_main !== false}
                                    />
                                )}

                                {/* Scenes Tab */}
                                {activeTab === 'scenes' && (
                                    <SceneRecall onRecall={handleRecallScene} onStore={handleStoreScene} storedSceneIds={storedSceneIds} sceneLoading={sceneLoading} sceneNames={sceneNames} onSceneNamesChange={handleSceneNamesChange} />
                                )}

                                {/* I/O Patching Tab */}
                                {activeTab === 'io' && (
                                    <div className="io-patching-tab">
                                        <div className="io-section">
                                            <div className="io-section-title">Input Routing</div>
                                            {mixerState && mixerState.channels ? (
                                                <div className="io-routing-grid">
                                                    {Object.entries(mixerState.channels).slice(0, 32).map(([idx, ch]) => (
                                                        <div key={idx} className="io-route-row">
                                                            <span className="io-route-ch">Ch {String(idx).padStart(2, '0')}</span>
                                                            <span className="io-route-name">{ch.name}</span>
                                                            <select
                                                                className="io-route-source"
                                                                value={ch.source || `AN${String(idx).padStart(2, '0')}`}
                                                                onChange={(e) => handleCommand('MIXER_SET_SOURCE', { channel: parseInt(idx), source: e.target.value })}
                                                            >
                                                                <optgroup label="Analog">
                                                                    {Array.from({length: 32}, (_, i) => (
                                                                        <option key={`an${i}`} value={`AN${String(i+1).padStart(2, '0')}`}>AN {String(i+1).padStart(2, '0')}</option>
                                                                    ))}
                                                                </optgroup>
                                                                <optgroup label="AES50-A">
                                                                    {Array.from({length: 48}, (_, i) => (
                                                                        <option key={`a${i}`} value={`A${String(i+1).padStart(2, '0')}`}>AES A{String(i+1).padStart(2, '0')}</option>
                                                                    ))}
                                                                </optgroup>
                                                                <optgroup label="AES50-B">
                                                                    {Array.from({length: 48}, (_, i) => (
                                                                        <option key={`b${i}`} value={`B${String(i+1).padStart(2, '0')}`}>AES B{String(i+1).padStart(2, '0')}</option>
                                                                    ))}
                                                                </optgroup>
                                                                <optgroup label="Card">
                                                                    {Array.from({length: 32}, (_, i) => (
                                                                        <option key={`cd${i}`} value={`CD${String(i+1).padStart(2, '0')}`}>Card {String(i+1).padStart(2, '0')}</option>
                                                                    ))}
                                                                </optgroup>
                                                            </select>
                                                        </div>
                                                    ))}
                                                </div>
                                            ) : (
                                                <div className="io-empty">Connect mixer to view I/O routing</div>
                                            )}
                                        </div>

                                        {/* Streaming Output */}
                                        <div className="io-section">
                                            <div className="io-section-title">Stream Output</div>
                                            <StreamOutputPanel
                                                streamOutputs={streamOutputs}
                                                onStart={(id, config) => handleCommand('START_STREAM', { stream_id: id, ...config })
                                                    .then(r => { if (r?.status === 'ok') handleCommand('STREAM_STATUS').then(s => s?.streams && setStreamOutputs(s.streams)); return r; })}
                                                onStop={(id) => handleCommand('STOP_STREAM', { stream_id: id })
                                                    .then(r => { handleCommand('STREAM_STATUS').then(s => s?.streams && setStreamOutputs(s.streams)); return r; })}
                                            />
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    )
                }</div>

                {/* ─── Persistent Status Bar ─────────────────────── */}
                {connectedChurch && (
                    <div className="status-bar-bottom">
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
                    if (currentView === VIEW.DASHBOARD && connectedChurch && !connectedChurch._connected) {
                        setConnectedChurch(null);
                    }
                }}
                onConnect={(churchData, response) => {
                    handleConnect(churchData, response);
                }}
                onConnecting={() => setIsConnecting(true)}
                isConnected={!!connectedChurch && currentView === VIEW.CONTROL}
                onLaunchWizard={() => setShowWizard(true)}
                editProfile={editingProfile}
            />
            {/* Gamepad Controller — always mounted when in control view */}
            {currentView === VIEW.CONTROL && connectedChurch && (
                <GamepadController
                    enabled={!isModalOpen && !showWizard}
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
                            command: 'cut', me: gamepadME, flip_flop: true
                        });
                    }}
                    onAuto={() => {
                        if (!connectedChurch?.atem_ip) return;
                        handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                            command: 'auto', me: gamepadME, flip_flop: true, style: gamepadTransStyle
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

            {/* Setup Wizard — overlay on any view */}
            {showWizard && (
                <SetupWizard
                    onComplete={connectedChurch?._relay ? handleRemoteWizardComplete : handleWizardComplete}
                    onCancel={() => setShowWizard(false)}
                    isRemote={!!connectedChurch?._relay}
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
