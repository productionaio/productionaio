//! Admission policy for the serial backend request queue (port of the old
//! `src/command-queue.js`).
//!
//! Python answers one request at a time, so every queued command waits for
//! everything ahead of it. For camera motion that is wrong: a PTZ stop stuck
//! behind stale moves lets the head drift after the operator lets go. Two
//! rules, both scoped to one camera and one axis group:
//!   - a stop jumps to the front and cancels that camera's queued moves it covers;
//!   - a newer move replaces a queued, not-yet-sent move instead of piling up.
//!
//! Cancelled requests are handed back to the caller, which resolves them as
//! `{status:'ok', superseded:true}`: their effect was overridden before
//! reaching the camera, which is not an error worth a toast. Everything else
//! keeps plain FIFO order.

use std::collections::VecDeque;

use serde_json::Value;

/// Anything the queue can order: a backend command type plus its JSON data.
pub trait Command {
    fn kind(&self) -> &str;
    fn data(&self) -> &Value;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Axis {
    PanTilt,
    Zoom,
}

#[derive(Debug)]
struct Motion<'a> {
    camera: Option<&'a Value>,
    axes: &'static [Axis],
    stop: bool,
}

const BOTH: &[Axis] = &[Axis::PanTilt, Axis::Zoom];
const ZOOM: &[Axis] = &[Axis::Zoom];
const PAN_TILT: &[Axis] = &[Axis::PanTilt];

/// `String(direction || '').toLowerCase()` from the JS original.
fn direction(data: &Value) -> String {
    match data.get("direction") {
        Some(Value::String(s)) => s.to_lowercase(),
        Some(Value::Bool(true)) => "true".into(),
        Some(Value::Number(n)) if n.as_f64() != Some(0.0) => n.to_string(),
        _ => String::new(),
    }
}

/// Which motion axes a PTZ_MOVE drives; `None` for anything that isn't motion.
fn motion_axes<C: Command>(req: &C) -> Option<Motion<'_>> {
    if req.kind() != "PTZ_MOVE" || !req.data().is_object() {
        return None;
    }
    let dir = direction(req.data());
    if dir.is_empty() {
        return None;
    }
    let camera = req.data().get("camera_id");
    let (axes, stop) = match dir.as_str() {
        "stop" => (BOTH, true),
        "zoom_stop" => (ZOOM, true),
        "zoom_in" | "zoom_out" => (ZOOM, false),
        _ => (PAN_TILT, false),
    };
    Some(Motion { camera, axes, stop })
}

fn same_camera(a: Option<&Value>, b: Option<&Value>) -> bool {
    // JS compared with ===, so a missing camera_id matches another missing one.
    a.unwrap_or(&Value::Null) == b.unwrap_or(&Value::Null)
}

fn covers(by: &Motion<'_>, queued: &Motion<'_>) -> bool {
    same_camera(by.camera, queued.camera) && queued.axes.iter().all(|a| by.axes.contains(a))
}

