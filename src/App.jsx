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
    const [knobPage, setKnobPage] = React.useState(0);
    const [deviceStatus, setDeviceStatus] = React.useState({
        mixer: null,   // { status: 'connected'|'reconnecting'|'disconnected', ip, sim, message }
        atem: {},      // { atem_id: { status, sim } }
        cameras: {},   // { cam_id: { status, sim } }
    });
    const KNOBS_PER_PAGE = 8;

    const handleCommand = async (type, data) => {
        try {
            setStatus('Sending command...');
            const response = await ipcRenderer.invoke('send-command', { type, data });
            if (response.status === 'ok') {
                setStatus(`OK: ${response.message || 'Command sent'}`);
                return response;
            } else {
                setStatus(`Error: ${response.message}`);
                return response;
            }
        } catch (error) {
            setStatus(`Error: ${error.message}`);
            return { status: 'error', message: error.message };
        }
    };

    const handleConnect = (churchData, response) => {
        setConnectedChurch(churchData);
        // Only include cameras that have a real IP configured
        const validCameras = (churchData.cameras || []).filter(c =>
            c.ip && c.ip.trim() !== '' && c.ip.trim() !== '0.0.0.0'
        );
        setCameras(validCameras);
        if (validCameras.length > 0) {
            setSelectedCamera(validCameras[0].id);
        }

        const mixerType = churchData.mixer_type || 'behringer';
        const maxCh = mixerType === 'allenheath' ? 48 : 32;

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
            setStatus('Demo Mode — Virtual Soundcheck');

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

        setStatus(`Connected to ${churchData.name}`);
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

    const handleDisconnect = async () => {
        await handleCommand('DISCONNECT_CHURCH', {});
        setConnectedChurch(null);
        setCameras([]);
        setSelectedCamera(null);
        setFaderValues({});
        setDeviceStatus({ mixer: null, atem: {}, cameras: {} });
        setStatus('Disconnected');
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
        // Capture current fader values from lifted state
        const faders = {};
        configuredChannels.selectedChannels.forEach(ch => {
            if (faderValues[ch] !== undefined) {
                faders[ch] = faderValues[ch];
            }
        });

        // Capture current ATEM state from backend
        let atemState = null;
        if (connectedChurch?.atem_ip) {
            const atemId = connectedChurch.atem_id || 'atem1';
            const resp = await handleCommand('QUERY_ATEM_STATE', { atem_id: atemId });
            if (resp?.status === 'ok' && resp.atem_state?.mes) {
                const me0 = resp.atem_state.mes['0'];
                atemState = {
                    atem_id: atemId,
                    program: me0?.program,
                    preview: me0?.preview,
                    me: 0
                };
            }
        }

        const sceneData = {
            faders,
            mixer_type: connectedChurch?.mixer_type || 'behringer',
            atem: atemState
        };

        await handleCommand('STORE_SCENE', {
            scene_id: sceneId,
            name: `Scene ${sceneId}`,
            scene_data: sceneData
        });
    };

    const handleRecallScene = (sceneId) => {
        handleCommand('RECALL_SCENE', {
            scene_id: sceneId
        });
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
                        setStatus(`Mixer reconnecting: ${statusData.message || '...'}`);
                    } else if (statusData.status === 'connected' && statusData.message) {
                        setStatus(statusData.message);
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

        // Listen for updates from main process
        if (ipcRenderer) {
            ipcRenderer.on('audio-meter-update', handleMeterUpdate);
            ipcRenderer.on('fader-position-update', handleFaderPosition);
            ipcRenderer.on('channel-name-update', handleChannelName);
            ipcRenderer.on('device-status-update', handleDeviceStatus);
            ipcRenderer.on('device-status-update-all', handleDeviceStatusAll);
        }

        return () => {
            if (ipcRenderer) {
                ipcRenderer.removeListener('audio-meter-update', handleMeterUpdate);
                ipcRenderer.removeListener('fader-position-update', handleFaderPosition);
                ipcRenderer.removeListener('channel-name-update', handleChannelName);
                ipcRenderer.removeListener('device-status-update', handleDeviceStatus);
                ipcRenderer.removeListener('device-status-update-all', handleDeviceStatusAll);
            }
        };
    }, []);

    // Build source map from camera configs: [{ atem_input, id, label }, ...]
    const sourceMap = React.useMemo(() => {
        return cameras.map(c => ({
            atem_input: c.atem_input || null,
            id: c.id,
            label: c.id,
            rtsp_url: c.rtsp_url || ''
        })).filter(s => s.atem_input);
    }, [cameras]);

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
        const interval = setInterval(poll, 2000);
        return () => clearInterval(interval);
    }, [connectedChurch?.atem_ip, connectedChurch?.atem_id]);

    // Helper: find which camera is on a given ATEM input
    const cameraForInput = (inputNum) => {
        const mapping = sourceMap.find(s => s.atem_input === inputNum);
        return mapping ? cameras.find(c => c.id === mapping.id) : null;
    };

    const currentProgram = atemState?.mes?.['0']?.program;
    const currentPreview = atemState?.mes?.['0']?.preview;

    // Keyboard Shortcuts
    React.useEffect(() => {
        const handleKeyDown = (e) => {
            // Cmd/Ctrl+K or Cmd/Ctrl+N: Open connection modal
            if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K' || e.key === 'n' || e.key === 'N')) {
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
            if (connectedChurch && selectedCamera && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
                let direction = null;
                if (e.key === 'ArrowLeft') {
                    direction = 'left';
                } else if (e.key === 'ArrowRight') {
                    direction = 'right';
                } else if (e.key === 'ArrowUp') {
                    direction = 'up';
                } else if (e.key === 'ArrowDown') {
                    direction = 'down';
                }

                if (direction) {
                    e.preventDefault();
                    handlePTZMove(selectedCamera, { direction, speed: 5 });
                    setTimeout(() => {
                        handlePTZStop(selectedCamera);
                    }, 200);
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
        };
    }, [isModalOpen, connectedChurch, selectedCamera]);

    return (
        <div className="app">
            <header className="app-header">
                <h1>Production AIO</h1>
                <div className="header-controls">
                    {connectedChurch ? (
                        <>
                            <div className="connection-info">
                                <span className="connected-badge">● Connected</span>
                                <span className="church-name">{connectedChurch.name}</span>
                            </div>
                            <button className="btn-disconnect" onClick={handleDisconnect}>
                                Disconnect
                            </button>
                        </>
                    ) : (
                        <button className="btn-connect" onClick={() => setIsModalOpen(true)}>
                            Connect
                        </button>
                    )}
                    {connectedChurch && (
                        <div className="device-status-bar">
                            {deviceStatus.mixer && (
                                <span className={`device-badge device-${deviceStatus.mixer.status}`}
                                    title={deviceStatus.mixer.message || deviceStatus.mixer.ip || ''}>
                                    {deviceStatus.mixer.status === 'connected' ? '\u25CF' :
                                     deviceStatus.mixer.status === 'reconnecting' ? '\u25CB' : '\u25CB'}
                                    {' '}Mixer
                                </span>
                            )}
                            {Object.entries(deviceStatus.atem || {}).map(([id, s]) => (
                                <span key={id} className={`device-badge device-${s.status}`}>
                                    {s.status === 'connected' ? '\u25CF' : '\u25CB'} ATEM
                                </span>
                            ))}
                            {Object.entries(deviceStatus.cameras || {}).map(([id, s]) => (
                                <span key={id} className={`device-badge device-${s.status}`}>
                                    {s.status === 'connected' ? '\u25CF' : '\u25CB'} {id}
                                </span>
                            ))}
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
                            <div className="multiview-grid">
                                <div className="multiview-program">
                                    <div className="mv-label pgm">PGM{currentProgram ? ` — ${currentProgram}` : ''}</div>
                                    <div className="mv-feed mv-feed-large mv-tally-pgm">
                                        {connectedChurch ? (() => {
                                            const pgmCam = currentProgram ? cameraForInput(currentProgram) : null;
                                            const pgmUrl = pgmCam?.rtsp_url;
                                            return pgmUrl ? (
                                                <VideoPlayer streamUrl={pgmUrl} label="Program" cameraId={pgmCam.id} />
                                            ) : (
                                                <div className="mv-placeholder">
                                                    <div className="mv-icon">{currentProgram ? `INPUT ${currentProgram}` : 'PROGRAM'}</div>
                                                    <div className="mv-sub">{pgmCam ? pgmCam.id : 'ATEM Output'}</div>
                                                </div>
                                            );
                                        })() : (
                                            <div className="mv-placeholder">
                                                <div className="mv-icon">NO SIGNAL</div>
                                            </div>
                                        )}
                                    </div>
                                </div>
                                <div className="multiview-sources">
                                    {connectedChurch ? (
                                        cameras.map((camera, idx) => {
                                            const isOnProgram = camera.atem_input && camera.atem_input === currentProgram;
                                            const isOnPreview = camera.atem_input && camera.atem_input === currentPreview;
                                            const tallyClass = isOnProgram ? 'mv-tally-pgm' : isOnPreview ? 'mv-tally-pvw' : '';
                                            return (
                                                <div key={idx}
                                                    className={`mv-source ${selectedCamera === camera.id ? 'selected' : ''} ${tallyClass}`}
                                                    onClick={() => {
                                                        setSelectedCamera(camera.id);
                                                        // Click camera tile → set ATEM preview
                                                        if (camera.atem_input && connectedChurch?.atem_ip) {
                                                            handleATEMCommand(connectedChurch.atem_id || 'atem1', {
                                                                command: 'preview', input: camera.atem_input, me: 0
                                                            });
                                                        }
                                                    }}>
                                                    <div className="mv-label src">
                                                        {camera.id.toUpperCase()}
                                                        {camera.atem_input ? <span className="mv-input-num">{camera.atem_input}</span> : null}
                                                    </div>
                                                    <div className="mv-feed">
                                                        {camera.rtsp_url ? (
                                                            <VideoPlayer streamUrl={camera.rtsp_url} label={camera.id} cameraId={camera.id} />
                                                        ) : (
                                                            <div className="mv-placeholder">
                                                                <div className="mv-icon">CAM {idx + 1}</div>
                                                            </div>
                                                        )}
                                                    </div>
                                                </div>
                                            );
                                        })
                                    ) : (
                                        <>
                                            <div className="mv-source">
                                                <div className="mv-label src">CAM 1</div>
                                                <div className="mv-feed"><div className="mv-placeholder"><div className="mv-icon">--</div></div></div>
                                            </div>
                                            <div className="mv-source">
                                                <div className="mv-label src">CAM 2</div>
                                                <div className="mv-feed"><div className="mv-placeholder"><div className="mv-icon">--</div></div></div>
                                            </div>
                                        </>
                                    )}
                                    <div className={`mv-source ${currentPreview ? 'mv-tally-pvw' : ''}`}>
                                        <div className="mv-label pvw">PVW{currentPreview ? ` — ${currentPreview}` : ''}</div>
                                        <div className="mv-feed">
                                            {connectedChurch ? (() => {
                                                const pvwCam = currentPreview ? cameraForInput(currentPreview) : null;
                                                const pvwUrl = pvwCam?.rtsp_url;
                                                return pvwUrl ? (
                                                    <VideoPlayer streamUrl={pvwUrl} label="Preview" cameraId={pvwCam.id} />
                                                ) : (
                                                    <div className="mv-placeholder">
                                                        <div className="mv-icon">{currentPreview ? `INPUT ${currentPreview}` : 'PREVIEW'}</div>
                                                    </div>
                                                );
                                            })() : (
                                                <div className="mv-placeholder">
                                                    <div className="mv-icon">PREVIEW</div>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </section>

                        <section className="ptz-section">
                            <h2>PTZ</h2>
                            {connectedChurch ? (
                                <div className="ptz-controls-compact">
                                    {cameras.map((camera, idx) => (
                                        <div key={idx} className="ptz-control-group">
                                            <PTZJoystick
                                                cameraId={camera.id}
                                                onMove={(moveData) => handlePTZMove(camera.id, moveData)}
                                                onStop={() => handlePTZStop(camera.id)}
                                            />
                                            <PTZPresets
                                                cameraId={camera.id}
                                                onRecall={handlePTZRecallPreset}
                                                onStore={handlePTZStorePreset}
                                            />
                                        </div>
                                    ))}
                                </div>
                            ) : (
                                <div className="empty-state">
                                    <div className="empty-title">Not connected</div>
                                    <div className="empty-subtitle">Connect to enable PTZ control.</div>
                                </div>
                            )}
                        </section>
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

                        <section className="audio-section">
                            {(() => {
                                const allChs = configuredChannels.selectedChannels;
                                const totalPages = Math.ceil(allChs.length / KNOBS_PER_PAGE);
                                const safePage = Math.min(knobPage, totalPages - 1);
                                const pageChs = allChs.slice(safePage * KNOBS_PER_PAGE, (safePage + 1) * KNOBS_PER_PAGE);
                                const needsPaging = totalPages > 1;

                                return (
                                    <>
                                        <div className="audio-section-header">
                                            <h2>Audio{needsPaging ? ` (${safePage + 1}/${totalPages})` : ''}</h2>
                                            <div className="audio-header-controls">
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

                                        {connectedChurch ? (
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
                                        ) : (
                                            <div className="empty-state">
                                                <div className="empty-title">Not connected</div>
                                                <div className="empty-subtitle">Connect to control audio.</div>
                                            </div>
                                        )}
                                    </>
                                );
                            })()}
                        </section>

                        <section className="scene-section">
                            {connectedChurch ? (
                                <SceneRecall onRecall={handleRecallScene} onStore={handleStoreScene} />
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

            <SystemSetupDrawer
                isOpen={isModalOpen}
                onClose={() => setIsModalOpen(false)}
                onConnect={handleConnect}
                isConnected={!!connectedChurch}
            />
            {connectedChurch && (
                <MixerConfigurer 
                    isOpen={isMixerConfigOpen} 
                    onClose={() => setIsMixerConfigOpen(false)}
                    mixerType={connectedChurch.mixer_type || 'behringer'}
                    onChannelsConfigured={handleChannelsConfigured}
                />
            )}
        </div>
    );
}

// Render the app
const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(<App />);
