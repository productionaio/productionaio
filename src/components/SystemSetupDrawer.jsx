const { ipcRenderer } = require('electron');

const DEVICE_TYPES = [
    { key: 'atem',          label: 'Video Switcher', icon: 'ATEM' },
    { key: 'video_sources', label: 'Video Sources',  icon: 'SRC'  },
    { key: 'cameras',       label: 'PTZ Cameras',    icon: 'PTZ'  },
    { key: 'mixer',         label: 'Audio Mixer',    icon: 'MIX'  },
];

// ── Video Sources Card ─────────────────────────────────────────────────────
// Unified card for all capture inputs: USB/built-in, SDI/DeckLink, NDI, RTSP.
// Audio source + A/V delay live here too since they're capture-side settings.

const SOURCE_TYPES = [
    { value: 'usb',  label: 'USB / Built-in' },
    { value: 'sdi',  label: 'SDI / DeckLink'  },
    { value: 'ndi',  label: 'NDI'             },
    { value: 'rtsp', label: 'RTSP / IP'       },
];

function VideoSourcesCard({ formData, setFormData, expanded, onToggle, onRemove, summary }) {
    const [captureDevices, setCaptureDevices] = React.useState([]);
    const [scanning, setScanning]             = React.useState(false);
    const [scanError, setScanError]           = React.useState(null);
    const [addType, setAddType]               = React.useState('usb');

    const sources    = formData.video_sources || [];
    const audioSrc   = formData.audio_source  || { type: 'built-in', name: '', av_delay: 0 };

    const scanDevices = async () => {
        setScanning(true);
        setScanError(null);
        try {
            const resp = await ipcRenderer.invoke('send-command', { type: 'LIST_CAPTURE_DEVICES', data: {} });
            if (resp?.status === 'ok' && Array.isArray(resp.devices)) {
                setCaptureDevices(resp.devices);
            } else {
                setScanError(resp?.message || 'Scan failed — backend did not return a device list');
            }
        } catch (e) {
            console.warn('Device scan failed:', e);
            setScanError(e?.message || 'Scan failed — backend unreachable');
        }
        finally { setScanning(false); }
    };

    React.useEffect(() => {
        if (expanded && captureDevices.length === 0) scanDevices();
    }, [expanded]);

    // Add the first detected USB/SDI device as a source so the Scan result is
    // immediately useful — previously, scanning populated state but rendered
    // nothing visible until the user manually added a source.
    const addDetectedDevice = (device) => {
        const isDecklink = (device.name || '').toLowerCase().includes('decklink')
            || (device.name || '').toLowerCase().includes('blackmagic');
        const base = {
            id: `src_${Date.now()}_${device.index}`,
            type: isDecklink ? 'sdi' : 'usb',
            name: device.name || '',
            device_index: device.index,
            device_name: device.name || '',
        };
        if (isDecklink) base.framerate = 29.97;
        setSources(prev => [...prev, base]);
    };

    const setSources = (fn) =>
        setFormData(prev => ({ ...prev, video_sources: fn(prev.video_sources || []) }));

    const setAudio = (updates) =>
        setFormData(prev => ({ ...prev, audio_source: { ...(prev.audio_source || {}), ...updates } }));

    const addSource = () => {
        const base = { id: `src_${Date.now()}`, type: addType, name: '' };
        if (addType === 'usb' || addType === 'sdi') {
            base.device_index = captureDevices.length > 0 ? captureDevices[0].index : 0;
            base.device_name  = captureDevices.length > 0 ? captureDevices[0].name  : '';
            if (addType === 'sdi') base.framerate = 29.97;
        } else if (addType === 'ndi') {
            base.ndi_source = '';
        } else {
            base.url = '';
        }
        setSources(prev => [...prev, base]);
    };

    const updateSource = (idx, updates) =>
        setSources(prev => { const a = [...prev]; a[idx] = { ...a[idx], ...updates }; return a; });

    const removeSource = (idx) =>
        setSources(prev => prev.filter((_, i) => i !== idx));

    const typeLabel = (t) => SOURCE_TYPES.find(s => s.value === t)?.label || t;

    return (
        <div className={`device-card ${expanded ? 'expanded' : ''}`}>
            <div className="device-card-header" onClick={onToggle}>
                <span className="device-card-icon">SRC</span>
                <div className="device-card-info">
                    <div className="device-card-title">Video Sources</div>
                    {!expanded && <div className="device-card-summary">{summary}</div>}
                </div>
                <button className="btn-remove" onClick={(e) => { e.stopPropagation(); onRemove(); }} type="button">&times;</button>
            </div>

            {expanded && (
                <div className="device-card-body">

                    {/* Source list */}
                    {sources.length === 0 && (
                        <div className="drawer-hint" style={{ marginBottom: '10px' }}>
                            Add the video inputs you want to use — USB cameras, capture cards, NDI, or RTSP streams.
                        </div>
                    )}

                    {sources.map((src, idx) => (
                        <div key={src.id} className="video-source-row">
                            {/* Type pill */}
                            <span className="video-source-type-badge">{typeLabel(src.type)}</span>

                            {/* Name */}
                            <input
                                type="text"
                                className="video-source-name"
                                placeholder="Label"
                                value={src.name}
                                onChange={(e) => updateSource(idx, { name: e.target.value })}
                            />

                            {/* Device-specific field */}
                            {(src.type === 'usb' || src.type === 'sdi') && (
                                captureDevices.length > 0 ? (
                                    <select
                                        className="video-source-device"
                                        value={src.device_index ?? 0}
                                        onChange={(e) => {
                                            const dev = captureDevices.find(d => d.index === parseInt(e.target.value));
                                            updateSource(idx, { device_index: parseInt(e.target.value), device_name: dev?.name || '' });
                                        }}
                                    >
                                        {captureDevices.map(d => (
                                            <option key={d.index} value={d.index}>[{d.index}] {d.name}</option>
                                        ))}
                                    </select>
                                ) : (
                                    <span className="drawer-hint" style={{ flex: 1 }}>
                                        {scanning ? 'Scanning...' : 'No devices detected'}
                                    </span>
                                )
                            )}
                            {src.type === 'sdi' && (
                                <select
                                    className="video-source-fps"
                                    value={src.framerate ?? 29.97}
                                    onChange={(e) => updateSource(idx, { framerate: parseFloat(e.target.value) })}
                                    title="Frame rate must match your SDI signal"
                                >
                                    {[23.98, 24, 25, 29.97, 30, 50, 59.94, 60].map(fps => (
                                        <option key={fps} value={fps}>{fps} fps</option>
                                    ))}
                                </select>
                            )}
                            {src.type === 'ndi' && (
                                <input
                                    type="text"
                                    className="video-source-device"
                                    placeholder="NDI source name"
                                    value={src.ndi_source || ''}
                                    onChange={(e) => updateSource(idx, { ndi_source: e.target.value })}
                                />
                            )}
                            {src.type === 'rtsp' && (
                                <input
                                    type="text"
                                    className="video-source-device"
                                    placeholder="rtsp://192.168.1.x:554/live"
                                    value={src.url || ''}
                                    onChange={(e) => updateSource(idx, { url: e.target.value })}
                                />
                            )}

                            <button className="btn-remove" onClick={() => removeSource(idx)} type="button">&times;</button>
                        </div>
                    ))}

                    {/* Add source row */}
                    <div className="video-source-add-row">
                        <select value={addType} onChange={(e) => setAddType(e.target.value)}>
                            {SOURCE_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                        </select>
                        <button className="btn-add" onClick={addSource} type="button">+ Add</button>
                        <button className="btn-secondary btn-small" onClick={scanDevices} disabled={scanning} type="button">
                            {scanning ? 'Scanning...' : 'Scan'}
                        </button>
                    </div>

                    {/* Detected-devices feedback — always visible after a scan so the
                        Scan button has visible effect even when no source is added yet. */}
                    <div className="video-source-detected" style={{ marginTop: '8px', padding: '8px 10px', background: 'var(--bg-elev)', border: '1px solid var(--line)', borderRadius: '6px', fontSize: '11px' }}>
                        <div style={{ color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 700, fontSize: '10px', marginBottom: '4px' }}>
                            Detected devices {captureDevices.length > 0 ? `(${captureDevices.length})` : ''}
                        </div>
                        {scanError ? (
                            <div style={{ color: 'var(--danger, #c0392b)' }}>{scanError}</div>
                        ) : scanning ? (
                            <div style={{ color: 'var(--text-muted)' }}>Scanning…</div>
                        ) : captureDevices.length === 0 ? (
                            <div style={{ color: 'var(--text-muted)' }}>None — plug in a capture device or webcam, then press Scan.</div>
                        ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                                {captureDevices.map(d => (
                                    <div key={d.index} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                                        <span>[{d.index}] {d.name}</span>
                                        <button
                                            className="btn-secondary btn-small"
                                            onClick={() => addDetectedDevice(d)}
                                            type="button"
                                            title="Add this device as a video source"
                                        >+ Add</button>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>

                    {/* Audio source */}
                    <div className="video-source-audio-section">
                        <div className="drawer-section-title" style={{ marginBottom: '8px', fontSize: '10px' }}>Audio Source</div>
                        <div style={{ display: 'flex', gap: '6px', alignItems: 'flex-start', flexWrap: 'wrap' }}>
                            <select
                                value={audioSrc.type}
                                onChange={(e) => setAudio({ type: e.target.value })}
                                style={{ flex: '0 0 auto' }}
                            >
                                <option value="built-in">Built-in / Default</option>
                                <option value="usb">USB Audio Device</option>
                                <option value="none">No Audio</option>
                            </select>
                            {audioSrc.type !== 'none' && (
                                <input
                                    type="text"
                                    placeholder="Device name (optional)"
                                    value={audioSrc.name || ''}
                                    onChange={(e) => setAudio({ name: e.target.value })}
                                    style={{ flex: 1, minWidth: '120px' }}
                                />
                            )}
                        </div>
                        {audioSrc.type !== 'none' && (
                            <div style={{ marginTop: '8px' }}>
                                <label style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                                    A/V Delay: {audioSrc.av_delay || 0}ms
                                </label>
                                <input
                                    type="range" min="0" max="2000" step="10"
                                    value={audioSrc.av_delay || 0}
                                    onChange={(e) => setAudio({ av_delay: parseInt(e.target.value) })}
                                    style={{ width: '100%', marginTop: '4px' }}
                                />
                                <div className="drawer-hint">Delay audio if it arrives ahead of video (common with capture cards)</div>
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}

// ── Main Drawer ────────────────────────────────────────────────────────────

function SystemSetupDrawer({ isOpen, onClose, onConnect, onConnecting, isConnected, editProfile, onSaved }) {
    const { MODE } = PAIO;
    const [formData, setFormData] = React.useState({
        name: '',
        cameras: [],
        atem_ip: '',
        atem_id: 'atem1',
        switcher_type: 'atem',
        video_sources: [],
        audio_source: { type: 'built-in', name: '', av_delay: 0 },
        mixer_ip: '',
        mixer_type: 'behringer',
        mixer_bus: '',
        mixer_show_main: false
    });
    const [visibleSections, setVisibleSections] = React.useState({
        atem: false, video_sources: false, cameras: false, mixer: false
    });
    const [expandedSection, setExpandedSection]     = React.useState(null);
    const [showAddDevice, setShowAddDevice]         = React.useState(false);
    const [loading, setLoading]                     = React.useState(false);
    const [showNetworkSelector, setShowNetworkSelector] = React.useState(false);
    const [selectedNetworkInterface, setSelectedNetworkInterface] = React.useState(null);

    // Load profile data when drawer opens
    React.useEffect(() => {
        if (isOpen) {
            setLoading(false);
            if (editProfile) {
                // Editing existing project — migrate legacy decklink field into video_sources
                let video_sources = editProfile.video_sources || [];
                if (video_sources.length === 0 && editProfile.decklink?.enabled) {
                    video_sources = (editProfile.decklink.inputs || [])
                        .filter(i => i.active !== false && i.device_index >= 0)
                        .map((inp, n) => ({
                            id: `src_${n}`,
                            type: 'sdi',
                            name: inp.label || `SDI ${n + 1}`,
                            device_index: inp.device_index,
                            device_name: '',
                            framerate: editProfile.decklink.framerate || 29.97,
                        }));
                }
                setFormData({
                    name: editProfile.name || '',
                    persistent_id: editProfile.persistent_id || undefined,
                    cameras: (editProfile.cameras || []).map(c => ({ ...c, atem_input: c.atem_input || '' })),
                    atem_ip: editProfile.atem_ip || '',
                    atem_id: editProfile.atem_id || 'atem1',
                    switcher_type: editProfile.switcher_type || 'atem',
                    video_sources,
                    audio_source: editProfile.audio_source || { type: 'built-in', name: '', av_delay: 0 },
                    mixer_ip: editProfile.mixer_ip || '',
                    mixer_type: editProfile.mixer_type || 'behringer',
                    mixer_bus: editProfile.mixer_bus || '',
                    mixer_show_main: editProfile.mixer_show_main || false
                });
                setVisibleSections({
                    atem: !!editProfile.atem_ip || editProfile.switcher_type === 'virtual',
                    video_sources: video_sources.length > 0,
                    cameras: (editProfile.cameras || []).length > 0,
                    mixer: !!editProfile.mixer_ip
                });
                const iface = editProfile.network_interface || editProfile.device_interface;
                if (iface) setSelectedNetworkInterface(iface);
            } else {
                setFormData({
                    name: '',
                    cameras: [],
                    atem_ip: '', atem_id: 'atem1',
                    switcher_type: 'atem',
                    video_sources: [],
                    audio_source: { type: 'built-in', name: '', av_delay: 0 },
                    mixer_ip: '', mixer_type: 'behringer', mixer_bus: '', mixer_show_main: false
                });
                setVisibleSections({ atem: false, video_sources: false, cameras: false, mixer: false });
                setSelectedNetworkInterface(null);
            }
            setExpandedSection(null);
            setShowAddDevice(false);
        }
    }, [isOpen, editProfile]);

    const handleInputChange = (field, value) =>
        setFormData(prev => ({ ...prev, [field]: value }));

    const handleCameraChange = (index, field, value) => {
        setFormData(prev => {
            const cameras = [...prev.cameras];
            cameras[index] = { ...cameras[index], [field]: value };
            return { ...prev, cameras };
        });
    };

    const addCamera = () =>
        setFormData(prev => ({
            ...prev,
            cameras: [...prev.cameras, { id: `cam${prev.cameras.length + 1}`, ip: '', port: 52381, atem_input: '' }]
        }));

    const removeCamera = (index) =>
        setFormData(prev => ({ ...prev, cameras: prev.cameras.filter((_, i) => i !== index) }));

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
    };

    const handleRemoveDevice = (deviceType) => {
        setVisibleSections(prev => ({ ...prev, [deviceType]: false }));
        if (expandedSection === deviceType) setExpandedSection(null);
        if (deviceType === 'atem') {
            setFormData(prev => ({ ...prev, atem_ip: '', atem_id: 'atem1', switcher_type: 'atem' }));
        } else if (deviceType === 'video_sources') {
            setFormData(prev => ({ ...prev, video_sources: [], audio_source: { type: 'built-in', name: '', av_delay: 0 } }));
        } else if (deviceType === 'cameras') {
            setFormData(prev => ({ ...prev, cameras: [] }));
        } else if (deviceType === 'mixer') {
            setFormData(prev => ({ ...prev, mixer_ip: '', mixer_type: 'behringer', mixer_bus: '', mixer_show_main: false }));
        }
    };

    const toggleSection = (section) =>
        setExpandedSection(prev => prev === section ? null : section);

    const buildProfileData = () => ({
        ...formData,
        network_interface: selectedNetworkInterface,
        device_interface: selectedNetworkInterface,
        persistent_id: formData.persistent_id || undefined,
        last_used: new Date().toISOString(),
    });

    const handleSave = async (closeAfter = true) => {
        if (!formData.name) {
            toast.warning('Missing Name', 'Enter a project name before saving');
            return false;
        }
        setLoading(true);
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'SAVE_PROFILE',
                data: { profile: buildProfileData() }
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
            const response = await ipcRenderer.invoke('send-command', {
                type: 'CONNECT_CHURCH',
                data: buildProfileData()
            });
            if (response.status === 'ok') {
                if (onConnect) onConnect(buildProfileData(), response);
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
        let response = { status: 'ok' };
        try {
            response = await ipcRenderer.invoke('send-command', { type: 'CONNECT_CHURCH', data: demoData });
        } catch (e) { /* Backend not ready */ }
        if (onConnect) onConnect(demoData, response);
        onClose();
        setLoading(false);
    };

    const availableDeviceTypes = DEVICE_TYPES.filter(dt => !visibleSections[dt.key]);
    const hasAnyDevice = Object.values(visibleSections).some(Boolean);

    // ── Summary helpers ────────────────────────────────────────────────────
    const atemSummary = () => {
        if (formData.switcher_type === 'virtual') return 'Virtual Switcher';
        return formData.atem_ip || 'Not configured';
    };

    const videoSourcesSummary = () => {
        const srcs = formData.video_sources || [];
        if (srcs.length === 0) return 'No sources';
        return `${srcs.length} source${srcs.length !== 1 ? 's' : ''} • ${srcs.map(s => s.name || s.type).join(', ')}`;
    };

    const camerasSummary = () => {
        const count = formData.cameras.length;
        if (count === 0) return 'No cameras';
        return `${count} camera${count > 1 ? 's' : ''} • ${formData.cameras.map(c => c.id).join(', ')}`;
    };

    const mixerSummary = () => {
        if (!formData.mixer_ip) return 'Not configured';
        const bus = formData.mixer_bus ? ` • Bus ${formData.mixer_bus}` : ' • Main';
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
                                <button className="btn-network-select" onClick={() => setShowNetworkSelector(true)} type="button">Select</button>
                            </div>
                            {selectedNetworkInterface ? (
                                <div className="selected-network-info">
                                    <span className="network-name">{selectedNetworkInterface.name}</span>
                                    <span className="network-ip">{selectedNetworkInterface.addresses?.[0]?.address || 'No IP'}</span>
                                </div>
                            ) : (
                                <div className="drawer-hint">Select the NIC connected to your production network.</div>
                            )}
                        </div>

                        {/* Devices */}
                        <div className="drawer-section-title" style={{ marginTop: '12px' }}>Devices</div>

                        {/* ATEM / Switcher */}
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
                                        <div className="form-group" style={{ marginBottom: '10px' }}>
                                            <label style={{ marginBottom: '6px', display: 'block' }}>Switcher Type</label>
                                            <div style={{ display: 'flex', gap: '6px' }}>
                                                {[{ v: 'atem', label: 'Physical ATEM' }, { v: 'virtual', label: 'Virtual Switcher' }].map(opt => (
                                                    <button key={opt.v} type="button"
                                                        onClick={() => handleInputChange('switcher_type', opt.v)}
                                                        style={{
                                                            flex: 1, padding: '6px 10px', fontSize: '11px', borderRadius: '6px', border: '1px solid',
                                                            borderColor: formData.switcher_type === opt.v ? 'var(--water, #06b6d4)' : 'var(--metal-border)',
                                                            background: formData.switcher_type === opt.v ? 'rgba(6,182,212,0.1)' : 'var(--card)',
                                                            color: formData.switcher_type === opt.v ? 'var(--water, #06b6d4)' : 'var(--text-muted)',
                                                            cursor: 'pointer', fontWeight: formData.switcher_type === opt.v ? 600 : 400
                                                        }}
                                                    >{opt.label}</button>
                                                ))}
                                            </div>
                                        </div>
                                        {formData.switcher_type !== 'virtual' ? (
                                            <div className="form-group">
                                                <label>ATEM IP Address</label>
                                                <input type="text" value={formData.atem_ip} onChange={(e) => handleInputChange('atem_ip', e.target.value)} placeholder="192.168.1.200" />
                                            </div>
                                        ) : (
                                            <div className="drawer-hint">ProductionAIO will cut between your Video Sources in software. Add your camera feeds using the Video Sources card.</div>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Video Sources */}
                        {visibleSections.video_sources && (
                            <VideoSourcesCard
                                formData={formData}
                                setFormData={setFormData}
                                expanded={expandedSection === 'video_sources'}
                                onToggle={() => toggleSection('video_sources')}
                                onRemove={() => handleRemoveDevice('video_sources')}
                                summary={videoSourcesSummary()}
                            />
                        )}

                        {/* PTZ Cameras */}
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
                                            <React.Fragment key={idx}>
                                                <div className="camera-input-group">
                                                    <input type="text" placeholder="cam1" value={camera.id} onChange={(e) => handleCameraChange(idx, 'id', e.target.value)} />
                                                    <input type="text" placeholder="192.168.1.50" value={camera.ip} onChange={(e) => handleCameraChange(idx, 'ip', e.target.value)} />
                                                    <input type="number" placeholder="52381" value={camera.port} onChange={(e) => handleCameraChange(idx, 'port', parseInt(e.target.value))} className="camera-port-input" />
                                                    <input type="number" placeholder="#" value={camera.atem_input} onChange={(e) => handleCameraChange(idx, 'atem_input', e.target.value ? parseInt(e.target.value) : '')} min="1" max="8" className="camera-atem-input" title="ATEM input number (1-8)" />
                                                    {formData.cameras.length > 1 && (
                                                        <button className="btn-remove" onClick={() => removeCamera(idx)} type="button">&times;</button>
                                                    )}
                                                </div>
                                                <div className="camera-stream-row">
                                                    <input
                                                        type="text"
                                                        className="camera-rtsp-input"
                                                        placeholder="Optional preview URL — HLS .m3u8 or HTTP MP4"
                                                        value={camera.stream_url || ''}
                                                        onChange={(e) => handleCameraChange(idx, 'stream_url', e.target.value)}
                                                        title="View-only live preview shown in the PTZ card. Leave blank to disable."
                                                    />
                                                </div>
                                            </React.Fragment>
                                        ))}
                                        <button className="btn-add" onClick={addCamera} type="button" style={{ marginTop: '6px' }}>+ Add Camera</button>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Audio Mixer */}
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
                                            <input type="text" value={formData.mixer_ip} onChange={(e) => handleInputChange('mixer_ip', e.target.value)} placeholder="192.168.1.20 or SIM" />
                                            <div className="drawer-hint">Enter the X32/M32 IP address, or "SIM" for simulator mode.</div>
                                        </div>
                                        <div className="form-group">
                                            <label>Mixer Type</label>
                                            <select value={formData.mixer_type || 'behringer'} onChange={(e) => handleInputChange('mixer_type', e.target.value)}>
                                                <option value="behringer">Behringer X32 / Midas M32</option>
                                            </select>
                                        </div>
                                        <div className="form-group">
                                            <label>Stream Mix Bus</label>
                                            <select value={formData.mixer_bus || ''} onChange={(e) => handleInputChange('mixer_bus', e.target.value)}>
                                                <option value="">None (Main mix only)</option>
                                                {Array.from({ length: 16 }, (_, i) => (
                                                    <option key={i + 1} value={String(i + 1).padStart(2, '0')}>Bus {i + 1}</option>
                                                ))}
                                            </select>
                                            <div className="drawer-hint">Select the bus assigned to your stream feed.</div>
                                        </div>
                                        {formData.mixer_bus && (
                                            <div className="form-group">
                                                <label className="mixer-checkbox-label">
                                                    <input type="checkbox" checked={formData.mixer_show_main || false} onChange={(e) => handleInputChange('mixer_show_main', e.target.checked)} />
                                                    Allow FOH / Main mix access
                                                </label>
                                                <div className="drawer-hint">When enabled, a Stream/FOH toggle appears in the mixer panel.</div>
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Empty state */}
                        {!hasAnyDevice && !showAddDevice && (
                            <div className="device-empty-state">
                                <div className="device-empty-icon">+</div>
                                <div className="device-empty-text">Add your first device to get started</div>
                            </div>
                        )}

                        {/* Add Device picker */}
                        {availableDeviceTypes.length > 0 && (
                            showAddDevice ? (
                                <div className="add-device-picker">
                                    <div className="add-device-picker-label">Select device type</div>
                                    <div className="add-device-options">
                                        {availableDeviceTypes.map(dt => (
                                            <button key={dt.key} className="add-device-option" onClick={() => handleAddDevice(dt.key)} type="button">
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
                            <button className="btn-demo" onClick={handleDemoMode} disabled={loading || isConnected} type="button" title="Connect with simulated hardware for testing">
                                Demo Mode
                            </button>
                            <div className="drawer-footer-right">
                                <button className="btn-secondary" onClick={onClose} type="button">Cancel</button>
                                {isConnected ? (
                                    <button className="btn-primary" onClick={handleSave} disabled={loading || !formData.name} type="button">Save</button>
                                ) : (
                                    <>
                                        <button className="btn-primary" onClick={handleSave} disabled={loading || !formData.name} type="button">Save</button>
                                        <button className="btn-primary btn-connect" onClick={async () => { const ok = await handleSave(false); if (ok) handleConnect(); }} disabled={loading || !formData.name} type="button">
                                            Save &amp; Connect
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
