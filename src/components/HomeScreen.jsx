/**
 * HomeScreen.jsx — Unified home screen for ProductionAIO
 *
 * Shows booth hosting status, the Connect-to-booth form (direct bridge over
 * Tailscale/Headscale), the project list, and connected operators.
 * No roles — everyone is a peer. The local user is the "host".
 */

function HomeScreen({
    profiles,
    lastConnectedProfile,
    onSelectProfile,
    onDeleteProfile,
    onEditProfile,
    onNewProject,
    onDirectBridgeConnect,
    connectedOperators,
}) {
    const [deleteConfirm, setDeleteConfirm] = React.useState(null);
    const [connectingProfile, setConnectingProfile] = React.useState(null);
    // This machine's booth hosting (Settings -> Connections -> Remote Access).
    const [hosting, setHosting] = React.useState(null);
    // Direct bridge: the token lives only in this field's state and is
    // cleared after every attempt — the UI never stores it.
    const [showBoothPanel, setShowBoothPanel] = React.useState(false);
    const [boothAddress, setBoothAddress] = React.useState('');
    const [boothToken, setBoothToken] = React.useState('');
    const [boothError, setBoothError] = React.useState('');
    const [isConnectingBooth, setIsConnectingBooth] = React.useState(false);

    React.useEffect(() => {
        ipcRenderer.invoke('direct-bridge:get')
            .then(resp => { if (resp?.status === 'ok') setHosting(resp); })
            .catch(() => {});
    }, []);

    const boothUrl = window.PaioDirectBridge?.bridgeUrl(boothAddress) || null;

    const handleBoothSubmit = async () => {
        if (!boothUrl || !boothToken.trim() || isConnectingBooth) return;
        setIsConnectingBooth(true);
        setBoothError('');
        try {
            await onDirectBridgeConnect(boothAddress, boothToken.trim());
        } catch (err) {
            setBoothError(err.message || 'Could not reach the booth');
            setIsConnectingBooth(false);
        } finally {
            setBoothToken('');
        }
    };

    const handleBoothKeyDown = (e) => {
        if (e.key === 'Enter') handleBoothSubmit();
    };

    const closeBoothPanel = () => {
        setShowBoothPanel(false);
        setBoothToken('');
        setBoothError('');
    };

    const handleProfileClick = (profile) => {
        setConnectingProfile(profile.name);
        onSelectProfile(profile);
    };

    const handleDeleteClick = (e, profileName) => {
        e.stopPropagation();
        setDeleteConfirm(profileName);
    };

    const confirmDelete = () => {
        if (deleteConfirm) {
            onDeleteProfile(deleteConfirm);
            setDeleteConfirm(null);
        }
    };

    const handleExport = async (e, profileName) => {
        e.stopPropagation();
        try {
            const resp = await ipcRenderer.invoke('export-project', { profileName });
            if (resp?.status === 'ok') {
                toast.success('Exported', resp.message);
            } else if (resp?.status !== 'canceled') {
                toast.error('Export Failed', resp?.message || resp?.error?.message || resp?.error || 'Unknown error');
            }
        } catch (err) {
            toast.error('Export Failed', err.message || err.response?.message || 'Unknown error');
        }
    };

    const handleImport = async () => {
        try {
            const resp = await ipcRenderer.invoke('import-project');
            if (resp?.status === 'ok') {
                toast.success('Imported', resp.message);
                window.location.reload();
            } else if (resp?.status !== 'canceled') {
                toast.error('Import Failed', resp?.message || resp?.error?.message || resp?.error || 'Unknown error');
            }
        } catch (err) {
            toast.error('Import Failed', err.message || err.response?.message || 'Unknown error');
        }
    };

    const getDeviceSummary = (profile) => {
        const items = [];
        const camCount = (profile.cameras || []).filter(c => c.ip && c.ip !== '').length;
        if (camCount > 0) items.push(`${camCount} Cam${camCount > 1 ? 's' : ''}`);
        if (profile.atem_ip && profile.atem_ip !== '') items.push('ATEM');
        return items;
    };

    const formatLastUsed = (dateStr) => {
        if (!dateStr) return '';
        try {
            const date = new Date(dateStr);
            const now = new Date();
            const diffMs = now - date;
            const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
            if (diffDays === 0) return 'Today';
            if (diffDays === 1) return 'Yesterday';
            if (diffDays < 7) return `${diffDays}d ago`;
            if (diffDays < 30) return `${Math.floor(diffDays / 7)}w ago`;
            return date.toLocaleDateString();
        } catch {
            return '';
        }
    };

    const sortedProfiles = React.useMemo(() => {
        return [...(profiles || [])].sort((a, b) => {
            if (a.name === lastConnectedProfile) return -1;
            if (b.name === lastConnectedProfile) return 1;
            const aDate = a.last_used ? new Date(a.last_used) : new Date(0);
            const bDate = b.last_used ? new Date(b.last_used) : new Date(0);
            return bDate - aDate;
        });
    }, [profiles, lastConnectedProfile]);

    const hostingAddress = hosting?.enabled && hosting.tailnetAddresses?.length
        ? `${hosting.tailnetAddresses[0]}:${hosting.port}`
        : null;

    return (
        <div className="home-screen v1-shell">
            {/* Header — same .v1-topbar chrome as the workspace. This used to
                render .v1-titlebar + .v1-toolbar, which the workspace redesign
                retired; those selectors no longer exist, so the header was
                rendering completely unstyled in the top-left corner. */}
            <header className="v1-topbar">
                <div className="v1-brand-row">
                    <img src="assets/brand/logo-mark.svg" alt="" className="v1-brand-mark" width="18" height="18" />
                    <span className="v1-brand-name">Production AIO</span>
                    <span className="v1-tb-div" />
                    <span className="v1-svc">Projects</span>
                </div>
                <div className="v1-brand-row v1-tb-right">
                    <button className="home-cta" onClick={onNewProject} title="Create a new project from scratch">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                            <line x1="12" y1="5" x2="12" y2="19" />
                            <line x1="5" y1="12" x2="19" y2="12" />
                        </svg>
                        New project
                    </button>
                    <button className="v1-icon-btn" onClick={handleImport} title="Import a project from a file">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                            <polyline points="7 10 12 15 17 10" />
                            <line x1="12" y1="15" x2="12" y2="3" />
                        </svg>
                    </button>
                </div>
            </header>
            <div className="v1-liveline" aria-hidden="true" />

            <div className="home-body">
                {/* Remote access: direct bridge over the tailnet */}
                <div className="home-relay-section">
                    <div className="home-relay-card">
                        <div
                            className="home-relay-your-code"
                            title="Turn on in Settings → Connections → Remote Access, then share the address and token with your operators"
                        >
                            <div className="home-relay-label">Booth hosting</div>
                            {hostingAddress ? (
                                <div className="home-relay-code">{hostingAddress}</div>
                            ) : (
                                <div className="home-relay-code home-relay-connecting">
                                    {hosting?.enabled ? 'No tailnet address' : 'Off'}
                                </div>
                            )}
                        </div>

                        <div className="home-relay-divider" />

                        <div className="home-relay-join">
                            {showBoothPanel ? (
                                <div className="home-join-form">
                                    <div className="home-join-row">
                                        <input
                                            type="text"
                                            className="home-join-name"
                                            placeholder="Booth 100.x.y.z:8765"
                                            aria-label="Booth address"
                                            title="The booth's tailnet address, from its Settings → Connections → Remote Access"
                                            value={boothAddress}
                                            onChange={(e) => { setBoothAddress(e.target.value); setBoothError(''); }}
                                            onKeyDown={handleBoothKeyDown}
                                            spellCheck={false}
                                            autoFocus
                                        />
                                    </div>
                                    <div className="home-join-row">
                                        <input
                                            type="password"
                                            className="home-join-name"
                                            placeholder="Token"
                                            aria-label="Bridge token"
                                            value={boothToken}
                                            onChange={(e) => { setBoothToken(e.target.value); setBoothError(''); }}
                                            onKeyDown={handleBoothKeyDown}
                                            autoComplete="off"
                                            spellCheck={false}
                                        />
                                        <button
                                            className="home-join-btn"
                                            onClick={handleBoothSubmit}
                                            disabled={isConnectingBooth || !boothUrl || !boothToken.trim()}
                                        >
                                            {isConnectingBooth ? '...' : 'Connect'}
                                        </button>
                                    </div>
                                    {boothError && <div className="home-join-error">{boothError}</div>}
                                    <button className="home-join-cancel" onClick={closeBoothPanel}>Cancel</button>
                                </div>
                            ) : (
                                <div className="home-join-form">
                                    {onDirectBridgeConnect && (
                                        <button
                                            className="home-join-toggle"
                                            onClick={() => setShowBoothPanel(true)}
                                            title="Connect straight to a booth over Tailscale or Headscale"
                                        >
                                            Connect to booth
                                        </button>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>

                    {/* Connected Operators */}
                    {connectedOperators && connectedOperators.length > 0 && (
                        <div className="home-operators" title="Operators connected to your session">
                            {connectedOperators.map((op, i) => (
                                <span key={i} className="home-operator-badge">
                                    <span className="v1-tdot" />
                                    {op.name || 'Operator'}
                                </span>
                            ))}
                        </div>
                    )}

                </div>

                {/* Projects \u2014 the primary surface. Trimmed to what actually
                    picks a project: name and when it was last opened. The
                    device summary ("3 Cams \u2022 ATEM") moved to the row tooltip;
                    it never decided which project to open, and at five-plus
                    rows it was the bulk of the visual noise. The "Recent"
                    badge is gone too \u2014 the list is sorted most-recent-first,
                    so the top row is self-evidently the recent one. */}
                <div className="home-projects-section">
                    {sortedProfiles.length > 0 ? (
                        <div className="home-project-list">
                            {sortedProfiles.map((profile) => {
                                const devices = getDeviceSummary(profile);
                                const isLast = profile.name === lastConnectedProfile;
                                const isConnecting = profile.name === connectingProfile;
                                const lastUsed = formatLastUsed(profile.last_used);
                                return (
                                    <div
                                        key={profile.persistent_id || profile.name}
                                        className={`home-project-row ${isLast ? 'home-project-last' : ''} ${isConnecting ? 'home-project-connecting' : ''}`}
                                        onClick={() => handleProfileClick(profile)}
                                        title={devices.length ? `${profile.name} \u2014 ${devices.join(' \u2022 ')}` : profile.name}
                                    >
                                        <div className="home-project-main">
                                            <span className="home-project-name">{profile.name}</span>
                                        </div>
                                        <div className="home-project-meta">
                                            {lastUsed && <span className="home-project-date">{lastUsed}</span>}
                                        </div>
                                        <div className="home-project-actions">
                                            <button className="btn-row-action" onClick={(e) => handleExport(e, profile.name)} title="Export">
                                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                                                    <polyline points="17 8 12 3 7 8" />
                                                    <line x1="12" y1="3" x2="12" y2="15" />
                                                </svg>
                                            </button>
                                            <button className="btn-row-action" onClick={(e) => { e.stopPropagation(); onEditProfile(profile); }} title="Edit">
                                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                                                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                                                </svg>
                                            </button>
                                            <button className="btn-row-action btn-row-delete" onClick={(e) => handleDeleteClick(e, profile.name)} title="Delete">
                                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                                    <polyline points="3 6 5 6 21 6" />
                                                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                                                </svg>
                                            </button>
                                        </div>
                                        {isConnecting && (
                                            <div className="home-project-connecting-overlay">
                                                <span className="btn-spinner"></span>
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    ) : (
                        <div className="home-empty-projects" data-empty>
                            <span className="label">No projects yet</span>
                            <p className="empty-hint">
                                A project saves your switcher, cameras, and labels in one place. Create one to load it instantly the next time you open the app.
                            </p>
                            <button className="home-action-btn" onClick={onNewProject}>
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                    <line x1="12" y1="5" x2="12" y2="19" />
                                    <line x1="5" y1="12" x2="19" y2="12" />
                                </svg>
                                Create your first project
                            </button>
                        </div>
                    )}
                </div>

            </div>

            {/* Delete Confirmation Modal */}
            {deleteConfirm && (
                <div className="dashboard-modal-overlay" onClick={() => setDeleteConfirm(null)}>
                    <div className="dashboard-modal" onClick={(e) => e.stopPropagation()}>
                        <h3>Delete Project</h3>
                        <p>Are you sure you want to delete <strong>{deleteConfirm}</strong>? This cannot be undone.</p>
                        <div className="dashboard-modal-actions">
                            <button className="btn-modal-cancel" onClick={() => setDeleteConfirm(null)}>Cancel</button>
                            <button className="btn-modal-delete" onClick={confirmDelete}>Delete</button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
