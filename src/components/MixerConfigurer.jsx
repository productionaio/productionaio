const { ipcRenderer } = require('electron');

// Channel strip: shows name, fader level, mute state, selection toggle
function ChannelStrip({ channel, name, fader, muted, isSelected, onToggle, onNameChange }) {
    const faderPct = fader !== null && fader !== undefined ? Math.round(fader * 100) : null;
    const dbValue = fader > 0 ? (20 * Math.log10(fader)).toFixed(1) : fader === 0 ? '-inf' : '--';

    return (
        <div
            className={`mixer-ch-strip ${isSelected ? 'selected' : ''} ${muted ? 'muted' : ''}`}
            onClick={onToggle}
        >
            <div className="mixer-ch-number">Ch {channel}</div>
            <div className="mixer-ch-meter-bar">
                <div
                    className="mixer-ch-meter-fill"
                    style={{ height: faderPct !== null ? `${faderPct}%` : '0%' }}
                />
            </div>
            <input
                type="text"
                className="mixer-ch-name"
                value={name}
                onChange={(e) => { e.stopPropagation(); onNameChange(e.target.value); }}
                onClick={(e) => e.stopPropagation()}
                placeholder="--"
            />
            <div className="mixer-ch-db">{dbValue}</div>
            {muted && <div className="mixer-ch-mute-badge">M</div>}
            {isSelected && <div className="mixer-ch-select-badge">ON</div>}
        </div>
    );
}

