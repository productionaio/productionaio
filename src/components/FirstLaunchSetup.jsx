const ipcRenderer = window.electronAPI;

/**
 * FirstLaunchSetup — Onboarding wizard for first-time installs.
 *
 * Shown automatically on first launch (flag absent in userData).
 * Also accessible via File → Setup Wizard... for reconfiguration.
 *
 * Steps: Welcome → ATEM → Cameras → Scenes → Relay → Done
 */

const FLS_STEPS = [
    { id: 'welcome', label: 'Welcome',  num: 1 },
    { id: 'atem',    label: 'Switcher', num: 2 },
    { id: 'cameras', label: 'Cameras',  num: 3 },
    { id: 'scenes',  label: 'Scenes',   num: 4 },
    { id: 'relay',   label: 'Relay',    num: 5 },
    { id: 'done',    label: 'Done',     num: 6 },
];

// Scene slots the workspace exposes (SceneRecall.jsx) and the hotkeys that
// recall them (App.jsx keydown handler: Ctrl/Cmd + 1-8).
const FLS_SCENE_SLOTS = [1, 2, 3, 4, 5, 6, 7, 8];

// Only the first three are named during setup — enough to teach the idea
// without turning onboarding into a data-entry chore.
const FLS_NAMED_SLOTS = [1, 2, 3];

const FLS_SCENE_PLACEHOLDERS = {
    1: 'Opening Worship',
    2: 'Sermon',
    3: 'Baptism',
};

// SceneRecall caps names at 12 characters; match it so a name entered here
// still fits its tile in the workspace.
const FLS_SCENE_NAME_MAX = 12;

const FLS_MOD_KEY = (typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || ''))
    ? '\u2318'
    : 'Ctrl';

