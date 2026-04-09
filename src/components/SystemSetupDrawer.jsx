const { ipcRenderer } = require('electron');

const DEVICE_TYPES = [
    { key: 'atem', label: 'Video Switcher', icon: 'ATEM' },
    { key: 'cameras', label: 'PTZ Cameras', icon: 'PTZ' },
    { key: 'decklink', label: 'Video Capture', icon: 'SDI' },
    { key: 'mixer', label: 'Audio Mixer', icon: 'MIX' }
];

const DEFAULT_DECKLINK = {
    enabled: false,
    device: '',
    framerate: 29.97,
    inputs: [
        { index: 0, label: 'Input 1', type: 'multiview', active: false, device_index: -1 },
        { index: 1, label: 'Input 2', type: 'program', active: false, device_index: -1 },
    ],
};

// Capture device card — each input picks a video device from a dropdown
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

    // Auto-scan when card expands
    React.useEffect(() => {
        if (expanded && detectedDevices.length === 0) {
            scanDevices();
        }
    }, [expanded]);

    const updateInput = (idx, updates) => {
        const inputs = [...(formData.decklink?.inputs || DEFAULT_DECKLINK.inputs)];
        inputs[idx] = { ...inputs[idx], ...updates };
        setFormData(prev => ({
            ...prev,
            decklink: { ...prev.decklink, inputs }
        }));
    };

    const addInput = () => {
        const inputs = [...(formData.decklink?.inputs || DEFAULT_DECKLINK.inputs)];
        const nextIdx = inputs.length;
        inputs.push({ index: nextIdx, label: `Input ${nextIdx + 1}`, type: 'camera_iso', active: true, device_index: -1 });
        setFormData(prev => ({
            ...prev,
            decklink: { ...prev.decklink, inputs }
        }));
    };

    const removeInput = (idx) => {
        const inputs = (formData.decklink?.inputs || DEFAULT_DECKLINK.inputs).filter((_, i) => i !== idx);
        setFormData(prev => ({
            ...prev,
            decklink: { ...prev.decklink, inputs }
        }));
    };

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
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', gap: '8px' }}>
                        <div style={{ fontSize: '10px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', flex: '0 0 auto' }}>
                            Video Inputs
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginLeft: 'auto' }}>
                            <label style={{ fontSize: '10px', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>FPS</label>
                            <select
                                value={formData.decklink?.framerate ?? 29.97}
                                onChange={(e) => setFormData(prev => ({
                                    ...prev,
                                    decklink: { ...prev.decklink, framerate: parseFloat(e.target.value) }
                                }))}
                                style={{ padding: '2px 6px', fontSize: '11px', height: '24px' }}
                                title="Must match your SDI signal framerate — Decklink via AVFoundation is strict"
                            >
                                <option value={23.98}>23.98</option>
                                <option value={24}>24</option>
                                <option value={25}>25</option>
                                <option value={29.97}>29.97</option>
                                <option value={30}>30</option>
                                <option value={50}>50</option>
                                <option value={59.94}>59.94</option>
                                <option value={60}>60</option>
                            </select>
                            <button className="btn-secondary btn-small" onClick={scanDevices} disabled={scanning} type="button">
                                {scanning ? 'Scanning...' : 'Rescan'}
                            </button>
                        </div>
                    </div>

                    <div className="decklink-inputs">
                        {(formData.decklink?.inputs || DEFAULT_DECKLINK.inputs).map((input, idx) => {
                            const isActive = input.active !== false;
                            return (
                                <div key={idx} className={`decklink-sdi-row ${isActive ? 'active' : 'inactive'}`}>
                                    <label className="sdi-toggle" title={isActive ? 'Disable' : 'Enable'}>
                                        <input
                                            type="checkbox"
                                            checked={isActive}
                                            onChange={(e) => updateInput(idx, { active: e.target.checked })}
                                        />
                                        <span className="sdi-toggle-slider"></span>
                                    </label>
                                    {isActive ? (
                                        <>
                                            <select
                                                value={input.device_index != null ? input.device_index : -1}
                                                onChange={(e) => {
                                                    const devIdx = parseInt(e.target.value);
                                                    const dev = detectedDevices.find(d => d.index === devIdx);
                                                    updateInput(idx, {
                                                        device_index: devIdx,
                                                        index: devIdx,
                                                        device_path: dev ? (dev.path || String(devIdx)) : String(devIdx)
                                                    });
                                                }}
                                            >
                                                <option value={-1}>Select device...</option>
                                                {detectedDevices.map((dev) => (
                                                    <option key={dev.index} value={dev.index}>
                                                        [{dev.index}] {dev.name}
                                                    </option>
                                                ))}
                                            </select>
                                            <input
                                                type="text"
                                                placeholder="Label"
                                                value={input.label}
                                                onChange={(e) => updateInput(idx, { label: e.target.value })}
                                            />
                                            <select
                                                value={input.type}
                                                onChange={(e) => updateInput(idx, { type: e.target.value })}
                                            >
                                                <option value="multiview">Multiview</option>
                                                <option value="program">Program</option>
                                                <option value="camera_iso">Camera ISO</option>
                                            </select>
                                            <button className="btn-remove" onClick={() => removeInput(idx)} type="button" style={{ flexShrink: 0 }}>&times;</button>
                                        </>
                                    ) : (
                                        <>
                                            <span className="sdi-disabled-label">{input.label || `Input ${idx + 1}`} — Disabled</span>
                                            <button className="btn-remove" onClick={() => removeInput(idx)} type="button" style={{ flexShrink: 0 }}>&times;</button>
                                        </>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                    <button className="btn-add" onClick={addInput} type="button" style={{ marginTop: '6px' }}>+ Add Input</button>

                    <div className="drawer-hint" style={{ marginTop: '6px' }}>
                        Select a video device for each input. DeckLink SDI, USB capture cards, and webcams all appear in the list. FPS must match your SDI signal (29.97 is standard NTSC broadcast).
                    </div>
                </div>
            )}
        </div>
    );
}

function SystemSetupDrawer({ isOpen, onClose, onConnect, onConnecting, isConnected, editProfile, onSaved }) {
    const { MODE } = PAIO;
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


    // Load profile data when drawer opens
    React.useEffect(() => {
        if (isOpen) {
            setLoading(false);
            if (editProfile) {
                // Editing existing project
                setFormData({
                    name: editProfile.name || '',
                    persistent_id: editProfile.persistent_id || undefined,
                    cameras: (editProfile.cameras || []).map(c => ({
                        ...c,
                        atem_input: c.atem_input || '',
                    })),
                    atem_ip: editProfile.atem_ip || '',
                    atem_id: editProfile.atem_id || 'atem1',
                    decklink: editProfile.decklink || { ...DEFAULT_DECKLINK },
                    mixer_ip: editProfile.mixer_ip || '',
                    mixer_type: editProfile.mixer_type || 'behringer',
                    mixer_bus: editProfile.mixer_bus || '',
                    mixer_show_main: editProfile.mixer_show_main || false
                });
                setVisibleSections({
                    atem: !!editProfile.atem_ip,
                    cameras: (editProfile.cameras || []).length > 0,
                    decklink: !!editProfile.decklink?.enabled,
                    mixer: !!editProfile.mixer_ip
                });
                const iface = editProfile.network_interface || editProfile.device_interface;
                if (iface) {
                    setSelectedNetworkInterface(iface);
                }
            } else {
                // New project
                setFormData({
                    name: '',
                    cameras: [],
                    atem_ip: '', atem_id: 'atem1',
                    decklink: { ...DEFAULT_DECKLINK },
                    mixer_ip: '', mixer_type: 'behringer', mixer_bus: '', mixer_show_main: false
                });
                setVisibleSections({ atem: false, cameras: false, decklink: false, mixer: false });
                setSelectedNetworkInterface(null);
            }
            setExpandedSection(null);
            setShowAddDevice(false);
        }
    }, [isOpen, editProfile]);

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

    const handleSave = async (closeAfter = true) => {
        if (!formData.name) {
            toast.warning('Missing Name', 'Enter a project name before saving');
            return false;
        }
        setLoading(true);
        try {
            const profileData = {
                ...formData,
                network_interface: selectedNetworkInterface,
                device_interface: selectedNetworkInterface,
                persistent_id: formData.persistent_id || undefined,
                last_used: new Date().toISOString(),
            };
            const response = await ipcRenderer.invoke('send-command', {
                type: 'SAVE_PROFILE',
                data: { profile: profileData }
            });
            if (response.status === 'ok') {
                toast.success('Saved', `${formData.name} saved`);
                if (onSaved) onSaved();
                if (closeAfter) onClose();
                return true;
            } else {
                toast.error('Save Failed', response.message || 'Could not save the project');
                return false;
            }
        } catch (error) {
            toast.error('Save Failed', 'Could not communicate with the backend');
            return false;
        } finally {
            setLoading(false);
        }
    };

    const handleConnect = async () => {
        setLoading(true);
        if (onConnecting) onConnecting();
        try {
            const connectionData = {
                ...formData,
                network_interface: selectedNetworkInterface,
                device_interface: selectedNetworkInterface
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
        const inputs = formData.decklink?.inputs || DEFAULT_DECKLINK.inputs;
        const activeCount = inputs.filter(i => i.active !== false).length;
        const device = formData.decklink?.device || DEFAULT_DECKLINK.device;
        return `${device} \u2022 ${activeCount} input${activeCount !== 1 ? 's' : ''}`;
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
                    <div className="drawer-title">{editProfile ? `Edit: ${editProfile.name}` : 'New Project'}</div>
                    <button className="drawer-close" onClick={onClose} type="button">&times;</button>
                </div>

                <div className="drawer-body">
                    <div className="drawer-right drawer-right-full">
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

                        {/* Network Interface */}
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
                                <button className="btn-secondary" onClick={onClose} type="button">Cancel</button>
                                {isConnected ? (
                                    <button
                                        className="btn-primary"
                                        onClick={handleSave}
                                        disabled={loading || !formData.name}
                                        type="button"
                                    >
                                        Save
                                    </button>
                                ) : (
                                    <>
                                        <button
                                            className="btn-primary"
                                            onClick={handleSave}
                                            disabled={loading || !formData.name}
                                            type="button"
                                        >
                                            Save
                                        </button>
                                        <button
                                            className="btn-primary btn-connect"
                                            onClick={async () => { const ok = await handleSave(false); if (ok) handleConnect(); }}
                                            disabled={loading || !formData.name}
                                            type="button"
                                            title="Save and connect to hardware"
                                        >
                                            Save & Connect
                                        </button>
                                    </>
                                )}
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
