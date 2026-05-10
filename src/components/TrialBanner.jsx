function TrialBanner({ status }) {
    const { shell } = require('electron');

    if (!status || status.state !== 'trial') return null;

    const days = status.daysRemaining;
    const dayLabel = days === 1 ? '1 day' : `${days} days`;

    return (
        <div className="trial-banner">
            <span className="trial-banner-text">
                Trial — {dayLabel} remaining
            </span>
            <button
                className="trial-banner-action"
                onClick={() => shell.openExternal('https://app.productionaio.com/portal.html')}
            >
                Manage subscription →
            </button>
        </div>
    );
}