function FirstLaunchSetup({ onComplete, onSkip }) {
    const [step, setStep] = React.useState(0);

    // Step 1 — Welcome
    const [projectName, setProjectName] = React.useState('');

    // Step 2 — ATEM
    const [atemIp, setAtemIp] = React.useState('');
    const [atemResult, setAtemResult] = React.useState(null);
    const [atemTesting, setAtemTesting] = React.useState(false);

    // Step 3 — Cameras
    const [cameras, setCameras] = React.useState([
        { id: 'camera_1', label: 'Wide', ip: '', brand: PAIO.CAMERA_BRAND_DEFAULT },
    ]);
    const [cameraResults, setCameraResults] = React.useState({});
    const [cameraTesting, setCameraTesting] = React.useState({});
    const [camerasSkipped, setCamerasSkipped] = React.useState(false);

    // Step 4 — Scenes
    const [sceneNames, setSceneNames] = React.useState({ 1: '', 2: '', 3: '' });
    const [scenesSkipped, setScenesSkipped] = React.useState(false);

    // Step 5 — Relay
    const [joinCode, setJoinCode] = React.useState(null);
    const [relayState, setRelayState] = React.useState('idle'); // idle | polling | ready | unavailable
    const [codeCopied, setCodeCopied] = React.useState(false);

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

    // Brand-aware VISCA-over-IP pre-flight. Goes through PTZ_PROBE rather than
    // the generic TEST_DEVICE so a Datavideo miss comes back with the DVIP
    // explanation attached instead of a bare "unreachable".
    const testCamera = async (cam) => {
        if (!cam.ip.trim()) return;
        setCameraTesting(prev => ({ ...prev, [cam.id]: true }));
        setCameraResults(prev => ({ ...prev, [cam.id]: null }));
        let result;
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'PTZ_PROBE',
                data: { ip: cam.ip.trim(), port: 52381, brand: cam.brand || PAIO.CAMERA_BRAND_DEFAULT, timeout: 0.5 }
            });
            result = (response && response.probe)
                || { reachable: false, response_time_ms: -1, error: response && response.message };
        } catch (e) {
            result = { reachable: false, response_time_ms: -1, error: e.message };
        }
        setCameraResults(prev => ({ ...prev, [cam.id]: result }));
        setCameraTesting(prev => ({ ...prev, [cam.id]: false }));
    };

    // ─── Camera Management ─────────────────────────────────────────────

    const addCamera = () => {
        const idx = cameras.length + 1;
        setCameras(prev => [...prev, { id: `camera_${idx}`, label: '', ip: '', brand: PAIO.CAMERA_BRAND_DEFAULT }]);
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

    // ─── Scenes ────────────────────────────────────────────────────────

    const updateSceneName = (slot, value) => {
        setSceneNames(prev => ({ ...prev, [slot]: value }));
    };

    // ─── Relay ─────────────────────────────────────────────────────────

    // The relay bridge is started at app launch (App.jsx startup), but on a
    // cold first run the handshake can still be in flight when the operator
    // reaches this step — poll a few times before declaring it unavailable.
    React.useEffect(() => {
        if (FLS_STEPS[step].id !== 'relay' || joinCode) return;

        let cancelled = false;
        let timer = null;
        setRelayState('polling');

        const poll = async (retries) => {
            if (cancelled) return;
            try {
                const resp = await ipcRenderer.invoke('send-command', {
                    type: 'GET_JOIN_CODE', data: {}
                });
                if (cancelled) return;
                if (resp?.status === 'ok' && resp.join_code) {
                    setJoinCode(resp.join_code);
                    setRelayState('ready');
                    return;
                }
            } catch (e) { /* backend not up yet — fall through and retry */ }
            if (cancelled) return;
            if (retries > 0) {
                timer = setTimeout(() => poll(retries - 1), 1500);
            } else {
                setRelayState('unavailable');
            }
        };

        poll(6);
        return () => { cancelled = true; if (timer) clearTimeout(timer); };
    }, [step, joinCode]);

    const copyJoinCode = async () => {
        if (!joinCode) return;
        try {
            await navigator.clipboard.writeText(joinCode);
            setCodeCopied(true);
            setTimeout(() => setCodeCopied(false), 1800);
        } catch (e) { /* no clipboard — the code is on screen to read out */ }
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
                brand: c.brand || PAIO.CAMERA_BRAND_DEFAULT,
                label: c.label || c.id,
                rtsp_url: '',
            })),
        scene_names: scenesSkipped ? {} : Object.fromEntries(
            Object.entries(sceneNames)
                .map(([slot, name]) => [slot, name.trim()])
                .filter(([, name]) => name.length > 0)
        ),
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
                        <span className="fls-device-pill-label">PTZ</span>
                        <span className="fls-device-pill-sub">Cameras</span>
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
                                <div className="fls-form-group fls-flex-1">
                                    <label className="fls-label">Brand</label>
                                    <select
                                        className="fls-input"
                                        value={cam.brand || PAIO.CAMERA_BRAND_DEFAULT}
                                        onChange={e => { updateCamera(i, 'brand', e.target.value); setCameraResults(prev => ({ ...prev, [cam.id]: null })); }}
                                    >
                                        {PAIO.CAMERA_BRANDS.map(b => (
                                            <option key={b.value} value={b.value}>{b.label}</option>
                                        ))}
                                    </select>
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
                            {cameraResults[cam.id] && !cameraResults[cam.id].reachable && cameraResults[cam.id].hint && (
                                <div className="fls-camera-hint">{cameraResults[cam.id].hint}</div>
                            )}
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


    const renderScenes = () => {
        const filled = FLS_NAMED_SLOTS.filter(n => (sceneNames[n] || '').trim().length > 0).length;

        return (
            <div className="fls-step">
                <h2 className="fls-step-title">Scenes</h2>
                <p className="fls-step-desc">
                    A scene is one look for your service — which camera is live, where it's
                    pointed, what the switcher is doing — saved to a single slot. On Sunday you
                    press one key and all of it happens at once.
                </p>

                <div className="fls-scene-grid">
                    {FLS_SCENE_SLOTS.map(slot => {
                        const name = (sceneNames[slot] || '').trim();
                        const named = !scenesSkipped && name.length > 0;
                        return (
                            <div key={slot} className={`fls-scene-slot ${named ? 'named' : ''}`}>
                                <span className="fls-scene-slot-key">{slot}</span>
                                <span className="fls-scene-slot-name">
                                    {named ? name : 'Empty'}
                                </span>
                            </div>
                        );
                    })}
                </div>

                <div className="fls-callout">
                    <span className="fls-kbd fls-kbd-mod">{FLS_MOD_KEY}</span>
                    <span className="fls-callout-plus">+</span>
                    <span className="fls-kbd">1</span>
                    <span className="fls-callout-dash">–</span>
                    <span className="fls-kbd">8</span>
                    <span className="fls-callout-text">
                        recalls a scene from anywhere in the app — no mouse, no menu.
                    </span>
                </div>

                {!scenesSkipped && (
                    <div className="fls-scene-names">
                        <label className="fls-label">Name your first scenes</label>
                        {FLS_NAMED_SLOTS.map(slot => (
                            <div key={slot} className="fls-scene-name-row">
                                <span className="fls-scene-name-num">{slot}</span>
                                <input
                                    className="fls-input"
                                    type="text"
                                    placeholder={FLS_SCENE_PLACEHOLDERS[slot]}
                                    value={sceneNames[slot] || ''}
                                    onChange={e => updateSceneName(slot, e.target.value)}
                                    maxLength={FLS_SCENE_NAME_MAX}
                                />
                            </div>
                        ))}
                        <span className="fls-hint">
                            Naming them now just gives you somewhere to aim. You capture the actual
                            shot later: set the cameras and switcher the way you want them, then
                            press <strong>Store</strong> on the slot in the workspace.
                            {filled > 0 && ` ${filled} named so far.`}
                        </span>
                    </div>
                )}

                <button
                    className={`fls-skip-btn ${scenesSkipped ? 'fls-skip-btn-active' : ''}`}
                    onClick={() => setScenesSkipped(prev => !prev)}
                >
                    {scenesSkipped ? '+ Name Scenes' : "Skip — I'll build scenes later"}
                </button>
            </div>
        );
    };

    const renderRelay = () => (
        <div className="fls-step">
            <h2 className="fls-step-title">Remote Operators</h2>
            <p className="fls-step-desc">
                You don't have to run Sunday alone. Anyone with your session code can join from
                another computer running ProductionAIO and drive the same cameras, scenes, and
                switcher you see here.
            </p>

            <label className="fls-label">Your session code</label>

            {relayState === 'ready' && joinCode && (
                <div className="fls-code-box">
                    <span className="fls-code">{joinCode}</span>
                    <button
                        className={`fls-btn fls-btn-secondary fls-copy-btn ${codeCopied ? 'copied' : ''}`}
                        onClick={copyJoinCode}
                    >
                        {codeCopied ? '✓ Copied' : 'Copy'}
                    </button>
                </div>
            )}

            {relayState === 'polling' && (
                <div className="fls-code-box fls-code-box-pending">
                    <span className="fls-spinner" />
                    <span className="fls-relay-status">Connecting to the relay…</span>
                </div>
            )}

            {relayState === 'unavailable' && (
                <div className="fls-code-box fls-code-box-pending">
                    <span className="fls-relay-status">
                        The relay hasn't connected yet — this needs internet access. Your code
                        appears in the top bar and in Settings → Connections as soon as it does.
                    </span>
                </div>
            )}

            <div className="fls-relay-steps">
                <div className="fls-relay-step">
                    <span className="fls-relay-step-num">1</span>
                    <span className="fls-relay-step-text">
                        Install ProductionAIO on the other operator's computer.
                    </span>
                </div>
                <div className="fls-relay-step">
                    <span className="fls-relay-step-num">2</span>
                    <span className="fls-relay-step-text">
                        On their home screen, click <strong>Join another session</strong>.
                    </span>
                </div>
                <div className="fls-relay-step">
                    <span className="fls-relay-step-num">3</span>
                    <span className="fls-relay-step-text">
                        They enter their name and this code — and they're on your cameras.
                    </span>
                </div>
            </div>

            <div className="fls-skip-note">
                Nothing to set up now — the code lives in the top bar and in
                Settings → Connections, so you can share it whenever your team is ready.
            </div>
        </div>
    );

    const renderDone = () => {
        const profile = buildProfile();
        const items = [];
        if (profile.atem_ip) items.push({ label: 'ATEM Switcher', detail: profile.atem_ip, ok: !!atemResult?.reachable });
        const camCount = profile.cameras.length;
        if (camCount > 0) items.push({ label: `${camCount} PTZ Camera${camCount > 1 ? 's' : ''}`, detail: profile.cameras.map(c => c.label || c.id).join(', '), ok: profile.cameras.some(c => cameraResults[c.id]?.reachable) });
        const namedScenes = Object.values(profile.scene_names || {});
        if (namedScenes.length > 0) items.push({ label: `${namedScenes.length} Scene${namedScenes.length > 1 ? 's' : ''} Named`, detail: namedScenes.join(', '), ok: true });
        if (joinCode) items.push({ label: 'Session Code', detail: joinCode, ok: true });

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
            case 'welcome': return renderWelcome();
            case 'atem':    return renderAtem();
            case 'cameras': return renderCameras();
            case 'scenes':  return renderScenes();
            case 'relay':   return renderRelay();
            case 'done':    return renderDone();
            default:        return null;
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
