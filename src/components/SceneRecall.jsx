function SceneRecall({ onRecall, onStore, storedSceneIds, sceneLoading }) {
    const sceneSlots = [1, 2, 3, 4, 5, 6, 7, 8];

    const handleRecall = (sceneId) => {
        if (storedSceneIds?.includes(sceneId) && onRecall && !sceneLoading) {
            onRecall(sceneId);
        }
    };

    const handleStore = (sceneId) => {
        if (onStore && !sceneLoading) {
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
                    const isRecalling = sceneLoading?.type === 'recall' && sceneLoading?.id === id;
                    const isStoring = sceneLoading?.type === 'store' && sceneLoading?.id === id;
                    const isBusy = !!sceneLoading;
                    return (
                        <div key={id} className={`scene-item ${isRecalling ? 'recalling' : ''} ${isStoring ? 'storing' : ''}`}>
                            <button
                                className={`scene-recall-btn ${isStored ? 'stored' : 'empty'} ${isRecalling ? 'loading' : ''}`}
                                onClick={() => handleRecall(id)}
                                disabled={!isStored || isBusy}
                                title={isRecalling ? 'Recalling...' : isStored ? `Recall Scene ${id}` : 'No scene stored'}
                            >
                                {isRecalling ? '...' : id}
                            </button>
                            <div className="scene-name">Scene {id}</div>
                            <button
                                className={`scene-store-btn ${isStoring ? 'loading' : ''}`}
                                onClick={() => handleStore(id)}
                                disabled={isBusy}
                                title={isStoring ? 'Storing...' : `Store current state as Scene ${id}`}
                            >
                                {isStoring ? '...' : 'Store'}
                            </button>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
