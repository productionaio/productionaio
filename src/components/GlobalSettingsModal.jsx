/* GlobalSettingsModal.jsx — Full-screen settings panel with sidebar navigation.
   Sections: Shortcuts / Interface / Connections / Updates / License / About
   Opened from the menu bar Settings item (replaces the old "configure project" path).
*/

const GSM_CSS = `
.gsm-overlay {
  position: fixed; inset: 0;
  background: rgba(0,0,0,0.82);
  backdrop-filter: blur(4px);
  display: flex; align-items: stretch; justify-content: center;
  z-index: 1400;
}

.gsm-container {
  display: flex;
  width: 100%; max-width: 1000px;
  margin: 20px;
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 6px;
  overflow: hidden;
  box-shadow: 0 8px 32px rgba(0,0,0,0.55);
}

.gsm-sidebar {
  width: 200px;
  flex-shrink: 0;
  background: var(--bg);
  border-right: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  padding: 8px 0;
}

.gsm-sidebar-header {
  padding: 12px 16px 10px;
  font-family: var(--font-mono);
  font-size: 10px; font-weight: 500;
  letter-spacing: 0.14em; text-transform: uppercase;
  color: var(--fg-muted);
  border-bottom: 1px solid var(--line);
  margin-bottom: 6px;
}

.gsm-nav-item {
  display: flex; align-items: center; gap: 10px;
  padding: 8px 14px;
  cursor: pointer;
  font-family: var(--font-mono);
  font-size: 11px; font-weight: 500;
  letter-spacing: 0.06em;
  color: var(--fg-muted);
  border-left: 2px solid transparent;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
  background: transparent;
  border-top: none; border-right: none; border-bottom: none;
  width: 100%; text-align: left;
  user-select: none;
}
.gsm-nav-item:hover { color: var(--fg); background: var(--card-2); }
.gsm-nav-item.active {
  color: #8aaaff;
  border-left-color: var(--active);
  background: var(--active-soft);
}
.gsm-nav-icon { opacity: 0.7; flex-shrink: 0; }
.gsm-nav-item.active .gsm-nav-icon { opacity: 1; }

.gsm-close-btn {
  margin: auto 12px 10px;
  background: transparent;
  border: 1px solid var(--line);
  color: var(--fg-dim);
  border-radius: 3px;
  padding: 6px 12px;
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.gsm-close-btn:hover { background: var(--card-2); border-color: var(--line-strong); color: var(--fg); }

.gsm-pane {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--card);
}

.gsm-pane-header {
  padding: 0 18px;
  height: 40px;
  border-bottom: 1px solid var(--line);
  background: #11141a;
  display: flex; align-items: center; justify-content: space-between;
  flex-shrink: 0;
}
.gsm-pane-title {
  font-family: var(--font-mono);
  font-size: 11px; font-weight: 600;
  letter-spacing: 0.12em; text-transform: uppercase;
  color: var(--fg);
}

.gsm-pane-body {
  padding: 18px;
  overflow-y: auto;
  flex: 1;
}

/* ── Section helpers ── */
.gsm-section { margin-bottom: 28px; }
.gsm-section-title {
  font-family: var(--font-mono);
  font-size: 10px; font-weight: 500;
  letter-spacing: 0.12em; text-transform: uppercase;
  color: var(--fg-muted);
  margin-bottom: 12px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--line);
}

/* ── Shortcut table ── */
.gsm-shortcut-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.gsm-shortcut-table th {
  text-align: left; padding: 6px 8px;
  font-family: var(--font-mono);
  font-size: 9.5px; font-weight: 500; letter-spacing: 0.12em;
  color: var(--fg-dim); text-transform: uppercase;
  border-bottom: 1px solid var(--line);
}
.gsm-shortcut-table td { padding: 7px 8px; font-size: 12px; }
.gsm-shortcut-row { border-bottom: 1px solid rgba(255,255,255,0.03); }
.gsm-shortcut-row:last-child { border-bottom: none; }
.gsm-shortcut-row:hover { background: var(--card-2); }
.gsm-shortcut-row.remapping { background: var(--active-soft); }
.gsm-shortcut-action { color: var(--fg); }
.gsm-shortcut-group { color: var(--fg-dim); font-size: 10px; font-family: var(--font-mono); letter-spacing: 0.08em; text-transform: uppercase; }
.gsm-kbd {
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--card-2); border: 1px solid var(--line-strong);
  border-radius: 3px; padding: 3px 8px;
  font-family: var(--font-mono); font-size: 10.5px; font-weight: 500;
  color: var(--fg); letter-spacing: 0.06em;
  cursor: pointer; min-width: 48px; text-align: center;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.gsm-kbd:hover { background: var(--card-3); border-color: var(--fg-dim); }
.gsm-kbd.capturing { border-color: var(--active); color: #8aaaff; background: var(--active-soft); animation: gsm-blink 0.8s infinite; }
@keyframes gsm-blink { 0%,100% { opacity: 1; } 50% { opacity: 0.4; } }

/* ── Toggle row ── */
.gsm-toggle-row {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 0;
  border-bottom: 1px solid var(--line);
  gap: 16px;
}
.gsm-toggle-row:last-child { border-bottom: none; }
.gsm-toggle-label { font-size: 12.5px; color: var(--fg); font-weight: 500; }
.gsm-toggle-desc { font-size: 11px; color: var(--fg-dim); margin-top: 3px; line-height: 1.5; }
.gsm-toggle {
  position: relative; width: 32px; height: 18px; flex-shrink: 0;
}
.gsm-toggle input { opacity: 0; width: 0; height: 0; }
.gsm-toggle-track {
  position: absolute; inset: 0;
  background: var(--card-2); border: 1px solid var(--line-strong);
  border-radius: 9px; cursor: pointer; transition: background 0.15s, border-color 0.15s;
}
.gsm-toggle-track::after {
  content: ''; position: absolute;
  width: 12px; height: 12px; border-radius: 50%;
  background: var(--fg-dim);
  top: 2px; left: 2px; transition: transform 0.15s, background 0.15s;
}
.gsm-toggle input:checked + .gsm-toggle-track { background: var(--active); border-color: var(--active); }
.gsm-toggle input:checked + .gsm-toggle-track::after { transform: translateX(14px); background: #fff; }

.gsm-select {
  background: var(--card-2); border: 1px solid var(--line);
  color: var(--fg); border-radius: 3px; padding: 5px 8px;
  font-family: var(--font-mono); font-size: 11px; cursor: pointer; outline: none;
  -webkit-appearance: none; appearance: none;
  transition: background 0.12s, border-color 0.12s;
}
.gsm-select:focus { border-color: var(--active); background: var(--card-3); }

/* ── Connection cards ── */
.gsm-conn-card {
  display: flex; align-items: center; justify-content: space-between;
  padding: 10px 12px;
  background: var(--card-2); border: 1px solid var(--line);
  border-radius: 3px; margin-bottom: 6px;
}
.gsm-conn-label {
  font-family: var(--font-mono);
  font-size: 10px; font-weight: 500;
  letter-spacing: 0.12em; text-transform: uppercase;
  color: var(--fg-muted);
}
.gsm-conn-value {
  font-size: 12px; color: var(--fg); margin-top: 3px;
  font-family: var(--font-mono); letter-spacing: 0.04em;
}
.gsm-conn-dot { width: 7px; height: 7px; border-radius: 50%; margin-right: 10px; flex-shrink: 0; }
.gsm-conn-dot.on { background: #6dd17f; box-shadow: 0 0 6px rgba(109,209,127,0.5); }
.gsm-conn-dot.off { background: var(--fg-dim); }

/* ── Version / about ── */
.gsm-about-row {
  display: flex; align-items: baseline; justify-content: space-between;
  padding: 9px 0; border-bottom: 1px solid var(--line);
  font-size: 12px;
}
.gsm-about-row:last-child { border-bottom: none; }
.gsm-about-key {
  color: var(--fg-muted);
  font-family: var(--font-mono);
  font-size: 10.5px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.gsm-about-val { color: var(--fg); font-family: var(--font-mono); font-size: 11.5px; letter-spacing: 0.04em; }
.gsm-link {
  color: #8aaaff; text-decoration: none; cursor: pointer;
  background: transparent; border: none;
  font-family: var(--font-mono); font-size: 11px;
  letter-spacing: 0.04em;
  padding: 0;
}
.gsm-link:hover { text-decoration: underline; color: var(--active); }

/* ── License section ── */
.gsm-license-key {
  font-family: var(--font-mono); font-size: 11.5px;
  letter-spacing: 0.12em; color: var(--fg);
  background: var(--card-2); border: 1px solid var(--line);
  border-radius: 3px; padding: 8px 10px;
  width: 100%; box-sizing: border-box; outline: none;
  transition: background 0.12s, border-color 0.12s;
}
.gsm-license-key:focus { border-color: var(--active); background: var(--card-3); }
.gsm-error { color: #e8867d; font-size: 11px; margin-top: 6px; }
.gsm-success { color: #8de69e; font-size: 11px; margin-top: 6px; }
.gsm-badge {
  display: inline-block; padding: 3px 8px; border-radius: 3px;
  font-family: var(--font-mono);
  font-size: 9.5px; font-weight: 600;
  letter-spacing: 0.1em; text-transform: uppercase;
}
.gsm-badge-licensed { background: rgba(46, 139, 61, 0.16); color: #8de69e; border: 1px solid rgba(46, 139, 61, 0.32); }
.gsm-badge-trial { background: rgba(217, 119, 6, 0.16); color: #f0c870; border: 1px solid rgba(217, 119, 6, 0.32); }
.gsm-badge-expired { background: rgba(192, 57, 43, 0.16); color: #f3a299; border: 1px solid rgba(192, 57, 43, 0.32); }
.gsm-update-channel-row { display: flex; gap: 6px; }
.gsm-channel-btn {
  flex: 1; padding: 8px; border-radius: 3px;
  border: 1px solid var(--line); background: var(--card-2);
  color: var(--fg-muted);
  font-family: var(--font-mono);
  font-size: 10.5px; font-weight: 600;
  letter-spacing: 0.08em; text-transform: uppercase;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.gsm-channel-btn.active { border-color: #2a4276; background: var(--active-soft); color: #8aaaff; }
.gsm-channel-btn:hover:not(.active) { background: var(--card-3); border-color: var(--line-strong); color: var(--fg); }
`;

