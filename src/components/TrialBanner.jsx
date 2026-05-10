// Banner shown above the workspace while a Clerk subscription is in trial.
// Hidden once the customer is fully on a paid plan.
function TrialBanner({ status }) {
    const { ipcRenderer } = require('electron');

    if (!status) return null;
    if (status.source !== 'clerk' || status.state !== 'trialing') return null;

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
