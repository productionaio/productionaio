/**
 * MixerControl — Compact X32/M32 mixer fader strip panel
 *
 * Displays 8 channels per layer bank with vertical faders, mute buttons,
 * channel names, and dB readout. Supports layer switching (Ch 1-8, 9-16,
 * 17-24, 25-32, DCA, Bus, Main) and mix bus assignment for stream vs FOH.
 *
 * Props:
 *   mixerState   - Full mixer state: {channels, dcas, buses, main, mix_bus, connected}
 *   connected    - Boolean: mixer is connected
 *   onCommand    - Callback({command, target, index, value/muted, bus?})
 *   mixBus       - String|null: assigned bus number e.g. "01" for stream mix
 *   showMainMix  - Boolean: whether Stream/FOH toggle is visible
 */

function MixerControl({ mixerState, connected, onCommand, mixBus, showMainMix }) {
    const [activeLayer, setActiveLayer] = React.useState(0); // 0-3 = ch banks, 4=DCA, 5=Bus, 6=Main
    const [viewMode, setViewMode] = React.useState('stream'); // 'stream' or 'foh'
    const throttleRef = React.useRef({}); // Per-channel throttle timers

    // If no mixBus assigned, default to FOH view
    const effectiveView = mixBus ? viewMode : 'foh';

    const LAYERS = [
        { label: '1-8', start: 1, end: 8, target: 'ch' },
        { label: '9-16', start: 9, end: 16, target: 'ch' },
        { label: '17-24', start: 17, end: 24, target: 'ch' },
        { label: '25-32', start: 25, end: 32, target: 'ch' },
        { label: 'DCA', start: 1, end: 8, target: 'dca' },
        { label: 'Bus', start: 1, end: 16, target: 'bus' },
        { label: 'Main', start: 0, end: 0, target: 'main' },
    ];

    // Get channels for the active layer
    const getStrips = () => {
        if (!mixerState) return [];
        const layer = LAYERS[activeLayer];
        if (!layer) return [];

        if (layer.target === 'main') {
            return [{
                index: 0,
                name: 'Main L/R',
                fader: mixerState.main?.fader ?? 0,
                mute: mixerState.main?.mute ?? false,
                target: 'main',
            }];
        }

        const source = layer.target === 'dca' ? mixerState.dcas :
                       layer.target === 'bus' ? mixerState.buses :
                       mixerState.channels;
        if (!source) return [];

        const strips = [];
        for (let i = layer.start; i <= layer.end; i++) {
            const ch = source[i] || source[String(i)];
            if (!ch) continue;

            let fader, mute;
            if (layer.target === 'ch' && effectiveView === 'stream' && mixBus) {
                // Show send level to the assigned bus
                const busIdx = parseInt(mixBus, 10);
                const send = ch.sends?.[busIdx] || ch.sends?.[String(busIdx)];
                fader = send?.level ?? 0;
                mute = send?.on === false; // on=false means send is off
            } else {
                fader = ch.fader ?? 0;
                mute = ch.mute ?? false;
            }

            strips.push({
                index: i,
                name: ch.name || `${layer.target === 'dca' ? 'DCA' : layer.target === 'bus' ? 'Bus' : 'Ch'} ${i}`,
                fader,
                mute,
                target: layer.target,
            });
        }
        return strips;
    };

    // Throttled fader send (50ms debounce per channel)
    const handleFaderChange = (target, index, value, bus) => {
        const key = `${target}_${index}_${bus || 'main'}`;
        // Clear previous timer
        if (throttleRef.current[key]) {
            clearTimeout(throttleRef.current[key]);
        }
        // Schedule send
        throttleRef.current[key] = setTimeout(() => {
            onCommand({
                command: 'fader',
                target,
                index,
                value: parseFloat(value),
                bus: bus || undefined,
            });
            delete throttleRef.current[key];
        }, 50);
    };

    const handleMuteToggle = (target, index, currentMute, bus) => {
        onCommand({
            command: 'mute',
            target,
            index,
            muted: !currentMute,
            bus: bus || undefined,
        });
    };

    // Convert 0.0-1.0 to approximate dB display
    const faderToDb = (val) => {
        if (val <= 0.0001) return '-inf';
        // X32 approximate mapping: non-linear scale -90 to +10 dB
        // Using a simplified curve that's close enough for display
        if (val >= 0.75) {
            // 0.75-1.0 maps to 0 to +10 dB
            return '+' + Math.round((val - 0.75) * 40).toString();
        } else if (val >= 0.5) {
            // 0.5-0.75 maps to -10 to 0 dB
            return Math.round((val - 0.75) * 40).toString();
        } else if (val >= 0.25) {
            // 0.25-0.5 maps to -30 to -10 dB
            return Math.round(-10 - (0.5 - val) * 80).toString();
        } else {
            // 0-0.25 maps to -90 to -30 dB
            return Math.round(-30 - (0.25 - val) * 240).toString();
        }
    };

    const strips = getStrips();
    const busParam = (effectiveView === 'stream' && mixBus) ? mixBus : undefined;

    if (!connected || !mixerState) {
        return (
            <div className="mixer-control mixer-disconnected">
                <div className="mixer-empty">No mixer connected</div>
            </div>
        );
    }

    return (
        <div className="mixer-control">
            {/* Stream / FOH toggle */}
            {mixBus && showMainMix && (
                <div className="mixer-view-toggle">
                    <button
                        className={`mixer-view-btn ${effectiveView === 'stream' ? 'active' : ''}`}
                        onClick={() => setViewMode('stream')}
                    >Stream</button>
                    <button
                        className={`mixer-view-btn ${effectiveView === 'foh' ? 'active' : ''}`}
                        onClick={() => setViewMode('foh')}
                    >FOH</button>
                </div>
            )}

            {/* Layer tabs */}
            <div className="mixer-layers">
                {LAYERS.map((layer, idx) => (
                    <button
                        key={idx}
                        className={`mixer-layer-btn ${activeLayer === idx ? 'active' : ''}`}
                        onClick={() => setActiveLayer(idx)}
                    >{layer.label}</button>
                ))}
            </div>

            {/* Fader strips */}
            <div className={`mixer-strips ${activeLayer === 6 ? 'mixer-strips-main' : ''}`}>
                {strips.map(strip => (
                    <div key={`${strip.target}-${strip.index}`} className="mixer-strip">
                        <div className="mixer-name" title={strip.name}>
                            {strip.name.length > 5 ? strip.name.substring(0, 5) : strip.name}
                        </div>
                        <div className="mixer-fader-track">
                            <div
                                className="mixer-fader-fill"
                                style={{ height: `${strip.fader * 100}%` }}
                            />
                            <input
                                type="range"
                                className="mixer-fader-input"
                                min="0"
                                max="1023"
                                value={Math.round(strip.fader * 1023)}
                                onChange={(e) => {
                                    const newVal = parseInt(e.target.value) / 1023;
                                    handleFaderChange(strip.target, strip.index, newVal, busParam);
                                }}
                                orient="vertical"
                            />
                        </div>
                        <button
                            className={`mixer-mute-btn ${strip.mute ? 'muted' : ''}`}
                            onClick={() => handleMuteToggle(strip.target, strip.index, strip.mute, busParam)}
                            title={strip.mute ? 'Unmute' : 'Mute'}
                        >M</button>
                        <div className="mixer-db">{faderToDb(strip.fader)}</div>
                    </div>
                ))}
            </div>
        </div>
    );
}
