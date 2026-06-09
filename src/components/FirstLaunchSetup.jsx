const { ipcRenderer } = require('electron');

/**
 * FirstLaunchSetup — Onboarding wizard for first-time installs.
 *
 * Shown automatically on first launch (flag absent in userData).
 * Also accessible via File → Setup Wizard... for reconfiguration.
 *
 * Steps: Welcome → ATEM → Mixer → Cameras → DeckLink → Done
 */

const FLS_STEPS = [
    { id: 'welcome',  label: 'Welcome',  num: 1 },
    { id: 'atem',     label: 'Switcher', num: 2 },
    { id: 'mixer',    label: 'Mixer',    num: 3 },
    { id: 'cameras',  label: 'Cameras',  num: 4 },
    { id: 'decklink', label: 'Video',    num: 5 },
    { id: 'done',     label: 'Done',     num: 6 },
];

function FirstLaunchSetup({ onComplete, onSkip }) {
    const [step, setStep] = React.useState(0);

    // Step 1 — Welcome
    const [projectName, setProjectName] = React.useState('');

    // Step 2 — ATEM
    const [atemIp, setAtemIp] = React.useState('');
    const [atemResult, setAtemResult] = React.useState(null);
    const [atemTesting, setAtemTesting] = React.useState(false);

    // Step 3 — Mixer
    const [mixerIp, setMixerIp] = React.useState('');
    const [mixerResult, setMixerResult] = React.useState(null);
    const [mixerTesting, setMixerTesting] = React.useState(false);
    const [mixerSkipped, setMixerSkipped] = React.useState(false);

    // Step 4 — Cameras
    const [cameras, setCameras] = React.useState([
        { id: 'camera_1', label: 'Wide', ip: '' },
    ]);
    const [cameraResults, setCameraResults] = React.useState({});
    const [cameraTesting, setCameraTesting] = React.useState({});
    const [camerasSkipped, setCamerasSkipped] = React.useState(false);

    // Step 5 — DeckLink
    const [deckDevices, setDeckDevices] = React.useState([]);
    const [deckScanning, setDeckScanning] = React.useState(false);
    const [deckScanDone, setDeckScanDone] = React.useState(false);
    const [selectedDeckIndex, setSelectedDeckIndex] = React.useState(-1);
    const [deckSkipped, setDeckSkipped] = React.useState(false);

    // Step 6 — Done
    const [saving, setSaving] = React.useState(false);

    // ─── Device Testing ────────────────────────────────────────────────

    const testDevice = async (ip, port, deviceType) => {
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'TEST_DEVICE',
                data: { ip, port, device_type: deviceType }
            });
            if (response.status === 'ok' && response.test) return response.test;
            return { reachable: false, response_time_ms: -1, error: response.message };
        } catch (e) {
            return { reachable: false, response_time_ms: -1, error: e.message };
        }
    };

    const testAtem = async () => {
        if (!atemIp.trim()) return;
        setAtemTesting(true);
        setAtemResult(null);
        const result = await testDevice(atemIp.trim(), 9910, 'atem');
        setAtemResult(result);
        setAtemTesting(false);
    };

    const testMixer = async () => {
        if (!mixerIp.trim()) return;
        setMixerTesting(true);
        setMixerResult(null);
        const result = await testDevice(mixerIp.trim(), 10023, 'x32');
        setMixerResult(result);
        setMixerTesting(false);
    };

    const testCamera = async (cam) => {
        if (!cam.ip.trim()) return;
        setCameraTesting(prev => ({ ...prev, [cam.id]: true }));
        setCameraResults(prev => ({ ...prev, [cam.id]: null }));
        const result = await testDevice(cam.ip.trim(), 52381, 'visca');
        setCameraResults(prev => ({ ...prev, [cam.id]: result }));
        setCameraTesting(prev => ({ ...prev, [cam.id]: false }));
    };

    // ─── DeckLink Scan ─────────────────────────────────────────────────

    const scanDeckDevices = async () => {
        setDeckScanning(true);
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'LIST_CAPTURE_DEVICES', data: {}
            });
            if (response.status === 'ok' && response.devices) {
                setDeckDevices(response.devices);
                if (response.devices.length > 0 && selectedDeckIndex < 0) {
                    setSelectedDeckIndex(response.devices[0].index ?? 0);
                }
            }
        } catch (e) {
            console.warn('DeckLink scan failed:', e.message);
        } finally {
            setDeckScanning(false);
            setDeckScanDone(true);
        }
    };

    React.useEffect(() => {
        if (FLS_STEPS[step]?.id === 'decklink' && !deckScanDone) {
            scanDeckDevices();
        }
    }, [step]);

    // ─── Camera Management ─────────────────────────────────────────────

    const addCamera = () => {
        const idx = cameras.length + 1;
        setCameras(prev => [...prev, { id: `camera_${idx}`, label: '', ip: '' }]);
    };

    const updateCamera = (i, field, value) => {
        setCameras(prev => {
            const next = [...prev];
            next[i] = { ...next[i], [field]: value };
            return next;
        });
    };

    const removeCamera = (i) => {
        setCameras(prev => prev.filter((_, j) => j !== i));
    };

    // ─── Profile Builder ───────────────────────────────────────────────

    const buildProfile = () => ({
        name: projectName.trim() || 'My Church',
        atem_ip: atemIp.trim(),
        atem_id: 'atem1',
        cameras: camerasSkipped ? [] : cameras
            .filter(c => c.ip && c.ip.trim())
            .map(c => ({
                id: c.id,
                ip: c.ip.trim(),
                port: 52381,
                label: c.label || c.id,
                rtsp_url: '',
            })),
        mixer_ip: mixerSkipped ? '' : mixerIp.trim(),
        decklink: (deckSkipped || selectedDeckIndex < 0) ? { enabled: false } : {
            enabled: true,
            framerate: 29.97,
            inputs: [{
                index: 0,
                label: 'Program',
                type: 'program',
                active: true,
                device_index: selectedDeckIndex,
            }],
        },
    });

    // ─── Navigation ────────────────────────────────────────────────────

    const canProceed = () => {
        if (FLS_STEPS[step].id === 'welcome') return projectName.trim().length > 0;
        return true;
    };

    const goNext = () => {
        if (step < FLS_STEPS.length - 1) setStep(prev => prev + 1);
    };

    const goBack = () => {
        if (step > 0) setStep(prev => prev - 1);
    };

    const handleFinish = async () => {
        setSaving(true);
        try {
            await onComplete(buildProfile());
        } finally {
            setSaving(false);
        }
    };

    // ─── Status Badge ──────────────────────────────────────────────────

    const StatusBadge = ({ result, testing }) => {
        if (testing) return <span className="fls-badge fls-badge-testing">Testing…</span>;
        if (!result) return null;
        return result.reachable
            ? <span className="fls-badge fls-badge-ok">&#10003; Connected ({result.response_time_ms}ms)</span>
            : <span className="fls-badge fls-badge-fail">&#10007; Unreachable</span>;
    };

    // ─── Step Renderers ────────────────────────────────────────────────

    const renderWelcome = () => (
        <div className="fls-step">
            <div className="fls-hero">
                <div className="fls-hero-icon">
                    <svg width="52" height="52" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="12" cy="12" r="10" />
                        <polygon points="10,8 16,12 10,16" fill="currentColor" stroke="none" />
                    </svg>
                </div>
                <h2 className="fls-title-large">Welcome to ProductionAIO</h2>
                <p className="fls-subtitle">Let's get your production system connected. This will take about 2 minutes.</p>
                <div className="fls-device-row">
                    <div className="fls-device-pill">
                        <span className="fls-device-pill-label">ATEM</span>
                        <span className="fls-device-pill-sub">Video Switcher</span>
                    </div>
                    <div className="fls-device-sep">›</div>
                    <div className="fls-device-pill">
                        <span className="fls-device-pill-label">X32</span>
                        <span className="fls-device-pill-sub">Audio Mixer</span>
                    </div>
                    <div className="fls-device-sep">›</div>
                    <div className="fls-device-pill">
                        <span className="fls-device-pill-label">PTZ</span>
                        <span className="fls-device-pill-sub">Cameras</span>
                    </div>
                    <div className="fls-device-sep">›</div>
                    <div className="fls-device-pill">
                        <span className="fls-device-pill-label">SDI</span>
                        <span className="fls-device-pill-sub">DeckLink</span>
                    </div>
                </div>
            </div>
            <div className="fls-form-group">
                <label className="fls-label">Church / Venue Name</label>
                <input
                    className="fls-input"
                    type="text"
                    placeholder="Grace Community Church"
                    value={projectName}
                    onChange={e => setProjectName(e.target.value)}
                    autoFocus
                />
                <span className="fls-hint">This becomes your profile name in the app</span>
            </div>
        </div>
    );

    const renderAtem = () => (
        <div className="fls-step">
            <h2 className="fls-step-title">ATEM Video Switcher</h2>
            <p className="fls-step-desc">Enter the IP address of your Blackmagic ATEM switcher.</p>
            <div className="fls-form-group">
                <label className="fls-label">ATEM IP Address</label>
                <div className="fls-input-row">
                    <input
                        className="fls-input"
                        type="text"
                        placeholder="192.168.1.240"
                        value={atemIp}
                        onChange={e => { setAtemIp(e.target.value); setAtemResult(null); }}
                        onKeyDown={e => e.key === 'Enter' && testAtem()}
                    />
                    <button
                        className="fls-btn fls-btn-secondary"
                        onClick={testAtem}
                        disabled={!atemIp.trim() || atemTesting}
                    >
                        {atemTesting ? 'Testing…' : 'Test Connection'}
                    </button>
                </div>
                <StatusBadge result={atemResult} testing={atemTesting} />
                <span className="fls-hint">Find this in ATEM Setup or your router's device list. Typically 192.168.x.x</span>
            </div>
            <div className="fls-skip-note">No ATEM? Leave the IP blank and click Next.</div>
        </div>
    );

    const renderMixer = () => (
        <div className="fls-step">
            <h2 className="fls-step-title">Behringer X32 Mixer</h2>
            <p className="fls-step-desc">Enter the IP address of your X32 / M32 digital mixer.</p>
            <div className="fls-form-group">
                <label className="fls-label">Mixer IP Address</label>
                <div className="fls-input-row">
                    <input
                        className="fls-input"
                        type="text"
                        placeholder="192.168.1.100"
                        value={mixerIp}
                        onChange={e => { setMixerIp(e.target.value); setMixerResult(null); setMixerSkipped(false); }}
                        onKeyDown={e => e.key === 'Enter' && testMixer()}
                        disabled={mixerSkipped}
                    />
                    <button
                        className="fls-btn fls-btn-secondary"
                        onClick={testMixer}
                        disabled={!mixerIp.trim() || mixerTesting || mixerSkipped}
                    >
                        {mixerTesting ? 'Testing…' : 'Test Connection'}
                    </button>
                </div>
                <StatusBadge result={mixerResult} testing={mixerTesting} />
                <span className="fls-hint">Enable network control in X32 Setup → Network. Typically 192.168.x.x</span>
            </div>
            <button
                className={`fls-skip-btn ${mixerSkipped ? 'fls-skip-btn-active' : ''}`}
                onClick={() => { setMixerSkipped(prev => !prev); setMixerIp(''); setMixerResult(null); }}
            >
                {mixerSkipped ? '+ Add Mixer' : 'Skip — No Mixer'}
            </button>
        </div>
    );

    const renderCameras = () => (
        <div className="fls-step">
            <h2 className="fls-step-title">PTZ Cameras</h2>
            <p className="fls-step-desc">Add your VISCA-over-IP PTZ cameras. Give each one a name so you can tell them apart.</p>

            {!camerasSkipped && (
                <>
                    {cameras.map((cam, i) => (
                        <div key={i} className="fls-camera-card">
                            <div className="fls-camera-header">
                                <span className="fls-camera-num">Camera {i + 1}</span>
                                {cameras.length > 1 && (
                                    <button className="fls-remove-btn" onClick={() => removeCamera(i)} title="Remove">&#215;</button>
                                )}
                            </div>
                            <div className="fls-form-row">
                                <div className="fls-form-group fls-flex-1">
                                    <label className="fls-label">Name</label>
                                    <input
                                        className="fls-input"
                                        type="text"
                                        placeholder="Wide, Pulpit, Balcony…"
                                        value={cam.label}
                                        onChange={e => updateCamera(i, 'label', e.target.value)}
                                    />
                                </div>
                                <div className="fls-form-group fls-flex-1">
                                    <label className="fls-label">IP Address</label>
                                    <input
                                        className="fls-input"
                                        type="text"
                                        placeholder="192.168.1.101"
                                        value={cam.ip}
                                        onChange={e => { updateCamera(i, 'ip', e.target.value); setCameraResults(prev => ({ ...prev, [cam.id]: null })); }}
                                    />
                                </div>
                            </div>
                            <div className="fls-camera-test-row">
                                <button
                                    className="fls-btn fls-btn-secondary fls-btn-sm"
                                    onClick={() => testCamera(cam)}
                                    disabled={!cam.ip.trim() || cameraTesting[cam.id]}
                                >
                                    {cameraTesting[cam.id] ? 'Testing…' : 'Test Connection'}
                                </button>
                                <StatusBadge result={cameraResults[cam.id]} testing={cameraTesting[cam.id]} />
                            </div>
                        </div>
                    ))}
                    {cameras.length < 4 && (
                        <button className="fls-add-btn" onClick={addCamera}>+ Add Camera</button>
                    )}
                </>
            )}

            <button
                className={`fls-skip-btn ${camerasSkipped ? 'fls-skip-btn-active' : ''}`}
                onClick={() => setCamerasSkipped(prev => !prev)}
            >
                {camerasSkipped ? '+ Add Cameras' : 'Skip — No PTZ Cameras'}
            </button>
        </div>
    );

    const renderDecklink = () => (
        <div className="fls-step">
            <h2 className="fls-step-title">Video Capture (DeckLink)</h2>
            <p className="fls-step-desc">Select your Blackmagic DeckLink card for SDI video preview. Skip if you don't have one.</p>

            {!deckSkipped && (
                <>
                    <div className="fls-form-group">
                        <label className="fls-label">Capture Device</label>
                        {deckScanning && (
                            <div className="fls-scanning">
                                <div className="fls-spinner" />
                                <span>Scanning for capture devices…</span>
                            </div>
                        )}
                        {!deckScanning && deckScanDone && deckDevices.length === 0 && (
                            <div className="fls-no-devices">
                                <p>No DeckLink devices found.</p>
                                <p className="fls-hint">Make sure Blackmagic Desktop Video drivers are installed and the card is connected, then click Rescan.</p>
                                <button className="fls-btn fls-btn-secondary fls-btn-sm" onClick={() => { setDeckScanDone(false); scanDeckDevices(); }}>
                                    Rescan
                                </button>
                            </div>
                        )}
                        {!deckScanning && deckDevices.length > 0 && (
                            <select
                                className="fls-select"
                                value={selectedDeckIndex}
                                onChange={e => setSelectedDeckIndex(parseInt(e.target.value, 10))}
                            >
                                {deckDevices.map(d => (
                                    <option key={d.index} value={d.index}>{d.name || `Device ${d.index}`}</option>
                                ))}
                            </select>
                        )}
                    </div>
                </>
            )}

            <button
                className={`fls-skip-btn ${deckSkipped ? 'fls-skip-btn-active' : ''}`}
                onClick={() => setDeckSkipped(prev => !prev)}
            >
                {deckSkipped ? '+ Configure DeckLink' : 'Skip — No DeckLink'}
            </button>
        </div>
    );

    const renderDone = () => {
        const profile = buildProfile();
        const items = [];
        if (profile.atem_ip) items.push({ label: 'ATEM Switcher', detail: profile.atem_ip, ok: !!atemResult?.reachable });
        if (profile.mixer_ip) items.push({ label: 'X32 Mixer', detail: profile.mixer_ip, ok: !!mixerResult?.reachable });
        const camCount = profile.cameras.length;
        if (camCount > 0) items.push({ label: `${camCount} PTZ Camera${camCount > 1 ? 's' : ''}`, detail: profile.cameras.map(c => c.label || c.id).join(', '), ok: profile.cameras.some(c => cameraResults[c.id]?.reachable) });
        if (profile.decklink?.enabled) items.push({ label: 'DeckLink', detail: deckDevices.find(d => d.index === selectedDeckIndex)?.name || `Device ${selectedDeckIndex}`, ok: true });

        return (
            <div className="fls-step">
                <div className="fls-done-hero">
                    <div className="fls-done-icon">&#10003;</div>
                    <h2 className="fls-title-large">You're all set!</h2>
                    <p className="fls-subtitle">Your system is ready for production.</p>
                </div>

                {items.length > 0 ? (
                    <div className="fls-summary-card">
                        <div className="fls-summary-title">Configured Devices</div>
                        {items.map((item, i) => (
                            <div key={i} className="fls-summary-row">
                                <span className={`fls-summary-check ${item.ok ? 'ok' : 'pending'}`}>
                                    {item.ok ? '✓' : '○'}
                                </span>
                                <span className="fls-summary-label">{item.label}</span>
                                <span className="fls-summary-detail">{item.detail}</span>
                            </div>
                        ))}
                    </div>
                ) : (
                    <div className="fls-summary-card fls-summary-empty">
                        <p>No devices configured. You can add them later via File → Settings.</p>
                    </div>
                )}

                <p className="fls-hint" style={{ textAlign: 'center', marginTop: '16px' }}>
                    Click <strong>Open ProductionAIO</strong> to save this configuration and launch the app.
                </p>
            </div>
        );
    };

    const renderStep = () => {
        switch (FLS_STEPS[step].id) {
            case 'welcome':  return renderWelcome();
            case 'atem':     return renderAtem();
            case 'mixer':    return renderMixer();
            case 'cameras':  return renderCameras();
            case 'decklink': return renderDecklink();
            case 'done':     return renderDone();
            default:         return null;
        }
    };

    const currentStepId = FLS_STEPS[step].id;
    const isLastStep = currentStepId === 'done';

    return (
        <div className="fls-overlay">
            <div className="fls-container">

                {/* Progress strip */}
                <div className="fls-progress-strip">
                    {FLS_STEPS.map((s, i) => (
                        <div
                            key={s.id}
                            className={`fls-progress-step ${i === step ? 'active' : i < step ? 'done' : ''}`}
                        >
                            <span className="fls-progress-num">{i < step ? '✓' : s.num}</span>
                            <span className="fls-progress-label">{s.label}</span>
                        </div>
                    ))}
                </div>

                {/* Body */}
                <div className="fls-body">
                    {renderStep()}
                </div>

                {/* Footer */}
                <div className="fls-footer">
                    {!isLastStep && (
                        <button className="fls-btn fls-btn-ghost" onClick={onSkip}>
                            Skip Setup
                        </button>
                    )}
                    <div className="fls-footer-right">
                        {step > 0 && !isLastStep && (
                            <button className="fls-btn fls-btn-ghost" onClick={goBack}>
                                Back
                            </button>
                        )}
                        {!isLastStep && (
                            <button
                                className="fls-btn fls-btn-primary"
                                onClick={goNext}
                                disabled={!canProceed()}
                            >
                                Next
                            </button>
                        )}
                        {isLastStep && (
                            <button
                                className="fls-btn fls-btn-primary fls-btn-finish"
                                onClick={handleFinish}
                                disabled={saving}
                            >
                                {saving ? 'Connecting…' : 'Open ProductionAIO'}
                            </button>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
