function AudioMeter({ channelID, label, level, peak }) {
    // level: -60 to 0 dB, peak: -60 to 0 dB
    const normalizedLevel = Math.max(0, Math.min(100, ((level + 60) / 60) * 100));
    const normalizedPeak = Math.max(0, Math.min(100, ((peak + 60) / 60) * 100));
    
    // Color based on level: green -> yellow -> red
    const getColor = (percent) => {
        if (percent < 60) return '#4ade80'; // Green
        if (percent < 85) return '#fbbf24'; // Yellow
        return '#ef4444'; // Red
    };

    return (
        <div className="audio-meter">
            <div className="meter-label">{label}</div>
            <div className="meter-container">
                <div className="meter-bar-container">
                    <div 
                        className="meter-bar"
                        style={{
                            height: `${normalizedLevel}%`,
                            backgroundColor: getColor(normalizedLevel)
                        }}
                    />
                    {normalizedPeak > normalizedLevel && (
                        <div 
                            className="meter-peak"
                            style={{
                                bottom: `${normalizedPeak}%`,
                                backgroundColor: '#fff'
                            }}
                        />
                    )}
                </div>
                <div className="meter-scale">
                    <div className="scale-mark">0</div>
                    <div className="scale-mark">-10</div>
                    <div className="scale-mark">-20</div>
                    <div className="scale-mark">-30</div>
                    <div className="scale-mark">-40</div>
                    <div className="scale-mark">-50</div>
                    <div className="scale-mark">-60</div>
                </div>
            </div>
            <div className="meter-value">
                {level > -60 ? level.toFixed(1) : '-∞'} dB
            </div>
        </div>
    );
}
