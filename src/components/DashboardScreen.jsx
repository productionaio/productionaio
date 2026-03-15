/**
 * DashboardScreen.jsx — Home screen for ProductionAIO
 *
 * Client mode:  Shows saved projects as compact list rows with connect/edit/delete.
 * Operator mode: Shows join code input + operator name + saved bridges list.
 */

function DashboardScreen({
    profiles,
    role,
    lastConnectedProfile,
    onSelectProfile,
    onDeleteProfile,
    onEditProfile,
    onNewProject,
    onManualSetup,
    onOperatorJoin,
    onChangeRole,
    bridgeStatus,
    savedBridges,
    platformLocked = false,
}) {
    const { ROLE } = PAIO;
    const [deleteConfirm, setDeleteConfirm] = React.useState(null);
    const [joinCode, setJoinCode] = React.useState('');
    const [joinError, setJoinError] = React.useState('');
    const [isJoining, setIsJoining] = React.useState(false);
    const [connectingProfile, setConnectingProfile] = React.useState(null);
    const [operatorName, setOperatorName] = React.useState('');
    const [operatorNameLoaded, setOperatorNameLoaded] = React.useState(false);
    const [renamingBridge, setRenamingBridge] = React.useState(null); // idx being renamed
    const [bridgeNameInput, setBridgeNameInput] = React.useState('');

    // Load operator name from backend on mount
    React.useEffect(() => {
        if (role === ROLE.OPERATOR && !operatorNameLoaded) {
            ipcRenderer.invoke('send-command', { type: 'LOAD_OPERATOR_BRIDGES', data: {} })
                .then(resp => {
                    if (resp?.status === 'ok' && resp.operator_name) {
                        setOperatorName(resp.operator_name);
                    }
                    setOperatorNameLoaded(true);
                })
                .catch(() => setOperatorNameLoaded(true));
        }
    }, [role]);

    const handleNameChange = (e) => {
        const name = e.target.value;
        setOperatorName(name);
        ipcRenderer.invoke('send-command', { type: 'SAVE_OPERATOR_NAME', data: { name } }).catch(() => {});
    };

    const handleJoinCodeChange = (e) => {
        let val = e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, '');
        const dashCount = (val.match(/-/g) || []).length;
        if (dashCount > 1) {
            const firstDash = val.indexOf('-');
            val = val.slice(0, firstDash + 1) + val.slice(firstDash + 1).replace(/-/g, '');
        }
        if (val.length > 11) val = val.slice(0, 11);
        setJoinCode(val);
        setJoinError('');
    };

    const handleJoinSubmit = async (code) => {
        const codeToUse = code || joinCode;
        if (!codeToUse || codeToUse.length < 5) {
            setJoinError('Enter a valid join code');
            return;
        }
        setIsJoining(true);
        setJoinError('');
        try {
            await onOperatorJoin(codeToUse, operatorName || 'Operator');
        } catch (err) {
            setJoinError(err.message || 'Failed to connect');
            setIsJoining(false);
        }
    };

    const handleJoinSubmitWithPersistentId = async (persistentId) => {
        setIsJoining(true);
        setJoinError('');
        try {
            await onOperatorJoin(null, operatorName || 'Operator', persistentId);
        } catch (err) {
            setJoinError(err.message || 'Failed to connect');
            setIsJoining(false);
        }
    };

    const handleJoinKeyDown = (e) => {
        if (e.key === 'Enter') handleJoinSubmit();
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

    const handleProfileClick = (profile) => {
        setConnectingProfile(profile.name);
        onSelectProfile(profile);
    };

    const handleExport = async (e, profileName) => {
        e.stopPropagation();
        try {
            const resp = await ipcRenderer.invoke('export-project', { profileName });
            if (resp?.status === 'ok') {
                toast.success('Exported', resp.message);
            } else if (resp?.status !== 'canceled') {
                toast.error('Export Failed', resp?.message || 'Unknown error');
            }
        } catch (err) {
            toast.error('Export Failed', err.message);
        }
    };

    const handleImport = async () => {
        try {
            const resp = await ipcRenderer.invoke('import-project');
            if (resp?.status === 'ok') {
                toast.success('Imported', resp.message);
                // Trigger profile reload via a re-render
                window.location.reload();
            } else if (resp?.status !== 'canceled') {
                toast.error('Import Failed', resp?.message || 'Unknown error');
            }
        } catch (err) {
            toast.error('Import Failed', err.message);
        }
    };

    // Device summary for a profile
    const getDeviceSummary = (profile) => {
        const items = [];
        const camCount = (profile.cameras || []).filter(c => c.ip && c.ip !== '').length;
        if (camCount > 0) items.push(`${camCount} Cam${camCount > 1 ? 's' : ''}`);
        if (profile.atem_ip && profile.atem_ip !== '') items.push('ATEM');
        if (profile.decklink && profile.decklink.enabled) items.push('DeckLink');
        if (profile.mixer_ip && profile.mixer_ip !== '') items.push('Mixer');
        return items;
    };

    // Format relative date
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

    // Sort profiles: most recently used first (memoized)
    const sortedProfiles = React.useMemo(() => {
        return [...(profiles || [])].sort((a, b) => {
            if (a.name === lastConnectedProfile) return -1;
            if (b.name === lastConnectedProfile) return 1;
            const aDate = a.last_used ? new Date(a.last_used) : new Date(0);
            const bDate = b.last_used ? new Date(b.last_used) : new Date(0);
            return bDate - aDate;
        });
    }, [profiles, lastConnectedProfile]);

    return (
        <div className="dashboard">
            {/* Header */}
            <div className="dashboard-header">
                <div className="dashboard-title">
                    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="12" cy="12" r="10" />
                        <polygon points="10,8 16,12 10,16" fill="currentColor" stroke="none" />
                    </svg>
                    <h1>ProductionAIO</h1>
                    <span className={`role-badge role-badge-${role}`}>
                        {role === ROLE.OPERATOR ? 'Operator' : 'Client'}
                    </span>
                </div>
                <div className="dashboard-header-actions">
                    {bridgeStatus?.relay?.join_code && role === ROLE.CLIENT && (
                        <span className="join-code-badge" title="Share this code with a remote operator to give them access">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                                <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                            </svg>
                            {bridgeStatus.relay.join_code}
                        </span>
                    )}
                    {!platformLocked && (
                        <button className="btn-role-switch" onClick={onChangeRole} title="Back to role selection">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                                <polyline points="16 17 21 12 16 7" />
                                <line x1="21" y1="12" x2="9" y2="12" />
                            </svg>
                        </button>
                    )}
                </div>
            </div>

            {/* Action Bar */}
            <div className="dashboard-actions">
                {role === ROLE.CLIENT && (
                    <>
                        <button className="btn-dashboard-action btn-new-project" onClick={onNewProject}>
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <line x1="12" y1="5" x2="12" y2="19" />
                                <line x1="5" y1="12" x2="19" y2="12" />
                            </svg>
                            New Project
                        </button>
                        <button className="btn-dashboard-action btn-manual-setup" onClick={onManualSetup}>
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                                <circle cx="12" cy="12" r="3" />
                            </svg>
                            Manual Setup
                        </button>
                        <button className="btn-dashboard-action" onClick={handleImport}>
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                                <polyline points="7 10 12 15 17 10" />
                                <line x1="12" y1="15" x2="12" y2="3" />
                            </svg>
                            Load Project
                        </button>
                    </>
                )}
            </div>

            {/* Main Content */}
            <div className="dashboard-content">
                {role === ROLE.OPERATOR ? (
                    /* Operator View */
                    <div className="operator-panel">
                        <div className="operator-join-panel">
                            <div className="operator-join-header">
                                <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
                                    <path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
                                    <path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0" />
                                    <path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" />
                                </svg>
                                <h2>Connect to a Client</h2>
                                <p>Enter the join code displayed on the client's app to remotely control their production setup.</p>
                            </div>
                            <div className="operator-name-group">
                                <label>Your Name</label>
                                <input
                                    type="text"
                                    className="operator-name-input"
                                    placeholder="Operator"
                                    value={operatorName}
                                    onChange={handleNameChange}
                                    maxLength={30}
                                />
                            </div>
                            <div className="operator-join-input-group">
                                <input
                                    type="text"
                                    className="operator-join-input"
                                    placeholder="CODE-XXXX"
                                    value={joinCode}
                                    onChange={handleJoinCodeChange}
                                    onKeyDown={handleJoinKeyDown}
                                    maxLength={11}
                                    autoFocus
                                />
                                <button
                                    className="btn-join-connect"
                                    onClick={() => handleJoinSubmit()}
                                    disabled={isJoining || joinCode.length < 5}
                                >
                                    {isJoining ? (
                                        <span className="btn-spinner"></span>
                                    ) : (
                                        'Connect'
                                    )}
                                </button>
                            </div>
                            {joinError && <div className="operator-join-error">{joinError}</div>}
                        </div>

                        {/* Saved Bridges */}
                        {savedBridges && savedBridges.length > 0 && (
                            <div className="saved-bridges-section">
                                <h3>Recent Connections</h3>
                                <div className="saved-bridges-list">
                                    {savedBridges.map((bridge, idx) => (
                                        <div
                                            key={bridge.persistentId || idx}
                                            className="saved-bridge-card"
                                            onClick={() => {
                                                if (bridge.persistentId) {
                                                    handleJoinSubmitWithPersistentId(bridge.persistentId);
                                                } else if (bridge.lastJoinCode) {
                                                    setJoinCode(bridge.lastJoinCode);
                                                }
                                            }}
                                            title={bridge.persistentId ? 'Click to reconnect' : `Click to use last join code`}
                                        >
                                            <div className="saved-bridge-name">
                                                {renamingBridge === idx ? (
                                                    <input
                                                        className="saved-bridge-rename-input"
                                                        value={bridgeNameInput}
                                                        onChange={(e) => setBridgeNameInput(e.target.value)}
                                                        onKeyDown={(e) => {
                                                            if (e.key === 'Enter') {
                                                                e.stopPropagation();
                                                                ipcRenderer.invoke('send-command', {
                                                                    type: 'RENAME_SAVED_BRIDGE',
                                                                    data: { index: idx, newName: bridgeNameInput }
                                                                }).catch(() => {});
                                                                setRenamingBridge(null);
                                                            } else if (e.key === 'Escape') {
                                                                setRenamingBridge(null);
                                                            }
                                                        }}
                                                        onClick={(e) => e.stopPropagation()}
                                                        autoFocus
                                                        maxLength={40}
                                                    />
                                                ) : (
                                                    <span>{bridge.name || 'Unknown Bridge'}</span>
                                                )}
                                                {renamingBridge !== idx && (
                                                    <button
                                                        className="btn-bridge-rename"
                                                        title="Rename"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setRenamingBridge(idx);
                                                            setBridgeNameInput(bridge.name || '');
                                                        }}
                                                    >
                                                        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                                            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                                                            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                                                        </svg>
                                                    </button>
                                                )}
                                            </div>
                                            <div className="saved-bridge-devices">
                                                {bridge.deviceSummary?.cameras > 0 && (
                                                    <span className="saved-bridge-device-tag">
                                                        {bridge.deviceSummary.cameras} Cam{bridge.deviceSummary.cameras > 1 ? 's' : ''}
                                                    </span>
                                                )}
                                                {bridge.deviceSummary?.hasAtem && (
                                                    <span className="saved-bridge-device-tag">ATEM</span>
                                                )}
                                            </div>
                                            <div className="saved-bridge-meta">
                                                {bridge.lastConnected && (
                                                    <span className="saved-bridge-time">
                                                        {new Date(bridge.lastConnected).toLocaleDateString()}
                                                    </span>
                                                )}
                                                {bridge.lastJoinCode && (
                                                    <span className="saved-bridge-code">Last: {bridge.lastJoinCode}</span>
                                                )}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                ) : (
                    /* Client Project List — compact rows */
                    sortedProfiles.length > 0 ? (
                        <div className="project-list">
                            {sortedProfiles.map((profile) => {
                                const devices = getDeviceSummary(profile);
                                const isLast = profile.name === lastConnectedProfile;
                                const isConnecting = profile.name === connectingProfile;
                                const lastUsed = formatLastUsed(profile.last_used);
                                return (
                                    <div
                                        key={profile.persistent_id || profile.name}
                                        className={`project-row ${isLast ? 'project-row-last' : ''} ${isConnecting ? 'project-row-connecting' : ''}`}
                                        onClick={() => handleProfileClick(profile)}
                                    >
                                        <div className="project-row-main">
                                            <span className="project-row-name">{profile.name}</span>
                                            {isLast && <span className="project-row-recent">Recent</span>}
                                            {profile._demo && <span className="project-row-demo">Demo</span>}
                                        </div>
                                        <div className="project-row-meta">
                                            {devices.length > 0 && (
                                                <span className="project-row-devices">{devices.join(' \u2022 ')}</span>
                                            )}
                                            {lastUsed && <span className="project-row-date">{lastUsed}</span>}
                                        </div>
                                        <div className="project-row-actions">
                                            <button className="btn-row-action" onClick={(e) => handleExport(e, profile.name)} title="Save As...">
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
                                            <div className="project-row-connecting-overlay">
                                                <span className="btn-spinner"></span>
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    ) : (
                        <div className="dashboard-empty">
                            <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round" opacity="0.3">
                                <rect x="2" y="3" width="20" height="14" rx="2" ry="2" />
                                <line x1="8" y1="21" x2="16" y2="21" />
                                <line x1="12" y1="17" x2="12" y2="21" />
                            </svg>
                            <h3>No projects yet</h3>
                            <p>Create your first project with the Setup Wizard to get started.</p>
                            <button className="btn-dashboard-action btn-new-project" onClick={onNewProject}>
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                    <line x1="12" y1="5" x2="12" y2="19" />
                                    <line x1="5" y1="12" x2="19" y2="12" />
                                </svg>
                                Create Project
                            </button>
                        </div>
                    )
                )}
            </div>

            {/* Bridge Status Bar */}
            {bridgeStatus && bridgeStatus.relay && bridgeStatus.relay.connected && role === ROLE.CLIENT && (
                <div className="bridge-status-bar">
                    <span className="bridge-status-dot bridge-status-connected"></span>
                    Bridge connected
                    {bridgeStatus.relay.join_code && (
                        <span className="bridge-status-code">
                            Join code: <strong>{bridgeStatus.relay.join_code}</strong>
                        </span>
                    )}
                </div>
            )}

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
