// Read-only surface. Component-local state keeps meter paints out of App.
function MixingStationAudio({ onCommand, demo = false }) {
    const [port, setPort] = React.useState('8081');
    const [session, setSession] = React.useState(null);
    const [audio, setAudio] = React.useState(null);
    const [error, setError] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [selected, setSelected] = React.useState(null);
    const [receivedAt, setReceivedAt] = React.useState(0);
    const [now, setNow] = React.useState(0);
    const commandRef = React.useRef(onCommand);
    const sessionRef = React.useRef(null);
    const mounted = React.useRef(true);
    const generationRef = React.useRef(0);
    commandRef.current = onCommand;

    React.useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            generationRef.current++;
            const token = sessionRef.current;
            sessionRef.current = null;
            if (token) commandRef.current('MS_AUDIO_DISCONNECT', { session: token }).catch(() => {});
        };
    }, []);

    React.useEffect(() => {
        if (!session) return;
        let cancelled = false, timer;
        const poll = async () => {
            const generation = generationRef.current;
            try {
                const result = await commandRef.current('MS_AUDIO_SNAPSHOT', { session });
                if (cancelled) return;
                if (generation === generationRef.current) {
                    if (result?.status !== 'ok' || !result.audio) throw new Error(result?.message || 'Audio connection unavailable.');
                    setAudio(result.audio);
                    setReceivedAt(performance.now());
                    setError('');
                }
            } catch (err) {
                if (!cancelled && generation === generationRef.current) {
                    setError(err.message || 'Audio connection unavailable.'); setAudio(null);
                    sessionRef.current = null; setSession(null);
                    commandRef.current('MS_AUDIO_DISCONNECT', { session }).catch(() => {});
                    return;
                }
            }
            if (!cancelled) timer = setTimeout(poll, 200);
        };
        poll();
        const ageTimer = setInterval(() => setNow(performance.now()), 200);
        return () => { cancelled = true; clearTimeout(timer); clearInterval(ageTimer); };
    }, [session]);

    const connect = async () => {
        if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
            setError('Enter a port between 1 and 65535.'); return;
        }
        setBusy(true); setError(''); setAudio(null);
        try {
            const result = await commandRef.current('MS_AUDIO_CONNECT', { port: Number(port), indexes: [0,1,2,3,4,5,6,7] });
            if (result?.status !== 'ok' || !result.session) throw new Error(result?.message || 'Could not connect audio.');
            if (!mounted.current) {
                await commandRef.current('MS_AUDIO_DISCONNECT', { session: result.session });
                return;
            }
            sessionRef.current = result.session;
            setSession(result.session);
        } catch (err) { if (mounted.current) setError(err.message); }
        finally { if (mounted.current) setBusy(false); }
    };

    const disconnect = async () => {
        generationRef.current++;
        const token = sessionRef.current;
        sessionRef.current = null;
        setSession(null); setAudio(null); setError(''); setBusy(false);
        if (token) await commandRef.current('MS_AUDIO_DISCONNECT', { session: token }).catch(() => {});
    };

    const banks = [];
    const indexes = audio?.availableIndexes || [];
    for (let i = 0; i < indexes.length; i += 8) banks.push(indexes.slice(i, i + 8));
    const channels = audio?.channels || [];
    const bankIndexes = audio?.bankIndexes || channels.map(channel => channel.index);
    const pinnedIndexes = audio?.pinnedIndexes || [];
    const bankChannels = channels.filter(channel => bankIndexes.includes(channel.index));
    const pinnedChannels = pinnedIndexes.map(index => channels.find(channel => channel.index === index)).filter(Boolean);
    const bankValue = banks.findIndex(bank => bank[0] === bankIndexes[0]);
    const changeView = async (bank, pins, selection = null) => {
        if (!bank || busy) return;
        const generation = ++generationRef.current;
        setBusy(true); setError(''); setSelected(selection);
        try {
            const result = await commandRef.current('MS_AUDIO_BANK', { session, indexes: bank, pinnedIndexes: pins });
            if (result?.status !== 'ok') throw new Error(result?.message || 'Could not select bank.');
            if (mounted.current && generation === generationRef.current && result.audio) {
                setAudio(result.audio); setReceivedAt(performance.now());
            }
        } catch (err) { if (mounted.current && generation === generationRef.current) setError(err.message); }
        finally { if (mounted.current && generation === generationRef.current) setBusy(false); }
    };

    const changeBank = event => changeView(banks[Number(event.target.value)], pinnedIndexes);
    const togglePin = () => {
        if (!detail || !online) return;
        const pins = pinnedIndexes.includes(detail.index)
            ? pinnedIndexes.filter(index => index !== detail.index) : [...pinnedIndexes, detail.index];
        if (pins.length <= 2) changeView(bankIndexes, pins, detail.index);
    };

    // A stalled IPC request must not leave the last frame looking live.
    const transportFresh = receivedAt > 0 && Math.max(0, now - receivedAt) <= 1200;
    const online = !!audio?.connected && transportFresh;
    const switching = busy || audio?.phase === 'switching';
    const read = (channel, key) => online && channel?.parameters?.[key]?.fresh ? channel.parameters[key].value : null;
    const detail = channels.find(channel => channel.index === selected) || bankChannels[0] || pinnedChannels[0];
    const level = read(detail, 'mix.lvl');
    const on = read(detail, 'mix.on');
    const status = online && switching ? 'Loading channels…'
        : busy || (session && (!audio || audio.phase === 'connecting') && !error) ? 'Connecting…'
        : online ? 'Monitoring' : session ? 'Unavailable' : 'Not connected';

    const renderStrip = channel => {
        const name = read(channel, 'cfg.name') || `CH ${channel.index + 1}`;
        const fader = read(channel, 'mix.lvl');
        const meterAge = (channel.meter?.ageSeconds ?? Infinity) + Math.max(0, now - receivedAt) / 1000;
        const fresh = online && channel.meter?.fresh && meterAge <= 1;
        const values = fresh ? channel.meter.valuesDb : null;
        const peak = values?.length ? Math.max(...values) : null;
        const current = detail?.index === channel.index;
        return <button type="button" className={`ms-strip ${current ? 'selected' : ''}`} key={channel.index}
            title={`${name} · CH ${channel.index + 1}`} aria-pressed={current} onClick={() => setSelected(channel.index)}>
            <span className="ms-channel-name">{name}</span>
            <span className={`ms-meter ${fresh ? '' : 'stale'}`} role="img" aria-label={peak === null ? 'Meter unavailable' : `Meter ${peak.toFixed(1)} dB`}>
                {(values || [null]).map((value, i) => <span className="ms-meter-track" key={i}><span style={{ height: value === null ? '0%' : `${Math.min(100, Math.max(0, (value + 60) / 70 * 100))}%` }} /></span>)}
                {!fresh && <span className="ms-meter-unknown">—</span>}
            </span>
            <span className="ms-meter-value">{peak === null ? '—' : peak.toFixed(1)}</span>
            <span className="ms-fader-value">{typeof fader === 'number' ? fader.toFixed(1) : '—'} dB</span>
            <span className="ms-channel-number">CH {channel.index + 1}</span>
        </button>;
    };

    return <section className="v1-card ms-audio" aria-label="Audio monitoring" onKeyDown={event => event.stopPropagation()}>
        <div className="v1-card-head">
            <div className="v1-card-title"><span className={`v1-conn-dot ${online ? '' : 'lost'}`} /><span>AUDIO</span></div>
            <div className="ms-audio-status"><span>{status}</span><span className="ms-readonly">Read only</span></div>
        </div>
        {!session ? <div className="ms-audio-setup">
            <p>Live meters through Mixing Station on the computer connected to your console.</p>
            {demo ? <p>Open a real project to connect audio.</p> : <div className="ms-connect-row">
                <label>HTTP REST port <input aria-label="Mixing Station HTTP REST port" inputMode="numeric" value={port} onChange={e => setPort(e.target.value)} disabled={busy} /></label>
                <button type="button" onClick={connect} disabled={busy}>Connect audio</button>
            </div>}
            <small>Keep Mixing Station open and connected. PAIO uses port 8080; use 8081 for Mixing Station.</small>
        </div> : <React.Fragment>
            <div className="ms-bank-row">
                <span>Mixing Station</span>
                <label className="ms-bank-label">Channels <select aria-label="Audio channel bank" value={bankValue < 0 ? '' : bankValue} onChange={changeBank} disabled={!online || switching || !banks.length}>
                    {bankValue < 0 && <option value="">Waiting…</option>}
                    {banks.map((bank, i) => <option key={bank[0]} value={i}>{bank[0] + 1}–{bank[bank.length - 1] + 1}</option>)}
                </select></label>
                <button type="button" onClick={disconnect}>Disconnect</button>
            </div>
            {pinnedChannels.length > 0 && <div className="ms-pinned" role="group" aria-label="Pinned audio channels">
                <span className="ms-pinned-label">PINNED</span>
                <div className="ms-pinned-strips">{pinnedChannels.map(renderStrip)}</div>
            </div>}
            <div className="ms-strips" role="group" aria-label="Channel bank">
                {bankChannels.map(renderStrip)}
                {!channels.length && <p className="ms-waiting">{error || audio?.error ? 'Audio data unavailable.' : 'Reading channel names and meters…'}</p>}
            </div>
            {detail && <div className="ms-detail">
                <button type="button" className="ms-pin-button" onClick={togglePin}
                    disabled={!online || switching || (!pinnedIndexes.includes(detail.index) && pinnedIndexes.length >= 2)}
                    aria-pressed={pinnedIndexes.includes(detail.index)}
                    title={pinnedIndexes.length >= 2 && !pinnedIndexes.includes(detail.index) ? 'Unpin a channel first (two pins maximum).' : 'Keep this channel visible across banks.'}>
                    {pinnedIndexes.includes(detail.index) ? 'Unpin channel' : 'Pin channel'}
                </button>
                <strong>{read(detail, 'cfg.name') || `CH ${detail.index + 1}`}</strong>
                <span>Fader <b>{typeof level === 'number' ? `${level.toFixed(1)} dB` : '—'}</b></span>
                <span title="Channel on state. DCA and mute groups can also affect the output.">Channel <b>{on === null ? '—' : on ? 'On' : 'Off'}</b></span>
            </div>}
        </React.Fragment>}
        {(error || audio?.error) && <p className="ms-error" role="status">{error || audio.error}</p>}
    </section>;
}
