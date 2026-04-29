/**
 * AIProductionPanel — Audio-driven AI production controls.
 *
 * Master on/off toggle, mode selector, live mic indicators, current speaker,
 * next-action preview, hold-time slider, override button, and a "Configure"
 * button that opens the mic→camera mapping modal.
 *
 * Backend events arrive on the 'ai-production-event' IPC channel (forwarded
 * from ZMQ port 5556 by main.js).
 */
function AIProductionPanel({
    config,
    state,
    meterLevels,
    cameras,
    channelNames,
    onToggleEnabled,
    onSetMode,
    onSetHoldTime,
    onOverride,
    onOpenConfig,
}) {
    const cfg = config || {};
    const st = state || {};
    const meters = meterLevels || {};

    const enabled = !!cfg.enabled;
    const mode = cfg.cut_mode || 'preview_only';
    const holdMs = cfg.hold_time_ms || 3000;
    const map = cfg.mic_camera_map || {};
    const mappedKeys = Object.keys(map).sort((a, b) => {
        const na = parseInt(String(a).replace(/\D/g, ''), 10) || 0;
        const nb = parseInt(String(b).replace(/\D/g, ''), 10) || 0;
        return na - nb;
    });
    const activeChannels = new Set(st.active_channels || []);
    const primary = st.primary_speaker;
    const overrideMs = st.override_remaining_ms || 0;
    const overrideActive = overrideMs > 0;

    const labelFor = (chKey) => {
        const idx = parseInt(String(chKey).replace(/\D/g, ''), 10);
        const name = channelNames?.[String(idx)] || channelNames?.[chKey];
        return name ? `Ch ${idx} — ${name}` : `Ch ${idx || chKey}`;
    };

    const cameraLabel = (entry) => {
        if (!entry) return '—';
        const cam = cameras?.find(c => c.id === entry.camera_id);
        const camName = cam?.label || entry.camera_id || 'camera';
        const presetTxt = entry.preset != null ? ` · Preset ${entry.preset}` : '';
        const inputTxt = entry.atem_input != null ? ` · ATEM ${entry.atem_input}` : '';
        return `${camName}${presetTxt}${inputTxt}`;
    };

    const nextAction = (() => {
        if (!enabled) return 'AI disabled';
        if (overrideActive) return `Operator override · ${Math.ceil(overrideMs / 1000)}s remaining`;
        if (primary && map[primary]) return `Will ${mode === 'hard_cut' ? 'cut' : 'preview'} → ${cameraLabel(map[primary])}`;
        if (!primary && cfg.default_shot) return `No active mic — default shot: ${cameraLabel(cfg.default_shot)}`;
        return 'Listening…';
    })();

    const handleHoldChange = (e) => {
        const seconds = parseInt(e.target.value, 10);
        onSetHoldTime?.(seconds * 1000);
    };

    return (
        <div className="ai-prod-body">
            <div className="ai-prod-row ai-prod-master">
                <button
                    className={`ai-master-btn ${enabled ? 'on' : 'off'}`}
                    onClick={() => onToggleEnabled?.(!enabled)}
                    type="button"
                    title={enabled ? 'Disable AI Production' : 'Enable AI Production'}
                >
                    <span className="ai-master-dot" />
                    <span className="ai-master-label">
                        {enabled ? 'AI ON' : 'AI OFF'}
                    </span>
                </button>
                <div className="ai-prod-mode">
                    <label className={`ai-mode-pill ${mode === 'preview_only' ? 'active' : ''}`}>
                        <input
                            type="radio"
                            name="ai-cut-mode"
                            checked={mode === 'preview_only'}
                            onChange={() => onSetMode?.('preview_only')}
                            disabled={!enabled}
                        />
                        Preview only
                    </label>
                    <label className={`ai-mode-pill ${mode === 'hard_cut' ? 'active' : ''}`}>
                        <input
                            type="radio"
                            name="ai-cut-mode"
                            checked={mode === 'hard_cut'}
                            onChange={() => onSetMode?.('hard_cut')}
                            disabled={!enabled}
                        />
                        Auto cut
                    </label>
                </div>
            </div>

            <div className="ai-prod-row ai-prod-status">
                <div className="ai-status-line">
                    <span className="ai-status-label">Primary</span>
                    <span className={`ai-status-value ${primary ? 'has-primary' : ''}`}>
                        {primary ? labelFor(primary) : '— silence —'}
                    </span>
                </div>
                <div className="ai-status-line">
                    <span className="ai-status-label">Next</span>
                    <span className="ai-status-value">{nextAction}</span>
                </div>
            </div>

            {mappedKeys.length > 0 && (
                <div className="ai-prod-row ai-mic-grid">
                    {mappedKeys.map(ch => {
                        const isActive = activeChannels.has(ch);
                        const isPrimary = primary === ch;
                        const lvl = meters[ch] || 0;
                        const pct = Math.min(100, Math.round(lvl * 140));
                        return (
                            <div
                                key={ch}
                                className={`ai-mic-cell ${isActive ? 'active' : ''} ${isPrimary ? 'primary' : ''}`}
                                title={`${labelFor(ch)} → ${cameraLabel(map[ch])}`}
                            >
                                <span className={`ai-mic-dot ${isActive ? 'hot' : ''}`} />
                                <span className="ai-mic-name">{labelFor(ch)}</span>
                                <span className="ai-mic-meter">
                                    <span className="ai-mic-meter-fill" style={{ width: `${pct}%` }} />
                                </span>
                            </div>
                        );
                    })}
                </div>
            )}

            {mappedKeys.length === 0 && (
                <div className="ai-prod-row ai-prod-empty">
                    <span>No microphones mapped yet.</span>
                    <button className="btn-secondary btn-small" onClick={onOpenConfig} type="button">
                        Configure
                    </button>
                </div>
            )}

            <div className="ai-prod-row ai-prod-controls">
                <div className="ai-hold-control">
                    <label htmlFor="ai-hold-slider">Hold</label>
                    <input
                        id="ai-hold-slider"
                        type="range"
                        min="1"
                        max="10"
                        step="1"
                        value={Math.round(holdMs / 1000)}
                        onChange={handleHoldChange}
                        disabled={!enabled}
                    />
                    <span className="ai-hold-value">{Math.round(holdMs / 1000)}s</span>
                </div>
                <div className="ai-prod-buttons">
                    <button
                        className={`btn-secondary btn-small ${overrideActive ? 'override-active' : ''}`}
                        onClick={() => onOverride?.(30)}
                        disabled={!enabled}
                        type="button"
                        title="Pause AI for 30 seconds (operator takes manual control)"
                    >
                        {overrideActive ? `Override · ${Math.ceil(overrideMs / 1000)}s` : 'Override 30s'}
                    </button>
                    <button
                        className="btn-secondary btn-small"
                        onClick={onOpenConfig}
                        type="button"
                    >
                        Configure
                    </button>
                </div>
            </div>
        </div>
    );
}
