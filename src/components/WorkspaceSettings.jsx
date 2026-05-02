/* WorkspaceSettings.jsx — App-level settings drawer shown when connected in workspace */

function WorkspaceSettings({
    isOpen,
    onClose,
    connectedChurch,
    bridgeStatus,
    connectedOperators,
    hostname,
    relayLatency,
    ioSection,
    onCheckUpdates,
    onDisconnect,
    onResetAll,
    onGoHome,
}) {
    const appVersion = window.require?.('electron')?.remote?.app?.getVersion?.() || null;
    const [expandedSection, setExpandedSection] = React.useState(null);

    const toggleSection = (section) => {
        setExpandedSection(prev => prev === section ? null : section);
    };

    if (!isOpen) return null;

    const joinCode = bridgeStatus?.relay?.join_code;
    const relayConnected = bridgeStatus?.relay?.connected;

    return (
        <>
            <div className="drawer-scrim" onClick={onClose} />
            <div className="drawer" role="dialog" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
                <div className="drawer-header">
                    <div className="drawer-title">Settings</div>
                    <button className="drawer-close" onClick={onClose} type="button">&times;</button>
                </div>

                <div className="drawer-body">
                    <div className="drawer-right drawer-right-full">

                        {/* ─── Current Project ─── */}
                        <div className="ws-section">
                            <div
                                className={`ws-section-header ${expandedSection === 'project' ? 'expanded' : ''}`}
                                onClick={() => toggleSection('project')}
                            >
                                <span className="ws-section-icon">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>
                                </span>
                                <span>Project</span>
                                <span className="ws-section-chevron">{expandedSection === 'project' ? '\u25B4' : '\u25BE'}</span>
                            </div>
                            {expandedSection === 'project' && (
                                <div className="ws-section-body">
                                    <div className="ws-info-row">
                                        <span className="ws-label">Name</span>
                                        <span className="ws-value">{connectedChurch?.name || 'Unknown'}</span>
                                    </div>
                                    {connectedChurch?.atem_ip && (
                                        <div className="ws-info-row">
                                            <span className="ws-label">ATEM</span>
                                            <span className="ws-value">{connectedChurch.atem_ip}</span>
                                        </div>
                                    )}
                                    {connectedChurch?.mixer_ip && (
                                        <div className="ws-info-row">
                                            <span className="ws-label">Mixer</span>
                                            <span className="ws-value">{connectedChurch.mixer_ip}</span>
                                        </div>
                                    )}
                                    {(connectedChurch?.cameras || []).length > 0 && (
                                        <div className="ws-info-row">
                                            <span className="ws-label">Cameras</span>
                                            <span className="ws-value">{connectedChurch.cameras.length} PTZ</span>
                                        </div>
                                    )}
                                    <div className="ws-info-row ws-actions-row">
                                        <button className="btn-secondary btn-sm" onClick={() => { onClose(); onGoHome(); }}>
                                            Edit Project
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>

                        {/* ─── Relay / Remote ─── */}
                        <div className="ws-section">
                            <div
                                className={`ws-section-header ${expandedSection === 'relay' ? 'expanded' : ''}`}
                                onClick={() => toggleSection('relay')}
                            >
                                <span className="ws-section-icon">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71"/></svg>
                                </span>
                                <span>Relay</span>
                                {joinCode && <span className="ws-section-badge">{joinCode}</span>}
                                <span className="ws-section-chevron">{expandedSection === 'relay' ? '\u25B4' : '\u25BE'}</span>
                            </div>
                            {expandedSection === 'relay' && (
                                <div className="ws-section-body">
                                    <div className="ws-info-row">
                                        <span className="ws-label">Status</span>
                                        <span className={`ws-value ${relayConnected ? 'ws-status-on' : 'ws-status-off'}`}>
                                            {relayConnected ? 'Connected' : 'Connecting...'}
                                        </span>
                                    </div>
                                    {joinCode && (
                                        <div className="ws-info-row">
                                            <span className="ws-label">Join Code</span>
                                            <span className="ws-value ws-mono">{joinCode}</span>
                                        </div>
                                    )}
                                    {relayLatency && (
                                        <div className="ws-info-row">
                                            <span className="ws-label">Latency</span>
                                            <span className="ws-value">{relayLatency.latency_ms}ms</span>
                                        </div>
                                    )}
                                    <div className="ws-info-row">
                                        <span className="ws-label">Host</span>
                                        <span className="ws-value">{hostname}</span>
                                    </div>
                                    {connectedOperators.length > 0 && (
                                        <>
                                            <div className="ws-info-row">
                                                <span className="ws-label">Operators</span>
                                                <span className="ws-value">{connectedOperators.length} connected</span>
                                            </div>
                                            <div className="ws-operator-list">
                                                {connectedOperators.map((op, i) => (
                                                    <div key={op.id || i} className="ws-operator-row">
                                                        <span className="ws-operator-dot"></span>
                                                        <span>{op.name || `Operator ${i + 1}`}</span>
                                                    </div>
                                                ))}
                                            </div>
                                        </>
                                    )}
                                </div>
                            )}
                        </div>

                        {/* ─── I/O Routing & Streaming ─── */}
                        {ioSection && (
                            <div className="ws-section">
                                <div
                                    className={`ws-section-header ${expandedSection === 'io' ? 'expanded' : ''}`}
                                    onClick={() => toggleSection('io')}
                                >
                                    <span className="ws-section-icon">
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                                    </span>
                                    <span>I/O & Streaming</span>
                                    <span className="ws-section-chevron">{expandedSection === 'io' ? '\u25B4' : '\u25BE'}</span>
                                </div>
                                {expandedSection === 'io' && (
                                    <div className="ws-section-body">
                                        <div className="io-section">
                                            <div className="io-section-title">Input Routing</div>
                                            {ioSection.mixerState && ioSection.mixerState.channels ? (
                                                <div className="io-routing-grid">
                                                    {Object.entries(ioSection.mixerState.channels).slice(0, 32).map(([idx, ch]) => (
                                                        <div key={idx} className="io-route-row">
                                                            <span className="io-route-ch">Ch {String(idx).padStart(2, '0')}</span>
                                                            <span className="io-route-name">{ch.name}</span>
                                                            <select
                                                                className="io-route-source"
                                                                value={ch.source || `AN${String(idx).padStart(2, '0')}`}
                                                                onChange={(e) => ioSection.onMixerSetSource(parseInt(idx), e.target.value)}
                                                            >
                                                                <optgroup label="Analog">
                                                                    {Array.from({length: 32}, (_, i) => (
                                                                        <option key={`an${i}`} value={`AN${String(i+1).padStart(2, '0')}`}>AN {String(i+1).padStart(2, '0')}</option>
                                                                    ))}
                                                                </optgroup>
                                                                <optgroup label="AES50-A">
                                                                    {Array.from({length: 48}, (_, i) => (
                                                                        <option key={`a${i}`} value={`A${String(i+1).padStart(2, '0')}`}>AES A{String(i+1).padStart(2, '0')}</option>
                                                                    ))}
                                                                </optgroup>
                                                                <optgroup label="AES50-B">
                                                                    {Array.from({length: 48}, (_, i) => (
                                                                        <option key={`b${i}`} value={`B${String(i+1).padStart(2, '0')}`}>AES B{String(i+1).padStart(2, '0')}</option>
                                                                    ))}
                                                                </optgroup>
                                                                <optgroup label="Card">
                                                                    {Array.from({length: 32}, (_, i) => (
                                                                        <option key={`cd${i}`} value={`CD${String(i+1).padStart(2, '0')}`}>Card {String(i+1).padStart(2, '0')}</option>
                                                                    ))}
                                                                </optgroup>
                                                            </select>
                                                        </div>
                                                    ))}
                                                </div>
                                            ) : (
                                                <div className="io-empty">Connect mixer to view I/O routing</div>
                                            )}
                                        </div>
                                        <div className="io-section">
                                            <div className="io-section-title">Stream Output</div>
                                            <StreamOutputPanel
                                                streamOutputs={ioSection.streamOutputs}
                                                onStart={ioSection.onStreamStart}
                                                onStop={ioSection.onStreamStop}
                                            />
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* ─── Controller ─── */}
                        <div className="ws-section">
                            <div
                                className={`ws-section-header ${expandedSection === 'controller' ? 'expanded' : ''}`}
                                onClick={() => toggleSection('controller')}
                            >
                                <span className="ws-section-icon">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="6" width="20" height="12" rx="4"/><line x1="8" y1="10" x2="8" y2="14"/><line x1="6" y1="12" x2="10" y2="12"/><circle cx="16" cy="10" r="1" fill="currentColor"/><circle cx="18" cy="12" r="1" fill="currentColor"/></svg>
                                </span>
                                <span>Controller</span>
                                <span className="ws-section-chevron">{expandedSection === 'controller' ? '\u25B4' : '\u25BE'}</span>
                            </div>
                            {expandedSection === 'controller' && (
                                <div className="ws-section-body">
                                    <div style={{ marginBottom: '8px', fontSize: '11px', color: 'var(--text-muted)' }}>
                                        Connect any standard gamepad (Xbox, PlayStation, ROG Ally) to control the production.
                                    </div>
                                    <div className="controller-map">
                                        <div className="controller-map-group">
                                            <div className="controller-map-title">Switcher</div>
                                            <div className="controller-map-row"><span className="controller-key">RT</span><span>Cut</span></div>
                                            <div className="controller-map-row"><span className="controller-key">LT</span><span>Auto Transition</span></div>
                                            <div className="controller-map-row"><span className="controller-key">Y</span><span>Fade to Black</span></div>
                                            <div className="controller-map-row"><span className="controller-key">D-Pad L/R</span><span>Cycle Preview</span></div>
                                            <div className="controller-map-row"><span className="controller-key">D-Pad U/D</span><span>Transition Style</span></div>
                                            <div className="controller-map-row"><span className="controller-key">Select / Start</span><span>Prev / Next M/E</span></div>
                                        </div>
                                        <div className="controller-map-group">
                                            <div className="controller-map-title">PTZ Camera</div>
                                            <div className="controller-map-row"><span className="controller-key">R-Stick</span><span>Pan / Tilt</span></div>
                                            <div className="controller-map-row"><span className="controller-key">RB / LB</span><span>Zoom In / Out</span></div>
                                            <div className="controller-map-row"><span className="controller-key">A</span><span>Cycle Camera</span></div>
                                            <div className="controller-map-row"><span className="controller-key">R3</span><span>Home Preset</span></div>
                                        </div>
                                        <div className="controller-map-group">
                                            <div className="controller-map-title">Audio Mixer</div>
                                            <div className="controller-map-row"><span className="controller-key">L-Stick X</span><span>Select Channel</span></div>
                                            <div className="controller-map-row"><span className="controller-key">L-Stick Y</span><span>Fader Up / Down</span></div>
                                            <div className="controller-map-row"><span className="controller-key">L3</span><span>Mute / Unmute</span></div>
                                        </div>
                                        <div className="controller-map-group">
                                            <div className="controller-map-title">Scenes</div>
                                            <div className="controller-map-row"><span className="controller-key">X</span><span>Recall Scene</span></div>
                                            <div className="controller-map-row"><span className="controller-key">B</span><span>Audio Focus</span></div>
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>

                        {/* ─── About ─── */}
                        <div className="ws-section">
                            <div
                                className={`ws-section-header ${expandedSection === 'about' ? 'expanded' : ''}`}
                                onClick={() => toggleSection('about')}
                            >
                                <span className="ws-section-icon">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
                                </span>
                                <span>About</span>
                                <span className="ws-section-chevron">{expandedSection === 'about' ? '\u25B4' : '\u25BE'}</span>
                            </div>
                            {expandedSection === 'about' && (
                                <div className="ws-section-body">
                                    {appVersion && (
                                        <div className="ws-info-row">
                                            <span className="ws-label">Version</span>
                                            <span className="ws-value">v{appVersion}</span>
                                        </div>
                                    )}
                                    <div className="ws-info-row ws-actions-row">
                                        <button className="btn-secondary btn-sm" onClick={onCheckUpdates}>
                                            Check for Updates
                                        </button>
                                    </div>
                                    <div className="ws-disclaimer">
                                        Production AIO is an independent software tool and is not affiliated with,
                                        endorsed by, or sponsored by Blackmagic Design, Microsoft, or any other
                                        third-party hardware or software manufacturer. All product names, trademarks,
                                        and brand names are the property of their respective owners and are referenced
                                        solely to describe compatibility.
                                    </div>
                                </div>
                            )}
                        </div>

                        {/* ─── Danger Zone ─── */}
                        <div className="ws-section ws-section-danger">
                            <div
                                className={`ws-section-header ${expandedSection === 'danger' ? 'expanded' : ''}`}
                                onClick={() => toggleSection('danger')}
                            >
                                <span className="ws-section-icon">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
                                </span>
                                <span>Danger Zone</span>
                                <span className="ws-section-chevron">{expandedSection === 'danger' ? '\u25B4' : '\u25BE'}</span>
                            </div>
                            {expandedSection === 'danger' && (
                                <div className="ws-section-body">
                                    <div className="ws-info-row ws-actions-row">
                                        <button className="btn-secondary btn-sm" onClick={() => { onClose(); onDisconnect(); }}>
                                            Disconnect
                                        </button>
                                        <button className="btn-danger btn-sm" onClick={onResetAll}>
                                            Reset All Data
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>

                    </div>
                </div>
            </div>
        </>
    );
}
