function AudioFader({ channelID, label, onSlide }) {
    const [value, setValue] = React.useState(0.75); // Default to 75%

    const handleChange = (e) => {
        const newValue = parseFloat(e.target.value);
        setValue(newValue);
        if (onSlide) {
            onSlide(newValue);
        }
    };

    // Convert linear value (0-1) to dB for display
    const dbValue = value > 0 ? (20 * Math.log10(value)).toFixed(1) : '-∞';

    return (
        <div className="audio-fader">
            <div className="fader-label">{label}</div>
            <div className="fader-container">
                <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    value={value}
                    onChange={handleChange}
                    className="fader-slider"
                    orient="vertical"
                />
                <div className="fader-value">
                    <div className="db-value">{dbValue} dB</div>
                    <div className="percent-value">{(value * 100).toFixed(0)}%</div>
                </div>
            </div>
        </div>
    );
}
