/**
 * Toast Notification System for Production AIO
 *
 * Usage from any component:
 *   window.showToast({ type: 'success', title: 'Saved', message: 'Project saved successfully' });
 *   window.showToast({ type: 'error', title: 'Connection Failed', message: 'Check your mixer IP' });
 *   window.showToast({ type: 'warning', title: 'Mixer Offline', message: 'Audio mixer did not respond' });
 *   window.showToast({ type: 'info', message: 'Connecting to relay...' });
 */

// ─── Toast Container ────────────────────────────────────────────────
// Mount once in App.jsx: <ToastContainer />
function ToastContainer() {
    const [toasts, setToasts] = React.useState([]);
    const timersRef = React.useRef({});

    const removeToast = React.useCallback((id) => {
        if (timersRef.current[id]) {
            clearTimeout(timersRef.current[id]);
            delete timersRef.current[id];
        }
        setToasts(prev => prev.filter(t => t.id !== id));
    }, []);

    const addToast = React.useCallback((toast) => {
        const id = Date.now() + Math.random();
        const duration = toast.duration || (toast.type === 'error' ? 6000 : toast.type === 'warning' ? 5000 : 3500);

        setToasts(prev => {
            // Deduplicate: if same title+message exists, don't add again
            const isDupe = prev.some(t => t.title === toast.title && t.message === toast.message && Date.now() - t._ts < 1000);
            if (isDupe) return prev;
            // Cap at 5 visible toasts
            const trimmed = prev.length >= 5 ? prev.slice(1) : prev;
            return [...trimmed, { ...toast, id, _ts: Date.now() }];
        });

        timersRef.current[id] = setTimeout(() => removeToast(id), duration);
    }, [removeToast]);

    // Expose global API
    React.useEffect(() => {
        window.showToast = addToast;
        return () => { delete window.showToast; };
    }, [addToast]);

    if (toasts.length === 0) return null;

    return React.createElement('div', { className: 'toast-container' },
        toasts.map(toast =>
            React.createElement('div', {
                key: toast.id,
                className: `toast toast-${toast.type || 'info'}`,
                onClick: () => removeToast(toast.id),
            },
                React.createElement('div', { className: 'toast-icon' },
                    toast.type === 'success' ? '✓' :
                    toast.type === 'error' ? '✕' :
                    toast.type === 'warning' ? '!' : 'i'
                ),
                React.createElement('div', { className: 'toast-content' },
                    toast.title && React.createElement('div', { className: 'toast-title' }, toast.title),
                    toast.message && React.createElement('div', { className: 'toast-message' }, toast.message)
                ),
                React.createElement('button', {
                    className: 'toast-dismiss',
                    onClick: (e) => { e.stopPropagation(); removeToast(toast.id); }
                }, '×')
            )
        )
    );
}

// Convenience helpers (available after ToastContainer mounts)
function toast(message, type = 'info') {
    if (window.showToast) {
        if (typeof message === 'string') {
            window.showToast({ type, message });
        } else {
            window.showToast({ type, ...message });
        }
    }
}

toast.success = (title, message) => toast({ title, message }, 'success');
toast.error = (title, message) => toast({ title, message }, 'error');
toast.warning = (title, message) => toast({ title, message }, 'warning');
toast.info = (title, message) => toast({ title, message }, 'info');
