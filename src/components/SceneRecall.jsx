function SceneRecall({ onRecall, onStore, storedSceneIds }) {
    const sceneSlots = [1, 2, 3, 4, 5, 6, 7, 8];

    const handleRecall = (sceneId) => {
        if (storedSceneIds?.includes(sceneId) && onRecall) {
            onRecall(sceneId);
        }
    };

    const handleStore = (sceneId) => {
        if (onStore) {
            onStore(sceneId);
        }
    };

    return (
        <div className="scene-recall">
            <div className="scene-recall-header">
                <h3>Scene Recall</h3>
            </div>
            <div className="scene-grid">
                {sceneSlots.map((id) => {
                    const isStored = storedSceneIds?.includes(id);
                    return (
                        <div key={id} className="scene-item">
                            <button
                                className={`scene-recall-btn ${isStored ? 'stored' : 'empty'}`}
                                onClick={() => handleRecall(id)}
                                disabled={!isStored}
                                title={isStored ? `Recall Scene ${id}` : 'No scene stored'}
                            >
                                {id}
                            </button>
                            <div className="scene-name">Scene {id}</div>
                            <button
                                className="scene-store-btn"
                                onClick={() => handleStore(id)}
                                title={`Store current state as Scene ${id}`}
                            >
                                Store
                            </button>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
