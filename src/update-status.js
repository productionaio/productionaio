/* Shared update status copy; raw updater diagnostics stay in the main-process log. */
(function (root) {
    const notices = {
        BETA_FEED_UNAVAILABLE: { type: 'info', title: 'Beta updates unavailable', message: 'Automatic beta updates are not available yet. Download beta builds from Releases.', quietStartup: true },
        UPDATE_SIGNATURE: { type: 'error', title: 'Update could not be verified', message: 'The update signature could not be verified. Download a fresh copy from Releases.' },
        UPDATE_UNAVAILABLE: { type: 'warning', title: 'Could not check for updates', message: 'The update service is unavailable. Try again later; you can keep using the app.' },
    };
    function parseVersion(value) {
        const m = String(value || '').match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
        return m ? { numbers: m.slice(1, 4).map(Number), pre: m[4] ? m[4].split('.') : [] } : null;
    }
    function isNewerVersion(a, b) {
        const av = parseVersion(a), bv = parseVersion(b);
        if (!av || !bv) return false;
        for (let i = 0; i < 3; i++) if (av.numbers[i] !== bv.numbers[i]) return av.numbers[i] > bv.numbers[i];
        if (!av.pre.length || !bv.pre.length) return !av.pre.length && !!bv.pre.length;
        for (let i = 0; i < Math.max(av.pre.length, bv.pre.length); i++) {
            const x = av.pre[i], y = bv.pre[i];
            if (x === y) continue;
            if (x === undefined || y === undefined) return y === undefined;
            const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
            if (xn && yn) return Number(x) > Number(y);
            if (xn !== yn) return !xn;
            return x > y;
        }
        return false;
    }
    function feedName(version, platform) {
        const pre = parseVersion(version)?.pre[0];
        const channel = ['beta', 'alpha', 'rc'].includes(pre) ? pre : 'latest';
        return channel + (platform === 'darwin' ? '-mac' : '') + '.yml';
    }
    function failure(error, version) {
        const message = String(error?.message || '');
        let code = Object.hasOwn(notices, error?.code || '') ? error.code : 'UPDATE_UNAVAILABLE';
        if (/code requirement|signature/i.test(message)) code = 'UPDATE_SIGNATURE';
        else if (parseVersion(version)?.pre.length &&
            (error?.statusCode === 404 || /\b404\b/.test(message)) &&
            /(?:beta|alpha|rc)(?:-mac)?\.yml/.test(message)) code = 'BETA_FEED_UNAVAILABLE';
        return { status: 'error', code, ...notices[code] };
    }
    function resultNotice(result) {
        if (result?.status === 'update-available') return { type: 'success', title: 'Update available', message: `v${result.version} is ready to download` };
        if (result?.status === 'up-to-date') return { type: 'info', title: 'Up to date', message: `v${result.currentVersion} is the latest version` };
        return failure(result);
    }
    const api = { parseVersion, isNewerVersion, feedName, failure, resultNotice };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.PaioUpdates = api;
})(typeof window === 'object' ? window : globalThis);
