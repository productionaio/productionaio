const { ipcRenderer } = require('electron');

/**
 * SetupWizard — Step-by-step device configuration wizard
 *
 * Steps:
 *  1. Welcome / Profile Name
 *  2. Network Scan (auto-detect devices)
 *  3. PTZ Cameras configuration + test
 *  4. Video & Audio Sources
 *  5. Switcher (ATEM or Virtual)
 *  6. Review & Save
 */

const WIZARD_STEPS_LOCAL = [
    { id: 'welcome',  label: 'Welcome',  icon: '1' },
    { id: 'scan',     label: 'Scan',     icon: '2' },
    { id: 'cameras',  label: 'Cameras',  icon: '3' },
    { id: 'sources',  label: 'Sources',  icon: '4' },
    { id: 'atem',     label: 'Switcher', icon: '5' },
    { id: 'review',   label: 'Review',   icon: '6' },
];

// Remote operators can't scan the bridge's local network
const WIZARD_STEPS_REMOTE = [
    { id: 'welcome',  label: 'Welcome',  icon: '1' },
    { id: 'cameras',  label: 'Cameras',  icon: '2' },
    { id: 'sources',  label: 'Sources',  icon: '3' },
    { id: 'atem',     label: 'Switcher', icon: '4' },
    { id: 'review',   label: 'Review',   icon: '5' },
];