// ─── Default shortcut definitions ─────────────────────────────────────────────
const DEFAULT_SHORTCUTS = {
    'ptz-preset-1':    { label: 'PTZ Preset 1 (Recall)', group: 'PTZ',      key: 'F1' },
    'ptz-preset-2':    { label: 'PTZ Preset 2 (Recall)', group: 'PTZ',      key: 'F2' },
    'ptz-preset-3':    { label: 'PTZ Preset 3 (Recall)', group: 'PTZ',      key: 'F3' },
    'ptz-preset-4':    { label: 'PTZ Preset 4 (Recall)', group: 'PTZ',      key: 'F4' },
    'ptz-preset-5':    { label: 'PTZ Preset 5 (Recall)', group: 'PTZ',      key: 'F5' },
    'ptz-preset-6':    { label: 'PTZ Preset 6 (Recall)', group: 'PTZ',      key: 'F6' },
    'ptz-record-preset': { label: 'Record Preset',       group: 'PTZ',      key: 'R' },
    'ptz-zoom-in':     { label: 'Zoom In',               group: 'PTZ',      key: '=' },
    'ptz-zoom-out':    { label: 'Zoom Out',              group: 'PTZ',      key: '-' },
    'toggle-tracking': { label: 'Toggle Tracking',       group: 'PTZ',      key: 'T' },
    'cut':             { label: 'Cut',                   group: 'Switcher',  key: 'Space' },
    'auto':            { label: 'Auto',                  group: 'Switcher',  key: 'Enter' },
    'ftb':             { label: 'Fade to Black',         group: 'Switcher',  key: 'F' },
    'scene-1':         { label: 'Scene Recall 1',        group: 'Scenes',    key: 'Ctrl+1' },
    'scene-2':         { label: 'Scene Recall 2',        group: 'Scenes',    key: 'Ctrl+2' },
    'scene-3':         { label: 'Scene Recall 3',        group: 'Scenes',    key: 'Ctrl+3' },
    'scene-4':         { label: 'Scene Recall 4',        group: 'Scenes',    key: 'Ctrl+4' },
    'scene-5':         { label: 'Scene Recall 5',        group: 'Scenes',    key: 'Ctrl+5' },
    'scene-6':         { label: 'Scene Recall 6',        group: 'Scenes',    key: 'Ctrl+6' },
    'scene-7':         { label: 'Scene Recall 7',        group: 'Scenes',    key: 'Ctrl+7' },
    'scene-8':         { label: 'Scene Recall 8',        group: 'Scenes',    key: 'Ctrl+8' },
    'mute-channel':    { label: 'Mute Channel',          group: 'Mixer',     key: 'M' },
    'ai-toggle':       { label: 'AI Toggle',             group: 'AI',        key: 'A' },
};

