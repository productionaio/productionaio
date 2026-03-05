function SceneRecall({ onRecall, onStore, storedSceneIds, sceneLoading, sceneNames, onSceneNamesChange }) {
    const sceneSlots = [1, 2, 3, 4, 5, 6, 7, 8];
    const [editingScene, setEditingScene] = React.useState(null);
    const [editValue, setEditValue] = React.useState('');
    const editRef = React.useRef(null);

    const names = sceneNames || {};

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

    const startEditing = (e, sceneId) => {
        e.preventDefault();
        e.stopPropagation();
        setEditingScene(sceneId);
        setEditValue(names[sceneId] || '');
    };

    const commitEdit = () => {
        if (editingScene !== null && onSceneNamesChange) {
            const newNames = { ...names, [editingScene]: editValue.trim() || null };
            Object.keys(newNames).forEach(k => { if (!newNames[k]) delete newNames[k]; });
            onSceneNamesChange(newNames);
        }
        setEditingScene(null);
    };

    const handleEditKeyDown = (e) => {
        if (e.key === 'Enter') commitEdit();
        if (e.key === 'Escape') setEditingScene(null);
    };

    React.useEffect(() => {
        if (editingScene !== null && editRef.current) {
            editRef.current.focus();
            editRef.current.select();
        }
    }, [editingScene]);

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
                                title={isRecalling ? 'Recalling...' : isStored ? `Recall ${names[id] || `Scene ${id}`}` : 'No scene stored'}
                            >
                                {isRecalling ? '...' : id}
                            </button>
                            {editingScene === id ? (
                                <input
                                    ref={editRef}
                                    type="text"
                                    className="scene-name-edit"
                                    value={editValue}
                                    onChange={(e) => setEditValue(e.target.value)}
                                    onBlur={commitEdit}
                                    onKeyDown={handleEditKeyDown}
                                    maxLength={12}
                                />
                            ) : (
                                <div
                                    className="scene-name"
                                    onDoubleClick={(e) => startEditing(e, id)}
                                    title="Double-click to rename"
                                >
                                    {names[id] || `Scene ${id}`}
                                </div>
                            )}
                            <button
                                className={`scene-store-btn ${isStoring ? 'loading' : ''}`}
                                onClick={() => handleStore(id)}
                                disabled={isBusy}
                                title={isStoring ? 'Storing...' : `Store current state as ${names[id] || `Scene ${id}`}`}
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
