// Subtle banner shown above the workspace while the user is on a trial or
// hasn't fully completed onboarding. Two flavors:
//   - Legacy 30-day local trial (status.source === 'license', state === 'trial')
//     → shows day countdown + inline license-key activation
//   - Clerk subscription trial (status.source === 'clerk', state === 'trialing')
//     → shows "Trial active" + "Manage subscription" link to pricing page
// Hidden once the customer is fully on a paid plan or has activated a key.
function TrialBanner({ status, onActivated }) {
    const { ipcRenderer, shell } = require('electron');
    const [showInput, setShowInput] = React.useState(false);
    const [key, setKey] = React.useState('');
    const [submitting, setSubmitting] = React.useState(false);
    const [error, setError] = React.useState(null);

    if (!status) return null;

    // ── Clerk subscription trial ─────────────────────────────────────────
    if (status.source === 'clerk' && status.state === 'trialing') {
        return (
            <div className="trial-banner">
                <span className="trial-banner-text">
                    Trial active — subscribe to continue after trial ends
                </span>
                <button
                    className="trial-banner-action"
                    onClick={() => ipcRenderer.invoke('auth:open-pricing')}
                >
                    Manage subscription
                </button>
            </div>
        );
    }

    // ── Legacy 30-day trial (license-key path) ───────────────────────────
    if (status.source !== 'license' || status.state !== 'trial') return null;

    const handleActivate = async (e) => {
        e.preventDefault();
        if (!key.trim()) return;
        setSubmitting(true);
        setError(null);
        try {
            const result = await ipcRenderer.invoke('license:activate', key.trim());
            if (result && result.ok) {
                setKey('');
                setShowInput(false);
                if (onActivated) onActivated();
            } else {
                setError((result && result.error) || 'Could not activate license.');
            }
        } catch (err) {
            setError(err && err.message ? err.message : String(err));
        } finally {
            setSubmitting(false);
        }
    };

    const days = status.daysRemaining;
    const dayLabel = days === 1 ? '1 day' : `${days} days`;

    return (
        <div className="trial-banner">
            <span className="trial-banner-text">
                Trial — {dayLabel} remaining
            </span>
            {showInput ? (
                <form className="trial-banner-form" onSubmit={handleActivate}>
                    <input
                        type="text"
                        value={key}
                        onChange={(e) => setKey(e.target.value)}
                        placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                        spellCheck={false}
                        autoFocus
                        disabled={submitting}
                    />
                    <button type="submit" disabled={submitting || !key.trim()}>
                        {submitting ? 'Validating…' : 'Activate'}
                    </button>
                    <button
                        type="button"
                        className="trial-banner-cancel"
                        onClick={() => { setShowInput(false); setError(null); setKey(''); }}
                        disabled={submitting}
                    >
                        ×
                    </button>
                    {error && <span className="trial-banner-error">{error}</span>}
                </form>
            ) : (
                <>
                    <button
                        className="trial-banner-action"
                        onClick={() => setShowInput(true)}
                    >
                        Enter license key
                    </button>
                    <button
                        className="trial-banner-action trial-banner-action-secondary"
                        onClick={() => shell.openExternal(
                            'mailto:hello@productionaio.com?subject=Production%20AIO%20License%20Inquiry'
                        )}
                    >
                        Contact us
                    </button>
                </>
            )}
        </div>
    );
}