function loadShortcuts() {
    try {
        const saved = localStorage.getItem('paio:shortcuts');
        if (saved) {
            const parsed = JSON.parse(saved);
            const merged = { ...DEFAULT_SHORTCUTS };
            Object.keys(merged).forEach(id => {
                if (parsed[id]?.key) merged[id] = { ...merged[id], key: parsed[id].key };
            });
            return merged;
        }
    } catch (_) {}
    return { ...DEFAULT_SHORTCUTS };
}

function saveShortcuts(shortcuts) {
    try {
        const toSave = {};
        Object.keys(shortcuts).forEach(id => { toSave[id] = { key: shortcuts[id].key }; });
        localStorage.setItem('paio:shortcuts', JSON.stringify(toSave));
    } catch (_) {}
}

function loadInterfacePrefs() {
    try {
        const saved = localStorage.getItem('paio:interface-prefs');
        if (saved) return { ...defaultInterfacePrefs(), ...JSON.parse(saved) };
    } catch (_) {}
    return defaultInterfacePrefs();
}

function defaultInterfacePrefs() {
    return {
        compactMode: false,
        statusBarPosition: 'bottom',
        presetLabelDisplay: 'both',
        reduceMotion: false,
    };
}

function saveInterfacePrefs(prefs) {
    try {
        localStorage.setItem('paio:interface-prefs', JSON.stringify(prefs));
    } catch (_) {}
}

