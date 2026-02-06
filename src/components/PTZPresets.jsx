function PTZPresets({ cameraId, onRecall, onStore }) {
    const [storeMode, setStoreMode] = React.useState(false);

    const handlePresetClick = (presetId) => {
        if (storeMode) {
            if (onStore) onStore(cameraId, presetId);
            setStoreMode(false);
        } else {
            if (onRecall) onRecall(cameraId, presetId);
        }
    };

    return (
        <div className="ptz-presets">
            <div className="preset-buttons">
                {[1, 2, 3, 4, 5, 6].map((id) => (
                    <button
                        key={id}
                        className={`preset-btn ${storeMode ? 'store-mode' : ''}`}
                        onClick={() => handlePresetClick(id)}
                        title={storeMode ? `Store preset ${id}` : `Recall preset ${id}`}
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
                title={storeMode ? 'Cancel store' : 'Store preset'}
            >
                {storeMode ? 'Cancel' : 'Store'}
            </button>
        </div>
    );
}
