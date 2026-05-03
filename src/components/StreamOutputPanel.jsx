/**
 * StreamOutputPanel.jsx — Streaming output configuration & status
 *
 * Allows configuring RTMP/SRT destinations and starting/stopping streams.
 * Sits inside the I/O tab.
 */

function StreamOutputPanel({ streamOutputs, onStart, onStop, captureDevices }) {
    const [showAdd, setShowAdd] = React.useState(false);

    // Build initial source: prefer first capture device if available
    const defaultSource = React.useMemo(() => {
        if (captureDevices && captureDevices.length > 0 && captureDevices[0].streamId) {
            return captureDevices[0].streamId;
        }
        return '';
    }, [captureDevices]);

    const [form, setForm] = React.useState({
        name: '',
        url: '',
        key: '',
        source: defaultSource,
        protocol: 'rtmp',
        bitrate: '5M',
        resolution: '1920x1080',
    });
    const [starting, setStarting] = React.useState(null);

    // Update default source if captureDevices loads after mount
    React.useEffect(() => {
        setForm(prev => ({ ...prev, source: defaultSource }));
    }, [defaultSource]);

    const PRESETS = [
        { label: 'YouTube Live', url: 'rtmp://a.rtmp.youtube.com/live2' },
        { label: 'Facebook Live', url: 'rtmps://live-api-s.facebook.com:443/rtmp/' },
        { label: 'Twitch', url: 'rtmp://live.twitch.tv/app' },
    ];

    // Build sources from connected capture devices
    const SOURCES = React.useMemo(() => {
        const sources = [];
        if (captureDevices && captureDevices.length > 0) {
            captureDevices.forEach(dev => {
                if (dev.streamId) {
                    sources.push({ value: dev.streamId, label: dev.name || dev.streamId });
                }
            });
        }
        return sources;
    }, [captureDevices]);

    const handlePreset = (preset) => {
        setForm(prev => ({ ...prev, url: preset.url, name: preset.label }));
    };

    const handleStart = async () => {
        if (!form.url) return;
        const streamId = form.name ? form.name.toLowerCase().replace(/[^a-z0-9]/g, '-') : 'stream-1';
        setStarting(streamId);
        try {
            const resp = await onStart(streamId, form);
            if (resp?.status === 'ok') {
                setShowAdd(false);
                setForm(prev => ({ ...prev, key: '' }));
            }
        } finally {
            setStarting(null);
        }
    };

    const activeStreams = Object.entries(streamOutputs || {}).filter(([, s]) => s.active);

    const formatUptime = (seconds) => {
        if (!seconds) return '0s';
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = Math.floor(seconds % 60);
        if (h > 0) return `${h}h ${m}m`;
        if (m > 0) return `${m}m ${s}s`;
        return `${s}s`;
    };

    return React.createElement('div', { className: 'stream-output-panel' },
        // Active streams
        activeStreams.length > 0 && React.createElement('div', { className: 'stream-active-list' },
            activeStreams.map(([id, s]) =>
                React.createElement('div', { key: id, className: 'stream-active-row' },
                    React.createElement('span', { className: 'stream-live-badge' }, 'LIVE'),
                    React.createElement('span', { className: 'stream-active-name' }, id),
                    React.createElement('span', { className: 'stream-active-dest' }, s.dest),
                    React.createElement('span', { className: 'stream-active-uptime' }, formatUptime(s.uptime)),
                    React.createElement('button', {
                        className: 'btn-stream-stop',
                        onClick: () => onStop(id),
                    }, 'Stop')
                )
            )
        ),

        // Add button
        !showAdd && React.createElement('button', {
            className: 'btn-stream-add',
            onClick: () => setShowAdd(true),
        },
            React.createElement('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
                React.createElement('line', { x1: 12, y1: 5, x2: 12, y2: 19 }),
                React.createElement('line', { x1: 5, y1: 12, x2: 19, y2: 12 }),
            ),
            ' Add Stream Destination'
        ),

        // Add form
        showAdd && React.createElement('div', { className: 'stream-add-form' },
            // Presets
            React.createElement('div', { className: 'stream-presets' },
                PRESETS.map(p => React.createElement('button', {
                    key: p.label,
                    className: `stream-preset-btn ${form.url === p.url ? 'active' : ''}`,
                    onClick: () => handlePreset(p),
                }, p.label))
            ),

            React.createElement('div', { className: 'stream-form-row' },
                React.createElement('label', { htmlFor: 'stream-name' }, 'Name'),
                React.createElement('input', {
                    id: 'stream-name',
                    type: 'text',
                    value: form.name,
                    onChange: (e) => setForm(prev => ({ ...prev, name: e.target.value })),
                    placeholder: 'e.g. YouTube Sunday',
                    maxLength: 30,
                }),
            ),

            React.createElement('div', { className: 'stream-form-row' },
                React.createElement('label', { htmlFor: 'stream-url' }, 'URL'),
                React.createElement('input', {
                    id: 'stream-url',
                    type: 'text',
                    value: form.url,
                    onChange: (e) => setForm(prev => ({ ...prev, url: e.target.value })),
                    placeholder: 'rtmp://live.example.com/app',
                }),
            ),

            React.createElement('div', { className: 'stream-form-row' },
                React.createElement('label', { htmlFor: 'stream-key' }, 'Stream Key'),
                React.createElement('input', {
                    id: 'stream-key',
                    type: 'password',
                    value: form.key,
                    onChange: (e) => setForm(prev => ({ ...prev, key: e.target.value })),
                    placeholder: 'Paste from your platform',
                }),
            ),

            React.createElement('div', { className: 'stream-form-row-group' },
                React.createElement('div', { className: 'stream-form-row' },
                    React.createElement('label', { htmlFor: 'stream-source' }, 'Source'),
                    React.createElement('select', {
                        id: 'stream-source',
                        value: form.source,
                        onChange: (e) => setForm(prev => ({ ...prev, source: e.target.value })),
                    },
                        SOURCES.length === 0
                            ? React.createElement('option', { value: '' }, 'No sources configured')
                            : SOURCES.map(s => React.createElement('option', { key: s.value, value: s.value }, s.label))
                    ),
                ),
                React.createElement('div', { className: 'stream-form-row' },
                    React.createElement('label', { htmlFor: 'stream-bitrate' }, 'Bitrate'),
                    React.createElement('select', {
                        id: 'stream-bitrate',
                        value: form.bitrate,
                        onChange: (e) => setForm(prev => ({ ...prev, bitrate: e.target.value })),
                    },
                        ['2M', '3M', '4M', '5M', '6M', '8M'].map(b =>
                            React.createElement('option', { key: b, value: b }, b + 'bps')
                        )
                    ),
                ),
                React.createElement('div', { className: 'stream-form-row' },
                    React.createElement('label', { htmlFor: 'stream-resolution' }, 'Resolution'),
                    React.createElement('select', {
                        id: 'stream-resolution',
                        value: form.resolution,
                        onChange: (e) => setForm(prev => ({ ...prev, resolution: e.target.value })),
                    },
                        [['1920x1080', '1080p'], ['1280x720', '720p'], ['854x480', '480p']].map(([v, l]) =>
                            React.createElement('option', { key: v, value: v }, l)
                        )
                    ),
                ),
            ),

            React.createElement('div', { className: 'stream-form-actions' },
                React.createElement('button', {
                    className: 'btn-stream-cancel',
                    onClick: () => setShowAdd(false),
                }, 'Cancel'),
                React.createElement('button', {
                    className: 'btn-stream-go-live',
                    onClick: handleStart,
                    disabled: !form.url || starting,
                }, starting ? 'Starting...' : 'Go Live'),
            ),
        ),
    );
}
