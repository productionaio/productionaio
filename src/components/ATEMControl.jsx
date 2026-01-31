function ATEMControl({ atemId, onCommand, connected }) {
    const [programInput, setProgramInput] = React.useState(1);
    const [previewInput, setPreviewInput] = React.useState(2);
    const [me, setMe] = React.useState(0);
    const [transitionRate, setTransitionRate] = React.useState(25);

    const handleProgram = (input) => {
        setProgramInput(input);
        if (onCommand) {
            onCommand({
                command: 'program',
                input: input,
                me: me
            });
        }
    };

    const handlePreview = (input) => {
        setPreviewInput(input);
        if (onCommand) {
            onCommand({
                command: 'preview',
                input: input,
                me: me
            });
        }
    };

    const handleCut = () => {
        if (onCommand) {
            onCommand({
                command: 'cut',
                me: me
            });
        }
    };

    const handleAuto = () => {
        if (onCommand) {
            onCommand({
                command: 'auto',
                me: me
            });
        }
    };

    const handleFade = () => {
        if (onCommand) {
            onCommand({
                command: 'fade',
                me: me,
                rate: transitionRate
            });
        }
    };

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
                <h3>ATEM Control {atemId ? `- ${atemId}` : ''}</h3>
                <div className="atem-me-selector">
                    <label>ME:</label>
                    <select value={me} onChange={(e) => setMe(parseInt(e.target.value))}>
                        <option value={0}>ME 1</option>
                        <option value={1}>ME 2</option>
                    </select>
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
                            >
                                {input}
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
                            >
                                {input}
                            </button>
                        ))}
                    </div>
                </div>
            </div>

            <div className="atem-transitions">
                <div className="atem-transition-controls">
                    <button className="atem-btn-cut" onClick={handleCut}>
                        CUT
                    </button>
                    <button className="atem-btn-auto" onClick={handleAuto}>
                        AUTO
                    </button>
                    <button className="atem-btn-fade" onClick={handleFade}>
                        FADE
                    </button>
                </div>
                <div className="atem-rate-control">
                    <label>Rate:</label>
                    <input
                        type="range"
                        min="1"
                        max="250"
                        value={transitionRate}
                        onChange={(e) => setTransitionRate(parseInt(e.target.value))}
                        className="atem-rate-slider"
                    />
                    <span className="atem-rate-value">{transitionRate}</span>
                </div>
            </div>
        </div>
    );
}