function MixerConfigurer({ isOpen, onClose, mixerType, onChannelsConfigured }) {
    const { MIXER } = PAIO;
    const [channels, setChannels] = React.useState([]);
    const [selectedChannels, setSelectedChannels] = React.useState([1, 2, 3, 4, 5, 6, 7, 8]);
    const [loading, setLoading] = React.useState(false);
    const [syncing, setSyncing] = React.useState(false);

    React.useEffect(() => {
        if (isOpen && mixerType) {
            loadChannels();
        }
    }, [isOpen, mixerType]);

    // Listen for real-time fader/name updates while the config panel is open
    React.useEffect(() => {
        if (!isOpen) return;

        const handleFaderUpdate = (event, data) => {
            if (data && data.channel !== undefined) {
                setChannels(prev => prev.map(ch =>
                    ch.channel === data.channel ? { ...ch, fader: data.position } : ch
                ));
            }
        };

        const handleNameUpdate = (event, data) => {
            if (data && data.channel !== undefined) {
                setChannels(prev => prev.map(ch =>
                    ch.channel === data.channel ? { ...ch, name: data.name } : ch
                ));
            }
        };

        ipcRenderer.on('fader-position-update', handleFaderUpdate);
        ipcRenderer.on('channel-name-update', handleNameUpdate);

        return () => {
            ipcRenderer.removeListener('fader-position-update', handleFaderUpdate);
            ipcRenderer.removeListener('channel-name-update', handleNameUpdate);
        };
    }, [isOpen]);

    const loadChannels = async () => {
        setLoading(true);
        try {
            const maxCh = MIXER.MAX_CHANNELS[mixerType] || 32;
            const response = await ipcRenderer.invoke('send-command', {
                type: 'QUERY_MIXER_CHANNELS',
                data: { mixer_type: mixerType, max_channels: maxCh }
            });

            if (response.status === 'ok' && response.channels) {
                setChannels(response.channels);
            } else {
                setPlaceholderChannels(maxCh);
            }
        } catch (error) {
            console.error('Failed to load channels:', error);
            const maxCh = MIXER.MAX_CHANNELS[mixerType] || 32;
            setPlaceholderChannels(maxCh);
        } finally {
            setLoading(false);
        }
    };

    const setPlaceholderChannels = (count) => {
        const chs = [];
        for (let i = 1; i <= count; i++) {
            chs.push({ channel: i, name: `Ch ${i.toString().padStart(2, '0')}`, fader: null, muted: false });
        }
        setChannels(chs);
    };

    const handleSync = async () => {
        setSyncing(true);
        try {
            // Ask backend to re-query faders from the physical mixer
            const maxCh = MIXER.MAX_CHANNELS[mixerType] || 32;
            const response = await ipcRenderer.invoke('send-command', {
                type: 'QUERY_MIXER_CHANNELS',
                data: { mixer_type: mixerType, max_channels: maxCh, resync: true }
            });

            if (response.status === 'ok' && response.channels) {
                setChannels(response.channels);
            }
        } catch (error) {
            console.error('Sync failed:', error);
        } finally {
            setSyncing(false);
        }
    };

    const handleChannelToggle = (channel) => {
        setSelectedChannels(prev => {
            if (prev.includes(channel)) {
                return prev.filter(ch => ch !== channel);
            }
            return [...prev, channel].sort((a, b) => a - b);
        });
    };

    const handleChannelNameChange = (channel, newName) => {
        setChannels(prev => prev.map(ch =>
            ch.channel === channel ? { ...ch, name: newName } : ch
        ));
    };

    const handleSelectAll = () => {
        const withFaders = channels.filter(ch => ch.fader !== null && ch.fader !== undefined);
        if (withFaders.length > 0) {
            setSelectedChannels(withFaders.map(ch => ch.channel));
        } else {
            setSelectedChannels(channels.map(ch => ch.channel));
        }
    };

    const handleSelectNone = () => {
        setSelectedChannels([]);
    };

    const handleSave = () => {
        onChannelsConfigured({
            selectedChannels: selectedChannels,
            channelNames: channels.reduce((acc, ch) => {
                acc[ch.channel] = ch.name;
                return acc;
            }, {})
        });
        onClose();
    };

    if (!isOpen) return null;

    const activeCount = channels.filter(ch => ch.fader !== null && ch.fader !== undefined).length;

    return (
        <>
            <div className="drawer-scrim" onClick={onClose} />
            <div className="mixer-config-drawer" role="dialog" aria-label="Mixer configuration" onClick={(e) => e.stopPropagation()}>
                <div className="drawer-header">
                    <div className="drawer-title">Mixer Surface</div>
                    <button className="drawer-close" onClick={onClose} type="button">×</button>
                </div>

                <div className="mixer-config-toolbar">
                    <div className="mixer-config-info">
                        <span>{channels.length} channels</span>
                        <span className="mixer-config-sep">|</span>
                        <span>{activeCount} active</span>
                        <span className="mixer-config-sep">|</span>
                        <span>{selectedChannels.length} selected</span>
                    </div>
                    <div className="mixer-config-actions">
                        <button className="btn-secondary btn-small" onClick={handleSelectAll} type="button">
                            Select Active
                        </button>
                        <button className="btn-secondary btn-small" onClick={handleSelectNone} type="button">
                            Clear
                        </button>
                        <button
                            className="btn-primary btn-small"
                            onClick={handleSync}
                            disabled={syncing}
                            type="button"
                        >
                            {syncing ? 'Syncing...' : 'Sync from Mixer'}
                        </button>
                    </div>
                </div>

                <div className="mixer-config-body">
                    {loading ? (
                        <div className="loading">Loading channels...</div>
                    ) : (
                        <div className="mixer-ch-grid">
                            {channels.map(ch => (
                                <ChannelStrip
                                    key={ch.channel}
                                    channel={ch.channel}
                                    name={ch.name}
                                    fader={ch.fader}
                                    muted={ch.muted}
                                    isSelected={selectedChannels.includes(ch.channel)}
                                    onToggle={() => handleChannelToggle(ch.channel)}
                                    onNameChange={(name) => handleChannelNameChange(ch.channel, name)}
                                />
                            ))}
                        </div>
                    )}
                </div>

                <div className="mixer-config-footer">
                    <button className="btn-secondary" onClick={onClose} type="button">Cancel</button>
                    <button
                        className="btn-primary"
                        onClick={handleSave}
                        disabled={selectedChannels.length === 0}
                        type="button"
                    >
                        Apply ({selectedChannels.length} channels)
                    </button>
                </div>
            </div>
        </>
    );
}
