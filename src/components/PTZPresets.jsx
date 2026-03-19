function PTZPresets({ cameraId, onRecall, onStore, presetLabels, onPresetLabelsChange }) {
    const [storedPresets, setStoredPresets] = React.useState({});
    const [editingPreset, setEditingPreset] = React.useState(null);
    const [editValue, setEditValue] = React.useState('');
    const editRef = React.useRef(null);

    const labels = presetLabels || {};

    const handlePresetClick = (presetId) => {
        if (storedPresets[presetId] && onRecall) {
            onRecall(cameraId, presetId);
        }
    };

    const handleStore = (presetId) => {
        if (onStore) onStore(cameraId, presetId);
        setStoredPresets(prev => ({ ...prev, [presetId]: true }));
    };

    const startEditing = (e, presetId) => {
        e.preventDefault();
        e.stopPropagation();
        setEditingPreset(presetId);
        setEditValue(labels[presetId] || '');
    };

    const commitEdit = () => {
        if (editingPreset !== null && onPresetLabelsChange) {
            const newLabels = { ...labels, [editingPreset]: editValue.trim() || null };
            Object.keys(newLabels).forEach(k => { if (!newLabels[k]) delete newLabels[k]; });
            onPresetLabelsChange(newLabels);
        }
        setEditingPreset(null);
    };

    const handleEditKeyDown = (e) => {
        if (e.key === 'Enter') commitEdit();
        if (e.key === 'Escape') setEditingPreset(null);
    };

    React.useEffect(() => {
        if (editingPreset !== null && editRef.current) {
            editRef.current.focus();
            editRef.current.select();
        }
    }, [editingPreset]);

    return (
        <div className="ptz-presets">
            <div className="preset-buttons">
                {[1, 2, 3, 4, 5, 6].map((id) => (
                    <div key={id} className="preset-slot-group">
                        <button
                            className={`preset-btn ${storedPresets[id] ? 'stored' : ''}`}
                            onClick={() => handlePresetClick(id)}
                            onDoubleClick={(e) => startEditing(e, id)}
                            title={labels[id] || (storedPresets[id] ? `Recall preset ${id}` : 'Empty')}
                            type="button"
                        >
                            {editingPreset === id ? (
                                <input
                                    ref={editRef}
                                    type="text"
                                    className="preset-edit-input"
                                    value={editValue}
                                    onChange={(e) => setEditValue(e.target.value)}
                                    onBlur={commitEdit}
                                    onKeyDown={handleEditKeyDown}
                                    onClick={(e) => e.stopPropagation()}
                                    maxLength={6}
                                />
                            ) : (
                                <>
                                    <span className="preset-num">{id}</span>
                                    {labels[id] && <span className="preset-label">{labels[id]}</span>}
                                </>
                            )}
                        </button>
                        <button
                            className={`preset-store-dot ${storedPresets[id] ? 'stored' : ''}`}
                            onClick={() => handleStore(id)}
                            title={`Store preset ${id}`}
                            type="button"
                        >●</button>
                    </div>
                ))}
            </div>
        </div>
    );
}