function applyInterfacePrefs(prefs) {
    const root = document.documentElement;
    if (prefs.compactMode) {
        root.classList.add('compact-mode');
    } else {
        root.classList.remove('compact-mode');
    }
    if (prefs.reduceMotion) {
        root.classList.add('reduce-motion');
    } else {
        root.classList.remove('reduce-motion');
    }
}

// ─── Section: Shortcuts ────────────────────────────────────────────────────────
function ShortcutsSection({ shortcuts, onUpdate }) {
    const [capturingId, setCapturingId] = React.useState(null);

    React.useEffect(() => {
        if (!capturingId) return;
        const handleKey = (e) => {
            e.preventDefault();
            e.stopPropagation();
            let key = e.key;
            if (key === 'Escape') { setCapturingId(null); return; }
            // Build modifier prefix
            const parts = [];
            if (e.ctrlKey && key !== 'Control') parts.push('Ctrl');
            if (e.altKey && key !== 'Alt') parts.push('Alt');
            if (e.shiftKey && key !== 'Shift') parts.push('Shift');
            if ((e.metaKey) && key !== 'Meta') parts.push('Cmd');
            // Normalize key display
            if (key === ' ') key = 'Space';
            else if (key.length === 1) key = key.toUpperCase();
            parts.push(key);
            const newKey = parts.join('+');
            onUpdate(capturingId, newKey);
            setCapturingId(null);
        };
        window.addEventListener('keydown', handleKey, true);
        return () => window.removeEventListener('keydown', handleKey, true);
    }, [capturingId, onUpdate]);

    const groups = [...new Set(Object.values(shortcuts).map(s => s.group))];

    return (
        <div>
            <p style={{ fontSize: 11, color: 'var(--text-dim)', marginBottom: 14, lineHeight: 1.6 }}>
                Click a key binding to remap it. Press Escape to cancel. Changes are saved automatically.
            </p>
            {groups.map(group => (
                <div key={group} className="gsm-section">
                    <div className="gsm-section-title">{group}</div>
                    <table className="gsm-shortcut-table">
                        <thead>
                            <tr>
                                <th>Action</th>
                                <th style={{ width: 120 }}>Key Binding</th>
                            </tr>
                        </thead>
                        <tbody>
                            {Object.entries(shortcuts)
                                .filter(([, s]) => s.group === group)
                                .map(([id, s]) => (
                                    <tr key={id} className={`gsm-shortcut-row${capturingId === id ? ' remapping' : ''}`}>
                                        <td className="gsm-shortcut-action">{s.label}</td>
                                        <td>
                                            <span
                                                className={`gsm-kbd${capturingId === id ? ' capturing' : ''}`}
                                                onClick={() => setCapturingId(id)}
                                                title="Click to remap"
                                            >
                                                {capturingId === id ? 'Press key…' : (s.key || '—')}
                                            </span>
                                        </td>
                                    </tr>
                                ))}
                        </tbody>
                    </table>
                </div>
            ))}
            <button
                className="btn-secondary btn-sm"
                style={{ marginTop: 4 }}
                onClick={() => { onUpdate(null, null, true); }}
            >
                Reset to defaults
            </button>
        </div>
    );
}

