const { ipcRenderer } = require('electron');

// AudioFader Component - controlled by parent so fader state is accessible for scenes
function AudioFader({ channelID, label, value, onSlide, meterLevel, meterPeak }) {
    const displayValue = value ?? 0.75;

    const handleChange = (e) => {
        const newValue = parseFloat(e.target.value);
        if (onSlide) {
            onSlide(newValue);
        }
    };

    // Convert linear value (0-1) to dB for display
    const dbValue = displayValue > 0 ? (20 * Math.log10(displayValue)).toFixed(1) : '-∞';

    // Convert meter level (0-1 linear) to dB for AudioMeter
    // AudioMeter expects -60 to 0 dB range
    const meterLevelDb = meterLevel !== undefined
        ? (meterLevel > 0 ? 20 * Math.log10(meterLevel) : -60)
        : (displayValue > 0 ? 20 * Math.log10(displayValue) : -60);
    const meterPeakDb = meterPeak !== undefined
        ? (meterPeak > 0 ? 20 * Math.log10(meterPeak) : -60)
        : meterLevelDb + 3;

    return (
        <div className="audio-fader">
            <div className="fader-label">{label}</div>
            <div className="fader-container">
                <div className="fader-with-meter">
                    {typeof AudioMeter !== 'undefined' ? (
                        <AudioMeter
                            channelID={channelID}
                            label=""
                            level={meterLevelDb}
                            peak={meterPeakDb}
                        />
                    ) : null}
                    <input
                        type="range"
                        min="0"
                        max="1"
                        step="0.01"
                        value={displayValue}
                        onChange={handleChange}
                        className="fader-slider"
                        orient="vertical"
                        data-channel={channelID}
                        tabIndex={0}
                    />
                </div>
                <div className="fader-value">
                    <div className="db-value">{dbValue} dB</div>
                    <div className="percent-value">{(displayValue * 100).toFixed(0)}%</div>
                </div>
            </div>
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
        setCameras(churchData.cameras || []);
        if (churchData.cameras && churchData.cameras.length > 0) {
            setSelectedCamera(churchData.cameras[0].id);
        }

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
                mixer_type: 'behringer', max_channels: 32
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
                mixer_type: churchData.mixer_type || 'behringer',
                max_channels: 32
            }).then((resp) => {
                if (resp && resp.status === 'ok' && Array.isArray(resp.channels)) {
                    setConfiguredChannels(prev => ({
                        ...prev,
                        channelNames: resp.channels.reduce((acc, ch) => {
                            acc[ch.channel] = ch.name;
                            return acc;
                        }, { ...(prev.channelNames || {}) })
                    }));
                }
            }).catch(() => {});
        }

        setStatus(`Connected to ${churchData.name}`);
    };

    const handleChannelsConfigured = (config) => {
        setConfiguredChannels(config);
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

        // Listen for updates from main process
        if (ipcRenderer) {
            ipcRenderer.on('audio-meter-update', handleMeterUpdate);
            ipcRenderer.on('fader-position-update', handleFaderPosition);
            ipcRenderer.on('channel-name-update', handleChannelName);
        }

        return () => {
            if (ipcRenderer) {
                ipcRenderer.removeListener('audio-meter-update', handleMeterUpdate);
                ipcRenderer.removeListener('fader-position-update', handleFaderPosition);
                ipcRenderer.removeListener('channel-name-update', handleChannelName);
            }
        };
    }, []);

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
            
            // Number keys 1-8: Quick fader control (when connected)
            if (connectedChurch && e.key >= '1' && e.key <= '8' && !e.metaKey && !e.ctrlKey && !e.altKey) {
                const channel = parseInt(e.key);
                // Focus the fader (could be enhanced to actually control it)
                const faderElement = document.querySelector(`[data-channel="${channel}"]`);
                if (faderElement) {
                    faderElement.focus();
                }
            }
            
            // Arrow keys for PTZ control (when connected and camera selected)
            if (connectedChurch && selectedCamera && !e.metaKey && !e.ctrlKey && !e.altKey) {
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
                    // Stop after a short delay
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
                    <div className="status-indicator">
                        <span>Status: {status}</span>
                    </div>
                </div>
            </header>
            <main className="dashboard">
                <div className="main-control-panel">
                    <div className="left-panel">
                        <section className="video-section">
                            <h2>Video</h2>
                            <div className="video-grid-compact">
                                {connectedChurch ? (
                                    cameras.map((camera, idx) => (
                                        <VideoPlayer
                                            key={idx}
                                            cameraId={camera.id}
                                            label={camera.id}
                                            streamUrl={camera.stream_url || `rtsp://${camera.ip}/stream`}
                                        />
                                    ))
                                ) : (
                                    <>
                                        <VideoPlayer cameraId="cam1" label="Camera 1" streamUrl="" />
                                        <VideoPlayer cameraId="cam2" label="Camera 2" streamUrl="" />
                                    </>
                                )}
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
                                />
                            </section>
                        )}

                        <section className="audio-section">
                            <div className="audio-section-header">
                                <h2>Audio</h2>
                                <button
                                    className="btn-secondary btn-small"
                                    onClick={() => setIsMixerConfigOpen(true)}
                                    title="Configure mixer channels"
                                    disabled={!connectedChurch}
                                >
                                    Configure
                                </button>
                            </div>

                            {connectedChurch ? (
                                <div className="fader-bank-compact">
                                    {configuredChannels.selectedChannels.map((ch) => {
                                        const meterData = meterLevels[ch];
                                        const channelName = configuredChannels.channelNames[ch] || `Ch ${ch}`;
                                        return (
                                            <AudioFader
                                                key={ch}
                                                channelID={ch}
                                                label={channelName}
                                                value={faderValues[ch]}
                                                meterLevel={meterData?.level}
                                                meterPeak={meterData?.peak}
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
