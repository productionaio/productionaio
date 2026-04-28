function ScenesMenu({ onRecall, onStore, storedSceneIds, sceneLoading, sceneNames, onSceneNamesChange }) {
    const sceneSlots = [1, 2, 3, 4, 5, 6, 7, 8];
    const [isOpen, setIsOpen] = React.useState(false);
    const [editingScene, setEditingScene] = React.useState(null);
    const [editValue, setEditValue] = React.useState('');
    const [storeMode, setStoreMode] = React.useState(false);
    const menuRef = React.useRef(null);
    const editRef = React.useRef(null);

    const names = sceneNames || {};

    // Close menu on outside click
    React.useEffect(() => {
        if (!isOpen) return;
        const handleClick = (e) => {
            if (menuRef.current && !menuRef.current.contains(e.target)) {
                setIsOpen(false);
                setStoreMode(false);
                setEditingScene(null);
            }
        };
        document.addEventListener('mousedown', handleClick);
        return () => document.removeEventListener('mousedown', handleClick);
    }, [isOpen]);

    // Focus edit input
    React.useEffect(() => {
        if (editingScene !== null && editRef.current) {
            editRef.current.focus();
            editRef.current.select();
        }
    }, [editingScene]);

    const handleSlotClick = (id) => {
        if (sceneLoading) return;
        if (storeMode) {
            onStore?.(id);
            setStoreMode(false);
            setIsOpen(false);
        } else if (storedSceneIds?.includes(id)) {
            onRecall?.(id);
            setIsOpen(false);
        }
    };

    const startEditing = (e, id) => {
        e.preventDefault();
        e.stopPropagation();
        setEditingScene(id);
        setEditValue(names[id] || '');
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
        e.stopPropagation();
        if (e.key === 'Enter') commitEdit();
        if (e.key === 'Escape') setEditingScene(null);
    };

    return (
        <div className="scenes-menu-container" ref={menuRef}>
            <button
                className={`scenes-menu-trigger ${isOpen ? 'active' : ''}`}
                onClick={() => { setIsOpen(!isOpen); setStoreMode(false); setEditingScene(null); }}
                title="Scenes (Ctrl+1-8 to recall)"
            >
                Scenes
            </button>

            {isOpen && (
                <div className="scenes-menu-dropdown">
                    <div className="scenes-menu-header">
                        <span className="scenes-menu-title">{storeMode ? 'Store to slot…' : 'Scenes'}</span>
                        <button
                            className={`scenes-menu-store-toggle ${storeMode ? 'active' : ''}`}
                            onClick={() => setStoreMode(!storeMode)}
                            title={storeMode ? 'Cancel store' : 'Store current camera + switcher state to a slot'}
                        >
                            {storeMode ? 'Cancel' : 'Store current'}
                        </button>
                    </div>
                    {(storedSceneIds?.length ?? 0) === 0 && !storeMode && (
                        <div className="scenes-menu-empty">
                            <p className="empty-hint">
                                Save your camera positions and switcher state together. Press <strong>Store current</strong> to capture a moment, then recall it any time with <kbd>Ctrl</kbd>+1–8.
                            </p>
                        </div>
                    )}
                    <div className="scenes-menu-list">
                        {sceneSlots.map((id) => {
                            const isStored = storedSceneIds?.includes(id);
                            const isRecalling = sceneLoading?.type === 'recall' && sceneLoading?.id === id;
                            const isStoring = sceneLoading?.type === 'store' && sceneLoading?.id === id;
                            const displayName = names[id] || `Scene ${id}`;
                            return (
                                <div key={id} className={`scenes-menu-item ${isRecalling || isStoring ? 'busy' : ''} ${storeMode ? 'store-mode' : ''}`}>
                                    <button
                                        className={`scenes-menu-slot ${isStored ? 'stored' : 'empty'} ${storeMode ? 'store-target' : ''}`}
                                        onClick={() => handleSlotClick(id)}
                                        disabled={sceneLoading || (!storeMode && !isStored)}
                                    >
                                        <span className="scenes-menu-slot-num">{id}</span>
                                        {editingScene === id ? (
                                            <input
                                                ref={editRef}
                                                type="text"
                                                className="scenes-menu-name-edit"
                                                value={editValue}
                                                onChange={(e) => setEditValue(e.target.value)}
                                                onBlur={commitEdit}
                                                onKeyDown={handleEditKeyDown}
                                                onClick={(e) => e.stopPropagation()}
                                                maxLength={16}
                                            />
                                        ) : (
                                            <span
                                                className="scenes-menu-name"
                                                onDoubleClick={(e) => startEditing(e, id)}
                                                title="Double-click to rename"
                                            >
                                                {isRecalling ? 'Recalling...' : isStoring ? 'Storing...' : displayName}
                                            </span>
                                        )}
                                        <span className="scenes-menu-shortcut">Ctrl+{id}</span>
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}
        </div>
    );
}