// ─── Section: Interface ────────────────────────────────────────────────────────
function InterfaceSection({ prefs, onChange }) {
    const update = (key, val) => {
        const next = { ...prefs, [key]: val };
        onChange(next);
        applyInterfacePrefs(next);
    };

    return (
        <div>
            <div className="gsm-section">
                <div className="gsm-section-title">Layout</div>
                <div className="gsm-toggle-row">
                    <div>
                        <div className="gsm-toggle-label">Compact mode</div>
                        <div className="gsm-toggle-desc">Reduces card padding — useful on smaller screens.</div>
                    </div>
                    <label className="gsm-toggle">
                        <input type="checkbox" checked={prefs.compactMode} onChange={e => update('compactMode', e.target.checked)} />
                        <span className="gsm-toggle-track" />
                    </label>
                </div>
                <div className="gsm-toggle-row">
                    <div>
                        <div className="gsm-toggle-label">Status bar</div>
                        <div className="gsm-toggle-desc">Position of the bottom status bar.</div>
                    </div>
                    <select
                        className="gsm-select"
                        value={prefs.statusBarPosition}
                        onChange={e => update('statusBarPosition', e.target.value)}
                    >
                        <option value="bottom">Bottom (default)</option>
                        <option value="hidden">Hidden</option>
                    </select>
                </div>
                <div className="gsm-toggle-row">
                    <div>
                        <div className="gsm-toggle-label">Preset labels</div>
                        <div className="gsm-toggle-desc">How PTZ preset buttons display their label.</div>
                    </div>
                    <select
                        className="gsm-select"
                        value={prefs.presetLabelDisplay}
                        onChange={e => update('presetLabelDisplay', e.target.value)}
                    >
                        <option value="both">Name + number</option>
                        <option value="name">Name only</option>
                        <option value="number">Number only</option>
                    </select>
                </div>
            </div>
            <div className="gsm-section">
                <div className="gsm-section-title">Accessibility</div>
                <div className="gsm-toggle-row">
                    <div>
                        <div className="gsm-toggle-label">Reduce motion</div>
                        <div className="gsm-toggle-desc">Disables CSS transitions and animations.</div>
                    </div>
                    <label className="gsm-toggle">
                        <input type="checkbox" checked={prefs.reduceMotion} onChange={e => update('reduceMotion', e.target.checked)} />
                        <span className="gsm-toggle-track" />
                    </label>
                </div>
            </div>
        </div>
    );
}

