const TBAR_MAX = 10000;
const TBAR_COMPLETE_THRESHOLD = 9500;
const ATEM_FPS = 30;
const MIN_RATE_FRAMES = 1;
const MAX_RATE_FRAMES = 250;

const TRANSITION_STYLES = [
    { id: 'mix',  label: 'Mix' },
    { id: 'dip',  label: 'Dip' },
    { id: 'wipe', label: 'Wipe' },
];

function ATEMControl({ atemId, onCommand, connected, sourceMap, atemState, sourceLabels, onSourceLabelsChange, inputCount, compact }) {
    const [me, setMe] = React.useState(0);
    const [transitionRate, setTransitionRate] = React.useState(ATEM_FPS);
    const [transitionStyle, setTransitionStyle] = React.useState('mix');
    const [tBarPosition, setTBarPosition] = React.useState(0);
    const [tBarActive, setTBarActive] = React.useState(false);
    const [tBarReversed, setTBarReversed] = React.useState(false);
    const [editingInput, setEditingInput] = React.useState(null);
    const [editValue, setEditValue] = React.useState('');
    const editRef = React.useRef(null);

    const numInputs = inputCount || 8;

    // Derive program/preview from live ATEM state, fall back to local tracking
    const meState = atemState?.mes?.[String(me)];
    const programInput = meState?.program ?? 1;
    const previewInput = meState?.preview ?? 2;

    // Build label lookup: merge camera sourceMap with custom sourceLabels
    const inputLabels = React.useMemo(() => {
        const labels = {};
        // Custom labels first (lower priority — camera names override)
        if (sourceLabels) {
            Object.entries(sourceLabels).forEach(([input, label]) => {
                if (label) labels[parseInt(input)] = label;
            });
        }
        // Camera labels override custom labels
        if (sourceMap) {
            sourceMap.forEach(s => {
                if (s.atem_input) labels[s.atem_input] = s.label || s.id || `In ${s.atem_input}`;
            });
        }
        return labels;
    }, [sourceMap, sourceLabels]);

    // Input number array based on inputCount
    const inputs = React.useMemo(() =>
        Array.from({ length: numInputs }, (_, i) => i + 1),
    [numInputs]);

    const handleProgram = (input) => {
        if (onCommand) {
            onCommand({ command: 'program', input, me });
        }
    };

    const handlePreview = (input) => {
        if (onCommand) {
            onCommand({ command: 'preview', input, me });
        }
    };

    const handleCut = () => {
        if (onCommand) {
            onCommand({ command: 'cut', me });
        }
    };

    const handleAuto = () => {
        if (onCommand) {
            onCommand({ command: 'auto', me, rate: transitionRate, style: transitionStyle });
        }
    };

    const handleFTB = () => {
        if (onCommand) {
            onCommand({ command: 'ftb', me });
        }
    };

    const handleRateChange = (seconds) => {
        const frames = Math.round(seconds * ATEM_FPS);
        const clamped = Math.max(MIN_RATE_FRAMES, Math.min(MAX_RATE_FRAMES, frames));
        setTransitionRate(clamped);
        if (onCommand) {
            onCommand({ command: 'set_rate', me, rate: clamped });
        }
    };

    // T-bar handlers
    const handleTBarChange = (e) => {
        const raw = parseInt(e.target.value);
        setTBarPosition(raw);
        setTBarActive(true);
        const atemPos = tBarReversed ? (TBAR_MAX - raw) : raw;
        if (onCommand) {
            onCommand({ command: 'transition_position', me, position: atemPos });
        }
    };

    const handleTBarRelease = () => {
        setTBarActive(false);
        const atemPos = tBarReversed ? (TBAR_MAX - tBarPosition) : tBarPosition;
        if (atemPos >= TBAR_COMPLETE_THRESHOLD) {
            setTBarPosition(tBarReversed ? 0 : TBAR_MAX);
            setTBarReversed(!tBarReversed);
        }
    };

    // Inline label editing
    const startEditing = (input) => {
        setEditingInput(input);
        setEditValue(inputLabels[input] || '');
    };

    const commitEdit = () => {
        if (editingInput !== null && onSourceLabelsChange) {
            const newLabels = { ...(sourceLabels || {}), [editingInput]: editValue.trim() || null };
            // Remove null entries
            Object.keys(newLabels).forEach(k => { if (!newLabels[k]) delete newLabels[k]; });
            onSourceLabelsChange(newLabels);
        }
        setEditingInput(null);
    };

    const handleEditKeyDown = (e) => {
        if (e.key === 'Enter') commitEdit();
        if (e.key === 'Escape') setEditingInput(null);
    };

    React.useEffect(() => {
        if (editingInput !== null && editRef.current) {
            editRef.current.focus();
            editRef.current.select();
        }
    }, [editingInput]);

    const rateInSeconds = (transitionRate / ATEM_FPS).toFixed(1);

    if (!connected) {
        return (
            <div className="atem-control-disabled">
                <p>ATEM not connected</p>
            </div>
        );
    }

    const renderInputButton = (input, type) => {
        const isActive = type === 'program'
            ? programInput === input
            : previewInput === input;
        const handler = type === 'program' ? handleProgram : handlePreview;
        const isEditing = editingInput === input;

        return (
            <button
                key={input}
                className={`atem-input-btn ${isActive ? `active ${type}` : ''}`}
                onClick={() => handler(input)}
                onDoubleClick={(e) => { e.preventDefault(); startEditing(input); }}
                title={inputLabels[input] || `Input ${input}`}
            >
                <span className="atem-btn-num">{input}</span>
                {isEditing ? (
                    <input
                        ref={editRef}
                        type="text"
                        className="atem-btn-edit"
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        onBlur={commitEdit}
                        onKeyDown={handleEditKeyDown}
                        onClick={(e) => e.stopPropagation()}
                        maxLength={8}
                    />
                ) : (
                    inputLabels[input] && (
                        <span className="atem-btn-label">{inputLabels[input]}</span>
                    )
                )}
            </button>
        );
    };

    if (compact) {
        return (
            <div className="atem-control atem-control-compact">
                <div className="atem-compact-row">
                    <span className="atem-compact-label pgm">PGM</span>
                    <span className="atem-compact-source">{inputLabels[programInput] || `In ${programInput}`}</span>
                    <button className="atem-btn-cut" onClick={handleCut}>CUT</button>
                    <button className="atem-btn-auto" onClick={handleAuto}>AUTO</button>
                    <span className="atem-compact-label pvw">PVW</span>
                    <span className="atem-compact-source">{inputLabels[previewInput] || `In ${previewInput}`}</span>
                </div>
            </div>
        );
    }

    return (
        <div className="atem-control">
            <div className="atem-header">
                <h3>ATEM {atemId ? `- ${atemId}` : ''}</h3>
                <div className="atem-header-controls">
                    <div className="atem-me-selector">
                        <label>ME:</label>
                        <select value={me} onChange={(e) => setMe(parseInt(e.target.value))}>
                            <option value={0}>ME 1</option>
                            <option value={1}>ME 2</option>
                        </select>
                    </div>
                </div>
            </div>

            <div className="atem-inputs">
                <div className="atem-input-group">
                    <label>Program</label>
                    <div className="atem-input-buttons">
                        {inputs.map((input) => renderInputButton(input, 'program'))}
                    </div>
                </div>

                <div className="atem-input-group">
                    <label>Preview</label>
                    <div className="atem-input-buttons">
                        {inputs.map((input) => renderInputButton(input, 'preview'))}
                    </div>
                </div>
            </div>

            <div className="atem-transitions">
                <div className="atem-transition-left">
                    <div className="atem-transition-controls">
                        <button className="atem-btn-cut" onClick={handleCut}>CUT</button>
                        <button className="atem-btn-auto" onClick={handleAuto}>AUTO</button>
                        <button className="atem-btn-ftb" onClick={handleFTB}>FTB</button>
                    </div>
                    <div className="atem-transition-style">
                        {TRANSITION_STYLES.map(s => (
                            <button
                                key={s.id}
                                className={`atem-style-btn ${transitionStyle === s.id ? 'active' : ''}`}
                                onClick={() => {
                                    setTransitionStyle(s.id);
                                    if (onCommand) onCommand({ command: 'set_transition_style', me, style: s.id });
                                }}
                            >
                                {s.label}
                            </button>
                        ))}
                    </div>
                    <div className="atem-rate-control">
                        <label>Rate:</label>
                        <input
                            type="number"
                            min="0.1"
                            max="8"
                            step="0.1"
                            value={rateInSeconds}
                            onChange={(e) => handleRateChange(parseFloat(e.target.value) || 1)}
                            className="atem-rate-input"
                        />
                        <span className="atem-rate-unit">sec</span>
                    </div>
                </div>
                <div className="atem-tbar-container">
                    <div className="atem-tbar-label">T-BAR</div>
                    <input
                        type="range"
                        min="0"
                        max={TBAR_MAX}
                        value={tBarPosition}
                        onChange={handleTBarChange}
                        onMouseUp={handleTBarRelease}
                        onTouchEnd={handleTBarRelease}
                        className={`atem-tbar ${tBarActive ? 'active' : ''}`}
                        orient="vertical"
                    />
                </div>
            </div>
        </div>
    );
}
