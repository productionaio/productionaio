/**
 * MixerControl — Full X32/M32 mixer control panel
 *
 * Features:
 *   - Layer banks (Ch 1-8 through 25-32, DCA, Bus, Main)
 *   - Faders, mutes, pan knobs, channel rename
 *   - Channel detail panel: EQ, Gate, Compressor, Sends
 *   - Stream vs FOH view toggle
 *
 * Props:
 *   mixerState   - Full mixer state: {channels, dcas, buses, main, mix_bus, connected}
 *   connected    - Boolean: mixer is connected
 *   onCommand    - Callback({command, target, index, value/muted, bus?})
 *   mixBus       - String|null: assigned bus number e.g. "01" for stream mix
 *   showMainMix  - Boolean: whether Stream/FOH toggle is visible
 */

// X32 color palette (matches hardware LED colors)
const X32_COLORS = [
    '#1a1a1a', '#e74c3c', '#2ecc71', '#f1c40f',
    '#3498db', '#e91e9a', '#00bcd4', '#ecf0f1',
    '#555555', '#ff6b6b', '#51cf66', '#ffd43b',
    '#74b9ff', '#f06292', '#4dd0e1', '#ffffff',
];

function MixerControl({ mixerState, connected, onCommand, mixBus, showMainMix, compact }) {
    const [activeLayer, setActiveLayer] = React.useState(0);
    const [viewMode, setViewMode] = React.useState('stream');
    const [selectedChannel, setSelectedChannel] = React.useState(null); // {target, index} or null
    const [detailTab, setDetailTab] = React.useState('eq'); // 'eq' | 'gate' | 'dyn' | 'sends'
    const [editingName, setEditingName] = React.useState(null); // index being edited
    const [nameInput, setNameInput] = React.useState('');
    const throttleRef = React.useRef({});

    // Clean up pending throttled commands on unmount
    React.useEffect(() => {
        return () => {
            Object.values(throttleRef.current).forEach(clearTimeout);
            throttleRef.current = {};
        };
    }, []);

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
                pan: 0.5,
                color: 0,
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
                const busIdx = parseInt(mixBus, 10);
                const send = ch.sends?.[busIdx] || ch.sends?.[String(busIdx)];
                fader = send?.level ?? 0;
                mute = send?.on === false;
            } else {
                fader = ch.fader ?? 0;
                mute = ch.mute ?? false;
            }

            strips.push({
                index: i,
                name: ch.name || `${layer.target === 'dca' ? 'DCA' : layer.target === 'bus' ? 'Bus' : 'Ch'} ${i}`,
                fader,
                mute,
                pan: ch.pan ?? 0.5,
                color: ch.color ?? 0,
                target: layer.target,
            });
        }
        return strips;
    };

    const throttledSend = (key, fn, delay = 50) => {
        if (throttleRef.current[key]) clearTimeout(throttleRef.current[key]);
        throttleRef.current[key] = setTimeout(() => {
            fn();
            delete throttleRef.current[key];
        }, delay);
    };

    const handleFaderChange = (target, index, value, bus) => {
        throttledSend(`fader_${target}_${index}_${bus || 'main'}`, () => {
            onCommand({ command: 'fader', target, index, value: parseFloat(value), bus: bus || undefined });
        });
    };

    const handleMuteToggle = (target, index, currentMute, bus) => {
        onCommand({ command: 'mute', target, index, muted: !currentMute, bus: bus || undefined });
    };

    const handlePanChange = (target, index, value) => {
        throttledSend(`pan_${target}_${index}`, () => {
            onCommand({ command: 'pan', target, index, value: parseFloat(value) });
        });
    };

    const handleRename = (target, index, name) => {
        onCommand({ command: 'rename', target, index, name });
        setEditingName(null);
    };

    const handleEqChange = (channel, band, param, value) => {
        throttledSend(`eq_${channel}_${band}_${param}`, () => {
            onCommand({ command: 'eq', channel, band, param, value });
        });
    };

    const handleGateChange = (channel, param, value) => {
        throttledSend(`gate_${channel}_${param}`, () => {
            onCommand({ command: 'gate', channel, param, value });
        });
    };

    const handleDynChange = (channel, param, value) => {
        throttledSend(`dyn_${channel}_${param}`, () => {
            onCommand({ command: 'dyn', channel, param, value });
        });
    };

    const faderToDb = (val) => {
        if (val <= 0.0001) return '-\u221E';
        if (val >= 0.75) return '+' + Math.round((val - 0.75) * 40);
        if (val >= 0.5) return Math.round((val - 0.75) * 40).toString();
        if (val >= 0.25) return Math.round(-10 - (0.5 - val) * 80).toString();
        return Math.round(-30 - (0.25 - val) * 240).toString();
    };

    const panToLabel = (val) => {
        if (val <= 0.02) return 'L';
        if (val >= 0.98) return 'R';
        if (Math.abs(val - 0.5) < 0.03) return 'C';
        return val < 0.5 ? `L${Math.round((0.5 - val) * 200)}` : `R${Math.round((val - 0.5) * 200)}`;
    };

    const strips = getStrips();
    const busParam = (effectiveView === 'stream' && mixBus) ? mixBus : undefined;

    // Get selected channel data for detail panel
    const getSelectedChannelData = () => {
        if (!selectedChannel || !mixerState) return null;
        const { target, index } = selectedChannel;
        if (target === 'ch') return mixerState.channels?.[index] || mixerState.channels?.[String(index)];
        if (target === 'dca') return mixerState.dcas?.[index] || mixerState.dcas?.[String(index)];
        if (target === 'bus') return mixerState.buses?.[index] || mixerState.buses?.[String(index)];
        if (target === 'main') return mixerState.main;
        return null;
    };

    const selectedData = getSelectedChannelData();

    if (!connected || !mixerState) {
        return (
            <div className="mixer-control mixer-disconnected">
                <div className="mixer-empty">No mixer connected</div>
            </div>
        );
    }

    return (
        <div className={`mixer-control${compact ? ' mixer-compact' : ''}`}>
            {/* Stream / FOH toggle */}
            {mixBus && showMainMix && (
                <div className="mixer-view-toggle">
                    <button className={`mixer-view-btn ${effectiveView === 'stream' ? 'active' : ''}`}
                        onClick={() => setViewMode('stream')}>Stream</button>
                    <button className={`mixer-view-btn ${effectiveView === 'foh' ? 'active' : ''}`}
                        onClick={() => setViewMode('foh')}>FOH</button>
                </div>
            )}

            {/* Layer tabs */}
            <div className="mixer-layers">
                {LAYERS.map((layer, idx) => (
                    <button key={idx}
                        className={`mixer-layer-btn ${activeLayer === idx ? 'active' : ''}`}
                        onClick={() => { setActiveLayer(idx); setSelectedChannel(null); }}
                    >{layer.label}</button>
                ))}
            </div>

            {/* Fader strips */}
            <div className={`mixer-strips ${activeLayer === 6 ? 'mixer-strips-main' : ''}`}>
                {strips.map(strip => {
                    const isSelected = selectedChannel?.target === strip.target && selectedChannel?.index === strip.index;
                    const colorBar = strip.target === 'ch' && strip.color > 0
                        ? X32_COLORS[strip.color] || '#555'
                        : null;

                    return (
                        <div key={`${strip.target}-${strip.index}`}
                            className={`mixer-strip ${isSelected ? 'mixer-strip-selected' : ''}`}
                            onClick={() => {
                                if (strip.target === 'ch') {
                                    setSelectedChannel(isSelected ? null : { target: strip.target, index: strip.index });
                                }
                            }}
                        >
                            {colorBar && <div className="mixer-color-bar" style={{ background: colorBar }} />}

                            {/* Channel name (double-click to edit) */}
                            {editingName === `${strip.target}-${strip.index}` ? (
                                <input
                                    className="mixer-name-edit"
                                    value={nameInput}
                                    onChange={(e) => setNameInput(e.target.value)}
                                    onBlur={() => { handleRename(strip.target, strip.index, nameInput); }}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter') handleRename(strip.target, strip.index, nameInput);
                                        if (e.key === 'Escape') setEditingName(null);
                                    }}
                                    maxLength={12}
                                    autoFocus
                                    onClick={(e) => e.stopPropagation()}
                                />
                            ) : (
                                <div className="mixer-name" title={strip.name}
                                    onDoubleClick={(e) => {
                                        e.stopPropagation();
                                        setEditingName(`${strip.target}-${strip.index}`);
                                        setNameInput(strip.name);
                                    }}
                                >
                                    {strip.name.length > 6 ? strip.name.substring(0, 6) : strip.name}
                                </div>
                            )}

                            {/* Pan knob (channels and buses only) */}
                            {(strip.target === 'ch' || strip.target === 'bus') && (
                                <div className="mixer-pan-row">
                                    <input
                                        type="range" min="0" max="100"
                                        value={Math.round(strip.pan * 100)}
                                        onChange={(e) => handlePanChange(strip.target, strip.index, parseInt(e.target.value) / 100)}
                                        className="mixer-pan-slider"
                                        onClick={(e) => e.stopPropagation()}
                                    />
                                    <span className="mixer-pan-label">{panToLabel(strip.pan)}</span>
                                </div>
                            )}

                            <div className="mixer-fader-track">
                                <div className="mixer-fader-fill" style={{ height: `${strip.fader * 100}%` }} />
                                <input
                                    type="range" className="mixer-fader-input"
                                    min="0" max="1023"
                                    value={Math.round(strip.fader * 1023)}
                                    onChange={(e) => {
                                        const newVal = parseInt(e.target.value) / 1023;
                                        handleFaderChange(strip.target, strip.index, newVal, busParam);
                                    }}
                                    orient="vertical"
                                    onClick={(e) => e.stopPropagation()}
                                />
                            </div>
                            <button
                                className={`mixer-mute-btn ${strip.mute ? 'muted' : ''}`}
                                onClick={(e) => { e.stopPropagation(); handleMuteToggle(strip.target, strip.index, strip.mute, busParam); }}
                                title={strip.mute ? 'Unmute' : 'Mute'}
                            >M</button>
                            <div className="mixer-db">{faderToDb(strip.fader)}</div>
                        </div>
                    );
                })}
            </div>

            {/* ─── Channel Detail Panel ─── */}
            {selectedChannel && selectedChannel.target === 'ch' && selectedData && (
                <div className="mixer-detail">
                    <div className="mixer-detail-header">
                        <span className="mixer-detail-title">
                            Ch {String(selectedChannel.index).padStart(2, '0')}: {selectedData.name}
                        </span>
                        <button className="mixer-detail-close" onClick={() => setSelectedChannel(null)}>&times;</button>
                    </div>

                    {/* Detail tabs */}
                    <div className="mixer-detail-tabs">
                        {[
                            { key: 'eq', label: 'EQ' },
                            { key: 'gate', label: 'Gate' },
                            { key: 'dyn', label: 'Comp' },
                            { key: 'sends', label: 'Sends' },
                        ].map(t => (
                            <button key={t.key}
                                className={`mixer-detail-tab ${detailTab === t.key ? 'active' : ''}`}
                                onClick={() => setDetailTab(t.key)}
                            >{t.label}</button>
                        ))}
                    </div>

                    <div className="mixer-detail-body">
                        {/* ── EQ ── */}
                        {detailTab === 'eq' && (() => {
                            const eq = selectedData.eq || { on: false, bands: {} };
                            return (
                                <div className="mixer-eq">
                                    <div className="mixer-proc-toggle">
                                        <label className="mixer-toggle-label">
                                            <input type="checkbox" checked={eq.on}
                                                onChange={(e) => handleEqChange(selectedChannel.index, 0, 'on', e.target.checked)}
                                            />
                                            EQ {eq.on ? 'ON' : 'OFF'}
                                        </label>
                                    </div>
                                    <div className="mixer-eq-bands">
                                        {[1, 2, 3, 4].map(band => {
                                            const b = eq.bands?.[band] || eq.bands?.[String(band)] || { type: 0, f: 1000, g: 0, q: 2 };
                                            const EQ_TYPES = ['LCut', 'LShelf', 'PEQ', 'VEQ', 'HShelf', 'HCut'];
                                            return (
                                                <div key={band} className="mixer-eq-band">
                                                    <div className="mixer-eq-band-label">Band {band}</div>
                                                    <select className="mixer-eq-type" value={b.type}
                                                        onChange={(e) => handleEqChange(selectedChannel.index, band, 'type', parseInt(e.target.value))}
                                                    >
                                                        {EQ_TYPES.map((t, i) => <option key={i} value={i}>{t}</option>)}
                                                    </select>
                                                    <div className="mixer-knob-group">
                                                        <label>Freq</label>
                                                        <input type="range" min="20" max="20000" step="1"
                                                            value={b.f}
                                                            onChange={(e) => handleEqChange(selectedChannel.index, band, 'f', parseFloat(e.target.value))}
                                                        />
                                                        <span className="mixer-knob-val">{b.f >= 1000 ? `${(b.f/1000).toFixed(1)}k` : Math.round(b.f)}</span>
                                                    </div>
                                                    <div className="mixer-knob-group">
                                                        <label>Gain</label>
                                                        <input type="range" min="-15" max="15" step="0.5"
                                                            value={b.g}
                                                            onChange={(e) => handleEqChange(selectedChannel.index, band, 'g', parseFloat(e.target.value))}
                                                        />
                                                        <span className="mixer-knob-val">{b.g > 0 ? '+' : ''}{b.g.toFixed(1)}</span>
                                                    </div>
                                                    <div className="mixer-knob-group">
                                                        <label>Q</label>
                                                        <input type="range" min="0.3" max="10" step="0.1"
                                                            value={b.q}
                                                            onChange={(e) => handleEqChange(selectedChannel.index, band, 'q', parseFloat(e.target.value))}
                                                        />
                                                        <span className="mixer-knob-val">{b.q.toFixed(1)}</span>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            );
                        })()}

                        {/* ── Gate ── */}
                        {detailTab === 'gate' && (() => {
                            const gate = selectedData.gate || { on: false, thr: -80, range: 60, attack: 0, hold: 0, release: 2 };
                            return (
                                <div className="mixer-gate">
                                    <div className="mixer-proc-toggle">
                                        <label className="mixer-toggle-label">
                                            <input type="checkbox" checked={gate.on}
                                                onChange={(e) => handleGateChange(selectedChannel.index, 'on', e.target.checked)}
                                            />
                                            Gate {gate.on ? 'ON' : 'OFF'}
                                        </label>
                                    </div>
                                    <div className="mixer-proc-params">
                                        <div className="mixer-knob-group">
                                            <label>Threshold</label>
                                            <input type="range" min="-80" max="0" step="0.5" value={gate.thr}
                                                onChange={(e) => handleGateChange(selectedChannel.index, 'thr', parseFloat(e.target.value))}
                                            />
                                            <span className="mixer-knob-val">{gate.thr} dB</span>
                                        </div>
                                        <div className="mixer-knob-group">
                                            <label>Range</label>
                                            <input type="range" min="3" max="80" step="1" value={gate.range}
                                                onChange={(e) => handleGateChange(selectedChannel.index, 'range', parseInt(e.target.value))}
                                            />
                                            <span className="mixer-knob-val">{gate.range} dB</span>
                                        </div>
                                        <div className="mixer-knob-group">
                                            <label>Attack</label>
                                            <input type="range" min="0" max="120" step="1" value={gate.attack}
                                                onChange={(e) => handleGateChange(selectedChannel.index, 'attack', parseInt(e.target.value))}
                                            />
                                            <span className="mixer-knob-val">{gate.attack} ms</span>
                                        </div>
                                        <div className="mixer-knob-group">
                                            <label>Hold</label>
                                            <input type="range" min="0" max="120" step="1" value={gate.hold}
                                                onChange={(e) => handleGateChange(selectedChannel.index, 'hold', parseInt(e.target.value))}
                                            />
                                            <span className="mixer-knob-val">{gate.hold} ms</span>
                                        </div>
                                        <div className="mixer-knob-group">
                                            <label>Release</label>
                                            <input type="range" min="5" max="4000" step="5" value={gate.release}
                                                onChange={(e) => handleGateChange(selectedChannel.index, 'release', parseInt(e.target.value))}
                                            />
                                            <span className="mixer-knob-val">{gate.release} ms</span>
                                        </div>
                                    </div>
                                </div>
                            );
                        })()}

                        {/* ── Compressor ── */}
                        {detailTab === 'dyn' && (() => {
                            const dyn = selectedData.dyn || { on: false, thr: 0, ratio: 2, attack: 0, hold: 0, release: 2, gain: 0 };
                            return (
                                <div className="mixer-dyn">
                                    <div className="mixer-proc-toggle">
                                        <label className="mixer-toggle-label">
                                            <input type="checkbox" checked={dyn.on}
                                                onChange={(e) => handleDynChange(selectedChannel.index, 'on', e.target.checked)}
                                            />
                                            Compressor {dyn.on ? 'ON' : 'OFF'}
                                        </label>
                                    </div>
                                    <div className="mixer-proc-params">
                                        <div className="mixer-knob-group">
                                            <label>Threshold</label>
                                            <input type="range" min="-60" max="0" step="0.5" value={dyn.thr}
                                                onChange={(e) => handleDynChange(selectedChannel.index, 'thr', parseFloat(e.target.value))}
                                            />
                                            <span className="mixer-knob-val">{dyn.thr} dB</span>
                                        </div>
                                        <div className="mixer-knob-group">
                                            <label>Ratio</label>
                                            <input type="range" min="1" max="20" step="0.5" value={dyn.ratio}
                                                onChange={(e) => handleDynChange(selectedChannel.index, 'ratio', parseFloat(e.target.value))}
                                            />
                                            <span className="mixer-knob-val">{dyn.ratio}:1</span>
                                        </div>
                                        <div className="mixer-knob-group">
                                            <label>Attack</label>
                                            <input type="range" min="0" max="120" step="1" value={dyn.attack}
                                                onChange={(e) => handleDynChange(selectedChannel.index, 'attack', parseInt(e.target.value))}
                                            />
                                            <span className="mixer-knob-val">{dyn.attack} ms</span>
                                        </div>
                                        <div className="mixer-knob-group">
                                            <label>Hold</label>
                                            <input type="range" min="0" max="120" step="1" value={dyn.hold}
                                                onChange={(e) => handleDynChange(selectedChannel.index, 'hold', parseInt(e.target.value))}
                                            />
                                            <span className="mixer-knob-val">{dyn.hold} ms</span>
                                        </div>
                                        <div className="mixer-knob-group">
                                            <label>Release</label>
                                            <input type="range" min="5" max="4000" step="5" value={dyn.release}
                                                onChange={(e) => handleDynChange(selectedChannel.index, 'release', parseInt(e.target.value))}
                                            />
                                            <span className="mixer-knob-val">{dyn.release} ms</span>
                                        </div>
                                        <div className="mixer-knob-group">
                                            <label>Gain</label>
                                            <input type="range" min="0" max="24" step="0.5" value={dyn.gain}
                                                onChange={(e) => handleDynChange(selectedChannel.index, 'gain', parseFloat(e.target.value))}
                                            />
                                            <span className="mixer-knob-val">+{dyn.gain} dB</span>
                                        </div>
                                    </div>
                                </div>
                            );
                        })()}

                        {/* ── Sends ── */}
                        {detailTab === 'sends' && (() => {
                            const sends = selectedData.sends || {};
                            return (
                                <div className="mixer-sends">
                                    <div className="mixer-sends-grid">
                                        {Array.from({ length: 16 }, (_, i) => i + 1).map(busIdx => {
                                            const send = sends[busIdx] || sends[String(busIdx)] || { level: 0, on: true };
                                            const busName = mixerState.buses?.[busIdx]?.name || mixerState.buses?.[String(busIdx)]?.name || `Bus ${busIdx}`;
                                            return (
                                                <div key={busIdx} className={`mixer-send-strip ${!send.on ? 'mixer-send-off' : ''}`}>
                                                    <div className="mixer-send-name">{busName}</div>
                                                    <div className="mixer-send-fader-track">
                                                        <div className="mixer-send-fill" style={{ height: `${(send.level || 0) * 100}%` }} />
                                                        <input type="range" className="mixer-send-fader"
                                                            min="0" max="1023" orient="vertical"
                                                            value={Math.round((send.level || 0) * 1023)}
                                                            onChange={(e) => {
                                                                const val = parseInt(e.target.value) / 1023;
                                                                handleFaderChange('ch', selectedChannel.index, val, String(busIdx).padStart(2, '0'));
                                                            }}
                                                        />
                                                    </div>
                                                    <button className={`mixer-send-on ${send.on ? '' : 'off'}`}
                                                        onClick={() => handleMuteToggle('ch', selectedChannel.index, send.on, String(busIdx).padStart(2, '0'))}
                                                    >{send.on ? 'ON' : 'OFF'}</button>
                                                    <div className="mixer-db">{faderToDb(send.level || 0)}</div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            );
                        })()}
                    </div>
                </div>
            )}
        </div>
    );
}