// ─── Section: Connections ──────────────────────────────────────────────────────
function ConnectionsSection({ connectedChurch, bridgeStatus, onOpenProjectSettings }) {
    if (!connectedChurch) {
        return (
            <div style={{ padding: '20px 0', textAlign: 'center', color: 'var(--text-dim)', fontSize: 12 }}>
                <div style={{ marginBottom: 10 }}>No project connected.</div>
                <button className="btn-secondary btn-sm" onClick={onOpenProjectSettings}>
                    Open Project Settings
                </button>
            </div>
        );
    }

    const cameras = connectedChurch.cameras || [];
    const relayConnected = bridgeStatus?.relay?.connected;
    const relayCode = bridgeStatus?.relay?.join_code;

    const rows = [
        {
            label: 'PTZ Camera' + (cameras.length !== 1 ? 's' : ''),
            value: cameras.length > 0
                ? cameras.map(c => c.ip || c.id).join(', ')
                : 'None configured',
            connected: cameras.length > 0,
        },
        connectedChurch.atem_ip && {
            label: 'ATEM Switcher',
            value: connectedChurch.atem_ip,
            connected: true,
        },
        connectedChurch.mixer_ip && {
            label: 'Mixer',
            value: connectedChurch.mixer_ip,
            connected: true,
        },
        {
            label: 'Relay',
            value: relayConnected
                ? `Connected${relayCode ? ' · ' + relayCode : ''}`
                : 'Not connected',
            connected: !!relayConnected,
        },
    ].filter(Boolean);

    return (
        <div>
            <p style={{ fontSize: 11, color: 'var(--text-dim)', marginBottom: 14 }}>
                Live connection status for <strong style={{ color: 'var(--text-muted)' }}>{connectedChurch.name || 'this project'}</strong>.
                Edit IPs and credentials in Project Settings.
            </p>
            {rows.map((row, i) => (
                <div key={i} className="gsm-conn-card">
                    <div style={{ display: 'flex', alignItems: 'center' }}>
                        <div className={`gsm-conn-dot ${row.connected ? 'on' : 'off'}`} />
                        <div>
                            <div className="gsm-conn-label">{row.label}</div>
                            <div className="gsm-conn-value">{row.value}</div>
                        </div>
                    </div>
                </div>
            ))}
            <div style={{ marginTop: 16 }}>
                <button className="btn-secondary btn-sm" onClick={onOpenProjectSettings}>
                    Edit in Project Settings
                </button>
            </div>
        </div>
    );
}

// ─── Section: Updates ─────────────────────────────────────────────────────────
function UpdatesSection({ appVersion, onCheckUpdates }) {
    const [channel, setChannel] = React.useState(() => {
        try { return localStorage.getItem('paio:update-channel') || 'stable'; } catch (_) { return 'stable'; }
    });
    const [checking, setChecking] = React.useState(false);
    const [lastResult, setLastResult] = React.useState(null);

    const handleCheck = async () => {
        setChecking(true);
        setLastResult(null);
        try {
            await onCheckUpdates();
            setLastResult('done');
        } finally {
            setChecking(false);
        }
    };

    const handleChannel = (ch) => {
        setChannel(ch);
        try { localStorage.setItem('paio:update-channel', ch); } catch (_) {}
    };

    return (
        <div>
            <div className="gsm-section">
                <div className="gsm-section-title">Current Version</div>
                <div className="gsm-about-row">
                    <span className="gsm-about-key">Version</span>
                    <span className="gsm-about-val">v{appVersion || '—'}</span>
                </div>
            </div>
            <div className="gsm-section">
                <div className="gsm-section-title">Update Channel</div>
                <div className="gsm-update-channel-row" style={{ marginBottom: 14 }}>
                    <button className={`gsm-channel-btn${channel === 'stable' ? ' active' : ''}`} onClick={() => handleChannel('stable')}>
                        Stable
                    </button>
                    <button className={`gsm-channel-btn${channel === 'beta' ? ' active' : ''}`} onClick={() => handleChannel('beta')}>
                        Beta
                    </button>
                </div>
                <button
                    className="btn-primary btn-sm"
                    onClick={handleCheck}
                    disabled={checking}
                >
                    {checking ? 'Checking…' : 'Check for Updates'}
                </button>
                {lastResult && (
                    <div className="gsm-success" style={{ marginTop: 8 }}>
                        Update check complete — see the notification bar for results.
                    </div>
                )}
            </div>
        </div>
    );
}

