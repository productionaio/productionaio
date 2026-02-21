const { ipcRenderer } = require('electron');

// Default ports and protocol info per mixer type
const MIXER_DEFAULTS = {
    behringer:  { port: 10023, protocol: 'OSC (UDP)', label: 'Behringer X32/M32' },
    yamaha:     { port: 49280, protocol: 'OSC (UDP)', label: 'Yamaha QL/CL/TF' },
    allenheath: { port: 51325, protocol: 'MIDI (TCP)', label: 'Allen & Heath SQ' }
};

const DEVICE_TYPES = [
    { key: 'mixer', label: 'Audio Mixer', icon: 'MIX' },
    { key: 'atem', label: 'Video Switcher', icon: 'ATEM' },
    { key: 'cameras', label: 'PTZ Cameras', icon: 'PTZ' },
    { key: 'decklink', label: 'Video Capture', icon: 'SDI' }
];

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
                                placeholder={isGeneric ? '/dev/video0' : 'DeckLink Duo 2'}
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
                    <div className="drawer-hint" style={{ marginTop: '6px' }}>
                        {isGeneric
                            ? 'USB/PCIe capture cards show up as video devices. Click Detect to find them.'
                            : 'Connect ATEM SDI outputs to DeckLink inputs.'}
                    </div>
                </div>
            )}
        </div>
    );
}

