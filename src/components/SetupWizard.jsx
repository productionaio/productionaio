const { ipcRenderer } = require('electron');

/**
 * SetupWizard — Step-by-step device configuration wizard
 *
 * Steps:
 *  1. Welcome / Profile Name
 *  2. Network Scan (auto-detect devices)
 *  3. PTZ Cameras configuration + test
 *  4. ATEM Switcher configuration + test
 *  5. Review & Save
 */

const WIZARD_STEPS_LOCAL = [
    { id: 'welcome',  label: 'Welcome',  icon: '1' },
    { id: 'scan',     label: 'Scan',     icon: '2' },
    { id: 'cameras',  label: 'Cameras',  icon: '3' },
    { id: 'atem',     label: 'Switcher', icon: '4' },
    { id: 'review',   label: 'Review',   icon: '5' },
];

// Remote operators can't scan the bridge's local network
const WIZARD_STEPS_REMOTE = [
    { id: 'welcome',  label: 'Welcome',  icon: '1' },
    { id: 'cameras',  label: 'Cameras',  icon: '2' },
    { id: 'atem',     label: 'Switcher', icon: '3' },
    { id: 'review',   label: 'Review',   icon: '4' },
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

    // ATEM state
    const [atemIp, setAtemIp] = React.useState(existingProfile?.atem_ip || '');
    const [atemTestResult, setAtemTestResult] = React.useState(null);
    const [atemTesting, setAtemTesting] = React.useState(false);

    // Network interface state
    const [networkInterfaces, setNetworkInterfaces] = React.useState([]);
    const [deviceInterface, setDeviceInterface] = React.useState(existingProfile?.device_interface || null);
    const [internetInterface, setInternetInterface] = React.useState(existingProfile?.internet_interface || null);
    const [loadingInterfaces, setLoadingInterfaces] = React.useState(false);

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

    // Load interfaces when entering the scan step
    React.useEffect(() => {
        if (WIZARD_STEPS[currentStep]?.id === 'scan' && networkInterfaces.length === 0) {
            loadNetworkInterfaces();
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
            atem_ip: atemIp,
            atem_id: 'atem1',
            decklink: { enabled: false },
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
            case 'atem': return true; // ATEM optional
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

    const renderAtem = () => (
        <div className="wizard-step-content">
            <h2>ATEM Video Switcher</h2>
            <p>Configure your Blackmagic ATEM switcher. Skip if you don't have one.</p>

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
    );

    const renderReview = () => {
        const profile = buildProfile();
        const configuredDevices = [];
        if (profile.cameras.length > 0) configuredDevices.push(`${profile.cameras.length} Camera(s)`);
        if (profile.atem_ip) configuredDevices.push(`ATEM at ${profile.atem_ip}`);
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
