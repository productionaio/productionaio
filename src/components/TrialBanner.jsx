// Banner shown above the workspace while a Clerk subscription is in trial.
// Hidden once the customer is fully on a paid plan.
function TrialBanner({ status }) {
    const ipcRenderer = window.electronAPI;
    const [dismissed, setDismissed] = React.useState(false);

    if (!status) return null;
    if (status.source !== 'clerk' || status.state !== 'trialing') return null;
    if (dismissed) return null;

    const daysLeft = status.daysRemaining != null ? ` · ${status.daysRemaining}d left` : '';

    return (
        <div className="trial-banner">
            <span className="trial-banner-text">
                {`Trial active${daysLeft} — subscribe to keep access after trial ends`}
            </span>
            <button
                className="trial-banner-action"
                onClick={() => ipcRenderer.invoke('auth:open-portal')}
            >
                Subscribe
            </button>
            <button
                className="trial-banner-dismiss"
                onClick={() => setDismissed(true)}
                title="Dismiss"
                type="button"
            >
                ×
            </button>
        </div>
    );
}