function SystemSetupDrawer({ isOpen, onClose, onConnect, isConnected }) {
    const [profiles, setProfiles] = React.useState([]);
    const [selectedProfile, setSelectedProfile] = React.useState(null);
    const [formData, setFormData] = React.useState({
        name: '',
        mixer_ip: '',
        mixer_port: 10023,
        mixer_type: 'behringer',
        cameras: [],
        atem_ip: '',
        atem_id: 'atem1',
        decklink: {
            enabled: false,
            device: 'DeckLink Duo 2',
            inputs: [
                { index: 0, label: 'PTZ 1', type: 'camera_iso' },
                { index: 1, label: 'PTZ 2', type: 'camera_iso' },
                { index: 2, label: 'Multiview', type: 'multiview' },
                { index: 3, label: 'Program', type: 'program' }
            ]
        }
    });
    const [visibleSections, setVisibleSections] = React.useState({
        mixer: false, atem: false, cameras: false, decklink: false
    });
    const [expandedSection, setExpandedSection] = React.useState(null);
    const [showAddDevice, setShowAddDevice] = React.useState(false);
    const [loading, setLoading] = React.useState(false);
    const [showNetworkSelector, setShowNetworkSelector] = React.useState(false);
    const [selectedNetworkInterface, setSelectedNetworkInterface] = React.useState(null);
    const [connectionMode, setConnectionMode] = React.useState('local'); // 'local' | 'remote' | 'relay'
    const [bridgeUrl, setBridgeUrl] = React.useState('');
    const [bridgeToken, setBridgeToken] = React.useState('');
    const [relayUrl, setRelayUrl] = React.useState('wss://productionaio.com');
    const [relayToken, setRelayToken] = React.useState('');
    const [relayBridgeId, setRelayBridgeId] = React.useState('');
    const [relayBridges, setRelayBridges] = React.useState(null); // bridge list from relay

    React.useEffect(() => {
        if (isOpen) {
            setLoading(false);
            loadProfiles();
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
        const mtype = profile.mixer_type || 'behringer';
        setFormData({
            name: profile.name || '',
            mixer_ip: profile.mixer_ip || '',
            mixer_port: profile.mixer_port || MIXER_DEFAULTS[mtype]?.port || 10023,
            mixer_type: mtype,
            cameras: (profile.cameras || []).map(c => ({
                ...c,
                atem_input: c.atem_input || '',
                mic_channel: c.mic_channel || ''
            })),
            atem_ip: profile.atem_ip || '',
            atem_id: profile.atem_id || 'atem1',
            decklink: profile.decklink || {
                enabled: false,
                device: 'DeckLink Duo 2',
                inputs: [
                    { index: 0, label: 'PTZ 1', type: 'camera_iso' },
                    { index: 1, label: 'PTZ 2', type: 'camera_iso' },
                    { index: 2, label: 'Multiview', type: 'multiview' },
                    { index: 3, label: 'Program', type: 'program' }
                ]
            }
        });
        setVisibleSections({
            mixer: !!profile.mixer_ip,
            atem: !!profile.atem_ip,
            cameras: (profile.cameras || []).length > 0,
            decklink: !!profile.decklink?.enabled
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
            mixer_ip: '', mixer_port: 10023, mixer_type: 'behringer',
            cameras: [],
            atem_ip: '', atem_id: 'atem1',
            decklink: {
                enabled: false, device: 'DeckLink Duo 2',
                inputs: [
                    { index: 0, label: 'PTZ 1', type: 'camera_iso' },
                    { index: 1, label: 'PTZ 2', type: 'camera_iso' },
                    { index: 2, label: 'Multiview', type: 'multiview' },
                    { index: 3, label: 'Program', type: 'program' }
                ]
            }
        });
        setVisibleSections({ mixer: false, atem: false, cameras: false, decklink: false });
        setExpandedSection(null);
        setShowAddDevice(false);
        setSelectedNetworkInterface(null);
    };

    const handleInputChange = (field, value) => {
        setFormData(prev => {
            const next = { ...prev, [field]: value };
            if (field === 'mixer_type') {
                const knownPorts = Object.values(MIXER_DEFAULTS).map(d => d.port);
                if (knownPorts.includes(prev.mixer_port) || !prev.mixer_port) {
                    next.mixer_port = MIXER_DEFAULTS[value]?.port || prev.mixer_port;
                }
            }
            return next;
        });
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
            cameras: [...prev.cameras, { id: `cam${prev.cameras.length + 1}`, ip: '', port: 52381, atem_input: '', mic_channel: '' }]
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
                cameras: [{ id: 'cam1', ip: '', port: 52381, atem_input: '', mic_channel: '' }]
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
        if (deviceType === 'mixer') {
            setFormData(prev => ({ ...prev, mixer_ip: '', mixer_port: 10023, mixer_type: 'behringer' }));
        } else if (deviceType === 'atem') {
            setFormData(prev => ({ ...prev, atem_ip: '', atem_id: 'atem1' }));
        } else if (deviceType === 'cameras') {
            setFormData(prev => ({ ...prev, cameras: [] }));
        } else if (deviceType === 'decklink') {
            setFormData(prev => ({
                ...prev,
                decklink: { ...prev.decklink, enabled: false }
            }));
        }
    };

    const toggleSection = (section) => {
        setExpandedSection(prev => prev === section ? null : section);
    };

    const handleSave = async () => {
        if (!formData.name) {
            alert('Please enter a project name before saving.');
            return;
        }
        setLoading(true);
        try {
            const profileData = {
                ...formData,
                network_interface: selectedNetworkInterface
            };
            const response = await ipcRenderer.invoke('send-command', {
                type: 'SAVE_PROFILE',
                data: { profile: profileData }
            });
            if (response.status === 'ok') {
                await loadProfiles();
            } else {
                alert('Failed to save: ' + (response.message || 'Unknown error'));
            }
        } catch (error) {
            const msg = error?.message || (typeof error === 'string' ? error : JSON.stringify(error));
            alert('Failed to save: ' + msg);
        } finally {
            setLoading(false);
        }
    };

    const handleConnect = async () => {
        setLoading(true);
        try {
            if (connectionMode === 'relay') {
                // Connect via relay server (productionaio.com)
                if (!relayUrl) {
                    alert('Please enter the relay server URL.');
                    setLoading(false);
                    return;
                }
                const wsUrl = relayUrl.startsWith('ws') ? relayUrl : `wss://${relayUrl}`;
                const relayResp = await ipcRenderer.invoke('connect-relay', {
                    relayUrl: wsUrl,
                    token: relayToken || '',
                    bridgeId: relayBridgeId || null,
                    operatorName: formData.name || 'Remote Operator',
                });

                if (relayResp.status === 'bridge_list') {
                    // Relay returned available bridges — show them for selection
                    setRelayBridges(relayResp.bridges || []);
                    setLoading(false);
                    return;
                }

                if (relayResp.status === 'ok') {
                    const connectionData = {
                        ...formData,
                        _remote: true,
                        _relay: true,
                        _relay_url: wsUrl,
                        _bridge_id: relayResp.bridgeId,
                        _bridge_name: relayResp.bridgeName,
                    };
                    // Send CONNECT_CHURCH through the relay to the bridge
                    const response = await ipcRenderer.invoke('send-command', {
                        type: 'CONNECT_CHURCH',
                        data: connectionData
                    });
                    if (response.status === 'ok') {
                        if (onConnect) onConnect(connectionData, response);
                        onClose();
                    } else {
                        alert('Remote connection failed: ' + (response.message || 'Unknown error'));
                    }
                } else {
                    alert('Relay connection failed: ' + (relayResp.message || 'Unknown error'));
                }

            } else if (connectionMode === 'remote') {
                // Connect via direct WebSocket bridge
                if (!bridgeUrl) {
                    alert('Please enter the bridge URL.');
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
                        alert('Remote connection failed: ' + (response.message || 'Unknown error'));
                    }
                } else {
                    alert('Bridge connection failed: ' + (bridgeResp.message || 'Unknown error'));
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
                    if (response.mixer_connected === false) {
                        const proto = MIXER_DEFAULTS[formData.mixer_type]?.protocol || 'unknown';
                        alert(`Warning: Mixer did not respond at ${formData.mixer_ip}:${formData.mixer_port} (${proto}).\nThe app will connect anyway — check your mixer IP/port.`);
                    }
                    if (onConnect) onConnect(connectionData, response);
                    onClose();
                } else {
                    alert('Connection failed: ' + (response.message || 'Unknown error'));
                }
            }
        } catch (error) {
            const msg = error?.message || (typeof error === 'string' ? error : JSON.stringify(error));
            alert('Connection error: ' + msg);
        } finally {
            setLoading(false);
        }
    };

    const handleDemoMode = async () => {
        setLoading(true);
        const demoData = {
            name: 'Demo Project',
            mixer_ip: 'SIM',
            mixer_port: 9000,
            mixer_type: 'behringer',
            cameras: [
                { id: 'cam1', ip: 'SIM', port: 52381, atem_input: 1, mic_channel: 1 },
                { id: 'cam2', ip: 'SIM', port: 52381, atem_input: 2, mic_channel: 2 }
            ],
            atem_ip: 'SIM',
            atem_id: 'atem1',
            _demo: true
        };
        try {
            ipcRenderer.invoke('send-command', {
                type: 'CONNECT_CHURCH', data: demoData
            }).catch(() => {});
        } catch (e) {}
        if (onConnect) onConnect(demoData, { status: 'ok' });
        onClose();
        setLoading(false);
    };

    // Determine which device types can still be added
    const availableDeviceTypes = DEVICE_TYPES.filter(dt => !visibleSections[dt.key]);
    const hasAnyDevice = Object.values(visibleSections).some(Boolean);

    // Summary helpers
    const mixerSummary = () => {
        if (!formData.mixer_ip) return 'Not configured';
        return `${MIXER_DEFAULTS[formData.mixer_type]?.label || formData.mixer_type} \u2022 ${formData.mixer_ip}:${formData.mixer_port}`;
    };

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
        return formData.decklink?.device || 'DeckLink Duo 2';
    };

    if (!isOpen) return null;

    return (
        <>
            <div className="drawer-scrim" onClick={onClose} />
            <div className="drawer" role="dialog" aria-label="Project setup" onClick={(e) => e.stopPropagation()}>
                <div className="drawer-header">
                    <div className="drawer-title">Project Setup</div>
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
                                            {profile.mixer_type ? (MIXER_DEFAULTS[profile.mixer_type]?.label || profile.mixer_type) : ''}
                                            {profile.cameras?.length ? ` \u2022 ${profile.cameras.length} cam` : ''}
                                        </div>
                                    </button>
                                ))
                            )}
                        </div>

                        <div className="drawer-left-actions">
                            <button className="btn-secondary btn-small" onClick={handleNewProject} type="button">
                                New
                            </button>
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
                                className={`mode-btn ${connectionMode === 'local' ? 'active' : ''}`}
                                onClick={() => { setConnectionMode('local'); setRelayBridges(null); }}
                                type="button"
                            >
                                Local
                            </button>
                            <button
                                className={`mode-btn ${connectionMode === 'relay' ? 'active' : ''}`}
                                onClick={() => { setConnectionMode('relay'); setRelayBridges(null); }}
                                type="button"
                            >
                                Cloud Relay
                            </button>
                            <button
                                className={`mode-btn ${connectionMode === 'remote' ? 'active' : ''}`}
                                onClick={() => { setConnectionMode('remote'); setRelayBridges(null); }}
                                type="button"
                            >
                                Direct Bridge
                            </button>
                        </div>

                        {connectionMode === 'relay' && (
                            <div className="remote-bridge-config">
                                <div className="form-group">
                                    <label>Relay Server</label>
                                    <input
                                        type="text"
                                        value={relayUrl}
                                        onChange={(e) => setRelayUrl(e.target.value)}
                                        placeholder="wss://productionaio.com"
                                    />
                                </div>
                                <div className="form-group">
                                    <label>Access Token</label>
                                    <input
                                        type="password"
                                        value={relayToken}
                                        onChange={(e) => setRelayToken(e.target.value)}
                                        placeholder="Relay secret"
                                    />
                                </div>
                                {relayBridges && relayBridges.length > 0 && (
                                    <div className="form-group">
                                        <label>Select Bridge</label>
                                        <div className="relay-bridge-list">
                                            {relayBridges.map(b => (
                                                <button
                                                    key={b.id}
                                                    type="button"
                                                    className={`relay-bridge-item ${relayBridgeId === b.id ? 'selected' : ''}`}
                                                    onClick={() => setRelayBridgeId(b.id)}
                                                >
                                                    <span className="relay-bridge-name">{b.name}</span>
                                                    <span className="relay-bridge-meta">{b.operators} operator{b.operators !== 1 ? 's' : ''}</span>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}
                                {relayBridges && relayBridges.length === 0 && (
                                    <div className="drawer-hint" style={{ color: '#ef4444' }}>
                                        No bridges online. Make sure the bridge is running at the venue.
                                    </div>
                                )}
                                <div className="drawer-hint">
                                    Connect through productionaio.com relay server. No port forwarding needed
                                    &mdash; the bridge at the venue connects outbound to the relay.
                                </div>
                            </div>
                        )}

                        {connectionMode === 'remote' && (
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
                        {connectionMode === 'local' && (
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

                        {connectionMode === 'local' && (<>
                        {/* Devices */}
                        <div className="drawer-section-title" style={{ marginTop: '12px' }}>Devices</div>

                        {/* Mixer Card */}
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
                                        <div className="drawer-grid-2">
                                            <div className="form-group">
                                                <label>Type</label>
                                                <select value={formData.mixer_type} onChange={(e) => handleInputChange('mixer_type', e.target.value)}>
                                                    <option value="behringer">Behringer X32/M32</option>
                                                    <option value="yamaha">Yamaha QL/CL/TF</option>
                                                    <option value="allenheath">Allen &amp; Heath SQ</option>
                                                </select>
                                            </div>
                                            <div className="form-group">
                                                <label>IP Address</label>
                                                <input type="text" value={formData.mixer_ip} onChange={(e) => handleInputChange('mixer_ip', e.target.value)} placeholder="192.168.1.100" />
                                            </div>
                                            <div className="form-group">
                                                <label>Port <span className="form-hint-inline">{MIXER_DEFAULTS[formData.mixer_type]?.protocol || ''}</span></label>
                                                <input type="number" value={formData.mixer_port} onChange={(e) => handleInputChange('mixer_port', parseInt(e.target.value))} />
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}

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
                                            <span>Mic</span>
                                            <span></span>
                                        </div>
                                        {formData.cameras.map((camera, idx) => (
                                            <div key={idx} className="camera-input-group">
                                                <input type="text" placeholder="cam1" value={camera.id} onChange={(e) => handleCameraChange(idx, 'id', e.target.value)} />
                                                <input type="text" placeholder="192.168.1.50" value={camera.ip} onChange={(e) => handleCameraChange(idx, 'ip', e.target.value)} />
                                                <input type="number" placeholder="52381" value={camera.port} onChange={(e) => handleCameraChange(idx, 'port', parseInt(e.target.value))} className="camera-port-input" />
                                                <input type="number" placeholder="#" value={camera.atem_input} onChange={(e) => handleCameraChange(idx, 'atem_input', e.target.value ? parseInt(e.target.value) : '')} min="1" max="8" className="camera-atem-input" title="ATEM input number (1-8)" />
                                                <input type="number" placeholder="#" value={camera.mic_channel} onChange={(e) => handleCameraChange(idx, 'mic_channel', e.target.value ? parseInt(e.target.value) : '')} min="1" max="48" className="camera-mic-input" title="Audio channel for AFV" />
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
