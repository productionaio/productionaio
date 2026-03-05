const { ipcRenderer } = require('electron');

// AudioKnob Component - rotary knob for compact channel control
function AudioKnob({ channelID, label, value, onSlide, meterLevel }) {
    const displayValue = value ?? 0.75;
    const knobRef = React.useRef(null);
    const dragRef = React.useRef({ active: false, startY: 0, startVal: 0 });

    const dbValue = displayValue > 0 ? (20 * Math.log10(displayValue)).toFixed(1) : '-inf';

    // Knob rotation: 0 = -135deg, 1 = +135deg (270 degree sweep)
    const rotation = -135 + displayValue * 270;

    // Meter color
    const meterPct = (meterLevel !== undefined ? meterLevel : displayValue) * 100;
    const meterColor = meterPct < 60 ? '#0088ff' : meterPct < 85 ? '#ffaa00' : '#ff4444';

    const handleMouseDown = (e) => {
        e.preventDefault();
        dragRef.current = { active: true, startY: e.clientY, startVal: displayValue };
        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
    };

    const handleMouseMove = (e) => {
        if (!dragRef.current.active) return;
        const dy = dragRef.current.startY - e.clientY;
        const newVal = Math.max(0, Math.min(1, dragRef.current.startVal + dy / 150));
        if (onSlide) onSlide(newVal);
    };

    const handleMouseUp = () => {
        dragRef.current.active = false;
        window.removeEventListener('mousemove', handleMouseMove);
        window.removeEventListener('mouseup', handleMouseUp);
    };

    // Scroll wheel support
    const handleWheel = (e) => {
        e.preventDefault();
        const delta = e.deltaY > 0 ? -0.02 : 0.02;
        const newVal = Math.max(0, Math.min(1, displayValue + delta));
        if (onSlide) onSlide(newVal);
    };

    // SVG arc for meter ring (SVG Y-axis is flipped, so 135° = 7:30 position)
    const arcRadius = 28;
    const arcStart = 135;
    const arcSweep = meterPct * 2.7; // 270 degrees total
    const startRad = (arcStart * Math.PI) / 180;
    const endRad = ((arcStart + arcSweep) * Math.PI) / 180;
    const cx = 32, cy = 32;
    const x1 = cx + arcRadius * Math.cos(startRad);
    const y1 = cy + arcRadius * Math.sin(startRad);
    const x2 = cx + arcRadius * Math.cos(endRad);
    const y2 = cy + arcRadius * Math.sin(endRad);
    const largeArc = arcSweep > 180 ? 1 : 0;
    const meterArc = arcSweep > 0
        ? `M ${x1} ${y1} A ${arcRadius} ${arcRadius} 0 ${largeArc} 1 ${x2} ${y2}`
        : '';

    return (
        <div className="audio-knob" data-channel={channelID}>
            <div className="knob-label">{label}</div>
            <div
                className="knob-container"
                ref={knobRef}
                onMouseDown={handleMouseDown}
                onWheel={handleWheel}
            >
                <svg width="64" height="64" viewBox="0 0 64 64">
                    {/* Track ring — 270° arc with 90° gap at bottom */}
                    <circle cx="32" cy="32" r="28" fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="3"
                        strokeDasharray="132 44"
                        transform="rotate(135 32 32)" />
                    {/* Meter arc */}
                    {meterArc && (
                        <path d={meterArc} fill="none" stroke={meterColor} strokeWidth="3" strokeLinecap="round" />
                    )}
                    {/* Knob body */}
                    <circle cx="32" cy="32" r="20" fill="url(#knobGrad)" stroke="rgba(255,255,255,0.1)" strokeWidth="1" />
                    {/* Indicator line */}
                    <line
                        x1="32" y1="32" x2="32" y2="16"
                        stroke="#fff" strokeWidth="2" strokeLinecap="round"
                        transform={`rotate(${rotation} 32 32)`}
                    />
                    <defs>
                        <radialGradient id="knobGrad" cx="40%" cy="35%">
                            <stop offset="0%" stopColor="#3a3a40" />
                            <stop offset="100%" stopColor="#1a1a1e" />
                        </radialGradient>
                    </defs>
                </svg>
            </div>
            <div className="knob-value">{dbValue}</div>
        </div>
    );
}

