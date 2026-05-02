/**
 * MicCameraMappingModal — Configure mixer-channel → camera-preset mapping.
 *
 * Each row maps one mixer channel (ch1..ch32) to a target shot:
 *   { camera_id, preset, atem_input? }
 *
 * Also configures the default shot (used when all channels are silent) and
 * the volume threshold (dBFS) below which a mic is treated as silent.
 *
 * Mirrors the visual idiom of SetupWizard but is a simpler single-step modal.
 */
function MicCameraMappingModal({
    config,
    cameras,
    channelNames,
    atemInputCount,
    onSave,
    onClose,
}) {
    const [draftMap, setDraftMap] = React.useState(() => ({
        ...(config?.mic_camera_map || {}),
    }));
    const [draftDefault, setDraftDefault] = React.useState(() =>
        config?.default_shot ? { ...config.default_shot } : null
    );
    const [draftThreshold, setDraftThreshold] = React.useState(
        () => Number(config?.threshold_db ?? -40)
    );

    const camOptions = (cameras || []).map(c => ({
        id: c.id,
        label: c.label || c.id,
    }));
    const inputCount = Math.max(8, Math.min(40, atemInputCount || 8));

    const channelOptions = React.useMemo(() => {
        const list = [];
        for (let i = 1; i <= 32; i++) {
            const name = channelNames?.[String(i)] || channelNames?.[`ch${i}`];
            list.push({
                key: `ch${i}`,
                label: name ? `Ch ${i} — ${name}` : `Ch ${i}`,
            });
        }
        return list;
    }, [channelNames]);

    const updateRow = (chKey, patch) => {
        setDraftMap(prev => {
            const next = { ...prev };
            const existing = next[chKey] || {};
            const merged = { ...existing, ...patch };
            // Drop empty entries entirely so unused channels aren't persisted.
            if (!merged.camera_id && merged.preset == null && merged.atem_input == null) {
                delete next[chKey];
            } else {
                next[chKey] = merged;
            }
            return next;
        });
    };

    const updateDefault = (patch) => {
        setDraftDefault(prev => {
            const merged = { ...(prev || {}), ...patch };
            if (!merged.camera_id && merged.preset == null && merged.atem_input == null) {
                return null;
            }
            return merged;
        });
    };

    const handleSave = () => {
        onSave?.({
            mic_camera_map: draftMap,
            default_shot: draftDefault,
            threshold_db: draftThreshold,
        });
    };

    const renderTargetRow = (entry, onChange, idPrefix) => (
        <>
            <select
                className="ai-map-select"
                value={entry?.camera_id || ''}
                onChange={(e) => onChange({ camera_id: e.target.value || null })}
                aria-label={`${idPrefix}-camera`}
            >
                <option value="">— Camera —</option>
                {camOptions.map(c => (
                    <option key={c.id} value={c.id}>{c.label}</option>
                ))}
            </select>
            <input
                className="ai-map-num"
                type="number"
                min="1"
                max="64"
                placeholder="Preset"
                value={entry?.preset ?? ''}
                onChange={(e) => {
                    const v = e.target.value === '' ? null : parseInt(e.target.value, 10);
                    onChange({ preset: Number.isFinite(v) ? v : null });
                }}
                aria-label={`${idPrefix}-preset`}
            />
            <select
                className="ai-map-select"
                value={entry?.atem_input ?? ''}
                onChange={(e) => {
                    const v = e.target.value === '' ? null : parseInt(e.target.value, 10);
                    onChange({ atem_input: Number.isFinite(v) ? v : null });
                }}
                aria-label={`${idPrefix}-atem`}
            >
                <option value="">— ATEM input —</option>
                {Array.from({ length: inputCount }, (_, i) => i + 1).map(n => (
                    <option key={n} value={n}>{`Input ${n}`}</option>
                ))}
            </select>
        </>
    );

    return (
        <div className="wizard-overlay">
            <div className="wizard-container ai-mapping-modal">
                <div className="wizard-header">
                    <h1 className="wizard-title">AI Production · Mic → Camera Mapping</h1>
                    <button className="wizard-close" onClick={onClose}>&times;</button>
                </div>

                <div className="wizard-body ai-mapping-body">
                    <div className="ai-mapping-help">
                        Pick which camera + PTZ preset (and optional ATEM input) each
                        mixer channel should drive when its mic becomes the loudest microphone.
                        Leave a row blank to ignore that channel.
                    </div>

                    <div className="ai-mapping-grid">
                        <div className="ai-mapping-row ai-mapping-head">
                            <span>Channel</span>
                            <span>Camera</span>
                            <span>Preset</span>
                            <span>ATEM Input</span>
                        </div>
                        {channelOptions.map(ch => (
                            <div key={ch.key} className="ai-mapping-row">
                                <span className="ai-mapping-channel">{ch.label}</span>
                                {renderTargetRow(
                                    draftMap[ch.key],
                                    (patch) => updateRow(ch.key, patch),
                                    ch.key,
                                )}
                            </div>
                        ))}
                    </div>

                    <div className="ai-mapping-section">
                        <h3>Default shot (when all mics are silent)</h3>
                        <div className="ai-mapping-row">
                            <span className="ai-mapping-channel">Default</span>
                            {renderTargetRow(draftDefault, updateDefault, 'default')}
                        </div>
                    </div>

                    <div className="ai-mapping-section">
                        <h3>Detection sensitivity</h3>
                        <div className="ai-threshold-control">
                            <label
                                htmlFor="ai-threshold"
                                title="Volume threshold (dBFS) — mics quieter than this are treated as silent"
                            >
                                Volume threshold
                            </label>
                            <input
                                id="ai-threshold"
                                type="range"
                                min="-60"
                                max="-20"
                                step="1"
                                value={draftThreshold}
                                onChange={(e) => setDraftThreshold(parseInt(e.target.value, 10))}
                                title="Volume threshold (dBFS) — mics quieter than this are treated as silent"
                            />
                            <span className="ai-threshold-value" title="dBFS = decibels relative to full scale (volume threshold)">
                                {draftThreshold} dBFS
                            </span>
                        </div>
                    </div>
                </div>

                <div className="wizard-footer">
                    <button className="wizard-btn wizard-btn-ghost" onClick={onClose}>
                        Cancel
                    </button>
                    <div className="wizard-footer-right">
                        <button className="wizard-btn wizard-btn-primary" onClick={handleSave}>
                            Save Mapping
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}
