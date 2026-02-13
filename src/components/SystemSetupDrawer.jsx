const { ipcRenderer } = require('electron');

// Default ports and protocol info per mixer type
const MIXER_DEFAULTS = {
    behringer:  { port: 10023, protocol: 'OSC (UDP)' },
    yamaha:     { port: 49280, protocol: 'OSC (UDP)' },
    allenheath: { port: 51325, protocol: 'MIDI (TCP)' }
};

// Console-style setup drawer (profiles + form) replacing the old full-screen modal vibe.
function SystemSetupDrawer({ isOpen, onClose, onConnect, isConnected }) {
    const [profiles, setProfiles] = React.useState([]);
    const [selectedProfile, setSelectedProfile] = React.useState(null);
    const [formData, setFormData] = React.useState({
        name: '',
        mixer_ip: '',
        mixer_port: 10023,
        mixer_type: 'behringer',
        cameras: [{ id: 'cam1', ip: '', port: 52381, rtsp_url: '', atem_input: '' }],
        atem_ip: '',
        atem_id: 'atem1'
    });
    const [loading, setLoading] = React.useState(false);
    const [showNetworkSelector, setShowNetworkSelector] = React.useState(false);
    const [selectedNetworkInterface, setSelectedNetworkInterface] = React.useState(null);

    React.useEffect(() => {
        if (isOpen) {
            setLoading(false); // Reset loading state so buttons aren't stuck grey
            loadProfiles();
        }
    }, [isOpen]);

    const loadProfiles = async () => {
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'LOAD_PROFILES',
                data: {}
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
            cameras: (profile.cameras || [{ id: 'cam1', ip: '', port: 52381 }]).map(c => ({
                ...c,
                rtsp_url: c.rtsp_url || '',
                atem_input: c.atem_input || ''
            })),
            atem_ip: profile.atem_ip || '',
            atem_id: profile.atem_id || 'atem1'
        });
        if (profile.network_interface) {
            setSelectedNetworkInterface(profile.network_interface);
        }
    };

    const handleInputChange = (field, value) => {
        setFormData(prev => {
            const next = { ...prev, [field]: value };
            // Auto-set port when mixer type changes (only if current port is a known default)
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
            cameras: [...prev.cameras, { id: `cam${prev.cameras.length + 1}`, ip: '', port: 52381, rtsp_url: '', atem_input: '' }]
        }));
    };

    const removeCamera = (index) => {
        setFormData(prev => ({
            ...prev,
            cameras: prev.cameras.filter((_, i) => i !== index)
        }));
    };

    const handleSave = async () => {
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
            const connectionData = {
                ...formData,
                network_interface: selectedNetworkInterface
            };

            const response = await ipcRenderer.invoke('send-command', {
                type: 'CONNECT_CHURCH',
                data: connectionData
            });
            if (response.status === 'ok') {
                // Check if mixer actually connected
                if (response.mixer_connected === false) {
                    const proto = MIXER_DEFAULTS[formData.mixer_type]?.protocol || 'unknown';
                    alert(`Warning: Mixer did not respond at ${formData.mixer_ip}:${formData.mixer_port} (${proto}).\nThe app will connect anyway — check your mixer IP/port.`);
                }
                if (onConnect) onConnect(connectionData, response);
                onClose();
            } else {
                alert('Connection failed: ' + (response.message || 'Unknown error'));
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
            name: 'Demo System',
            mixer_ip: 'SIM',
            mixer_port: 9000,
            mixer_type: 'behringer',
            cameras: [
                { id: 'cam1', ip: 'SIM', port: 52381, rtsp_url: '', atem_input: 1 },
                { id: 'cam2', ip: 'SIM', port: 52381, rtsp_url: '', atem_input: 2 }
            ],
            atem_ip: 'SIM',
            atem_id: 'atem1',
            _demo: true
        };

        // Fire backend connect, but don't block on it — enter demo regardless
        try {
            ipcRenderer.invoke('send-command', {
                type: 'CONNECT_CHURCH',
                data: demoData
            }).catch(() => {});
        } catch (e) {
            // Backend may not be ready — that's fine for demo
        }

        // Always enter connected state immediately
        if (onConnect) onConnect(demoData, { status: 'ok' });
        onClose();
        setLoading(false);
    };

    if (!isOpen) return null;

    return (
        <>
            <div className="drawer-scrim" onClick={onClose} />
            <div className="drawer" role="dialog" aria-label="System setup" onClick={(e) => e.stopPropagation()}>
                <div className="drawer-header">
                    <div className="drawer-title">System Setup</div>
                    <button className="drawer-close" onClick={onClose} type="button">×</button>
                </div>

                <div className="drawer-body">
                    <div className="drawer-left">
                        <div className="drawer-section-title">Systems</div>
                        <div className="drawer-list">
                            {profiles.length === 0 ? (
                                <div className="drawer-empty">No saved systems</div>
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
                                            {profile.mixer_type || 'mixer'}{profile.mixer_ip ? ` • ${profile.mixer_ip}` : ''}
                                        </div>
                                    </button>
                                ))
                            )}
                        </div>

                        <div className="drawer-left-actions">
                            <button className="btn-secondary" onClick={handleSave} disabled={loading} type="button">
                                Save
                            </button>
                        </div>
                    </div>

                    <div className="drawer-right">
                        <div className="drawer-section-title">Network</div>
                        <div className="network-selector-section">
                            <div className="network-selector-header">
                                <label>Interface</label>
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
                                <div className="drawer-hint">Choose the NIC connected to your production network.</div>
                            )}
                        </div>

                        <div className="drawer-section-title">Devices</div>
                        <div className="form-section">
                            <div className="form-group">
                                <label>System Name</label>
                                <input
                                    type="text"
                                    value={formData.name}
                                    onChange={(e) => handleInputChange('name', e.target.value)}
                                    placeholder="Main Campus"
                                />
                            </div>

                            <div className="drawer-grid-2">
                                <div className="form-group">
                                    <label>Mixer IP</label>
                                    <input
                                        type="text"
                                        value={formData.mixer_ip}
                                        onChange={(e) => handleInputChange('mixer_ip', e.target.value)}
                                        placeholder="192.168.1.100"
                                    />
                                </div>

                                <div className="form-group">
                                    <label>Mixer Type</label>
                                    <select
                                        value={formData.mixer_type}
                                        onChange={(e) => handleInputChange('mixer_type', e.target.value)}
                                    >
                                        <option value="behringer">Behringer X32/M32</option>
                                        <option value="yamaha">Yamaha QL/CL/TF</option>
                                        <option value="allenheath">Allen & Heath SQ</option>
                                    </select>
                                </div>

                                <div className="form-group">
                                    <label>Mixer Port <span className="form-hint-inline">{MIXER_DEFAULTS[formData.mixer_type]?.protocol || ''}</span></label>
                                    <input
                                        type="number"
                                        value={formData.mixer_port}
                                        onChange={(e) => handleInputChange('mixer_port', parseInt(e.target.value))}
                                    />
                                </div>

                                <div className="form-group">
                                    <label>ATEM IP</label>
                                    <input
                                        type="text"
                                        value={formData.atem_ip}
                                        onChange={(e) => handleInputChange('atem_ip', e.target.value)}
                                        placeholder="192.168.1.200"
                                    />
                                </div>
                            </div>

                            <div className="cameras-section">
                                <div className="section-header">
                                    <h4>Cameras</h4>
                                    <button className="btn-add" onClick={addCamera} type="button">Add</button>
                                </div>
                                {formData.cameras.map((camera, idx) => (
                                    <div key={idx} className="camera-entry">
                                        <div className="camera-input-group">
                                            <input
                                                type="text"
                                                placeholder="ID"
                                                value={camera.id}
                                                onChange={(e) => handleCameraChange(idx, 'id', e.target.value)}
                                            />
                                            <input
                                                type="text"
                                                placeholder="VISCA IP"
                                                value={camera.ip}
                                                onChange={(e) => handleCameraChange(idx, 'ip', e.target.value)}
                                            />
                                            <input
                                                type="number"
                                                placeholder="Port"
                                                value={camera.port}
                                                onChange={(e) => handleCameraChange(idx, 'port', parseInt(e.target.value))}
                                                className="camera-port-input"
                                            />
                                            <input
                                                type="number"
                                                placeholder="ATEM In"
                                                value={camera.atem_input}
                                                onChange={(e) => handleCameraChange(idx, 'atem_input', e.target.value ? parseInt(e.target.value) : '')}
                                                min="1"
                                                max="8"
                                                className="camera-atem-input"
                                                title="ATEM input number (1-8) this camera is connected to"
                                            />
                                            {formData.cameras.length > 1 && (
                                                <button className="btn-remove" onClick={() => removeCamera(idx)} type="button">×</button>
                                            )}
                                        </div>
                                        <div className="camera-stream-row">
                                            <input
                                                type="text"
                                                placeholder={camera.ip ? `rtsp://${camera.ip}:554/stream1` : 'RTSP URL'}
                                                value={camera.rtsp_url}
                                                onChange={(e) => handleCameraChange(idx, 'rtsp_url', e.target.value)}
                                                className="camera-rtsp-input"
                                            />
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>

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
