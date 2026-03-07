/**
 * PanelWrapper — Draggable, collapsible panel container
 *
 * Wraps each control section (Multiview, PTZ, ATEM, etc.) with:
 *   - Header bar: drag handle grip + title + collapse/expand chevron
 *   - Collapsible body: collapsed panels show header only
 *   - HTML5 Drag API: reorder within column or move between columns
 *   - Drop indicators: blue border shows insert position
 *
 * Props:
 *   panelId          - string identifier (e.g. 'multiview', 'ptz')
 *   title            - display name for header
 *   collapsed        - boolean
 *   onToggleCollapse - callback(panelId)
 *   onDrop           - callback(draggedId, targetId, position)
 *   children         - panel content
 */
function PanelWrapper({ panelId, title, collapsed, onToggleCollapse, onDrop, children }) {
    const [dropPosition, setDropPosition] = React.useState(null); // 'above' | 'below' | null
    const wrapperRef = React.useRef(null);

    const handleDragStart = (e) => {
        e.dataTransfer.setData('text/plain', panelId);
        e.dataTransfer.effectAllowed = 'move';
        // Add dragging class after a tick so the browser captures the
        // element appearance before we style it as ghosted
        requestAnimationFrame(() => {
            if (wrapperRef.current) {
                wrapperRef.current.classList.add('panel-dragging');
            }
        });
    };

    const handleDragEnd = () => {
        if (wrapperRef.current) {
            wrapperRef.current.classList.remove('panel-dragging');
        }
        setDropPosition(null);
    };

    const handleDragOver = (e) => {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        // Determine above/below from mouse Y relative to element midpoint
        const rect = e.currentTarget.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        const pos = e.clientY < midY ? 'above' : 'below';
        setDropPosition(pos);
    };

    const handleDragLeave = (e) => {
        // Only clear if we truly left this element (not entering a child)
        if (!e.currentTarget.contains(e.relatedTarget)) {
            setDropPosition(null);
        }
    };

    const handleDrop = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const draggedId = e.dataTransfer.getData('text/plain');
        if (draggedId && draggedId !== panelId) {
            onDrop(draggedId, panelId, dropPosition || 'below');
        }
        setDropPosition(null);
    };

    return (
        <div
            ref={wrapperRef}
            className={`panel-wrapper ${collapsed ? 'panel-collapsed' : ''} ${dropPosition ? 'panel-drop-' + dropPosition : ''}`}
            data-panel-id={panelId}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            <div
                className="panel-header"
                draggable="true"
                onDragStart={handleDragStart}
                onDragEnd={handleDragEnd}
            >
                <div className="panel-drag-handle">
                    <svg width="8" height="14" viewBox="0 0 8 14" fill="currentColor">
                        <circle cx="2" cy="2" r="1.2"/><circle cx="6" cy="2" r="1.2"/>
                        <circle cx="2" cy="7" r="1.2"/><circle cx="6" cy="7" r="1.2"/>
                        <circle cx="2" cy="12" r="1.2"/><circle cx="6" cy="12" r="1.2"/>
                    </svg>
                </div>
                <span className="panel-title">{title}</span>
                <button
                    className="panel-collapse-btn"
                    onClick={(e) => { e.stopPropagation(); onToggleCollapse(panelId); }}
                    title={collapsed ? 'Expand' : 'Collapse'}
                    type="button"
                >
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        {collapsed
                            ? <polyline points="6 9 12 15 18 9"/>
                            : <polyline points="18 15 12 9 6 15"/>
                        }
                    </svg>
                </button>
            </div>
            {!collapsed && (
                <div className="panel-content">
                    {children}
                </div>
            )}
        </div>
    );
}

/**
 * ColumnResizer — Draggable grip between left and right columns
 *
 * Props:
 *   onResize - callback(newSplitPercent)
 */
function ColumnResizer({ onResize }) {
    const handleMouseDown = (e) => {
        e.preventDefault();
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';

        const handleMouseMove = (moveEvent) => {
            const container = document.querySelector('.main-control-panel');
            if (!container) return;
            const rect = container.getBoundingClientRect();
            const newPercent = ((moveEvent.clientX - rect.left) / rect.width) * 100;
            // Clamp between 30% and 85%
            const clamped = Math.max(30, Math.min(85, newPercent));
            onResize(Math.round(clamped * 10) / 10);
        };

        const handleMouseUp = () => {
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            document.removeEventListener('mousemove', handleMouseMove);
            document.removeEventListener('mouseup', handleMouseUp);
        };

        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mouseup', handleMouseUp);
    };

    return (
        <div className="column-resizer" onMouseDown={handleMouseDown}>
            <div className="column-resizer-grip" />
        </div>
    );
}