// ─── Section: License ─────────────────────────────────────────────────────────
function LicenseSection({ licenseStatus }) {
    const [keyInput, setKeyInput] = React.useState('');
    const [submitting, setSubmitting] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [success, setSuccess] = React.useState(false);

    const handleActivate = async (e) => {
        e.preventDefault();
        if (!keyInput.trim()) return;
        setSubmitting(true);
        setError(null);
        setSuccess(false);
        try {
            const { ipcRenderer } = require('electron');
            const result = await ipcRenderer.invoke('license:activate', keyInput.trim());
            if (result && result.ok) {
                setSuccess(true);
                setKeyInput('');
            } else {
                setError((result && result.error) || 'Could not activate. Check the key and try again.');
            }
        } catch (err) {
            setError(err?.message || String(err));
        } finally {
            setSubmitting(false);
        }
    };

    const openSupport = () => {
        try {
            const { shell } = require('electron');
            shell.openExternal('mailto:hello@productionaio.com?subject=Production%20AIO%20License');
        } catch (_) {}
    };

    const statusBadge = () => {
        if (!licenseStatus) return null;
        if (licenseStatus.state === 'licensed') return <span className="gsm-badge gsm-badge-licensed">Licensed</span>;
        if (licenseStatus.state === 'trial') return <span className="gsm-badge gsm-badge-trial">Trial — {licenseStatus.daysRemaining}d remaining</span>;
        return <span className="gsm-badge gsm-badge-expired">Expired</span>;
    };

    const maskedKey = (key) => {
        if (!key) return '—';
        const clean = key.replace(/[\s-]+/g, '').toUpperCase();
        const groups = clean.match(/.{1,4}/g) || [];
        return groups.map((g, i) => i < groups.length - 1 ? '••••' : g).join('-');
    };

    return (
        <div>
            <div className="gsm-section">
                <div className="gsm-section-title">License Status</div>
                <div className="gsm-about-row">
                    <span className="gsm-about-key">Status</span>
                    <span>{statusBadge()}</span>
                </div>
                {licenseStatus?.key && (
                    <div className="gsm-about-row">
                        <span className="gsm-about-key">Key</span>
                        <span className="gsm-about-val" title={licenseStatus.key}>{maskedKey(licenseStatus.key)}</span>
                    </div>
                )}
                {licenseStatus?.installedAt && (
                    <div className="gsm-about-row">
                        <span className="gsm-about-key">Activated</span>
                        <span className="gsm-about-val">{new Date(licenseStatus.installedAt).toLocaleDateString()}</span>
                    </div>
                )}
            </div>

            <div className="gsm-section">
                <div className="gsm-section-title">Enter License Key</div>
                <form onSubmit={handleActivate} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <input
                        className="gsm-license-key"
                        type="text"
                        value={keyInput}
                        onChange={e => setKeyInput(e.target.value)}
                        placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                        spellCheck={false}
                        disabled={submitting}
                        style={{ letterSpacing: '0.12em' }}
                    />
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <button type="submit" className="btn-primary btn-sm" disabled={submitting || !keyInput.trim()}>
                            {submitting ? 'Activating…' : 'Activate'}
                        </button>
                        <button type="button" className="gsm-link" onClick={openSupport}>
                            Contact support
                        </button>
                    </div>
                    {error && <div className="gsm-error">{error}</div>}
                    {success && <div className="gsm-success">License activated successfully!</div>}
                </form>
            </div>
        </div>
    );
}

// ─── Section: About ────────────────────────────────────────────────────────────
function AboutSection({ appVersion }) {
    const openExternal = (url) => {
        try { require('electron').shell.openExternal(url); } catch (_) {}
    };
    const buildDate = (() => {
        try {
            const pkg = require('../../package.json');
            return pkg.buildDate || null;
        } catch (_) { return null; }
    })();

    return (
        <div>
            <div className="gsm-section">
                <div className="gsm-section-title">Application</div>
                <div className="gsm-about-row">
                    <span className="gsm-about-key">Product</span>
                    <span className="gsm-about-val">Production AIO</span>
                </div>
                <div className="gsm-about-row">
                    <span className="gsm-about-key">Version</span>
                    <span className="gsm-about-val">v{appVersion || '—'}</span>
                </div>
                {buildDate && (
                    <div className="gsm-about-row">
                        <span className="gsm-about-key">Build date</span>
                        <span className="gsm-about-val">{buildDate}</span>
                    </div>
                )}
                <div className="gsm-about-row">
                    <span className="gsm-about-key">Platform</span>
                    <span className="gsm-about-val">{typeof process !== 'undefined' ? (process.platform + ' ' + process.arch) : '—'}</span>
                </div>
            </div>
            <div className="gsm-section">
                <div className="gsm-section-title">Resources</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 4 }}>
                    <button className="gsm-link" onClick={() => openExternal('https://productionaio.com/docs')}>
                        Documentation →
                    </button>
                    <button className="gsm-link" onClick={() => openExternal('https://productionaio.com/changelog')}>
                        Changelog →
                    </button>
                    <button className="gsm-link" onClick={() => openExternal('mailto:hello@productionaio.com')}>
                        Contact support →
                    </button>
                </div>
            </div>
        </div>
    );
}

