const { ipcRenderer } = require('electron');

const DEVICE_TYPES = [
    { key: 'atem', label: 'Video Switcher', icon: 'ATEM' },
    { key: 'cameras', label: 'PTZ Cameras', icon: 'PTZ' },
    { key: 'decklink', label: 'Video Capture', icon: 'SDI' },
    { key: 'mixer', label: 'Audio Mixer', icon: 'MIX' }
];

const DEFAULT_DECKLINK = {
    enabled: false,
    device: 'DeckLink Duo 2',
    inputs: [
        { index: 0, label: 'PTZ 1', type: 'camera_iso' },
        { index: 1, label: 'PTZ 2', type: 'camera_iso' },
        { index: 2, label: 'Multiview', type: 'multiview' },
        { index: 3, label: 'Program', type: 'program' }
    ],
    outputs: [
        { index: 0, label: 'Program Return', type: 'program_return' },
        { index: 1, label: 'Preview Return', type: 'preview_return' },
        { index: 2, label: 'Aux 1', type: 'aux' },
        { index: 3, label: 'Aux 2', type: 'aux' }
    ]
};

// Capture device card with auto-detection
function CaptureDeviceCard({ formData, setFormData, expanded, onToggle, onRemove, summary }) {
    const [detectedDevices, setDetectedDevices] = React.useState([]);
    const [scanning, setScanning] = React.useState(false);

    const scanDevices = async () => {
        setScanning(true);
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'LIST_CAPTURE_DEVICES', data: {}
            });
            if (response.status === 'ok' && response.devices) {
                setDetectedDevices(response.devices);
            }
        } catch (e) {
            console.error('Device scan failed:', e);
        } finally {
            setScanning(false);
        }
    };

    const selectDetectedDevice = (dev) => {
        setFormData(prev => ({
            ...prev,
            decklink: {
                ...prev.decklink,
                device: dev.path || dev.name,
                backend: dev.backend
            }
        }));
    };

    const backend = formData.decklink?.backend || 'auto';
    const isGeneric = backend === 'v4l2' || backend === 'dshow' || backend === 'avfound';

    return (
        <div className={`device-card ${expanded ? 'expanded' : ''}`}>
            <div className="device-card-header" onClick={onToggle}>
                <span className="device-card-icon">CAP</span>
                <div className="device-card-info">
                    <div className="device-card-title">Video Capture</div>
                    {!expanded && <div className="device-card-summary">{summary}</div>}
                </div>
                <button className="btn-remove" onClick={(e) => { e.stopPropagation(); onRemove(); }} type="button">&times;</button>
            </div>
            {expanded && (
                <div className="device-card-body">
                    <div className="form-group">
                        <label>Capture Backend</label>
                        <select
                            value={backend}
                            onChange={(e) => setFormData(prev => ({
                                ...prev,
                                decklink: { ...prev.decklink, backend: e.target.value }
                            }))}
                        >
                            <option value="auto">Auto-detect</option>
                            <option value="decklink">Blackmagic DeckLink (SDI)</option>
                            <option value="v4l2">USB/PCIe Capture (V4L2)</option>
                            <option value="dshow">DirectShow (Windows)</option>
                            <option value="avfound">AVFoundation (macOS)</option>
                        </select>
                    </div>

                    <div className="form-group">
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <label>Device</label>
                            <button className="btn-secondary btn-small" onClick={scanDevices} disabled={scanning} type="button">
                                {scanning ? 'Scanning...' : 'Detect'}
                            </button>
                        </div>
                        {detectedDevices.length > 0 ? (
                            <select
                                value={formData.decklink?.device || ''}
                                onChange={(e) => {
                                    const dev = detectedDevices.find(d => (d.path || d.name) === e.target.value);
                                    if (dev) selectDetectedDevice(dev);
                                    else setFormData(prev => ({
                                        ...prev,
                                        decklink: { ...prev.decklink, device: e.target.value }
                                    }));
                                }}
                            >
                                <option value="">Select a device...</option>
                                {detectedDevices.map((dev, i) => (
                                    <option key={i} value={dev.path || dev.name}>
                                        {dev.name} ({dev.backend})
                                    </option>
                                ))}
                            </select>
                        ) : (
                            <input
                                type="text"
                                value={formData.decklink?.device || ''}
                                onChange={(e) => setFormData(prev => ({
                                    ...prev,
                                    decklink: { ...prev.decklink, device: e.target.value }
                                }))}
                                placeholder={isGeneric ? '/dev/video0' : DEFAULT_DECKLINK.device}
                            />
                        )}
                    </div>

                    <div className="decklink-inputs">
                        {(formData.decklink?.inputs || []).map((input, idx) => (
                            <div key={idx} className="decklink-input-row">
                                <span className="decklink-input-idx">{isGeneric ? `IN ${input.index + 1}` : `SDI ${input.index + 1}`}</span>
                                <input
                                    type="text"
                                    placeholder="Label"
                                    value={input.label}
                                    onChange={(e) => {
                                        const inputs = [...formData.decklink.inputs];
                                        inputs[idx] = { ...inputs[idx], label: e.target.value };
                                        setFormData(prev => ({
                                            ...prev,
                                            decklink: { ...prev.decklink, inputs }
                                        }));
                                    }}
                                />
                                <select
                                    value={input.type}
                                    onChange={(e) => {
                                        const inputs = [...formData.decklink.inputs];
                                        inputs[idx] = { ...inputs[idx], type: e.target.value };
                                        setFormData(prev => ({
                                            ...prev,
                                            decklink: { ...prev.decklink, inputs }
                                        }));
                                    }}
                                >
                                    <option value="camera_iso">Camera ISO</option>
                                    <option value="multiview">Multiview</option>
                                    <option value="program">Program</option>
                                </select>
                            </div>
                        ))}
                    </div>
                    {/* Output assignment */}
                    {!isGeneric && (
                        <>
                            <div className="decklink-section-label" style={{ marginTop: '10px', fontSize: '10px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                                Outputs
                            </div>
                            <div className="decklink-inputs">
                                {(formData.decklink?.outputs || DEFAULT_DECKLINK.outputs).map((output, idx) => (
                                    <div key={idx} className="decklink-input-row">
                                        <span className="decklink-input-idx">OUT {output.index + 1}</span>
                                        <input
                                            type="text"
                                            placeholder="Label"
                                            value={output.label}
                                            onChange={(e) => {
                                                const outputs = [...(formData.decklink?.outputs || DEFAULT_DECKLINK.outputs)];
                                                outputs[idx] = { ...outputs[idx], label: e.target.value };
                                                setFormData(prev => ({
                                                    ...prev,
                                                    decklink: { ...prev.decklink, outputs }
                                                }));
                                            }}
                                        />
                                        <select
                                            value={output.type}
                                            onChange={(e) => {
                                                const outputs = [...(formData.decklink?.outputs || DEFAULT_DECKLINK.outputs)];
                                                outputs[idx] = { ...outputs[idx], type: e.target.value };
                                                setFormData(prev => ({
                                                    ...prev,
                                                    decklink: { ...prev.decklink, outputs }
                                                }));
                                            }}
                                        >
                                            <option value="program_return">Program Return</option>
                                            <option value="preview_return">Preview Return</option>
                                            <option value="aux">Aux</option>
                                            <option value="clean_feed">Clean Feed</option>
                                            <option value="disabled">Disabled</option>
                                        </select>
                                    </div>
                                ))}
                            </div>
                        </>
                    )}

                    <div className="drawer-hint" style={{ marginTop: '6px' }}>
                        {isGeneric
                            ? 'USB/PCIe capture cards show up as video devices. Click Detect to find them.'
                            : 'Assign SDI inputs and outputs to route video through DeckLink.'}
                    </div>
                </div>
            )}
        </div>
    );
}

function SystemSetupDrawer({ isOpen, onClose, onConnect, onConnecting, isConnected, onLaunchWizard, editProfile }) {
    const { MODE, RELAY } = PAIO;
    const [profiles, setProfiles] = React.useState([]);
    const [selectedProfile, setSelectedProfile] = React.useState(null);
    const [formData, setFormData] = React.useState({
        name: '',
        cameras: [],
        atem_ip: '',
        atem_id: 'atem1',
        decklink: { ...DEFAULT_DECKLINK },
        mixer_ip: '',
        mixer_type: 'behringer',
        mixer_bus: '',
        mixer_show_main: false
    });
    const [visibleSections, setVisibleSections] = React.useState({
        atem: false, cameras: false, decklink: false, mixer: false
    });
    const [expandedSection, setExpandedSection] = React.useState(null);
    const [showAddDevice, setShowAddDevice] = React.useState(false);
    const [loading, setLoading] = React.useState(false);
    const [showNetworkSelector, setShowNetworkSelector] = React.useState(false);
    const [selectedNetworkInterface, setSelectedNetworkInterface] = React.useState(null);
    const [connectionMode, setConnectionMode] = React.useState(MODE.LOCAL);
    const [bridgeUrl, setBridgeUrl] = React.useState('');
    const [bridgeToken, setBridgeToken] = React.useState('');
    const [joinCode, setJoinCode] = React.useState('');
    const [joinError, setJoinError] = React.useState('');


    React.useEffect(() => {
        if (isOpen) {
            setLoading(false);
            loadProfiles().then(() => {
                // Auto-select profile if opened from Edit button
                if (editProfile) {
                    handleProfileSelect(editProfile);
                }
            });
        }
    }, [isOpen]);

    const loadProfiles = async () => {
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'LOAD_PROFILES', data: {}
            });
            if (response.status === 'ok' && response.profiles) {
                setProfiles(response.profiles);
            }
        } catch (error) {
            console.error('Failed to load profiles:', error);
        }
    };

    const handleProfileSelect = (profile) => {
        setSelectedProfile(profile);
        setFormData({
            name: profile.name || '',
            persistent_id: profile.persistent_id || undefined,
            cameras: (profile.cameras || []).map(c => ({
                ...c,
                atem_input: c.atem_input || '',
            })),
            atem_ip: profile.atem_ip || '',
            atem_id: profile.atem_id || 'atem1',
            decklink: profile.decklink || { ...DEFAULT_DECKLINK },
            mixer_ip: profile.mixer_ip || '',
            mixer_type: profile.mixer_type || 'behringer',
            mixer_bus: profile.mixer_bus || '',
            mixer_show_main: profile.mixer_show_main || false
        });
        setVisibleSections({
            atem: !!profile.atem_ip,
            cameras: (profile.cameras || []).length > 0,
            decklink: !!profile.decklink?.enabled,
            mixer: !!profile.mixer_ip
        });
        setExpandedSection(null);
        setShowAddDevice(false);
        if (profile.network_interface) {
            setSelectedNetworkInterface(profile.network_interface);
        }
    };

    const handleNewProject = () => {
        setSelectedProfile(null);
        setFormData({
            name: '',
            cameras: [],
            atem_ip: '', atem_id: 'atem1',
            decklink: { ...DEFAULT_DECKLINK },
            mixer_ip: '', mixer_type: 'behringer', mixer_bus: '', mixer_show_main: false
        });
        setVisibleSections({ atem: false, cameras: false, decklink: false, mixer: false });
        setExpandedSection(null);
        setShowAddDevice(false);
        setSelectedNetworkInterface(null);
    };

    const handleInputChange = (field, value) => {
        setFormData(prev => ({ ...prev, [field]: value }));
    };

    const handleCameraChange = (index, field, value) => {
        setFormData(prev => {
            const cameras = [...prev.cameras];
            cameras[index] = { ...cameras[index], [field]: value };
            return { ...prev, cameras };
        });
    };

    const addCamera = () => {
        setFormData(prev => ({
            ...prev,
            cameras: [...prev.cameras, { id: `cam${prev.cameras.length + 1}`, ip: '', port: 52381, atem_input: '' }]
        }));
    };

    const removeCamera = (index) => {
        setFormData(prev => {
            const cameras = prev.cameras.filter((_, i) => i !== index);
            return { ...prev, cameras };
        });
    };

    const handleAddDevice = (deviceType) => {
        setVisibleSections(prev => ({ ...prev, [deviceType]: true }));
        setExpandedSection(deviceType);
        setShowAddDevice(false);
        if (deviceType === 'cameras' && formData.cameras.length === 0) {
            setFormData(prev => ({
                ...prev,
                cameras: [{ id: 'cam1', ip: '', port: 52381, atem_input: '' }]
            }));
        }
        if (deviceType === 'decklink') {
            setFormData(prev => ({
                ...prev,
                decklink: { ...prev.decklink, enabled: true }
            }));
        }
    };

    const handleRemoveDevice = (deviceType) => {
        setVisibleSections(prev => ({ ...prev, [deviceType]: false }));
        if (expandedSection === deviceType) setExpandedSection(null);
        if (deviceType === 'atem') {
            setFormData(prev => ({ ...prev, atem_ip: '', atem_id: 'atem1' }));
        } else if (deviceType === 'cameras') {
            setFormData(prev => ({ ...prev, cameras: [] }));
        } else if (deviceType === 'decklink') {
            setFormData(prev => ({
                ...prev,
                decklink: { ...prev.decklink, enabled: false }
            }));
        } else if (deviceType === 'mixer') {
            setFormData(prev => ({ ...prev, mixer_ip: '', mixer_type: 'behringer', mixer_bus: '', mixer_show_main: false }));
        }
    };

    const toggleSection = (section) => {
        setExpandedSection(prev => prev === section ? null : section);
    };

    const handleSave = async () => {
        if (!formData.name) {
            toast.warning('Missing Name', 'Enter a project name before saving');
            return;
        }
        setLoading(true);
        try {
            const profileData = {
                ...formData,
                network_interface: selectedNetworkInterface,
                // Carry forward persistent_id so backend can match by ID (not just name)
                persistent_id: selectedProfile?.persistent_id || formData.persistent_id || undefined,
                last_used: new Date().toISOString(),
            };
            const response = await ipcRenderer.invoke('send-command', {
                type: 'SAVE_PROFILE',
                data: { profile: profileData }
            });
            if (response.status === 'ok') {
                await loadProfiles();
                // Update selectedProfile to reflect saved state
                setSelectedProfile(profileData);
                toast.success('Saved', `${formData.name} saved`);
            } else {
                toast.error('Save Failed', response.message || 'Could not save the project');
            }
        } catch (error) {
            toast.error('Save Failed', 'Could not communicate with the backend');
        } finally {
            setLoading(false);
        }
    };

    const handleConnect = async () => {
        setLoading(true);
        if (onConnecting) onConnecting();
        try {
            if (connectionMode === MODE.RELAY) {
                // Connect via relay server using join code
                if (!joinCode.trim()) {
                    setJoinError('Enter the join code from your production team');
                    setLoading(false);
                    return;
                }
                setJoinError('');
                const relayResp = await ipcRenderer.invoke('connect-relay', {
                    relayUrl: RELAY.URL,
                    joinCode: joinCode.trim().toUpperCase(),
                    operatorName: formData.name || 'Remote Operator',
                });

                if (relayResp.status === 'ok') {
                    const connectionData = {
                        ...formData,
                        _remote: true,
                        _relay: true,
                        _bridge_id: relayResp.bridgeId,
                        _bridge_name: relayResp.bridgeName,
                    };
                    const response = await ipcRenderer.invoke('send-command', {
                        type: 'CONNECT_CHURCH',
                        data: connectionData
                    });
                    if (response.status === 'ok') {
                        if (onConnect) onConnect(connectionData, response);
                        onClose();
                    } else {
                        toast.error('Connection Failed', response.message || 'Could not connect to the remote bridge');
                    }
                } else {
                    setJoinError(relayResp.message || 'Invalid join code or bridge offline');
                }

            } else if (connectionMode === MODE.REMOTE) {
                // Connect via direct WebSocket bridge
                if (!bridgeUrl) {
                    toast.warning('Missing URL', 'Enter the bridge URL to connect');
                    setLoading(false);
                    return;
                }
                const wsUrl = bridgeUrl.startsWith('ws') ? bridgeUrl : `ws://${bridgeUrl}`;
                const bridgeResp = await ipcRenderer.invoke('connect-remote-bridge', {
                    url: wsUrl,
                    authToken: bridgeToken || null
                });
                if (bridgeResp.status === 'ok') {
                    const connectionData = {
                        ...formData,
                        network_interface: selectedNetworkInterface,
                        _remote: true,
                        _bridge_url: wsUrl
                    };
                    const response = await ipcRenderer.invoke('send-command', {
                        type: 'CONNECT_CHURCH',
                        data: connectionData
                    });
                    if (response.status === 'ok') {
                        if (onConnect) onConnect(connectionData, response);
                        onClose();
                    } else {
                        toast.error('Connection Failed', response.message || 'Could not connect to the remote bridge');
                    }
                } else {
                    toast.error('Bridge Unreachable', bridgeResp.message || 'Could not reach the bridge server');
                }
            } else {
                // Local connection (original flow)
                const connectionData = {
                    ...formData,
                    network_interface: selectedNetworkInterface
                };
                const response = await ipcRenderer.invoke('send-command', {
                    type: 'CONNECT_CHURCH',
                    data: connectionData
                });
                if (response.status === 'ok') {
                    if (onConnect) onConnect(connectionData, response);
                    onClose();
                } else {
                    toast.error('Connection Failed', response.message || 'Could not connect to the hardware');
                }
            }
        } catch (error) {
            toast.error('Connection Error', 'Could not communicate with the backend');
        } finally {
            setLoading(false);
        }
    };

    const handleDemoMode = async () => {
        setLoading(true);
        const demoData = {
            name: 'Demo Project',
            cameras: [
                { id: 'cam1', ip: 'SIM', port: 52381, atem_input: 1 },
                { id: 'cam2', ip: 'SIM', port: 52381, atem_input: 2 }
            ],
            atem_ip: 'SIM',
            atem_id: 'atem1',
            mixer_ip: 'SIM',
            mixer_type: 'behringer',
            mixer_bus: '',
            mixer_show_main: true,
            _demo: true
        };
        // Wait for backend to fully initialize simulators before switching to control view
        let response = { status: 'ok' };
        try {
            response = await ipcRenderer.invoke('send-command', {
                type: 'CONNECT_CHURCH', data: demoData
            });
        } catch (e) {
            // Backend not ready — still enter demo mode with default state
        }
        if (onConnect) onConnect(demoData, response);
        onClose();
        setLoading(false);
    };

    // Determine which device types can still be added
    const availableDeviceTypes = DEVICE_TYPES.filter(dt => !visibleSections[dt.key]);
    const hasAnyDevice = Object.values(visibleSections).some(Boolean);

    // Summary helpers
    const atemSummary = () => {
        if (!formData.atem_ip) return 'Not configured';
        return formData.atem_ip;
    };

    const camerasSummary = () => {
        const count = formData.cameras.length;
        if (count === 0) return 'No cameras';
        const names = formData.cameras.map(c => c.id).join(', ');
        return `${count} camera${count > 1 ? 's' : ''} \u2022 ${names}`;
    };

    const decklinkSummary = () => {
        return formData.decklink?.device || DEFAULT_DECKLINK.device;
    };

    const mixerSummary = () => {
        if (!formData.mixer_ip) return 'Not configured';
        const bus = formData.mixer_bus ? ` \u2022 Bus ${formData.mixer_bus}` : ' \u2022 Main';
        return `${formData.mixer_ip}${bus}`;
    };

    if (!isOpen) return null;

    return (
        <>
            <div className="drawer-scrim" onClick={onClose} />
            <div className="drawer" role="dialog" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
                <div className="drawer-header">
                    <div className="drawer-title">Settings</div>
                    <button className="drawer-close" onClick={onClose} type="button">&times;</button>
                </div>

                <div className="drawer-body">
                    <div className="drawer-left">
                        <div className="drawer-section-title">Projects</div>
                        <div className="drawer-list">
                            {profiles.length === 0 ? (
                                <div className="drawer-empty">No saved projects</div>
                            ) : (
                                profiles.map((profile, idx) => (
                                    <button
                                        key={idx}
                                        type="button"
                                        className={`drawer-list-item ${selectedProfile?.name === profile.name ? 'selected' : ''}`}
                                        onClick={() => handleProfileSelect(profile)}
                                    >
                                        <div className="drawer-list-name">{profile.name}</div>
                                        <div className="drawer-list-sub">
                                            {profile.atem_ip ? 'ATEM' : ''}
                                            {profile.cameras?.length ? `${profile.atem_ip ? ' \u2022 ' : ''}${profile.cameras.length} cam` : ''}
                                            {profile.mixer_ip ? `${(profile.atem_ip || profile.cameras?.length) ? ' \u2022 ' : ''}Mixer` : ''}
                                        </div>
                                    </button>
                                ))
                            )}
                        </div>

                        <div className="drawer-left-actions">
                            {onLaunchWizard ? (
                                <button className="btn-secondary btn-small btn-wizard-launch" onClick={() => { onClose(); onLaunchWizard(); }} type="button">
                                    + New Project
                                </button>
                            ) : (
                                <button className="btn-secondary btn-small" onClick={handleNewProject} type="button">
                                    New
                                </button>
                            )}
                            <button className="btn-secondary btn-small" onClick={handleSave} disabled={loading || !formData.name} type="button">
                                Save
                            </button>
                        </div>
                    </div>

                    <div className="drawer-right">
                        {/* Project Name */}
                        <div className="form-group">
                            <label>Project Name</label>
                            <input
                                type="text"
                                value={formData.name}
                                onChange={(e) => handleInputChange('name', e.target.value)}
                                placeholder="Sunday Service"
                            />
                        </div>

                        {/* Connection Mode */}
                        <div className="connection-mode-toggle">
                            <button
                                className={`mode-btn ${connectionMode === MODE.LOCAL ? 'active' : ''}`}
                                onClick={() => setConnectionMode(MODE.LOCAL)}
                                type="button"
                            >
                                Local
                            </button>
                            <button
                                className={`mode-btn ${connectionMode === MODE.RELAY ? 'active' : ''}`}
                                onClick={() => setConnectionMode(MODE.RELAY)}
                                type="button"
                            >
                                Cloud Relay
                            </button>
                            <button
                                className={`mode-btn ${connectionMode === MODE.REMOTE ? 'active' : ''}`}
                                onClick={() => setConnectionMode(MODE.REMOTE)}
                                type="button"
                            >
                                Direct Bridge
                            </button>
                        </div>

                        {connectionMode === MODE.RELAY && (
                            <div className="remote-bridge-config">
                                <div className="form-group">
                                    <label>Join Code</label>
                                    <input
                                        type="text"
                                        value={joinCode}
                                        onChange={(e) => { setJoinCode(e.target.value.toUpperCase()); setJoinError(''); }}
                                        placeholder="GRACE-7X4K"
                                        style={{ fontFamily: 'monospace', fontSize: '16px', letterSpacing: '2px', textTransform: 'uppercase' }}
                                        maxLength={12}
                                        autoComplete="off"
                                        spellCheck={false}
                                    />
                                </div>
                                {joinError && (
                                    <div className="drawer-hint" style={{ color: '#ef4444' }}>{joinError}</div>
                                )}
                                <div className="drawer-hint">
                                    Get the join code from your church production team. It connects you
                                    through bridge.productionaio.com &mdash; no setup needed.
                                </div>
                            </div>
                        )}

                        {connectionMode === MODE.REMOTE && (
                            <div className="remote-bridge-config">
                                <div className="form-group">
                                    <label>Bridge URL</label>
                                    <input
                                        type="text"
                                        value={bridgeUrl}
                                        onChange={(e) => setBridgeUrl(e.target.value)}
                                        placeholder="192.168.1.10:8765"
                                    />
                                </div>
                                <div className="form-group">
                                    <label>Auth Token <span className="form-hint-inline">optional</span></label>
                                    <input
                                        type="password"
                                        value={bridgeToken}
                                        onChange={(e) => setBridgeToken(e.target.value)}
                                        placeholder="Leave blank if none"
                                    />
                                </div>
                                <div className="drawer-hint">
                                    Direct connection to a bridge on your LAN. Requires the bridge IP/port
                                    to be reachable from this machine.
                                </div>
                            </div>
                        )}

                        {/* Network (local mode only) */}
                        {connectionMode === MODE.LOCAL && (
                        <div className="network-selector-section">
                            <div className="network-selector-header">
                                <label>Network Interface</label>
                                <button
                                    className="btn-network-select"
                                    onClick={() => setShowNetworkSelector(true)}
                                    type="button"
                                >
                                    Select
                                </button>
                            </div>
                            {selectedNetworkInterface ? (
                                <div className="selected-network-info">
                                    <span className="network-name">{selectedNetworkInterface.name}</span>
                                    <span className="network-ip">
                                        {selectedNetworkInterface.addresses?.[0]?.address || 'No IP'}
                                    </span>
                                </div>
                            ) : (
                                <div className="drawer-hint">Select the NIC connected to your production network.</div>
                            )}
                        </div>
                        )}

                        {connectionMode === MODE.LOCAL && (<>
                        {/* Devices */}
                        <div className="drawer-section-title" style={{ marginTop: '12px' }}>Devices</div>

                        {/* ATEM Card */}
                        {visibleSections.atem && (
                            <div className={`device-card ${expandedSection === 'atem' ? 'expanded' : ''}`}>
                                <div className="device-card-header" onClick={() => toggleSection('atem')}>
                                    <span className="device-card-icon">ATEM</span>
                                    <div className="device-card-info">
                                        <div className="device-card-title">Video Switcher</div>
                                        {expandedSection !== 'atem' && <div className="device-card-summary">{atemSummary()}</div>}
                                    </div>
                                    <button className="btn-remove" onClick={(e) => { e.stopPropagation(); handleRemoveDevice('atem'); }} type="button">&times;</button>
                                </div>
                                {expandedSection === 'atem' && (
                                    <div className="device-card-body">
                                        <div className="form-group">
                                            <label>ATEM IP Address</label>
                                            <input type="text" value={formData.atem_ip} onChange={(e) => handleInputChange('atem_ip', e.target.value)} placeholder="192.168.1.200" />
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* PTZ Cameras Card */}
                        {visibleSections.cameras && (
                            <div className={`device-card ${expandedSection === 'cameras' ? 'expanded' : ''}`}>
                                <div className="device-card-header" onClick={() => toggleSection('cameras')}>
                                    <span className="device-card-icon">PTZ</span>
                                    <div className="device-card-info">
                                        <div className="device-card-title">PTZ Cameras</div>
                                        {expandedSection !== 'cameras' && <div className="device-card-summary">{camerasSummary()}</div>}
                                    </div>
                                    <button className="btn-remove" onClick={(e) => { e.stopPropagation(); handleRemoveDevice('cameras'); }} type="button">&times;</button>
                                </div>
                                {expandedSection === 'cameras' && (
                                    <div className="device-card-body">
                                        <div className="device-card-table-header">
                                            <span>ID</span>
                                            <span>VISCA IP</span>
                                            <span>Port</span>
                                            <span>ATEM</span>
                                            <span></span>
                                        </div>
                                        {formData.cameras.map((camera, idx) => (
                                            <div key={idx} className="camera-input-group">
                                                <input type="text" placeholder="cam1" value={camera.id} onChange={(e) => handleCameraChange(idx, 'id', e.target.value)} />
                                                <input type="text" placeholder="192.168.1.50" value={camera.ip} onChange={(e) => handleCameraChange(idx, 'ip', e.target.value)} />
                                                <input type="number" placeholder="52381" value={camera.port} onChange={(e) => handleCameraChange(idx, 'port', parseInt(e.target.value))} className="camera-port-input" />
                                                <input type="number" placeholder="#" value={camera.atem_input} onChange={(e) => handleCameraChange(idx, 'atem_input', e.target.value ? parseInt(e.target.value) : '')} min="1" max="8" className="camera-atem-input" title="ATEM input number (1-8)" />
                                                {formData.cameras.length > 1 && (
                                                    <button className="btn-remove" onClick={() => removeCamera(idx)} type="button">&times;</button>
                                                )}
                                            </div>
                                        ))}
                                        <button className="btn-add" onClick={addCamera} type="button" style={{ marginTop: '6px' }}>+ Add Camera</button>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Video Capture Card */}
                        {visibleSections.decklink && (
                            <CaptureDeviceCard
                                formData={formData}
                                setFormData={setFormData}
                                expanded={expandedSection === 'decklink'}
                                onToggle={() => toggleSection('decklink')}
                                onRemove={() => handleRemoveDevice('decklink')}
                                summary={decklinkSummary()}
                            />
                        )}

                        {/* Audio Mixer Card */}
                        {visibleSections.mixer && (
                            <div className={`device-card ${expandedSection === 'mixer' ? 'expanded' : ''}`}>
                                <div className="device-card-header" onClick={() => toggleSection('mixer')}>
                                    <span className="device-card-icon">MIX</span>
                                    <div className="device-card-info">
                                        <div className="device-card-title">Audio Mixer</div>
                                        {expandedSection !== 'mixer' && <div className="device-card-summary">{mixerSummary()}</div>}
                                    </div>
                                    <button className="btn-remove" onClick={(e) => { e.stopPropagation(); handleRemoveDevice('mixer'); }} type="button">&times;</button>
                                </div>
                                {expandedSection === 'mixer' && (
                                    <div className="device-card-body">
                                        <div className="form-group">
                                            <label>Mixer IP Address</label>
                                            <input
                                                type="text"
                                                value={formData.mixer_ip}
                                                onChange={(e) => handleInputChange('mixer_ip', e.target.value)}
                                                placeholder="192.168.1.20 or SIM"
                                            />
                                            <div className="drawer-hint">Enter the X32/M32 IP address, or "SIM" for simulator mode.</div>
                                        </div>
                                        <div className="form-group">
                                            <label>Mixer Type</label>
                                            <select
                                                value={formData.mixer_type || 'behringer'}
                                                onChange={(e) => handleInputChange('mixer_type', e.target.value)}
                                            >
                                                <option value="behringer">Behringer X32 / Midas M32</option>
                                            </select>
                                        </div>
                                        <div className="form-group">
                                            <label>Stream Mix Bus</label>
                                            <select
                                                value={formData.mixer_bus || ''}
                                                onChange={(e) => handleInputChange('mixer_bus', e.target.value)}
                                            >
                                                <option value="">None (Main mix only)</option>
                                                {Array.from({ length: 16 }, (_, i) => (
                                                    <option key={i + 1} value={String(i + 1).padStart(2, '0')}>
                                                        Bus {i + 1}
                                                    </option>
                                                ))}
                                            </select>
                                            <div className="drawer-hint">
                                                Select the bus assigned to your stream feed. Faders will control send levels to this bus.
                                            </div>
                                        </div>
                                        {formData.mixer_bus && (
                                            <div className="form-group">
                                                <label className="mixer-checkbox-label">
                                                    <input
                                                        type="checkbox"
                                                        checked={formData.mixer_show_main || false}
                                                        onChange={(e) => handleInputChange('mixer_show_main', e.target.checked)}
                                                    />
                                                    Allow FOH / Main mix access
                                                </label>
                                                <div className="drawer-hint">
                                                    When enabled, a Stream/FOH toggle appears in the mixer panel. Disable to restrict remote operators to stream mix only.
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Empty state or Add Device */}
                        {!hasAnyDevice && !showAddDevice && (
                            <div className="device-empty-state">
                                <div className="device-empty-icon">+</div>
                                <div className="device-empty-text">Add your first device to get started</div>
                            </div>
                        )}

                        {availableDeviceTypes.length > 0 && (
                            showAddDevice ? (
                                <div className="add-device-picker">
                                    <div className="add-device-picker-label">Select device type</div>
                                    <div className="add-device-options">
                                        {availableDeviceTypes.map(dt => (
                                            <button
                                                key={dt.key}
                                                className="add-device-option"
                                                onClick={() => handleAddDevice(dt.key)}
                                                type="button"
                                            >
                                                <span className="add-device-option-icon">{dt.icon}</span>
                                                <span>{dt.label}</span>
                                            </button>
                                        ))}
                                    </div>
                                    <button className="btn-secondary btn-small" onClick={() => setShowAddDevice(false)} type="button" style={{ marginTop: '6px' }}>Cancel</button>
                                </div>
                            ) : (
                                <button className="add-device-trigger" onClick={() => setShowAddDevice(true)} type="button">
                                    + Add Device
                                </button>
                            )
                        )}
                        </>)}

                        {/* Footer */}
                        <div className="drawer-footer">
                            <button
                                className="btn-demo"
                                onClick={handleDemoMode}
                                disabled={loading || isConnected}
                                type="button"
                                title="Connect with simulated hardware for testing"
                            >
                                Demo Mode
                            </button>
                            <div className="drawer-footer-right">
                                <button className="btn-secondary" onClick={onClose} type="button">Close</button>
                                <button
                                    className="btn-primary"
                                    onClick={handleConnect}
                                    disabled={loading || !formData.name || isConnected}
                                    type="button"
                                >
                                    {isConnected ? 'Connected' : 'Connect'}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>

                <NetworkSelector
                    isOpen={showNetworkSelector}
                    onClose={() => setShowNetworkSelector(false)}
                    selectedInterface={selectedNetworkInterface}
                    onSelect={(iface) => {
                        setSelectedNetworkInterface(iface);
                        setFormData(prev => ({ ...prev, network_interface: iface }));
                    }}
                />
            </div>
        </>
    );
}
