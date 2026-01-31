const { ipcRenderer } = require('electron');

function MixerConfigurer({ isOpen, onClose, mixerType, onChannelsConfigured }) {
    const [channels, setChannels] = React.useState([]);
    const [selectedChannels, setSelectedChannels] = React.useState([1, 2, 3, 4, 5, 6, 7, 8]);
    const [loading, setLoading] = React.useState(false);
    const [syncing, setSyncing] = React.useState(false);

    React.useEffect(() => {
        if (isOpen && mixerType) {
            loadChannels();
        }
    }, [isOpen, mixerType]);

    const loadChannels = async () => {
        setLoading(true);
        try {
            const response = await ipcRenderer.invoke('send-command', {
                type: 'QUERY_MIXER_CHANNELS',
                data: {
                    mixer_type: mixerType,
                    max_channels: 32
                }
            });
            
            if (response.status === 'ok' && response.channels) {
                setChannels(response.channels);
            } else {
                // Fallback: create placeholder channels
                const placeholderChannels = [];
                for (let i = 1; i <= 32; i++) {
                    placeholderChannels.push({
                        channel: i,
                        name: `Ch ${i.toString().padStart(2, '0')}`,
                        fader: null
                    });
                }
                setChannels(placeholderChannels);
            }
        } catch (error) {
            console.error('Failed to load channels:', error);
            // Fallback: create placeholder channels
            const placeholderChannels = [];
            for (let i = 1; i <= 32; i++) {
                placeholderChannels.push({
                    channel: i,
                    name: `Ch ${i.toString().padStart(2, '0')}`,
                    fader: null
                });
            }
            setChannels(placeholderChannels);
        } finally {
            setLoading(false);
        }
    };

    const handleChannelNameChange = (channel, newName) => {
        setChannels(prev => prev.map(ch => 
            ch.channel === channel ? { ...ch, name: newName } : ch
        ));
    };

    const handleChannelToggle = (channel) => {
        setSelectedChannels(prev => {
            if (prev.includes(channel)) {
                return prev.filter(ch => ch !== channel);
            } else {
                return [...prev, channel].sort((a, b) => a - b);
            }
        });
    };

    const handleSyncFaders = async () => {
        setSyncing(true);
        try {
            // Request fader positions from mixer via OSC feedback
            // The mixer will send fader positions via OSC feedback if configured
            console.log('Requesting fader positions from mixer...');
            
            // For SQ mixers, we need to request OSC feedback
            // The actual positions will come via OSC feedback messages
            // For now, show a message about configuration
            alert('Fader sync requires OSC feedback to be enabled on your SQ mixer.\n\n' +
                  'Please ensure:\n' +
                  '1. OSC Feedback is enabled in SQ Setup > OSC\n' +
                  '2. OSC Feedback IP is set to your computer\'s IP\n' +
                  '3. "Send Fader Positions" is enabled\n\n' +
                  'Fader positions will update automatically when received.');
        } catch (error) {
            console.error('Failed to sync faders:', error);
            alert('Failed to sync fader positions: ' + error.message);
        } finally {
            setSyncing(false);
        }
    };

    const handleSave = () => {
        const configuredChannels = channels
            .filter(ch => selectedChannels.includes(ch.channel))
            .map(ch => ({
                channel: ch.channel,
                name: ch.name
            }));
        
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

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div className="modal-content mixer-config-modal" onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                    <h2>🎛️ Mixer Surface Configuration</h2>
                    <button className="modal-close" onClick={onClose}>×</button>
                </div>
                
                <div className="mixer-config-content">
                    <div className="mixer-config-actions">
                        <button 
                            className="btn btn-primary" 
                            onClick={handleSyncFaders}
                            disabled={syncing}
                        >
                            {syncing ? 'Syncing...' : '🔄 Sync Fader Positions'}
                        </button>
                        <div className="mixer-config-info">
                            <p>Select up to 8 channels to display on the main page</p>
                            <p>Selected: {selectedChannels.length} / 8</p>
                        </div>
                    </div>

                    {loading ? (
                        <div className="loading">Loading channels...</div>
                    ) : (
                        <div className="channels-grid">
                            {channels.map(ch => {
                                const isSelected = selectedChannels.includes(ch.channel);
                                const isMaxSelected = selectedChannels.length >= 8 && !isSelected;
                                
                                return (
                                    <div 
                                        key={ch.channel} 
                                        className={`channel-item ${isSelected ? 'selected' : ''} ${isMaxSelected ? 'disabled' : ''}`}
                                    >
                                        <div className="channel-header">
                                            <input
                                                type="checkbox"
                                                checked={isSelected}
                                                onChange={() => handleChannelToggle(ch.channel)}
                                                disabled={isMaxSelected}
                                                className="channel-checkbox"
                                            />
                                            <span className="channel-number">Ch {ch.channel}</span>
                                        </div>
                                        <input
                                            type="text"
                                            value={ch.name}
                                            onChange={(e) => handleChannelNameChange(ch.channel, e.target.value)}
                                            className="channel-name-input"
                                            placeholder="Channel name"
                                        />
                                        {ch.fader !== null && (
                                            <div className="channel-fader-display">
                                                {(ch.fader * 100).toFixed(0)}%
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>

                <div className="modal-footer">
                    <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
                    <button 
                        className="btn btn-primary" 
                        onClick={handleSave}
                        disabled={selectedChannels.length === 0}
                    >
                        Save Configuration
                    </button>
                </div>
            </div>
        </div>
    );
}
