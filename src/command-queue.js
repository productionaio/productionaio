/* Admission policy for main.js's serial ZMQ request queue.
 *
 * Python answers one request at a time, so every queued command waits for
 * everything ahead of it. For camera motion that is wrong: a PTZ stop stuck
 * behind stale moves lets the head drift after the operator lets go. Two rules,
 * both scoped to one camera and one axis group:
 *   - a stop jumps to the front and cancels that camera's queued moves it covers;
 *   - a newer move replaces a queued, not-yet-sent move instead of piling up.
 * Cancelled requests resolve as {status:'ok', superseded:true}. Their effect was
 * overridden before reaching the camera, which is not an error worth a toast.
 * Everything else keeps plain FIFO order.
 */
(function (root) {
    const ZOOM = new Set(['zoom_in', 'zoom_out', 'zoom_stop']);

    // Which motion axes a PTZ_MOVE drives; null for anything that isn't motion.
    function motionAxes(req) {
        if (!req || req.type !== 'PTZ_MOVE' || !req.data) return null;
        const dir = String(req.data.direction || '').toLowerCase();
        if (!dir) return null;
        if (dir === 'stop') return { camera: req.data.camera_id, axes: ['pantilt', 'zoom'], stop: true };
        if (dir === 'zoom_stop') return { camera: req.data.camera_id, axes: ['zoom'], stop: true };
        return { camera: req.data.camera_id, axes: [ZOOM.has(dir) ? 'zoom' : 'pantilt'], stop: false };
    }

    function covers(stopOrMove, queued) {
        return queued && queued.camera === stopOrMove.camera &&
            queued.axes.every(a => stopOrMove.axes.includes(a));
    }

    // Insert `req` into `queue` (mutated). Returns the requests it superseded,
    // which the caller must resolve.
    function enqueue(queue, req) {
        const m = motionAxes(req);
        if (!m) { queue.push(req); return []; }
        const superseded = [];
        for (let i = queue.length - 1; i >= 0; i--) {
            const q = motionAxes(queue[i]);
            // A queued move is dropped by a stop covering it, or by a newer
            // move on the same axis. A queued stop is never dropped by a move.
            if (covers(m, q) && (m.stop || !q.stop)) superseded.push(...queue.splice(i, 1));
        }
        if (m.stop) {
            // Ahead of other cameras' motion too; behind earlier stops (FIFO among stops).
            let at = 0;
            while (at < queue.length && motionAxes(queue[at])?.stop) at++;
            queue.splice(at, 0, req);
        } else {
            queue.push(req);
        }
        return superseded.reverse();
    }

    const api = { enqueue, motionAxes };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.PaioCommandQueue = api;
})(typeof window === 'object' ? window : globalThis);
