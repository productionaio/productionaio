const { ipcRenderer } = require('electron');

function ConnectionModal({ isOpen, onClose, onConnect }) {
    const [profiles, setProfiles] = React.useState([]);
    const [selectedProfile, setSelectedProfile] = React.useState(null);
    const [formData, setFormData] = React.useState({
        name: '',
        mixer_ip: '',
        mixer_port: 9000,
        mixer_type: 'behringer',
        cameras: [{ id: 'cam1', ip: '', port: 52381 }],
        atem_ip: '',
        atem_id: 'atem1'
    });
    const [loading, setLoading] = React.useState(false);
    const [showNetworkSelector, setShowNetworkSelector] = React.useState(false);
    const [selectedNetworkInterface, setSelectedNetworkInterface] = React.useState(null);

    React.useEffect(() => {
        if (isOpen) {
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
        setFormData({
            name: profile.name || '',
            mixer_ip: profile.mixer_ip || '',
            mixer_port: profile.mixer_port || 9000,
            mixer_type: profile.mixer_type || 'behringer',
            cameras: profile.cameras || [{ id: 'cam1', ip: '', port: 52381 }],
            atem_ip: profile.atem_ip || '',
            atem_id: profile.atem_id || 'atem1'
        });
        // Restore network interface if saved
        if (profile.network_interface) {
            setSelectedNetworkInterface(profile.network_interface);
        }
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
            cameras: [...prev.cameras, { id: `cam${prev.cameras.length + 1}`, ip: '', port: 52381 }]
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
            // Include network interface in profile data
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
                alert('Profile saved successfully!');
            }
        } catch (error) {
            alert('Failed to save profile: ' + error.message);
        } finally {
            setLoading(false);
        }
    };

    const handleConnect = async () => {
        setLoading(true);
        try {
            // Include network interface in connection data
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
                alert('Connection failed: ' + response.message);
            }
        } catch (error) {
            alert('Connection error: ' + error.message);
        } finally {
            setLoading(false);
        }
    };

    if (!isOpen) return null;

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div className="modal-content" onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                    <h2>🏛️ Church Connection</h2>
                    <button className="modal-close" onClick={onClose}>×</button>
                </div>

                <div className="modal-body">
                    <div className="network-selector-section">
                        <div className="network-selector-header">
                            <label>Network Interface</label>
                            <button 
                                className="btn-network-select" 
                                onClick={() => setShowNetworkSelector(true)}
                                type="button"
                            >
                                🌐 Configure Network
                            </button>
                        </div>
                        {selectedNetworkInterface && (
                            <div className="selected-network-info">
                                <span className="network-name">{selectedNetworkInterface.name}</span>
                                <span className="network-ip">
                                    {selectedNetworkInterface.addresses?.[0]?.address || 'No IP'}
                                </span>
                            </div>
                        )}
                    </div>

                    <div className="profile-section">
                        <h3>Saved Profiles</h3>
                        <div className="profile-list">
                            {profiles.length === 0 ? (
                                <p className="no-profiles">No saved profiles</p>
                            ) : (
                                profiles.map((profile, idx) => (
                                    <div
                                        key={idx}
                                        className={`profile-item ${selectedProfile?.name === profile.name ? 'selected' : ''}`}
                                        onClick={() => handleProfileSelect(profile)}
                                    >
                                        {profile.name}
                                    </div>
                                ))
                            )}
                        </div>
                    </div>

                    <div className="form-section">
                        <h3>Connection Settings</h3>
                        
                        <div className="form-group">
                            <label>Church Name</label>
                            <input
                                type="text"
                                value={formData.name}
                                onChange={(e) => handleInputChange('name', e.target.value)}
                                placeholder="Main Campus"
                            />
                        </div>

                        <div className="form-group">
                            <label>Audio Mixer IP</label>
                            <input
                                type="text"
                                value={formData.mixer_ip}
                                onChange={(e) => handleInputChange('mixer_ip', e.target.value)}
                                placeholder="192.168.1.100"
                            />
                        </div>

                        <div className="form-group">
                            <label>Mixer Port</label>
                            <input
                                type="number"
                                value={formData.mixer_port}
                                onChange={(e) => handleInputChange('mixer_port', parseInt(e.target.value))}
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
                            <label>ATEM Video Switcher IP (Optional)</label>
                            <input
                                type="text"
                                value={formData.atem_ip}
                                onChange={(e) => handleInputChange('atem_ip', e.target.value)}
                                placeholder="192.168.1.200"
                            />
                        </div>

                        <div className="cameras-section">
                            <div className="section-header">
                                <h4>PTZ Cameras</h4>
                                <button className="btn-add" onClick={addCamera}>+ Add Camera</button>
                            </div>
                            {formData.cameras.map((camera, idx) => (
                                <div key={idx} className="camera-input-group">
                                    <input
                                        type="text"
                                        placeholder="Camera ID"
                                        value={camera.id}
                                        onChange={(e) => handleCameraChange(idx, 'id', e.target.value)}
                                    />
                                    <input
                                        type="text"
                                        placeholder="IP Address"
                                        value={camera.ip}
                                        onChange={(e) => handleCameraChange(idx, 'ip', e.target.value)}
                                    />
                                    <input
                                        type="number"
                                        placeholder="Port"
                                        value={camera.port}
                                        onChange={(e) => handleCameraChange(idx, 'port', parseInt(e.target.value))}
                                    />
                                    {formData.cameras.length > 1 && (
                                        <button className="btn-remove" onClick={() => removeCamera(idx)}>×</button>
                                    )}
                                </div>
                            ))}
                        </div>
                    </div>
                </div>

                <div className="modal-footer">
                    <button className="btn-secondary" onClick={handleSave} disabled={loading}>
                        💾 Save Profile
                    </button>
                    <button className="btn-primary" onClick={handleConnect} disabled={loading || !formData.name}>
                        🔌 Connect
                    </button>
                </div>
            </div>

            <NetworkSelector
                isOpen={showNetworkSelector}
                onClose={() => setShowNetworkSelector(false)}
                selectedInterface={selectedNetworkInterface}
                onSelect={(iface) => {
                    setSelectedNetworkInterface(iface);
                    // Store in formData for saving
                    setFormData(prev => ({ ...prev, network_interface: iface }));
                }}
            />
        </div>
    );
}
