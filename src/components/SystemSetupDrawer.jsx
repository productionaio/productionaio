const ipcRenderer = window.electronAPI;

const DEVICE_TYPES = [
    { key: 'switcher',  label: 'Video Switcher',   icon: 'SW'   },
    { key: 'cameras',   label: 'PTZ Cameras',       icon: 'PTZ'  },
];


// ── Main Drawer ────────────────────────────────────────────────────────────

function SystemSetupDrawer({ isOpen, onClose, onConnect, onConnecting, isConnected, editProfile, onSaved }) {
    const { MODE, CAMERA_BRANDS, CAMERA_BRAND_DEFAULT } = PAIO;
    const [formData, setFormData] = React.useState({
        name: '',
        cameras: [],
        atem_ip: '',
        atem_id: 'atem1',
        switcher_type: 'atem',
        gostream_ip: '',
        gostream_id: 'gostream1',
        gostream_port: 19010,
        tricaster_ip: '',
        tricaster_id: 'tricaster1',
        tricaster_port: 5952,
    });
    const [visibleSections, setVisibleSections] = React.useState({
        switcher: false, cameras: false,
    });
    const [expandedSection, setExpandedSection]     = React.useState(null);
    const [showAddDevice, setShowAddDevice]         = React.useState(false);
    const [loading, setLoading]                     = React.useState(false);
    const [showNetworkSelector, setShowNetworkSelector] = React.useState(false);
    const [selectedNetworkInterface, setSelectedNetworkInterface] = React.useState(null);
    // Per-camera VISCA reachability pre-flight, keyed by row index.
    // { status: 'probing' | 'ok' | 'fail', hint?, ms? }
    const [cameraProbes, setCameraProbes] = React.useState({});

    // Snapshot of the form as loaded, so closing can tell whether there are
    // unsaved edits. Without this, ×, clicking the scrim, Esc and Cancel all
    // silently threw away a freshly added camera/switcher.
    const savedSnapshotRef = React.useRef(null);
    const snapshotPendingRef = React.useRef(false);
    const isDirty = () =>
        savedSnapshotRef.current !== null &&
        JSON.stringify(formData) !== savedSnapshotRef.current;

    // Record the snapshot on the first render after the load effect below has
    // populated formData.
    React.useEffect(() => {
        if (isOpen && snapshotPendingRef.current) {
            snapshotPendingRef.current = false;
            savedSnapshotRef.current = JSON.stringify(formData);
        }
    }, [isOpen, formData]);

    // Load profile data when drawer opens
    React.useEffect(() => {
        if (isOpen) {
            setLoading(false);
            savedSnapshotRef.current = null;
            snapshotPendingRef.current = true;
            if (editProfile) {
                setFormData({
                    name: editProfile.name || '',
                    persistent_id: editProfile.persistent_id || undefined,
                    cameras: (editProfile.cameras || []).map(c => ({
                        ...c,
                        atem_input: c.atem_input || '',
                        // Absent on profiles saved before brand tags existed.
                        brand: c.brand || CAMERA_BRAND_DEFAULT,
                    })),
                    atem_ip: editProfile.atem_ip || '',
                    atem_id: editProfile.atem_id || 'atem1',
                    switcher_type: editProfile.switcher_type || 'atem',
                    gostream_ip: editProfile.gostream_ip || '',
                    gostream_id: editProfile.gostream_id || 'gostream1',
                    gostream_port: editProfile.gostream_port || 19010,
                    tricaster_ip: editProfile.tricaster_ip || '',
                    tricaster_id: editProfile.tricaster_id || 'tricaster1',
                    tricaster_port: editProfile.tricaster_port || 5952,
                });
                setVisibleSections({
                    switcher: !!(editProfile.atem_ip || editProfile.gostream_ip || editProfile.tricaster_ip || editProfile.switcher_type),
                    cameras: (editProfile.cameras || []).length > 0,
                });
                const iface = editProfile.network_interface || editProfile.device_interface;
                if (iface) setSelectedNetworkInterface(iface);
            } else {
                setFormData({
                    name: '',
                    cameras: [],
                    atem_ip: '', atem_id: 'atem1',
                    switcher_type: 'atem',
                    gostream_ip: '', gostream_id: 'gostream1', gostream_port: 19010,
                    tricaster_ip: '', tricaster_id: 'tricaster1', tricaster_port: 5952,
                });
                setVisibleSections({ switcher: false, cameras: false });
                setSelectedNetworkInterface(null);
            }
            setExpandedSection(null);
            setShowAddDevice(false);
            setCameraProbes({});
        }
    }, [isOpen, editProfile]);

    const handleInputChange = (field, value) =>
        setFormData(prev => ({ ...prev, [field]: value }));

    // Default RTSP substream URL pattern. Substream is lower-bandwidth,
    // which is ideal for the small in-app preview tile. PTZOptics, BirdDog,
    // and most ONVIF cameras follow this convention; the user can override
    // by typing a different URL — we track that with `_streamUrlAutoFilled`
    // so we don't clobber a manually entered value.
    //
    // RTSP credentials (when present) are embedded in the URL because go2rtc
    // and most clients pick them up that way without a separate auth header.
    // We URL-encode user/pass so an admin password containing `@` or `:`
    // doesn't break the URL parser.
    const buildAutoStreamUrl = (ip, user, pass) => {
        const u = (user || '').trim();
        const p = (pass || '').trim();
        const auth = u ? `${encodeURIComponent(u)}:${encodeURIComponent(p)}@` : '';
        return `rtsp://${auth}${ip}:554/live/av0`;
    };

    const handleCameraChange = (index, field, value) => {
        setFormData(prev => {
            const cameras = [...prev.cameras];
            const current = cameras[index] || {};
            const next = { ...current, [field]: value };

            if (field === 'ip') {
                const trimmed = (value || '').trim();
                const stream = (current.stream_url || '').trim();
                const wasAuto = current._streamUrlAutoFilled;
                const isEmptyOrAutoFilled = !stream || wasAuto;
                if (trimmed && isEmptyOrAutoFilled) {
                    next.stream_url = buildAutoStreamUrl(trimmed, current.rtsp_user, current.rtsp_password);
                    next._streamUrlAutoFilled = true;
                }
            } else if (field === 'stream_url') {
                // Any user-edit of the stream_url field disables auto-fill so
                // future IP changes won't overwrite their input.
                next._streamUrlAutoFilled = false;
            } else if (field === 'rtsp_user' || field === 'rtsp_password') {
                // Regenerate the auto-filled URL with the new credentials so
                // the user doesn't have to re-edit the IP. Manually-typed
                // stream URLs are left alone.
                if (current._streamUrlAutoFilled && (current.ip || '').trim()) {
                    const nextUser = field === 'rtsp_user' ? value : current.rtsp_user;
                    const nextPass = field === 'rtsp_password' ? value : current.rtsp_password;
                    next.stream_url = buildAutoStreamUrl(current.ip.trim(), nextUser, nextPass);
                }
            }

            cameras[index] = next;
            return { ...prev, cameras };
        });
    };

    const addCamera = () =>
        setFormData(prev => ({
            ...prev,
            cameras: [...prev.cameras, { id: `cam${prev.cameras.length + 1}`, ip: '', port: 52381, brand: CAMERA_BRAND_DEFAULT, atem_input: '', stream_url: '', rtsp_user: '', rtsp_password: '' }]
        }));

    const removeCamera = (index) => {
        setFormData(prev => ({ ...prev, cameras: prev.cameras.filter((_, i) => i !== index) }));
        setCameraProbes({});
    };

    // Pre-flight a camera address over VISCA-over-IP (UDP 52381). Worth doing
    // for every brand — the old TCP probe could never succeed — but it earns
    // its place on Datavideo, where "no answer" usually means the operator
    // owns a PTC-150 and no amount of retyping the IP will help.
    const probeCamera = async (index, override = {}) => {
        const camera = { ...(formData.cameras[index] || {}), ...override };
        const ip = (camera.ip || '').trim();
        if (!ip) {
            setCameraProbes(prev => ({ ...prev, [index]: null }));
            return;
        }
        setCameraProbes(prev => ({ ...prev, [index]: { status: 'probing' } }));
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'PTZ_PROBE',
                data: {
                    ip,
                    port: camera.port || 52381,
                    brand: camera.brand || CAMERA_BRAND_DEFAULT,
                    timeout: 0.5,
                }
            });
            const probe = (response && response.probe) || null;
            if (!probe) {
                setCameraProbes(prev => ({ ...prev, [index]: null }));
                return;
            }
            setCameraProbes(prev => ({
                ...prev,
                [index]: probe.reachable
                    ? { status: 'ok', ms: probe.response_time_ms }
                    : { status: 'fail', hint: probe.hint || '' },
            }));
        } catch (e) {
            setCameraProbes(prev => ({ ...prev, [index]: null }));
        }
    };

    const handleBrandChange = (index, value) => {
        handleCameraChange(index, 'brand', value);
        setCameraProbes(prev => ({ ...prev, [index]: null }));
        // Datavideo is the brand where a silent timeout is actively
        // misleading, so choosing it triggers the check straight away.
        if (value === 'datavideo' && (formData.cameras[index] || {}).ip) {
            probeCamera(index, { brand: value });
        }
    };

    const handleAddDevice = (deviceType) => {
        setVisibleSections(prev => ({ ...prev, [deviceType]: true }));
        setExpandedSection(deviceType);
        setShowAddDevice(false);
        if (deviceType === 'cameras' && formData.cameras.length === 0) {
            setFormData(prev => ({
                ...prev,
                cameras: [{ id: 'cam1', ip: '', port: 52381, brand: CAMERA_BRAND_DEFAULT, atem_input: '', stream_url: '', rtsp_user: '', rtsp_password: '' }]
            }));
        }
    };

    const handleRemoveDevice = (deviceType) => {
        setVisibleSections(prev => ({ ...prev, [deviceType]: false }));
        if (expandedSection === deviceType) setExpandedSection(null);
        if (deviceType === 'switcher') {
            setFormData(prev => ({
                ...prev,
                atem_ip: '', atem_id: 'atem1', switcher_type: 'atem',
                gostream_ip: '', gostream_id: 'gostream1', gostream_port: 19010,
                tricaster_ip: '', tricaster_id: 'tricaster1', tricaster_port: 5952,
            }));
        } else if (deviceType === 'cameras') {
            setFormData(prev => ({ ...prev, cameras: [] }));
        }
    };

    const toggleSection = (section) =>
        setExpandedSection(prev => prev === section ? null : section);

    const buildProfileData = () => ({
        ...formData,
        // Strip UI-only flags (e.g. _streamUrlAutoFilled) so they don't end up
        // in saved config.json profiles.
        cameras: (formData.cameras || []).map(({ _streamUrlAutoFilled, ...rest }) => rest),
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
                savedSnapshotRef.current = JSON.stringify(formData);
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


    // Every dismiss path (×, scrim click, Cancel, Esc) goes through here so a
    // newly added device is never dropped without the user saying so.
    const requestClose = () => {
        if (loading) return;
        if (isDirty() && !window.confirm('You have unsaved changes to this project. Close without saving?')) return;
        onClose();
    };

    // App.jsx closes the drawer on Esc directly; intercept Esc first (capture
    // phase) so it gets the same unsaved-changes guard.
    const requestCloseRef = React.useRef(requestClose);
    requestCloseRef.current = requestClose;
    React.useEffect(() => {
        if (!isOpen) return undefined;
        const onKey = (e) => {
            if (e.key !== 'Escape' || showNetworkSelector) return;
            // stopImmediatePropagation, not stopPropagation: App.jsx's Esc
            // handler is also on window, and only this blocks same-target
            // listeners.
            e.stopImmediatePropagation();
            e.preventDefault();
            requestCloseRef.current();
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, [isOpen, showNetworkSelector]);

    const availableDeviceTypes = DEVICE_TYPES.filter(dt => !visibleSections[dt.key]);
    const hasAnyDevice = Object.values(visibleSections).some(Boolean);

    // ── Summary helpers ────────────────────────────────────────────────────
    const switcherSummary = () => {
        if (formData.switcher_type === 'virtual') return 'Virtual Switcher';
        if (formData.switcher_type === 'gostream') return formData.gostream_ip || 'GoStream — not configured';
        if (formData.switcher_type === 'tricaster') return formData.tricaster_ip || 'TriCaster — not configured';
        return formData.atem_ip || 'ATEM — not configured';
    };

    const camerasSummary = () => {
        const count = formData.cameras.length;
        if (count === 0) return 'No cameras';
        return `${count} camera${count > 1 ? 's' : ''} • ${formData.cameras.map(c => c.id).join(', ')}`;
    };

    if (!isOpen) return null;

    return (
        <>
            <div className="drawer-scrim" onClick={requestClose} />
            <div className="drawer" role="dialog" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
                <div className="drawer-header">
                    <div className="drawer-title">{editProfile ? `Edit: ${editProfile.name}` : 'New Project'}</div>
                    <button className="drawer-close" onClick={requestClose} type="button">&times;</button>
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

                        {/* Video Switcher — unified ATEM / GoStream / Virtual */}
                        {visibleSections.switcher && (
                            <div className={`device-card ${expandedSection === 'switcher' ? 'expanded' : ''}`}>
                                <div className="device-card-header" onClick={() => toggleSection('switcher')}>
                                    <span className="device-card-icon">SW</span>
                                    <div className="device-card-info">
                                        <div className="device-card-title">Video Switcher</div>
                                        {expandedSection !== 'switcher' && <div className="device-card-summary">{switcherSummary()}</div>}
                                    </div>
                                    <button className="btn-remove" onClick={(e) => { e.stopPropagation(); handleRemoveDevice('switcher'); }} type="button">&times;</button>
                                </div>
                                {expandedSection === 'switcher' && (
                                    <div className="device-card-body">
                                        {/* Switcher type picker */}
                                        <div className="form-group" style={{ marginBottom: '12px' }}>
                                            <label style={{ marginBottom: '6px', display: 'block' }}>Switcher Type</label>
                                            <div style={{ display: 'flex', gap: '6px' }}>
                                                {[
                                                    { v: 'atem',      label: 'Blackmagic ATEM' },
                                                    { v: 'gostream',  label: 'GoStream (OSEE)' },
                                                    { v: 'tricaster', label: 'TriCaster' },
                                                    { v: 'virtual',   label: 'Virtual' },
                                                ].map(opt => (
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

                                        {/* ATEM fields */}
                                        {formData.switcher_type === 'atem' && (
                                            <div className="form-group">
                                                <label>ATEM IP Address</label>
                                                <input type="text" value={formData.atem_ip} onChange={(e) => handleInputChange('atem_ip', e.target.value)} placeholder="192.168.1.200" />
                                            </div>
                                        )}

                                        {/* GoStream fields */}
                                        {formData.switcher_type === 'gostream' && (
                                            <>
                                                <div className="form-group">
                                                    <label>GoStream IP Address</label>
                                                    <input type="text" value={formData.gostream_ip} onChange={(e) => handleInputChange('gostream_ip', e.target.value)} placeholder="192.168.1.210" />
                                                </div>
                                                <div className="form-group">
                                                    <label>Port</label>
                                                    <input type="number" value={formData.gostream_port} onChange={(e) => handleInputChange('gostream_port', parseInt(e.target.value) || 19010)} placeholder="19010" />
                                                </div>
                                            </>
                                        )}

                                        {/* TriCaster fields */}
                                        {formData.switcher_type === 'tricaster' && (
                                            <>
                                                <div className="form-group">
                                                    <label>TriCaster IP Address</label>
                                                    <input type="text" value={formData.tricaster_ip} onChange={(e) => handleInputChange('tricaster_ip', e.target.value)} placeholder="192.168.1.220" />
                                                </div>
                                                <div className="form-group">
                                                    <label>Port</label>
                                                    <input type="number" value={formData.tricaster_port} onChange={(e) => handleInputChange('tricaster_port', parseInt(e.target.value) || 5952)} placeholder="5952" />
                                                </div>
                                                <div className="drawer-hint">Uses the TriCaster HTTP shortcut interface (no auth on local LAN by default).</div>
                                            </>
                                        )}

                                        {/* Virtual switcher hint */}
                                        {formData.switcher_type === 'virtual' && (
                                            <div className="drawer-hint">Production AIO will cut between your Video Sources in software. Add your camera feeds using the PTZ Cameras card.</div>
                                        )}
                                    </div>
                                )}
                            </div>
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
                                                    <input
                                                        type="text"
                                                        placeholder="192.168.1.50"
                                                        value={camera.ip}
                                                        onChange={(e) => { handleCameraChange(idx, 'ip', e.target.value); setCameraProbes(prev => ({ ...prev, [idx]: null })); }}
                                                        onBlur={() => { if ((camera.brand || CAMERA_BRAND_DEFAULT) === 'datavideo' && (camera.ip || '').trim()) probeCamera(idx); }}
                                                    />
                                                    <input type="number" placeholder="52381" value={camera.port} onChange={(e) => handleCameraChange(idx, 'port', parseInt(e.target.value))} className="camera-port-input" />
                                                    <input type="number" placeholder="#" value={camera.atem_input} onChange={(e) => handleCameraChange(idx, 'atem_input', e.target.value ? parseInt(e.target.value) : '')} min="1" max="8" className="camera-atem-input" title="ATEM input number (1-8)" />
                                                    {formData.cameras.length > 1 && (
                                                        <button className="btn-remove" onClick={() => removeCamera(idx)} type="button">&times;</button>
                                                    )}
                                                </div>
                                                <div className="camera-brand-row">
                                                    <select
                                                        className="camera-brand-select"
                                                        value={camera.brand || CAMERA_BRAND_DEFAULT}
                                                        onChange={(e) => handleBrandChange(idx, e.target.value)}
                                                        title="Camera brand — picks the right VISCA dialect for speed limits, preset speed, and tracking"
                                                    >
                                                        {CAMERA_BRANDS.map(b => (
                                                            <option key={b.value} value={b.value}>{b.label}</option>
                                                        ))}
                                                    </select>
                                                    <button
                                                        className="btn-secondary btn-small"
                                                        type="button"
                                                        onClick={() => probeCamera(idx)}
                                                        disabled={!(camera.ip || '').trim() || cameraProbes[idx]?.status === 'probing'}
                                                        title="Check for a VISCA-over-IP response at this address"
                                                    >
                                                        {cameraProbes[idx]?.status === 'probing' ? 'Testing…' : 'Test'}
                                                    </button>
                                                    {cameraProbes[idx]?.status === 'ok' && (
                                                        <span className="camera-probe-status camera-probe-ok">
                                                            VISCA OK{cameraProbes[idx].ms >= 0 ? ` · ${cameraProbes[idx].ms}ms` : ''}
                                                        </span>
                                                    )}
                                                    {cameraProbes[idx]?.status === 'fail' && (
                                                        <span className="camera-probe-status camera-probe-fail">No VISCA response</span>
                                                    )}
                                                </div>
                                                {cameraProbes[idx]?.status === 'fail' && cameraProbes[idx].hint && (
                                                    <div className="camera-probe-hint">{cameraProbes[idx].hint}</div>
                                                )}
                                                <div className="camera-stream-row">
                                                    <input
                                                        type="text"
                                                        className="camera-rtsp-input"
                                                        placeholder="rtsp://ip:554/live/av0 or http://ip/stream.m3u8"
                                                        value={camera.stream_url || ''}
                                                        onChange={(e) => handleCameraChange(idx, 'stream_url', e.target.value)}
                                                        title="View-only live preview shown in the PTZ card. Leave blank to disable."
                                                    />
                                                </div>
                                                <div className="camera-rtsp-auth-row">
                                                    <input
                                                        type="text"
                                                        className="camera-rtsp-auth-input"
                                                        placeholder="RTSP User"
                                                        value={camera.rtsp_user || ''}
                                                        onChange={(e) => handleCameraChange(idx, 'rtsp_user', e.target.value)}
                                                        autoComplete="off"
                                                        title="Camera RTSP username (auto-embedded into the stream URL)"
                                                    />
                                                    <input
                                                        type="password"
                                                        className="camera-rtsp-auth-input"
                                                        placeholder="RTSP Password"
                                                        value={camera.rtsp_password || ''}
                                                        onChange={(e) => handleCameraChange(idx, 'rtsp_password', e.target.value)}
                                                        autoComplete="off"
                                                        title="Camera RTSP password"
                                                    />
                                                </div>
                                            </React.Fragment>
                                        ))}
                                        <button className="btn-add" onClick={addCamera} type="button" style={{ marginTop: '6px' }}>+ Add Camera</button>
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
                            <div className="drawer-footer-right">
                                <button className="btn-secondary" onClick={requestClose} type="button">Cancel</button>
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
