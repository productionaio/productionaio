const TBAR_MAX = 10000;
const TBAR_COMPLETE_THRESHOLD = 9500;
const ATEM_FPS = 30;
const MIN_RATE_FRAMES = 1;
const MAX_RATE_FRAMES = 250;

function ATEMControl({ atemId, onCommand, connected, sourceMap, atemState }) {
    const [me, setMe] = React.useState(0);
    const [transitionRate, setTransitionRate] = React.useState(ATEM_FPS);
    const [flipFlop, setFlipFlop] = React.useState(false);
    const [tBarPosition, setTBarPosition] = React.useState(0);
    const [tBarActive, setTBarActive] = React.useState(false);
    const [tBarReversed, setTBarReversed] = React.useState(false);

    // Derive program/preview from live ATEM state, fall back to local tracking
    const meState = atemState?.mes?.[String(me)];
    const programInput = meState?.program ?? 1;
    const previewInput = meState?.preview ?? 2;

    // Build label lookup from sourceMap: { 1: "Wide", 2: "Pulpit", ... }
    const inputLabels = React.useMemo(() => {
        const labels = {};
        if (sourceMap) {
            sourceMap.forEach(s => {
                if (s.atem_input) labels[s.atem_input] = s.label || s.id || `In ${s.atem_input}`;
            });
        }
        return labels;
    }, [sourceMap]);

    const handleProgram = (input) => {
        if (onCommand) {
            onCommand({ command: 'program', input, me, flip_flop: false });
        }
    };

    const handlePreview = (input) => {
        if (onCommand) {
            onCommand({ command: 'preview', input, me });
        }
    };

    const handleCut = () => {
        if (onCommand) {
            onCommand({ command: 'cut', me, flip_flop: flipFlop });
        }
    };

    const handleAuto = () => {
        if (onCommand) {
            onCommand({ command: 'auto', me, rate: transitionRate, flip_flop: flipFlop });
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

    // T-bar handlers — flip-flop: drag 0→TBAR_MAX, then next time TBAR_MAX→0
    const handleTBarChange = (e) => {
        const raw = parseInt(e.target.value);
        setTBarPosition(raw);
        setTBarActive(true);
        // Map slider value to ATEM position based on direction
        const atemPos = tBarReversed ? (TBAR_MAX - raw) : raw;
        if (onCommand) {
            onCommand({ command: 'transition_position', me, position: atemPos });
        }
    };

    const handleTBarRelease = () => {
        setTBarActive(false);
        const atemPos = tBarReversed ? (TBAR_MAX - tBarPosition) : tBarPosition;
        if (atemPos >= TBAR_COMPLETE_THRESHOLD) {
            // Transition complete — flip direction, stay at end
            setTBarPosition(tBarReversed ? 0 : TBAR_MAX);
            setTBarReversed(!tBarReversed);
        }
        // Otherwise stay where user left it (no snap-back)
    };

    const rateInSeconds = (transitionRate / ATEM_FPS).toFixed(1);

    if (!connected) {
        return (
            <div className="atem-control-disabled">
                <p>ATEM not connected</p>
            </div>
        );
    }

    return (
        <div className="atem-control">
            <div className="atem-header">
                <h3>ATEM {atemId ? `- ${atemId}` : ''}</h3>
                <div className="atem-header-controls">
                    <label className="atem-toggle" title="Auto-swap preview to previous program after cut/auto">
                        <input
                            type="checkbox"
                            checked={flipFlop}
                            onChange={(e) => setFlipFlop(e.target.checked)}
                        />
                        <span className="atem-toggle-label">Flip-flop</span>
                    </label>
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
                        {[1, 2, 3, 4, 5, 6, 7, 8].map((input) => (
                            <button
                                key={input}
                                className={`atem-input-btn ${programInput === input ? 'active program' : ''}`}
                                onClick={() => handleProgram(input)}
                                title={inputLabels[input] || `Input ${input}`}
                            >
                                <span className="atem-btn-num">{input}</span>
                                {inputLabels[input] && (
                                    <span className="atem-btn-label">{inputLabels[input]}</span>
                                )}
                            </button>
                        ))}
                    </div>
                </div>

                <div className="atem-input-group">
                    <label>Preview</label>
                    <div className="atem-input-buttons">
                        {[1, 2, 3, 4, 5, 6, 7, 8].map((input) => (
                            <button
                                key={input}
                                className={`atem-input-btn ${previewInput === input ? 'active preview' : ''}`}
                                onClick={() => handlePreview(input)}
                                title={inputLabels[input] || `Input ${input}`}
                            >
                                <span className="atem-btn-num">{input}</span>
                                {inputLabels[input] && (
                                    <span className="atem-btn-label">{inputLabels[input]}</span>
                                )}
                            </button>
                        ))}
                    </div>
                </div>
            </div>

            <div className="atem-transitions">
                <div className="atem-transition-left">
                    <div className="atem-transition-controls">
                        <button className="atem-btn-cut" onClick={handleCut}>CUT</button>
                        <button className="atem-btn-auto" onClick={handleAuto}>AUTO</button>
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