// ─── Nav items ─────────────────────────────────────────────────────────────────
const NAV_ITEMS = [
    {
        id: 'shortcuts', label: 'Shortcuts',
        icon: <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M8 12h.01M12 12h.01M16 12h.01M7 16h10"/></svg>,
    },
    {
        id: 'interface', label: 'Interface',
        icon: <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/></svg>,
    },
    {
        id: 'connections', label: 'Connections',
        icon: <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71"/></svg>,
    },
    {
        id: 'updates', label: 'Updates',
        icon: <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>,
    },
    {
        id: 'license', label: 'License',
        icon: <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>,
    },
    {
        id: 'about', label: 'About',
        icon: <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>,
    },
];

const SECTION_TITLES = {
    shortcuts:   'Keyboard Shortcuts',
    interface:   'Interface',
    connections: 'Connections',
    updates:     'Updates',
    license:     'License',
    about:       'About',
};

// ─── Main component ────────────────────────────────────────────────────────────
function GlobalSettingsModal({
    isOpen,
    onClose,
    connectedChurch,
    bridgeStatus,
    licenseStatus,
    onCheckUpdates,
    appVersion,
    onOpenProjectSettings,
}) {
    const [activeSection, setActiveSection] = React.useState('shortcuts');
    const [shortcuts, setShortcuts] = React.useState(() => loadShortcuts());
    const [interfacePrefs, setInterfacePrefs] = React.useState(() => loadInterfacePrefs());

    // Apply prefs on mount
    React.useEffect(() => { applyInterfacePrefs(interfacePrefs); }, []);

    // Close on Escape
    React.useEffect(() => {
        if (!isOpen) return;
        const handler = (e) => { if (e.key === 'Escape') onClose(); };
        window.addEventListener('keydown', handler);
        return () => window.removeEventListener('keydown', handler);
    }, [isOpen, onClose]);

    if (!isOpen) return null;

    const handleShortcutUpdate = (id, newKey, reset = false) => {
        const next = reset ? { ...DEFAULT_SHORTCUTS } : {
            ...shortcuts,
            [id]: { ...shortcuts[id], key: newKey },
        };
        setShortcuts(next);
        saveShortcuts(next);
    };

    const handleInterfaceChange = (next) => {
        setInterfacePrefs(next);
        saveInterfacePrefs(next);
    };

    return (
        <>
            <style dangerouslySetInnerHTML={{ __html: GSM_CSS }} />
            <div className="gsm-overlay" onClick={onClose}>
                <div className="gsm-container" onClick={e => e.stopPropagation()}>
                    {/* Sidebar */}
                    <div className="gsm-sidebar">
                        <div className="gsm-sidebar-header">Settings</div>
                        {NAV_ITEMS.map(item => (
                            <button
                                key={item.id}
                                className={`gsm-nav-item${activeSection === item.id ? ' active' : ''}`}
                                onClick={() => setActiveSection(item.id)}
                            >
                                <span className="gsm-nav-icon">{item.icon}</span>
                                {item.label}
                            </button>
                        ))}
                        <div style={{ flex: 1 }} />
                        <button className="gsm-close-btn" onClick={onClose}>Close</button>
                    </div>

                    {/* Content pane */}
                    <div className="gsm-pane">
                        <div className="gsm-pane-header">
                            <span className="gsm-pane-title">{SECTION_TITLES[activeSection]}</span>
                        </div>
                        <div className="gsm-pane-body">
                            {activeSection === 'shortcuts' && (
                                <ShortcutsSection shortcuts={shortcuts} onUpdate={handleShortcutUpdate} />
                            )}
                            {activeSection === 'interface' && (
                                <InterfaceSection prefs={interfacePrefs} onChange={handleInterfaceChange} />
                            )}
                            {activeSection === 'connections' && (
                                <ConnectionsSection
                                    connectedChurch={connectedChurch}
                                    bridgeStatus={bridgeStatus}
                                    onOpenProjectSettings={() => { onClose(); onOpenProjectSettings?.(); }}
                                />
                            )}
                            {activeSection === 'updates' && (
                                <UpdatesSection appVersion={appVersion} onCheckUpdates={onCheckUpdates} />
                            )}
                            {activeSection === 'license' && (
                                <LicenseSection licenseStatus={licenseStatus} />
                            )}
                            {activeSection === 'about' && (
                                <AboutSection appVersion={appVersion} />
                            )}
                        </div>
                    </div>
                </div>
            </div>
        </>
    );
}