/// Insert `req` into `queue`. Returns the requests it superseded, oldest first;
/// the caller must resolve them.
pub fn enqueue<C: Command>(queue: &mut VecDeque<C>, req: C) -> Vec<C> {
    let (is_motion, is_stop) = match motion_axes(&req) {
        None => {
            queue.push_back(req);
            return Vec::new();
        }
        Some(m) => (true, m.stop),
    };
    debug_assert!(is_motion);

    let mut superseded = Vec::new();
    let mut i = queue.len();
    while i > 0 {
        i -= 1;
        let drop_it = {
            let m = motion_axes(&req).expect("checked above");
            match motion_axes(&queue[i]) {
                // A queued move is dropped by a stop covering it, or by a newer
                // move on the same axis. A queued stop is never dropped by a move.
                Some(q) => covers(&m, &q) && (m.stop || !q.stop),
                None => false,
            }
        };
        if drop_it {
            superseded.push(queue.remove(i).expect("index in range"));
        }
    }

    if is_stop {
        // Ahead of other cameras' motion too; behind earlier stops (FIFO among stops).
        let at = queue
            .iter()
            .position(|q| !motion_axes(q).is_some_and(|m| m.stop))
            .unwrap_or(queue.len());
        queue.insert(at, req);
    } else {
        queue.push_back(req);
    }
    superseded.reverse();
    superseded
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[derive(Debug, Clone)]
    struct Req(String, Value);
    impl Command for Req {
        fn kind(&self) -> &str {
            &self.0
        }
        fn data(&self) -> &Value {
            &self.1
        }
    }

    fn mv(cam: &str, dir: &str) -> Req {
        Req(
            "PTZ_MOVE".into(),
            json!({"camera_id": cam, "direction": dir}),
        )
    }
    fn mv_speed(cam: &str, dir: &str, speed: u32) -> Req {
        Req(
            "PTZ_MOVE".into(),
            json!({"camera_id": cam, "direction": dir, "speed": speed}),
        )
    }
    fn other(t: &str) -> Req {
        Req(t.into(), json!({}))
    }
    fn labels<'a>(q: impl IntoIterator<Item = &'a Req>) -> Vec<String> {
        q.into_iter()
            .map(|r| {
                if r.0 == "PTZ_MOVE" {
                    format!(
                        "{}:{}",
                        r.1["camera_id"].as_str().unwrap(),
                        r.1["direction"].as_str().unwrap()
                    )
                } else {
                    r.0.clone()
                }
            })
            .collect()
    }

    #[test]
    fn non_motion_commands_keep_fifo_order() {
        let mut q = VecDeque::new();
        for t in ["A", "B", "C"] {
            assert!(enqueue(&mut q, other(t)).is_empty());
        }
        assert_eq!(labels(&q), ["A", "B", "C"]);
    }

    #[test]
    fn a_held_stick_collapses_to_the_newest_move() {
        let mut q = VecDeque::from([other("PING")]);
        for i in 0..60 {
            enqueue(&mut q, mv_speed("cam1", "left", 1 + (i % 5)));
        }
        assert_eq!(q.len(), 2);
        assert_eq!(q[1].1["speed"], 1 + (59 % 5));
    }

    #[test]
    fn stop_jumps_ahead_and_cancels_that_cameras_moves() {
        let mut q = VecDeque::from([
            other("PING_DEVICES"),
            mv("cam1", "left"),
            mv("cam2", "up"),
            other("ATEM_CUT"),
        ]);
        let gone = enqueue(&mut q, mv("cam1", "stop"));
        assert_eq!(labels(&gone), ["cam1:left"]);
        assert_eq!(
            labels(&q),
            ["cam1:stop", "PING_DEVICES", "cam2:up", "ATEM_CUT"]
        );
    }

    #[test]
    fn full_stop_cancels_zoom_and_zoom_stop_leaves_pan_tilt() {
        let mut q = VecDeque::from([mv("cam1", "pantilt"), mv("cam1", "zoom_in")]);
        assert_eq!(
            labels(&enqueue(&mut q, mv("cam1", "zoom_stop"))),
            ["cam1:zoom_in"]
        );
        assert_eq!(labels(&q), ["cam1:zoom_stop", "cam1:pantilt"]);
        // zoom_stop is a narrower stop, so the full stop replaces it as well
        assert_eq!(
            labels(&enqueue(&mut q, mv("cam1", "stop"))),
            ["cam1:zoom_stop", "cam1:pantilt"]
        );
        assert_eq!(labels(&q), ["cam1:stop"]);
    }

    #[test]
    fn a_move_never_cancels_a_queued_stop() {
        let mut q = VecDeque::new();
        enqueue(&mut q, mv("cam1", "stop"));
        assert!(enqueue(&mut q, mv("cam1", "right")).is_empty());
        assert_eq!(labels(&q), ["cam1:stop", "cam1:right"]);
    }

    #[test]
    fn stops_for_different_cameras_stay_fifo() {
        let mut q = VecDeque::from([mv("cam1", "left"), mv("cam2", "left")]);
        enqueue(&mut q, mv("cam1", "stop"));
        enqueue(&mut q, mv("cam2", "stop"));
        assert_eq!(labels(&q), ["cam1:stop", "cam2:stop"]);
    }

    #[test]
    fn direction_is_case_insensitive_and_empty_is_not_motion() {
        let mut q = VecDeque::from([mv("cam1", "left")]);
        assert_eq!(enqueue(&mut q, mv("cam1", "STOP")).len(), 1);
        let mut q = VecDeque::from([mv("cam1", "left")]);
        assert!(enqueue(&mut q, mv("cam1", "")).is_empty());
        assert_eq!(q.len(), 2);
    }
}
