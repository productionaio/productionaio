function PTZPresets({ cameraId, onRecall, onStore }) {
    const [storedPresets, setStoredPresets] = React.useState({});
    const [storeMode, setStoreMode] = React.useState(false);

    const handlePresetClick = (presetId) => {
        if (storeMode) {
            if (onStore) onStore(cameraId, presetId);
            setStoredPresets(prev => ({ ...prev, [presetId]: true }));
            setStoreMode(false);
        } else {
            if (storedPresets[presetId] && onRecall) {
                onRecall(cameraId, presetId);
            }
        }
    };

    return (
        <div className="ptz-presets">
            <div className="preset-buttons">
                {[1, 2, 3, 4, 5, 6].map((id) => (
                    <button
                        key={id}
                        className={`preset-btn ${storeMode ? 'store-mode' : ''} ${storedPresets[id] ? 'stored' : ''}`}
                        onClick={() => handlePresetClick(id)}
                        title={storeMode ? `Store preset ${id}` : storedPresets[id] ? `Recall preset ${id}` : 'Empty'}
                        type="button"
                    >
                        {id}
                    </button>
                ))}
            </div>
            <button
                className={`preset-store-toggle ${storeMode ? 'active' : ''}`}
                onClick={() => setStoreMode(!storeMode)}
                type="button"
            >
                {storeMode ? 'Cancel' : 'Store'}
            </button>
        </div>
    );
}