function SetupWizard({ onComplete, onCancel, isRemote = false, existingProfile = null }) {
    const WIZARD_STEPS = isRemote ? WIZARD_STEPS_REMOTE : WIZARD_STEPS_LOCAL;
    const [currentStep, setCurrentStep] = React.useState(0);
    const [profileName, setProfileName] = React.useState(existingProfile?.name || '');

    // Network scan state
    const [scanResults, setScanResults] = React.useState([]);
    const [scanning, setScanning] = React.useState(false);
    const [scanSubnet, setScanSubnet] = React.useState('');
    const [scanError, setScanError] = React.useState('');

    // Camera state
    const [cameras, setCameras] = React.useState(existingProfile?.cameras || []);
    const [cameraTestResults, setCameraTestResults] = React.useState({});
    const [cameraTesting, setCameraTesting] = React.useState({});

    // Switcher type state
    const [switcherType, setSwitcherType] = React.useState(existingProfile?.switcher_type || 'atem');

    // ATEM state
    const [atemIp, setAtemIp] = React.useState(existingProfile?.atem_ip || '');
    const [atemTestResult, setAtemTestResult] = React.useState(null);
    const [atemTesting, setAtemTesting] = React.useState(false);

    // Network interface state
    const [networkInterfaces, setNetworkInterfaces] = React.useState([]);
    const [deviceInterface, setDeviceInterface] = React.useState(existingProfile?.device_interface || null);
    const [internetInterface, setInternetInterface] = React.useState(existingProfile?.internet_interface || null);
    const [loadingInterfaces, setLoadingInterfaces] = React.useState(false);

    // Video sources state
    const [videoSources, setVideoSources] = React.useState(existingProfile?.video_sources || []);
    const [captureDevices, setCaptureDevices] = React.useState([]);
    const [loadingCapture, setLoadingCapture] = React.useState(false);
    const [addSourceType, setAddSourceType] = React.useState('usb');

    // Audio source state
    const [audioSource, setAudioSource] = React.useState(
        existingProfile?.audio_source || { type: 'built-in', name: '', av_delay: 0 }
    );

    // ─── Network Interfaces ───────────────────────────────────────────

    const loadNetworkInterfaces = async () => {
        setLoadingInterfaces(true);
        try {
            const ifaces = await ipcRenderer.invoke('get-network-interfaces');
            setNetworkInterfaces(ifaces || []);
            // Auto-select defaults if not already set
            if (!deviceInterface && ifaces && ifaces.length > 0) {
                // Pick first external (non-internal) interface for devices
                const external = ifaces.find(i => !i.internal);
                if (external) setDeviceInterface(external);
            }
        } catch (error) {
            console.error('Failed to load network interfaces:', error);
            setNetworkInterfaces([]);
        } finally {
            setLoadingInterfaces(false);
        }
    };

    // Load interfaces when entering the scan step; detect capture devices on sources step
    React.useEffect(() => {
        const stepId = WIZARD_STEPS[currentStep]?.id;
        if (stepId === 'scan' && networkInterfaces.length === 0) {
            loadNetworkInterfaces();
        }
        if (stepId === 'sources' && captureDevices.length === 0) {
            loadCaptureDevices();
        }
    }, [currentStep]);

    // ─── Network Scan ────────────────────────────────────────────────

    const runNetworkScan = async () => {
        setScanning(true);
        setScanError('');
        setScanResults([]);
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'SCAN_NETWORK',
                data: { subnet: scanSubnet || null }
            });
            if (response.status === 'ok' && response.scan) {
                const scan = response.scan;
                if (scan.error) {
                    setScanError(scan.error);
                } else {
                    setScanResults(scan.devices || []);
                    if (scan.subnet && !scanSubnet) {
                        setScanSubnet(scan.subnet);
                    }
                }
            } else {
                setScanError(response.message || 'Scan failed');
            }
        } catch (e) {
            setScanError(`Scan error: ${e.message}`);
        } finally {
            setScanning(false);
        }
    };

    const applyScannedDevice = (device) => {
        const type = device.device_type;
        if (type === 'visca') {
            // Add camera if not already in list
            const existing = cameras.find(c => c.ip === device.ip);
            if (!existing) {
                const newCam = {
                    id: `camera_${cameras.length + 1}`,
                    ip: device.ip,
                    port: device.port,
                    rtsp_url: '',
                };
                setCameras(prev => [...prev, newCam]);
                if (window.showToast) window.showToast(`Camera added: ${device.ip}`, 'success');
            }
        } else if (type === 'atem') {
            setAtemIp(device.ip);
            if (window.showToast) window.showToast(`ATEM set to ${device.ip}`, 'success');
        }
    };

    // ─── Capture Device Detection ────────────────────────────────────

    const loadCaptureDevices = async () => {
        setLoadingCapture(true);
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'LIST_CAPTURE_DEVICES',
                data: {}
            });
            if (response?.status === 'ok' && Array.isArray(response.devices)) {
                setCaptureDevices(response.devices);
            }
        } catch (e) {
            console.warn('Could not list capture devices:', e);
        } finally {
            setLoadingCapture(false);
        }
    };

    // ─── Video Source Management ─────────────────────────────────────

    const addVideoSource = () => {
        const id = `source_${Date.now()}`;
        const base = { id, type: addSourceType, name: '' };
        if (addSourceType === 'usb') {
            base.device_index = captureDevices.length > 0 ? captureDevices[0].index : 0;
            base.device_name = captureDevices.length > 0 ? captureDevices[0].name : '';
        } else if (addSourceType === 'ndi') {
            base.ndi_source = '';
        } else if (addSourceType === 'rtsp') {
            base.url = '';
        }
        setVideoSources(prev => [...prev, base]);
    };

    const addCaptureDeviceAsSource = (dev) => {
        const already = videoSources.find(s => s.type === 'usb' && s.device_index === dev.index);
        if (already) return;
        setVideoSources(prev => [...prev, {
            id: `source_${Date.now()}`,
            type: 'usb',
            name: dev.name,
            device_index: dev.index,
            device_name: dev.name,
        }]);
    };

    const updateVideoSource = (idx, field, value) => {
        setVideoSources(prev => {
            const updated = [...prev];
            updated[idx] = { ...updated[idx], [field]: value };
            return updated;
        });
    };

    const removeVideoSource = (idx) => {
        setVideoSources(prev => prev.filter((_, i) => i !== idx));
    };

    // ─── Device Testing ──────────────────────────────────────────────

    const testDevice = async (ip, port, deviceType) => {
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'TEST_DEVICE',
                data: { ip, port, device_type: deviceType }
            });
            if (response.status === 'ok' && response.test) {
                return response.test;
            }
            return { reachable: false, response_time_ms: -1, error: response.message };
        } catch (e) {
            return { reachable: false, response_time_ms: -1, error: e.message };
        }
    };

    const testCamera = async (camId, ip, port) => {
        setCameraTesting(prev => ({ ...prev, [camId]: true }));
        setCameraTestResults(prev => ({ ...prev, [camId]: null }));
        const result = await testDevice(ip, port || 52381, 'visca');
        setCameraTestResults(prev => ({ ...prev, [camId]: result }));
        setCameraTesting(prev => ({ ...prev, [camId]: false }));
    };

    const testAtem = async () => {
        if (!atemIp) return;
        setAtemTesting(true);
        setAtemTestResult(null);
        const result = await testDevice(atemIp, 9910, 'atem');
        setAtemTestResult(result);
        setAtemTesting(false);
    };

    // ─── Camera Management ───────────────────────────────────────────

    const addCamera = () => {
        const id = `camera_${cameras.length + 1}`;
        setCameras(prev => [...prev, { id, ip: '', port: 52381, rtsp_url: '' }]);
    };

    const updateCamera = (index, field, value) => {
        setCameras(prev => {
            const updated = [...prev];
            updated[index] = { ...updated[index], [field]: value };
            return updated;
        });
    };

    const removeCamera = (index) => {
        setCameras(prev => prev.filter((_, i) => i !== index));
    };

    // ─── Final Save ──────────────────────────────────────────────────

    const buildProfile = () => {
        const profile = {
            name: profileName,
            cameras: cameras.filter(c => c.ip),
            switcher_type: switcherType,
            atem_ip: switcherType === 'atem' ? atemIp : '',
            atem_id: 'atem1',
            decklink: { enabled: false },
            video_sources: videoSources.filter(s => s.name || s.type === 'usb'),
            audio_source: audioSource,
        };
        if (deviceInterface) profile.device_interface = deviceInterface;
        if (internetInterface) profile.internet_interface = internetInterface;
        // Also store as network_interface for backward compat with CONNECT_CHURCH
        if (deviceInterface) profile.network_interface = deviceInterface;
        return profile;
    };

    const handleFinish = () => {
        const profile = buildProfile();
        if (onComplete) onComplete(profile);
    };

    // ─── Navigation ──────────────────────────────────────────────────

    const canProceed = () => {
        switch (WIZARD_STEPS[currentStep].id) {
            case 'welcome': return profileName.trim().length > 0;
            case 'scan': return true; // Scan is optional
            case 'cameras': return true; // Cameras optional
            case 'sources': return true; // Sources optional
            case 'atem': return true; // Switcher optional
            case 'review': return true;
            default: return true;
        }
    };

    const goNext = () => {
        if (currentStep < WIZARD_STEPS.length - 1) {
            setCurrentStep(prev => prev + 1);
        }
    };

    const goBack = () => {
        if (currentStep > 0) {
            setCurrentStep(prev => prev - 1);
        }
    };

    // ─── Test Result Badge ───────────────────────────────────────────

    const TestBadge = ({ result, testing }) => {
        if (testing) return <span className="test-badge testing">Testing...</span>;
        if (!result) return null;
        if (result.reachable) {
            return <span className="test-badge success">Connected ({result.response_time_ms}ms)</span>;
        }
        return <span className="test-badge failed">Unreachable</span>;
    };

    // ─── Step Renderers ──────────────────────────────────────────────

    const renderWelcome = () => (
        <div className="wizard-step-content">
            <div className="wizard-step-hero">
                <h2>Welcome to ProductionAIO</h2>
                <p>Let's set up your production environment. This wizard will help you discover and configure your devices.</p>
                {isRemote && (
                    <div className="wizard-remote-badge">
                        <span className="badge-remote">Remote Setup</span>
                        <p>An operator is setting up this system remotely.</p>
                    </div>
                )}
            </div>
            <div className="wizard-form-group">
                <label>Church / Venue Name</label>
                <input
                    type="text"
                    className="wizard-input"
                    placeholder="e.g. Grace Community Church"
                    value={profileName}
                    onChange={(e) => setProfileName(e.target.value)}
                    autoFocus
                />
                <span className="wizard-hint">This will be used as your profile name</span>
            </div>
        </div>
    );

    const getInterfaceLabel = (iface) => {
        if (!iface) return '';
        const addr = iface.addresses?.[0]?.address || 'No IP';
        return `${iface.name} — ${addr}`;
    };

    const renderScan = () => (
        <div className="wizard-step-content">
            <h2>Network & Scan</h2>
            <p>Select your network interfaces and scan for production devices.</p>

            {/* Network Interface Selection */}
            <div className="wizard-network-interfaces">
                <div className="wizard-form-row">
                    <div className="wizard-form-group wizard-flex-1">
                        <label>Device Network</label>
                        <select
                            className="wizard-select"
                            value={deviceInterface?.name || ''}
                            onChange={(e) => {
                                const iface = networkInterfaces.find(i => i.name === e.target.value);
                                setDeviceInterface(iface || null);
                            }}
                            disabled={loadingInterfaces}
                        >
                            <option value="">
                                {loadingInterfaces ? 'Loading...' : 'Auto-detect'}
                            </option>
                            {networkInterfaces.filter(i => !i.internal).map((iface, idx) => (
                                <option key={idx} value={iface.name}>
                                    {getInterfaceLabel(iface)}
                                </option>
                            ))}
                        </select>
                        <span className="wizard-hint">Network your cameras & switchers are on</span>
                    </div>
                    <div className="wizard-form-group wizard-flex-1">
                        <label>Internet Network</label>
                        <select
                            className="wizard-select"
                            value={internetInterface?.name || ''}
                            onChange={(e) => {
                                const iface = networkInterfaces.find(i => i.name === e.target.value);
                                setInternetInterface(iface || null);
                            }}
                            disabled={loadingInterfaces}
                        >
                            <option value="">
                                {loadingInterfaces ? 'Loading...' : 'Auto-detect (same as device)'}
                            </option>
                            {networkInterfaces.filter(i => !i.internal).map((iface, idx) => (
                                <option key={idx} value={iface.name}>
                                    {getInterfaceLabel(iface)}
                                </option>
                            ))}
                        </select>
                        <span className="wizard-hint">Network used for relay / remote operators</span>
                    </div>
                </div>
                <button
                    className="wizard-btn wizard-btn-small wizard-btn-secondary"
                    onClick={loadNetworkInterfaces}
                    disabled={loadingInterfaces}
                    style={{ alignSelf: 'flex-start', marginBottom: '8px' }}
                >
                    {loadingInterfaces ? 'Refreshing...' : 'Refresh Interfaces'}
                </button>
            </div>

            <div className="wizard-form-group">
                <label>Subnet (auto-detected)</label>
                <div className="wizard-input-row">
                    <input
                        type="text"
                        className="wizard-input"
                        placeholder="e.g. 192.168.1.0/24"
                        value={scanSubnet}
                        onChange={(e) => setScanSubnet(e.target.value)}
                    />
                    <button
                        className="wizard-btn wizard-btn-primary"
                        onClick={runNetworkScan}
                        disabled={scanning}
                    >
                        {scanning ? 'Scanning...' : 'Scan Network'}
                    </button>
                </div>
                <span className="wizard-hint">Leave blank to auto-detect your subnet</span>
            </div>

            {scanError && (
                <div className="wizard-error">{scanError}</div>
            )}

            {scanning && (
                <div className="wizard-scanning">
                    <div className="wizard-spinner"></div>
                    <span>Scanning network for devices...</span>
                </div>
            )}

            {scanResults.length > 0 && (
                <div className="wizard-scan-results">
                    <h3>Discovered Devices ({scanResults.length})</h3>
                    <div className="wizard-device-list">
                        {scanResults.map((device, idx) => (
                            <div key={idx} className="wizard-device-item">
                                <div className="wizard-device-info">
                                    <span className="wizard-device-name">{device.device_name}</span>
                                    <span className="wizard-device-ip">{device.ip}:{device.port}</span>
                                    <span className="wizard-device-latency">{device.response_time_ms}ms</span>
                                </div>
                                <button
                                    className="wizard-btn wizard-btn-small"
                                    onClick={() => applyScannedDevice(device)}
                                >
                                    Use
                                </button>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {!scanning && scanResults.length === 0 && scanSubnet && (
                <div className="wizard-empty-state">
                    <p>No devices found. You can manually enter device IPs in the next steps.</p>
                </div>
            )}
        </div>
    );

    const renderCameras = () => (
        <div className="wizard-step-content">
            <h2>PTZ Cameras</h2>
            <p>Add your VISCA-over-IP PTZ cameras. Skip if you don't have network PTZ cameras.</p>

            {cameras.map((cam, idx) => (
                <div key={idx} className="wizard-camera-card">
                    <div className="wizard-camera-header">
                        <span className="wizard-camera-label">Camera {idx + 1}</span>
                        <button
                            className="wizard-btn-icon"
                            onClick={() => removeCamera(idx)}
                            title="Remove camera"
                        >
                            &times;
                        </button>
                    </div>
                    <div className="wizard-form-row">
                        <div className="wizard-form-group wizard-flex-1">
                            <label>Camera ID</label>
                            <input
                                type="text"
                                className="wizard-input"
                                value={cam.id}
                                onChange={(e) => updateCamera(idx, 'id', e.target.value)}
                                placeholder="camera_1"
                            />
                        </div>
                        <div className="wizard-form-group wizard-flex-1">
                            <label>IP Address</label>
                            <input
                                type="text"
                                className="wizard-input"
                                value={cam.ip}
                                onChange={(e) => updateCamera(idx, 'ip', e.target.value)}
                                placeholder="192.168.1.100"
                            />
                        </div>
                        <div className="wizard-form-group" style={{ width: '100px' }}>
                            <label>Port</label>
                            <input
                                type="number"
                                className="wizard-input"
                                value={cam.port}
                                onChange={(e) => updateCamera(idx, 'port', parseInt(e.target.value) || 52381)}
                            />
                        </div>
                    </div>
                    <div className="wizard-form-group">
                        <label>RTSP URL (optional, for preview)</label>
                        <input
                            type="text"
                            className="wizard-input"
                            value={cam.rtsp_url || ''}
                            onChange={(e) => updateCamera(idx, 'rtsp_url', e.target.value)}
                            placeholder="rtsp://192.168.1.100:554/live"
                        />
                    </div>
                    <div className="wizard-test-row">
                        <button
                            className="wizard-btn wizard-btn-secondary"
                            onClick={() => testCamera(cam.id, cam.ip, cam.port)}
                            disabled={!cam.ip || cameraTesting[cam.id]}
                        >
                            {cameraTesting[cam.id] ? 'Testing...' : 'Test Connection'}
                        </button>
                        <TestBadge result={cameraTestResults[cam.id]} testing={cameraTesting[cam.id]} />
                    </div>
                </div>
            ))}

            <button className="wizard-btn wizard-btn-add" onClick={addCamera}>
                + Add Camera
            </button>
        </div>
    );

    const SOURCE_TYPE_LABELS = { usb: 'USB / Built-in', ndi: 'NDI', rtsp: 'RTSP / IP' };

    const renderSources = () => (
        <div className="wizard-step-content">
            <h2>Video &amp; Audio Sources</h2>
            <p>Configure the video inputs available in your workspace. Each source will appear as a feed you can monitor or stream.</p>

            {/* Detected USB / built-in capture devices */}
            <div className="wizard-sources-detected">
                <div className="wizard-sources-detected-header">
                    <span className="wizard-section-label">Detected USB / Built-in Devices</span>
                    <button
                        className="wizard-btn wizard-btn-small wizard-btn-secondary"
                        onClick={loadCaptureDevices}
                        disabled={loadingCapture}
                    >
                        {loadingCapture ? 'Scanning...' : 'Refresh'}
                    </button>
                </div>
                {loadingCapture && (
                    <div className="wizard-scanning" style={{ padding: '8px 0' }}>
                        <div className="wizard-spinner"></div>
                        <span>Detecting capture devices...</span>
                    </div>
                )}
                {!loadingCapture && captureDevices.length === 0 && (
                    <p className="wizard-hint" style={{ margin: '4px 0 8px' }}>No USB/built-in capture devices detected. Make sure your camera or capture card is connected.</p>
                )}
                {captureDevices.length > 0 && (
                    <div className="wizard-capture-device-list">
                        {captureDevices.map((dev, idx) => {
                            const alreadyAdded = videoSources.some(s => s.type === 'usb' && s.device_index === dev.index);
                            return (
                                <div key={idx} className="wizard-capture-device-row">
                                    <span className="wizard-capture-device-name">{dev.name}</span>
                                    <button
                                        className={`wizard-btn wizard-btn-small ${alreadyAdded ? 'wizard-btn-ghost' : 'wizard-btn-secondary'}`}
                                        onClick={() => addCaptureDeviceAsSource(dev)}
                                        disabled={alreadyAdded}
                                    >
                                        {alreadyAdded ? 'Added' : '+ Add'}
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            {/* Configured sources list */}
            {videoSources.length > 0 && (
                <div style={{ marginTop: '16px' }}>
                    <span className="wizard-section-label">Configured Sources</span>
                    {videoSources.map((src, idx) => (
                        <div key={src.id} className="wizard-camera-card" style={{ marginTop: '8px' }}>
                            <div className="wizard-camera-header">
                                <span className="wizard-camera-label">
                                    <span className="wizard-source-type-badge">{SOURCE_TYPE_LABELS[src.type] || src.type}</span>
                                </span>
                                <button
                                    className="wizard-btn-icon"
                                    onClick={() => removeVideoSource(idx)}
                                    title="Remove source"
                                >
                                    &times;
                                </button>
                            </div>
                            <div className="wizard-form-row">
                                <div className="wizard-form-group wizard-flex-1">
                                    <label>Display Name</label>
                                    <input
                                        type="text"
                                        className="wizard-input"
                                        value={src.name}
                                        onChange={(e) => updateVideoSource(idx, 'name', e.target.value)}
                                        placeholder={src.type === 'usb' ? (src.device_name || 'Camera 1') : src.type === 'ndi' ? 'Stage Camera' : 'Sanctuary Feed'}
                                    />
                                </div>
                                {src.type === 'usb' && captureDevices.length > 0 && (
                                    <div className="wizard-form-group wizard-flex-1">
                                        <label>Device</label>
                                        <select
                                            className="wizard-select"
                                            value={src.device_index}
                                            onChange={(e) => {
                                                const dev = captureDevices[parseInt(e.target.value)];
                                                updateVideoSource(idx, 'device_index', parseInt(e.target.value));
                                                if (dev) updateVideoSource(idx, 'device_name', dev.name);
                                            }}
                                        >
                                            {captureDevices.map((dev, di) => (
                                                <option key={di} value={dev.index}>{dev.name}</option>
                                            ))}
                                        </select>
                                    </div>
                                )}
                                {src.type === 'ndi' && (
                                    <div className="wizard-form-group wizard-flex-1">
                                        <label>NDI Source Name</label>
                                        <input
                                            type="text"
                                            className="wizard-input"
                                            value={src.ndi_source || ''}
                                            onChange={(e) => updateVideoSource(idx, 'ndi_source', e.target.value)}
                                            placeholder="CAMERA1 (NDI HX)"
                                        />
                                    </div>
                                )}
                                {src.type === 'rtsp' && (
                                    <div className="wizard-form-group wizard-flex-1">
                                        <label>RTSP URL</label>
                                        <input
                                            type="text"
                                            className="wizard-input"
                                            value={src.url || ''}
                                            onChange={(e) => updateVideoSource(idx, 'url', e.target.value)}
                                            placeholder="rtsp://192.168.1.50:554/live"
                                        />
                                    </div>
                                )}
                            </div>
                        </div>
                    ))}
                </div>
            )}

            {/* Add source manually */}
            <div className="wizard-add-source-row" style={{ marginTop: '16px', display: 'flex', gap: '8px', alignItems: 'center' }}>
                <select
                    className="wizard-select"
                    value={addSourceType}
                    onChange={(e) => setAddSourceType(e.target.value)}
                    style={{ width: 'auto' }}
                >
                    <option value="usb">USB / Built-in</option>
                    <option value="ndi">NDI</option>
                    <option value="rtsp">RTSP / IP</option>
                </select>
                <button className="wizard-btn wizard-btn-add" style={{ margin: 0 }} onClick={addVideoSource}>
                    + Add Source
                </button>
            </div>

            {/* Audio Source */}
            <div style={{ marginTop: '24px', borderTop: '1px solid var(--border-color)', paddingTop: '16px' }}>
                <span className="wizard-section-label">Audio Source</span>
                <p className="wizard-hint" style={{ margin: '4px 0 12px' }}>The audio feed sent to streams. Video and audio will be mixed at the selected delay offset.</p>
                <div className="wizard-form-row">
                    <div className="wizard-form-group wizard-flex-1">
                        <label>Source Type</label>
                        <select
                            className="wizard-select"
                            value={audioSource.type}
                            onChange={(e) => setAudioSource(prev => ({ ...prev, type: e.target.value }))}
                        >
                            <option value="built-in">Built-in / Default</option>
                            <option value="usb">USB Audio Device</option>
                            <option value="none">No Audio</option>
                        </select>
                    </div>
                    {audioSource.type !== 'none' && (
                        <div className="wizard-form-group wizard-flex-1">
                            <label>Device Name (optional)</label>
                            <input
                                type="text"
                                className="wizard-input"
                                value={audioSource.name}
                                onChange={(e) => setAudioSource(prev => ({ ...prev, name: e.target.value }))}
                                placeholder="e.g. Focusrite USB"
                            />
                        </div>
                    )}
                </div>
                {audioSource.type !== 'none' && (
                    <div className="wizard-form-group" style={{ marginTop: '8px' }}>
                        <label>A/V Delay: {audioSource.av_delay}ms</label>
                        <input
                            type="range"
                            min="0"
                            max="2000"
                            step="10"
                            value={audioSource.av_delay}
                            onChange={(e) => setAudioSource(prev => ({ ...prev, av_delay: parseInt(e.target.value) }))}
                            style={{ width: '100%', marginTop: '4px' }}
                        />
                        <span className="wizard-hint">Add delay to audio if it arrives ahead of video (common with capture cards)</span>
                    </div>
                )}
            </div>
        </div>
    );

    const renderAtem = () => (
        <div className="wizard-step-content">
            <h2>Video Switcher</h2>
            <p>Choose how program video is switched. You can use a physical ATEM or let ProductionAIO handle switching in software.</p>

            {/* Switcher type selector */}
            <div className="wizard-switcher-type-group">
                <div
                    className={`wizard-switcher-type-card ${switcherType === 'atem' ? 'selected' : ''}`}
                    onClick={() => setSwitcherType('atem')}
                >
                    <div className="wizard-switcher-type-icon">⬛</div>
                    <div className="wizard-switcher-type-info">
                        <strong>Physical ATEM</strong>
                        <span>Blackmagic ATEM Mini, Pro, or Studio — connected over network</span>
                    </div>
                    <div className="wizard-switcher-type-radio">
                        <div className={`radio-dot ${switcherType === 'atem' ? 'active' : ''}`}></div>
                    </div>
                </div>
                <div
                    className={`wizard-switcher-type-card ${switcherType === 'virtual' ? 'selected' : ''}`}
                    onClick={() => setSwitcherType('virtual')}
                >
                    <div className="wizard-switcher-type-icon">🖥</div>
                    <div className="wizard-switcher-type-info">
                        <strong>Virtual Switcher</strong>
                        <span>Cut between your video sources directly in ProductionAIO — no hardware required</span>
                    </div>
                    <div className="wizard-switcher-type-radio">
                        <div className={`radio-dot ${switcherType === 'virtual' ? 'active' : ''}`}></div>
                    </div>
                </div>
            </div>

            {/* ATEM IP input — only shown for physical */}
            {switcherType === 'atem' && (
                <div style={{ marginTop: '20px' }}>
                    <div className="wizard-form-group">
                        <label>ATEM IP Address</label>
                        <input
                            type="text"
                            className="wizard-input"
                            placeholder="e.g. 192.168.1.240"
                            value={atemIp}
                            onChange={(e) => setAtemIp(e.target.value)}
                        />
                    </div>
                    <div className="wizard-test-row">
                        <button
                            className="wizard-btn wizard-btn-secondary"
                            onClick={testAtem}
                            disabled={!atemIp || atemTesting}
                        >
                            {atemTesting ? 'Testing...' : 'Test Connection'}
                        </button>
                        <TestBadge result={atemTestResult} testing={atemTesting} />
                    </div>
                </div>
            )}

            {/* Virtual switcher info */}
            {switcherType === 'virtual' && (
                <div className="wizard-virtual-switcher-info" style={{ marginTop: '20px' }}>
                    <p>ProductionAIO will switch between your configured video sources using software cuts. Audio stays constant — only the video feed changes.</p>
                    <p className="wizard-hint">Make sure you've configured your video sources in the previous step.</p>
                </div>
            )}
        </div>
    );

    const renderReview = () => {
        const profile = buildProfile();
        const configuredDevices = [];
        if (profile.cameras.length > 0) configuredDevices.push(`${profile.cameras.length} PTZ Camera(s)`);
        if (profile.video_sources.length > 0) configuredDevices.push(`${profile.video_sources.length} Video Source(s)`);
        if (profile.switcher_type === 'atem' && profile.atem_ip) configuredDevices.push(`ATEM at ${profile.atem_ip}`);
        if (profile.switcher_type === 'virtual') configuredDevices.push('Virtual Switcher');
        if (profile.audio_source?.type !== 'none') configuredDevices.push(`Audio: ${profile.audio_source?.type || 'built-in'}${profile.audio_source?.av_delay ? ` (+${profile.audio_source.av_delay}ms delay)` : ''}`);
        if (profile.device_interface) configuredDevices.push(`Device Network: ${getInterfaceLabel(profile.device_interface)}`);
        if (profile.internet_interface) configuredDevices.push(`Internet Network: ${getInterfaceLabel(profile.internet_interface)}`);

        return (
            <div className="wizard-step-content">
                <h2>Review Configuration</h2>
                <p>Here's a summary of your setup for <strong>{profileName}</strong>:</p>

                <div className="wizard-review-card">
                    {configuredDevices.length > 0 ? (
                        <ul className="wizard-review-list">
                            {configuredDevices.map((item, idx) => (
                                <li key={idx} className="wizard-review-item">
                                    <span className="wizard-review-check">&#10003;</span>
                                    {item}
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="wizard-review-empty">No devices configured. You can add them later in Project Setup.</p>
                    )}
                </div>

                {profile.video_sources.length > 0 && (
                    <div className="wizard-review-sources">
                        <span className="wizard-section-label" style={{ display: 'block', marginBottom: '6px' }}>Video Sources</span>
                        {profile.video_sources.map((src, idx) => (
                            <div key={idx} className="wizard-review-source-row">
                                <span className="wizard-source-type-badge">{SOURCE_TYPE_LABELS[src.type] || src.type}</span>
                                <span>{src.name || src.device_name || src.ndi_source || src.url || '—'}</span>
                            </div>
                        ))}
                    </div>
                )}

                <div className="wizard-review-actions">
                    <p className="wizard-hint">Click "Save & Connect" to save this profile and connect to your devices.</p>
                </div>
            </div>
        );
    };

    const renderStepContent = () => {
        switch (WIZARD_STEPS[currentStep].id) {
            case 'welcome':  return renderWelcome();
            case 'scan':     return renderScan();
            case 'cameras':  return renderCameras();
            case 'sources':  return renderSources();
            case 'atem':     return renderAtem();
            case 'review':   return renderReview();
            default:         return null;
        }
    };

    const isLastStep = currentStep === WIZARD_STEPS.length - 1;

    return (
        <div className="wizard-overlay">
            <div className="wizard-container">
                {/* Header */}
                <div className="wizard-header">
                    <h1 className="wizard-title">
                        Setup Wizard
                        {isRemote && <span className="badge-remote-small">Remote</span>}
                    </h1>
                    <button className="wizard-close" onClick={onCancel}>&times;</button>
                </div>

                {/* Progress bar */}
                <div className="wizard-progress">
                    {WIZARD_STEPS.map((step, idx) => (
                        <div
                            key={step.id}
                            className={`wizard-progress-step ${idx === currentStep ? 'active' : ''} ${idx < currentStep ? 'completed' : ''}`}
                            onClick={() => idx < currentStep && setCurrentStep(idx)}
                        >
                            <span className="wizard-progress-icon">
                                {idx < currentStep ? '✓' : step.icon}
                            </span>
                            <span className="wizard-progress-label">{step.label}</span>
                        </div>
                    ))}
                </div>

                {/* Step content */}
                <div className="wizard-body">
                    {renderStepContent()}
                </div>

                {/* Footer navigation */}
                <div className="wizard-footer">
                    <button
                        className="wizard-btn wizard-btn-ghost"
                        onClick={onCancel}
                    >
                        Cancel
                    </button>
                    <div className="wizard-footer-right">
                        {currentStep > 0 && (
                            <button className="wizard-btn wizard-btn-secondary" onClick={goBack}>
                                Back
                            </button>
                        )}
                        {!isLastStep ? (
                            <button
                                className="wizard-btn wizard-btn-primary"
                                onClick={goNext}
                                disabled={!canProceed()}
                            >
                                Next
                            </button>
                        ) : (
                            <button
                                className="wizard-btn wizard-btn-primary wizard-btn-finish"
                                onClick={handleFinish}
                                disabled={!profileName.trim()}
                            >
                                {isRemote ? 'Push Config & Connect' : 'Save & Connect'}
                            </button>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
