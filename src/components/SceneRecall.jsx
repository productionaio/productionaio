function SceneRecall({ onRecall, onStore, scenes }) {
    const [sceneList, setSceneList] = React.useState(scenes || [
        { id: 1, name: 'Scene 1', stored: false },
        { id: 2, name: 'Scene 2', stored: false },
        { id: 3, name: 'Scene 3', stored: false },
        { id: 4, name: 'Scene 4', stored: false },
        { id: 5, name: 'Scene 5', stored: false },
        { id: 6, name: 'Scene 6', stored: false },
        { id: 7, name: 'Scene 7', stored: false },
        { id: 8, name: 'Scene 8', stored: false }
    ]);

    const handleRecall = (sceneId) => {
        const scene = sceneList.find(s => s.id === sceneId);
        if (scene && scene.stored && onRecall) {
            onRecall(sceneId);
        }
    };

    const handleStore = (sceneId) => {
        if (onStore) {
            onStore(sceneId);
            // Update local state
            setSceneList(prev => prev.map(s => 
                s.id === sceneId ? { ...s, stored: true } : s
            ));
        }
    };

    return (
        <div className="scene-recall">
            <div className="scene-recall-header">
                <h3>Scene Recall</h3>
            </div>
            <div className="scene-grid">
                {sceneList.map((scene) => (
                    <div key={scene.id} className="scene-item">
                        <button
                            className={`scene-recall-btn ${scene.stored ? 'stored' : 'empty'}`}
                            onClick={() => handleRecall(scene.id)}
                            disabled={!scene.stored}
                            title={scene.stored ? `Recall ${scene.name}` : 'No scene stored'}
                        >
                            {scene.id}
                        </button>
                        <div className="scene-name">{scene.name}</div>
                        <button
                            className="scene-store-btn"
                            onClick={() => handleStore(scene.id)}
                            title={`Store current state as ${scene.name}`}
                        >
                            ⚡ Store
                        </button>
                    </div>
                ))}
            </div>
        </div>
    );
}