// Main App Component
function App() {
    const { VIEW, ROLE, MODE, RELAY, POLL, MIXER, SILENT_COMMANDS } = PAIO;

    const [status, setStatus] = React.useState('Ready');
    const [isModalOpen, setIsModalOpen] = React.useState(false);
    const [isMixerConfigOpen, setIsMixerConfigOpen] = React.useState(false);
    const [connectedChurch, setConnectedChurch] = React.useState(null);
    const [cameras, setCameras] = React.useState([]);
    const [selectedCamera, setSelectedCamera] = React.useState(null);
    const [meterLevels, setMeterLevels] = React.useState({}); // { channel: level (0-1) }
    const [faderValues, setFaderValues] = React.useState({}); // { channel: value (0-1) }
    const [configuredChannels, setConfiguredChannels] = React.useState({
        selectedChannels: [1, 2, 3, 4, 5, 6, 7, 8],
        channelNames: {} // { channel: name }
    });
    const [atemState, setAtemState] = React.useState(null); // { mes: { "0": { program, preview } } }
    const [storedSceneIds, setStoredSceneIds] = React.useState([]); // IDs of scenes that have data
    const [knobPage, setKnobPage] = React.useState(0);
    const [deviceStatus, setDeviceStatus] = React.useState({
        mixer: null,   // { status: 'connected'|'reconnecting'|'disconnected', ip, sim, message }
        atem: {},      // { atem_id: { status, sim } }
        cameras: {},   // { cam_id: { status, sim } }
    });
    const [devicePings, setDevicePings] = React.useState({}); // { device_key: { latency_ms, reachable } }
    const [connectionMode, setConnectionMode] = React.useState(MODE.LOCAL);
    const [isConnecting, setIsConnecting] = React.useState(false);
    const [sceneLoading, setSceneLoading] = React.useState(null); // null | { type: 'store'|'recall', id }

    // View state machine
    const [currentView, setCurrentView] = React.useState(VIEW.LOADING);
    const [appRole, setAppRole] = React.useState(null);
    const [profiles, setProfiles] = React.useState([]);
    const [lastConnectedProfile, setLastConnectedProfile] = React.useState(null);
    const [showWizard, setShowWizard] = React.useState(false);
    const [bridgeStatus, setBridgeStatus] = React.useState(null);
    const [savedBridges, setSavedBridges] = React.useState(
        () => { try { return JSON.parse(localStorage.getItem('paio_saved_bridges') || '[]'); } catch { return []; } }
    );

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

        const mixerType = churchData.mixer_type || 'behringer';
        const maxCh = MIXER.ALLEN_HEATH_TYPES.includes(mixerType) ? (MIXER.MAX_CHANNELS[mixerType] || 48) : (MIXER.MAX_CHANNELS[mixerType] || 32);

        // Demo mode: pre-populate everything for a virtual soundcheck
        if (churchData._demo || churchData.mixer_ip === 'SIM') {
            const demoNames = {
                1: 'Pastor', 2: 'Worship', 3: 'Keys L', 4: 'Keys R',
                5: 'Guitar', 6: 'Bass', 7: 'Drums L', 8: 'Drums R'
            };
            const demoFaders = {
                1: 0.75, 2: 0.70, 3: 0.65, 4: 0.65,
                5: 0.60, 6: 0.55, 7: 0.50, 8: 0.50
            };
            setConfiguredChannels({
                selectedChannels: [1, 2, 3, 4, 5, 6, 7, 8],
                channelNames: demoNames
            });
            setFaderValues(demoFaders);
            setStatus('Demo Mode');
            toast.info('Demo Mode', 'Virtual soundcheck active — all hardware simulated');

            // Try to get live sim data from backend (non-blocking)
            handleCommand('QUERY_MIXER_CHANNELS', {
                mixer_type: mixerType, max_channels: maxCh
            }).then((resp) => {
                if (resp?.status === 'ok' && Array.isArray(resp.channels)) {
                    setConfiguredChannels(prev => ({
                        ...prev,
                        channelNames: resp.channels.reduce((acc, ch) => {
                            acc[ch.channel] = ch.name;
                            return acc;
                        }, { ...demoNames })
                    }));
                }
            }).catch(() => {});
            return;
        }

        // Normal connection path
        if (churchData.channel_config) {
            setConfiguredChannels(churchData.channel_config);
        } else {
            setConfiguredChannels({
                selectedChannels: [1, 2, 3, 4, 5, 6, 7, 8],
                channelNames: {}
            });
        }

        // Best-effort: request mixer channel metadata
        if (churchData.mixer_ip) {
            handleCommand('QUERY_MIXER_CHANNELS', {
                mixer_type: mixerType,
                max_channels: maxCh
            }).then((resp) => {
                if (resp && resp.status === 'ok' && Array.isArray(resp.channels)) {
                    const newNames = resp.channels.reduce((acc, ch) => {
                        acc[ch.channel] = ch.name;
                        return acc;
                    }, { ...(configuredChannels.channelNames || {}) });

                    // Also seed fader values from cached mixer data
                    const newFaders = {};
                    resp.channels.forEach(ch => {
                        if (ch.fader !== null && ch.fader !== undefined) {
                            newFaders[ch.channel] = ch.fader;
                        }
                    });

                    setConfiguredChannels(prev => ({
                        ...prev,
                        channelNames: { ...(prev.channelNames || {}), ...newNames }
                    }));
                    setFaderValues(prev => ({ ...prev, ...newFaders }));
                }
            }).catch(() => {});
        }

        // Seed device status from connection response
        const mixerIp = churchData.mixer_ip || '';
        const isSim = churchData._demo || mixerIp.toUpperCase() === 'SIM';
        setDeviceStatus({
            mixer: mixerIp ? {
                device: 'mixer', status: 'connected',
                ip: mixerIp, sim: isSim
            } : null,
            atem: churchData.atem_ip ? {
                [churchData.atem_id || 'atem1']: { status: 'connected', sim: isSim }
            } : {},
            cameras: cameras.reduce((acc, cam) => {
                acc[cam.id] = { status: 'connected', sim: isSim };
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

        // Push device metadata to relay so operators know what's available
        // NOTE: relay bridge is started once at app startup — don't restart it here
        // to avoid a stop/start race condition that can crash the Python backend
        if (appRole === ROLE.CLIENT && connectionMode !== MODE.RELAY) {
            handleCommand('UPDATE_RELAY_METADATA', {
                metadata: {
                    mixer_type: churchData.mixer_type || null,
                    mixer_ip: churchData.mixer_ip || null,
                    atem_ip: churchData.atem_ip || null,
                    atem_id: churchData.atem_id || 'atem1',
                    cameras: (churchData.cameras || []).filter(c => c.ip && c.ip.trim()),
                    channel_config: churchData.channel_config || null,
                },
            }).catch(() => {}); // Best effort — relay may not be connected yet
        }
    };

    const handleChannelsConfigured = (config) => {
        setConfiguredChannels(config);
        setKnobPage(0);
        // Save to profile
        if (connectedChurch) {
            const updatedChurch = {
                ...connectedChurch,
                channel_config: config
            };
            handleCommand('SAVE_PROFILE', { profile: updatedChurch });
        }
    };

    const [saveFlash, setSaveFlash] = React.useState(false);
    const handleSaveProject = async () => {
        if (!connectedChurch) return;
        try {
            const profileData = { ...connectedChurch };
            // Merge current channel config into the profile
            if (configuredChannels) {
                profileData.channel_config = configuredChannels;
            }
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
        setFaderValues({});
        setMeterLevels({});
        setDeviceStatus({ mixer: null, atem: {}, cameras: {} });
        setStoredSceneIds([]);
        setConnectionMode(MODE.LOCAL);
        setStatus('Ready');
        setCurrentView(VIEW.DASHBOARD);
        if (!isOperatorRelay) refreshProfiles();
        toast.info('Disconnected', name ? `Disconnected from ${name}` : 'Disconnected');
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
        handleCommand('ATEM_COMMAND', {
            atem_id: atemId,
            ...commandData
        }).then(() => {
            // Immediately poll ATEM state so UI updates without waiting for next 2s interval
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

    const handleStoreScene = async (sceneId) => {
        setSceneLoading({ type: 'store', id: sceneId });
        try {
            // Capture current fader values from lifted state
            const faders = {};
            configuredChannels.selectedChannels.forEach(ch => {
                if (faderValues[ch] !== undefined) {
                    faders[ch] = faderValues[ch];
                }
            });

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
                faders,
                mixer_type: connectedChurch?.mixer_type || 'behringer',
                atem: atemSnapshot,
                ptz,
                afv: audioFollowsVideo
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
                if (sd.afv !== undefined) {
                    setAudioFollowsVideo(sd.afv);
                }
                // Update fader values to match recalled scene
                if (sd.faders) {
                    setFaderValues(prev => ({ ...prev, ...sd.faders }));
                }
                toast.success('Scene Recalled', `Scene ${sceneId} loaded`);
            } else {
                toast.error('Recall Failed', resp?.message || 'Could not recall scene');
            }
        } finally {
            setSceneLoading(null);
        }
    };

    // Listen for real-time audio meter updates and other OSC feedback
    React.useEffect(() => {
        const handleMeterUpdate = (event, meterData) => {
            // meterData: { channel, level (0-1), peak }
            if (meterData && meterData.channel !== undefined) {
                setMeterLevels(prev => ({
                    ...prev,
                    [meterData.channel]: {
                        level: meterData.level,
                        peak: meterData.peak || meterData.level
                    }
                }));
            }
        };

        const handleFaderPosition = (event, faderData) => {
            // faderData: { channel, position (0-1) }
            if (faderData && faderData.channel !== undefined) {
                // Update lifted fader state (drives the controlled component)
                setFaderValues(prev => ({
                    ...prev,
                    [faderData.channel]: faderData.position
                }));
            }
        };

        const handleChannelName = (event, nameData) => {
            // nameData: { channel, name }
            if (nameData && nameData.channel !== undefined) {
                // Update channel name in configuration
                setConfiguredChannels(prev => ({
                    ...prev,
                    channelNames: {
                        ...prev.channelNames,
                        [nameData.channel]: nameData.name
                    }
                }));
            }
        };

        const handleDeviceStatus = (event, statusData) => {
            // Single device status update from ZMQ PUB (e.g. mixer reconnecting)
            if (statusData && statusData.device) {
                if (statusData.device === 'mixer') {
                    setDeviceStatus(prev => ({ ...prev, mixer: statusData }));
                    if (statusData.status === 'reconnecting') {
                        toast.warning('Mixer Reconnecting', statusData.message || 'Attempting to reconnect...');
                    } else if (statusData.status === 'connected' && statusData.message) {
                        toast.success('Mixer Connected', statusData.message);
                    }
                }
            }
        };

        const handleDeviceStatusAll = (event, devices) => {
            // Full status snapshot from health check polling
            if (devices) {
                setDeviceStatus(prev => ({
                    mixer: devices.mixer || prev.mixer,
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
            }
        };

        // Bridge disconnection handler (operator mode — relay bridge went offline)
        const handleBackendStatus = (event, data) => {
            if (data.status === 'bridge_disconnected' || (data.status === 'disconnected' && data.relay)) {
                toast.error('Bridge Disconnected', 'The remote bridge has gone offline');
                // Clean up operator state
                setConnectedChurch(null);
                setCameras([]);
                setSelectedCamera(null);
                setFaderValues({});
                setMeterLevels({});
                setDeviceStatus({ mixer: null, atem: {}, cameras: {} });
                setConnectionMode(MODE.LOCAL);
                setStatus('Ready');
                setCurrentView(VIEW.DASHBOARD);
            }
        };

        // Listen for updates from main process
        if (ipcRenderer) {
            ipcRenderer.on('audio-meter-update', handleMeterUpdate);
            ipcRenderer.on('fader-position-update', handleFaderPosition);
            ipcRenderer.on('channel-name-update', handleChannelName);
            ipcRenderer.on('device-status-update', handleDeviceStatus);
            ipcRenderer.on('device-status-update-all', handleDeviceStatusAll);
            ipcRenderer.on('menu-action', handleMenuAction);
            ipcRenderer.on('backend-status', handleBackendStatus);
        }

        return () => {
            if (ipcRenderer) {
                ipcRenderer.removeListener('audio-meter-update', handleMeterUpdate);
                ipcRenderer.removeListener('fader-position-update', handleFaderPosition);
                ipcRenderer.removeListener('channel-name-update', handleChannelName);
                ipcRenderer.removeListener('device-status-update', handleDeviceStatus);
                ipcRenderer.removeListener('device-status-update-all', handleDeviceStatusAll);
                ipcRenderer.removeListener('menu-action', handleMenuAction);
                ipcRenderer.removeListener('backend-status', handleBackendStatus);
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

    // Audio-follows-video: auto-mute/unmute mics based on program camera
    const prevProgramRef = React.useRef(null);
    const ptzKeysHeld = React.useRef(new Set()); // Track held arrow keys for smooth PTZ
    const [audioFollowsVideo, setAudioFollowsVideo] = React.useState(false);

    React.useEffect(() => {
        if (!audioFollowsVideo || !connectedChurch || !atemState) return;
        const currentProgram = atemState?.mes?.['0']?.program;
        if (currentProgram === prevProgramRef.current) return;

        const prevProgram = prevProgramRef.current;
        prevProgramRef.current = currentProgram;

        // Skip on first load (no previous program)
        if (prevProgram === null) return;

        // Find cameras mapped to previous and current program inputs
        cameras.forEach(cam => {
            if (!cam.mic_channel || !cam.atem_input) return;
            if (cam.atem_input === prevProgram) {
                // Camera went off-program — mute its mic
                handleCommand('AUDIO_MUTE', {
                    ch: cam.mic_channel,
                    muted: true,
                    mixer_type: connectedChurch.mixer_type || 'behringer'
                });
            }
            if (cam.atem_input === currentProgram) {
                // Camera came on-program — unmute its mic
                handleCommand('AUDIO_MUTE', {
                    ch: cam.mic_channel,
                    muted: false,
                    mixer_type: connectedChurch.mixer_type || 'behringer'
                });
            }
        });
    }, [atemState, audioFollowsVideo, connectedChurch, cameras]);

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
        const interval = setInterval(poll, POLL.ATEM);
        return () => clearInterval(interval);
    }, [connectedChurch?.atem_ip, connectedChurch?.atem_id]);


    // Device ping monitoring
    React.useEffect(() => {
        if (!connectedChurch) return;
        const isSim = connectedChurch._demo || connectedChurch.mixer_ip === 'SIM';
        if (isSim) return; // Skip ping in demo mode

        const pingDevices = () => {
            handleCommand('PING_DEVICES', {
                mixer_ip: connectedChurch.mixer_ip || '',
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
                        handlePTZMove(selectedCamera, { direction, speed: 5 });
                    }
                }
            }
        };

        const handleKeyUp = (e) => {
            if (ptzKeysHeld.current.has(e.key)) {
                ptzKeysHeld.current.delete(e.key);
                // Only send stop if no other arrow keys are held
                if (ptzKeysHeld.current.size === 0 && selectedCamera) {
                    handlePTZStop(selectedCamera);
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

    // Start relay bridge and poll for join code (client mode)
    const startRelayBridge = React.useCallback(async (bridgeName, persistentId) => {
        try {
            const bridgeData = {
                relay_url: RELAY.WS,
                relay_token: RELAY.TOKEN,
                bridge_name: bridgeName || 'ProductionAIO',
                metadata: {},
            };
            if (persistentId) bridgeData.persistent_id = persistentId;
            await handleCommand('START_RELAY_BRIDGE', bridgeData);
            // Poll for join code with retries
            const pollJoinCode = async (retries) => {
                try {
                    const resp = await handleCommand('GET_JOIN_CODE', {});
                    if (resp.status === 'ok' && resp.join_code) {
                        setBridgeStatus({
                            relay: { connected: true, join_code: resp.join_code }
                        });
                        return;
                    }
                } catch (e) { /* ignore */ }
                if (retries > 0) {
                    setTimeout(() => pollJoinCode(retries - 1), POLL.JOIN_CODE);
                }
            };
            setTimeout(() => pollJoinCode(3), POLL.JOIN_CODE);
        } catch (e) { /* relay is optional */ }
    }, []);

    // Startup: load profiles + role, decide initial view
    React.useEffect(() => {
        const startup = async () => {
            // Retry LOAD_PROFILES while backend starts up (ZMQ may not be ready yet)
            let response = null;
            const MAX_RETRIES = 15;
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
                await new Promise(r => setTimeout(r, 1000));
            }

            // Backend never responded — show role select so user isn't stuck
            if (!response || response.status !== 'ok') {
                console.warn('Backend not ready after retries, showing role select');
                setCurrentView(VIEW.ROLE_SELECT);
                return;
            }

            const loadedProfiles = response.profiles || [];
            const role = response.role || null;
            const lastProfile = response.last_connected_profile || null;

            setProfiles(loadedProfiles);
            setAppRole(role);
            setLastConnectedProfile(lastProfile);

            // First time — no role set
            if (!role) {
                setCurrentView(VIEW.ROLE_SELECT);
                return;
            }

            // Client: start relay bridge immediately for join code
            if (role === ROLE.CLIENT) {
                const matchProfile = loadedProfiles.find(p => p.name === lastProfile) || loadedProfiles[0];
                const name = matchProfile?.name || 'ProductionAIO';
                startRelayBridge(name, matchProfile?.persistent_id);
            }

            // Auto-connect: find the best profile to connect
            let autoProfile = null;
            if (lastProfile && loadedProfiles.length > 0) {
                autoProfile = loadedProfiles.find(p => p.name === lastProfile);
            }
            // For clients: if no last profile but only one exists, use it
            if (!autoProfile && role === ROLE.CLIENT && loadedProfiles.length === 1) {
                autoProfile = loadedProfiles[0];
            }

            if (autoProfile) {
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

    // Refresh profiles from backend
    const refreshProfiles = async () => {
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'LOAD_PROFILES', data: {}
            });
            if (response.status === 'ok') {
                setProfiles(response.profiles || []);
                setLastConnectedProfile(response.last_connected_profile || null);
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
        // Client: start relay bridge immediately for join code
        if (role === ROLE.CLIENT) {
            startRelayBridge('ProductionAIO');
        }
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
    const handleEditProfile = (profile) => {
        // Set the connected church temporarily so settings drawer can load it
        setConnectedChurch(profile);
        setIsModalOpen(true);
    };

    // Dashboard: operator join via relay
    const handleOperatorJoin = async (joinCode, operatorName) => {
        try {
            const result = await ipcRenderer.invoke('connect-relay', {
                relayUrl: RELAY.URL,
                token: '',
                bridgeId: null,
                operatorName: operatorName || 'Operator',
                joinCode: joinCode,
            });
            if (result && result.status === 'ok') {
                // Build virtual connectedChurch from relay metadata
                const meta = result.metadata || {};
                const virtualChurch = {
                    name: result.bridgeName || 'Remote Bridge',
                    mixer_type: meta.mixer_type || null,
                    mixer_ip: meta.mixer_ip || null,
                    atem_ip: meta.atem_ip || null,
                    atem_id: meta.atem_id || 'atem1',
                    cameras: meta.cameras || [],
                    channel_config: meta.channel_config || null,
                    _remote: true,
                    _relay: true,
                    _bridgeId: result.bridgeId,
                    _persistentId: result.persistentId,
                };

                setConnectedChurch(virtualChurch);
                setConnectionMode(MODE.RELAY);

                // Set up cameras from metadata
                const validCameras = (virtualChurch.cameras || []).filter(c =>
                    c.ip && c.ip.trim() !== '' && c.ip.trim() !== '0.0.0.0'
                );
                setCameras(validCameras);
                if (validCameras.length > 0) setSelectedCamera(validCameras[0].id);

                // Set initial channel config from metadata (if available)
                if (virtualChurch.channel_config) {
                    setConfiguredChannels(virtualChurch.channel_config);
                } else {
                    setConfiguredChannels({ selectedChannels: [1, 2, 3, 4, 5, 6, 7, 8], channelNames: {} });
                }

                // Seed device status from metadata
                setDeviceStatus({
                    mixer: virtualChurch.mixer_ip ? { device: 'mixer', status: 'connected', ip: virtualChurch.mixer_ip } : null,
                    atem: virtualChurch.atem_ip ? { [virtualChurch.atem_id]: { status: 'connected' } } : {},
                    cameras: validCameras.reduce((acc, cam) => { acc[cam.id] = { status: 'connected' }; return acc; }, {}),
                });

                setCurrentView(VIEW.CONTROL);
                setStatus(`Remote: ${virtualChurch.name}`);
                toast.success('Connected', `Joined "${result.bridgeName}" as operator`);

                // Query live state from remote bridge (routes through relay automatically)
                if (virtualChurch.mixer_ip) {
                    const mixerType = virtualChurch.mixer_type || 'behringer';
                    const maxCh = MIXER.ALLEN_HEATH_TYPES.includes(mixerType) ? MIXER.MAX_CHANNELS[mixerType] || 32 : 32;
                    handleCommand('QUERY_MIXER_CHANNELS', { mixer_type: mixerType, max_channels: maxCh })
                        .then(resp => {
                            if (resp?.status === 'ok' && Array.isArray(resp.channels)) {
                                const names = resp.channels.reduce((acc, ch) => { acc[ch.channel] = ch.name; return acc; }, {});
                                const faders = {};
                                resp.channels.forEach(ch => { if (ch.fader != null) faders[ch.channel] = ch.fader; });
                                setConfiguredChannels(prev => ({ ...prev, channelNames: { ...(prev.channelNames || {}), ...names } }));
                                setFaderValues(prev => ({ ...prev, ...faders }));
                            }
                        }).catch(() => {});
                }
                if (virtualChurch.atem_ip) {
                    handleCommand('QUERY_ATEM_STATE', { atem_id: virtualChurch.atem_id })
                        .catch(() => {});
                }

                // Save this bridge for future reconnection (localStorage)
                try {
                    const newBridge = {
                        name: result.bridgeName,
                        persistentId: result.persistentId,
                        joinCode: joinCode,
                        lastConnected: new Date().toISOString(),
                    };
                    const existing = JSON.parse(localStorage.getItem('paio_saved_bridges') || '[]');
                    // Update or add — deduplicate by persistentId or name
                    const filtered = existing.filter(b =>
                        (newBridge.persistentId && b.persistentId !== newBridge.persistentId) ||
                        (!newBridge.persistentId && b.name !== newBridge.name)
                    );
                    filtered.unshift(newBridge); // Most recent first
                    const trimmed = filtered.slice(0, 10); // Keep max 10
                    localStorage.setItem('paio_saved_bridges', JSON.stringify(trimmed));
                    setSavedBridges(trimmed);
                } catch (e) { /* best effort */ }

            } else {
                throw new Error(result?.message || result?.error || 'Connection failed');
            }
        } catch (e) {
            throw e; // Let DashboardScreen handle the error
        }
    };

    // Poll bridge status periodically (for bridge status bar on dashboard + control)
    React.useEffect(() => {
        if (appRole !== ROLE.CLIENT) return;
        if (currentView !== VIEW.DASHBOARD && currentView !== VIEW.CONTROL) return;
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
    }, [currentView, appRole]);

    return (
        <div className="app">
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
                    <div className="loading-spinner"></div>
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
                />
            )}

            {/* Control Surface */}
            {currentView === VIEW.CONTROL && (
            <>
            <header className="app-header">
                <h1>Production AIO</h1>
                <div className="header-controls">
                    {connectedChurch ? (
                        <>
                            <div className="connection-info">
                                <span className={`connected-badge mode-${connectionMode}`}>
                                    {'\u25CF'} {connectionMode === MODE.RELAY ? 'Cloud' : connectionMode === MODE.REMOTE ? 'Bridge' : 'Local'}
                                </span>
                                <span className="church-name">{connectedChurch.name}</span>
                            </div>
                            {!connectedChurch._relay && (
                                <button className={`btn-save-project ${saveFlash ? 'saved' : ''}`} onClick={handleSaveProject}>
                                    Save
                                </button>
                            )}
                            {bridgeStatus?.relay?.join_code && (
                                <span className="join-code-badge" title="Share this code with a remote operator">
                                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                                        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                                    </svg>
                                    {bridgeStatus.relay.join_code}
                                </span>
                            )}
                            {!connectedChurch._relay && (
                                <button className="btn-settings" onClick={() => setIsModalOpen(true)} title="Settings">
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <circle cx="12" cy="12" r="3"></circle>
                                        <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"></path>
                                    </svg>
                                </button>
                            )}
                            <button className="btn-disconnect" onClick={handleDisconnect}>
                                Disconnect
                            </button>
                        </>
                    ) : (
                        <>
                            <button className="btn-settings" onClick={() => setIsModalOpen(true)} title="Settings">
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <circle cx="12" cy="12" r="3"></circle>
                                    <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"></path>
                                </svg>
                            </button>
                            <button className="btn-connect" onClick={() => setIsModalOpen(true)} disabled={isConnecting}>
                                {isConnecting ? 'Connecting...' : 'Connect'}
                            </button>
                        </>
                    )}
                    {connectedChurch && (
                        <div className="device-status-bar">
                            {deviceStatus.mixer && (() => {
                                const ping = devicePings.mixer;
                                const pingClass = !ping ? '' : !ping.reachable ? 'ping-lost' : ping.latency_ms > 50 ? 'ping-high' : 'ping-ok';
                                return (
                                    <span className={`device-badge device-${deviceStatus.mixer.status} ${pingClass}`}
                                        title={ping ? `${ping.latency_ms}ms to ${ping.ip}` : deviceStatus.mixer.ip || ''}>
                                        {deviceStatus.mixer.status === 'connected' ? '\u25CF' : '\u25CB'}
                                        {' '}Mixer
                                        {ping && <span className="ping-value">{ping.reachable ? `${ping.latency_ms}ms` : 'LOST'}</span>}
                                    </span>
                                );
                            })()}
                            {Object.entries(deviceStatus.atem || {}).map(([id, s]) => {
                                const ping = devicePings.atem;
                                const pingClass = !ping ? '' : !ping.reachable ? 'ping-lost' : ping.latency_ms > 50 ? 'ping-high' : 'ping-ok';
                                return (
                                    <span key={id} className={`device-badge device-${s.status} ${pingClass}`}
                                        title={ping ? `${ping.latency_ms}ms to ${ping.ip}` : ''}>
                                        {s.status === 'connected' ? '\u25CF' : '\u25CB'} ATEM
                                        {ping && <span className="ping-value">{ping.reachable ? `${ping.latency_ms}ms` : 'LOST'}</span>}
                                    </span>
                                );
                            })}
                            {Object.entries(deviceStatus.cameras || {}).map(([id, s]) => {
                                const ping = devicePings[id];
                                const pingClass = !ping ? '' : !ping.reachable ? 'ping-lost' : ping.latency_ms > 50 ? 'ping-high' : 'ping-ok';
                                return (
                                    <span key={id} className={`device-badge device-${s.status} ${pingClass}`}
                                        title={ping ? `${ping.latency_ms}ms to ${ping.ip}` : ''}>
                                        {s.status === 'connected' ? '\u25CF' : '\u25CB'} {id}
                                        {ping && <span className="ping-value">{ping.reachable ? `${ping.latency_ms}ms` : 'LOST'}</span>}
                                    </span>
                                );
                            })}
                        </div>
                    )}
                    <div className="status-indicator">
                        <span>Status: {status}</span>
                    </div>
                </div>
            </header>
            <main className="dashboard">
                <div className="main-control-panel">
                    <div className="left-panel">
                        <section className="video-section">
                            <h2>Multiview</h2>
                            <div className="multiview-single">
                                <div className="mv-feed mv-feed-full">
                                    {connectedChurch ? (
                                        <VideoPlayer streamUrl={`decklink://multiview`} label="ATEM Multiview" cameraId="decklink-multiview" />
                                    ) : (
                                        <div className="mv-placeholder"><div className="mv-icon">NO SIGNAL</div></div>
                                    )}
                                </div>
                            </div>
                        </section>

                        {connectedChurch && cameras.length > 0 && (
                        <section className="ptz-section">
                            <h2>PTZ</h2>
                            {(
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
                                                    onMove={(moveData) => handlePTZMove(cam.id, moveData)}
                                                    onStop={() => handlePTZStop(cam.id)}
                                                />
                                                <PTZPresets
                                                    cameraId={cam.id}
                                                    onRecall={handlePTZRecallPreset}
                                                    onStore={handlePTZStorePreset}
                                                />
                                            </div>
                                        );
                                    })()}
                                </div>
                            )}
                        </section>
                        )}
                    </div>

                    <div className="right-panel">
                        {connectedChurch && connectedChurch.atem_ip && (
                            <section className="atem-section">
                                <ATEMControl
                                    atemId={connectedChurch.atem_id || 'atem1'}
                                    connected={true}
                                    onCommand={(cmd) => handleATEMCommand(connectedChurch.atem_id || 'atem1', cmd)}
                                    sourceMap={sourceMap}
                                    atemState={atemState}
                                />
                            </section>
                        )}

                        {connectedChurch?.mixer_ip && (
                        <section className="audio-section">
                            {(() => {
                                const allChs = configuredChannels.selectedChannels;
                                const totalPages = Math.ceil(allChs.length / MIXER.KNOBS_PER_PAGE);
                                const safePage = Math.min(knobPage, totalPages - 1);
                                const pageChs = allChs.slice(safePage * MIXER.KNOBS_PER_PAGE, (safePage + 1) * MIXER.KNOBS_PER_PAGE);
                                const needsPaging = totalPages > 1;

                                return (
                                    <>
                                        <div className="audio-section-header">
                                            <h2>Audio{needsPaging ? ` (${safePage + 1}/${totalPages})` : ''}</h2>
                                            <div className="audio-header-controls">
                                                {connectedChurch?.atem_ip && (
                                                    <label className="atem-toggle" title="Auto-mute/unmute mics based on which camera is on program">
                                                        <input
                                                            type="checkbox"
                                                            checked={audioFollowsVideo}
                                                            onChange={(e) => setAudioFollowsVideo(e.target.checked)}
                                                        />
                                                        <span className="atem-toggle-label">AFV</span>
                                                    </label>
                                                )}
                                                {needsPaging && (
                                                    <div className="knob-pager">
                                                        <button
                                                            className="btn-secondary btn-small"
                                                            onClick={() => setKnobPage(p => Math.max(0, p - 1))}
                                                            disabled={safePage === 0}
                                                        >&#9664;</button>
                                                        <button
                                                            className="btn-secondary btn-small"
                                                            onClick={() => setKnobPage(p => Math.min(totalPages - 1, p + 1))}
                                                            disabled={safePage >= totalPages - 1}
                                                        >&#9654;</button>
                                                    </div>
                                                )}
                                                <button
                                                    className="btn-secondary btn-small"
                                                    onClick={() => setIsMixerConfigOpen(true)}
                                                    title="Configure mixer channels"
                                                    disabled={!connectedChurch}
                                                >
                                                    Configure
                                                </button>
                                            </div>
                                        </div>

                                        <div className="knob-bank">
                                            {pageChs.map((ch) => {
                                                const meterData = meterLevels[ch];
                                                const channelName = configuredChannels.channelNames[ch] || `Ch ${ch}`;
                                                return (
                                                    <AudioKnob
                                                        key={ch}
                                                        channelID={ch}
                                                        label={channelName}
                                                        value={faderValues[ch]}
                                                        meterLevel={meterData?.level}
                                                        onSlide={(val) => {
                                                            setFaderValues(prev => ({ ...prev, [ch]: val }));
                                                            handleCommand('AUDIO_FADER', {
                                                                ch: ch,
                                                                val: val,
                                                                mixer_type: connectedChurch.mixer_type || 'behringer'
                                                            });
                                                        }}
                                                    />
                                                );
                                            })}
                                        </div>
                                    </>
                                );
                            })()}
                        </section>
                        )}

                        <section className="scene-section">
                            {connectedChurch ? (
                                <SceneRecall onRecall={handleRecallScene} onStore={handleStoreScene} storedSceneIds={storedSceneIds} sceneLoading={sceneLoading} />
                            ) : (
                                <div className="empty-state">
                                    <div className="empty-title">Scenes unavailable</div>
                                    <div className="empty-subtitle">Connect to store and recall scenes.</div>
                                </div>
                            )}
                        </section>
                    </div>
                </div>
            </main>
            </>
            )}

            {/* Settings Drawer — available from any view */}
            <SystemSetupDrawer
                isOpen={isModalOpen}
                onClose={() => {
                    setIsModalOpen(false);
                    // If we were editing from dashboard, clear temporary connectedChurch
                    if (currentView === VIEW.DASHBOARD && connectedChurch && !connectedChurch._connected) {
                        setConnectedChurch(null);
                    }
                }}
                onConnect={(churchData, response) => {
                    handleConnect(churchData, response);
                    setCurrentView(VIEW.CONTROL);
                }}
                onConnecting={() => setIsConnecting(true)}
                isConnected={!!connectedChurch && currentView === VIEW.CONTROL}
                onLaunchWizard={() => setShowWizard(true)}
            />
            {connectedChurch && (
                <MixerConfigurer
                    isOpen={isMixerConfigOpen}
                    onClose={() => setIsMixerConfigOpen(false)}
                    mixerType={connectedChurch.mixer_type || 'behringer'}
                    onChannelsConfigured={handleChannelsConfigured}
                />
            )}
            <ToastContainer />

            {/* Setup Wizard — overlay on any view */}
            {showWizard && (
                <SetupWizard
                    onComplete={handleWizardComplete}
                    onCancel={() => setShowWizard(false)}
                />
            )}
        </div>
    );
}

// Render the app
const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(<App />);
