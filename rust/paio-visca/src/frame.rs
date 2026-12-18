//! Bare VISCA frames (`8x .. FF`) for the commands ProductionAIO sends.
//!
//! Byte-for-byte parity target: what `py_backend/modules/visca_client.py`
//! (via `visca_over_ip==0.5.1`) puts on the wire today. Golden vectors in
//! `tests/golden.rs` were captured from that Python path.

use crate::brand::BrandProfile;

/// Pan/tilt drive. Signed speeds: pan negative = left, tilt negative = "down"
/// as the app labels it, 0 = stop on that axis. Magnitudes are capped at 0x18.
///
/// PARITY NOTE: direction bytes are `negative -> 01`, `positive -> 02` on BOTH
/// axes, matching `visca_over_ip` 0.5.1. Sony's spec says tilt `01` = Up and
/// `02` = Down, so the app's "up" is spec-Down on the wire. That is what ships
/// today, and the field cameras/UI are calibrated to it, so we preserve it.
/// Do not "fix" this without checking with real cameras.
pub fn pantilt(pan: i32, tilt: i32) -> Vec<u8> {
    fn dir(s: i32, neg: u8, pos: u8) -> u8 {
        match s.signum() {
            -1 => neg,
            1 => pos,
            _ => 0x03,
        }
    }
    vec![
        0x81,
        0x01,
        0x06,
        0x01,
        pan.unsigned_abs().min(0x18) as u8,
        tilt.unsigned_abs().min(0x18) as u8,
        dir(pan, 0x01, 0x02),
        dir(tilt, 0x01, 0x02),
        0xFF,
    ]
}

/// Variable zoom. Positive = tele (in), negative = wide (out), 0 = stop.
/// Speed magnitude is clamped to 0..=7.
pub fn zoom(speed: i32) -> Vec<u8> {
    let mag = speed.unsigned_abs().min(7) as u8;
    let b = match speed.signum() {
        1 => 0x20 | mag,
        -1 => 0x30 | mag,
        _ => 0x00,
    };
    vec![0x81, 0x01, 0x04, 0x07, b, 0xFF]
}

/// Variable manual focus. Positive = near, negative = far, 0 = stop.
pub fn focus(speed: i32) -> Vec<u8> {
    let mag = speed.unsigned_abs().min(7) as u8;
    let b = match speed.signum() {
        1 => 0x30 | mag,
        -1 => 0x20 | mag,
        _ => 0x00,
    };
    vec![0x81, 0x01, 0x04, 0x08, b, 0xFF]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FocusMode {
    Auto,
    Manual,
    OnePush,
}

pub fn focus_mode(mode: FocusMode) -> Vec<u8> {
    match mode {
        FocusMode::Auto => vec![0x81, 0x01, 0x04, 0x38, 0x02, 0xFF],
        FocusMode::Manual => vec![0x81, 0x01, 0x04, 0x38, 0x03, 0xFF],
        FocusMode::OnePush => vec![0x81, 0x01, 0x04, 0x18, 0x01, 0xFF],
    }
}

/// CAM_Memory Set. Preset slot is clamped to 0..=127.
pub fn preset_store(slot: u8) -> Vec<u8> {
    vec![0x81, 0x01, 0x04, 0x3F, 0x01, slot.min(127), 0xFF]
}

/// CAM_Memory Recall. Preset slot is clamped to 0..=127.
pub fn preset_recall(slot: u8) -> Vec<u8> {
    vec![0x81, 0x01, 0x04, 0x3F, 0x02, slot.min(127), 0xFF]
}

/// `IF_Clear` — sent once on connect to clear the camera's command buffer.
pub fn if_clear() -> Vec<u8> {
    vec![0x81, 0x01, 0x00, 0x01, 0xFF]
}

/// The operator-facing directions the existing `PTZ_MOVE` ZMQ command uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Stop,
    ZoomStop,
    Left,
    Right,
    Up,
    Down,
    ZoomIn,
    ZoomOut,
    /// Combined diagonal: (pan sign, tilt sign) each -1/0/1.
    PanTilt(i8, i8),
}

/// Translate an operator direction into the frame sequence the Python client
/// sends today, honouring the brand's speed ceiling.
///
/// `stop` is two frames (pan/tilt stop + zoom stop), matching current
/// behaviour.
pub fn move_frames(
    profile: &BrandProfile,
    dir: Direction,
    speed: i32,
    pan_speed: Option<i32>,
    tilt_speed: Option<i32>,
) -> Vec<Vec<u8>> {
    let pan = profile.clamp_pan_speed(pan_speed.unwrap_or(speed)) as i32;
    let tilt = profile.clamp_tilt_speed(tilt_speed.unwrap_or(speed)) as i32;
    let zoom_spd = speed.clamp(1, 7);
    match dir {
        Direction::Stop => vec![pantilt(0, 0), zoom(0)],
        Direction::ZoomStop => vec![zoom(0)],
        Direction::Left => vec![pantilt(-pan, 0)],
        Direction::Right => vec![pantilt(pan, 0)],
        Direction::Up => vec![pantilt(0, tilt)],
        Direction::Down => vec![pantilt(0, -tilt)],
        Direction::ZoomIn => vec![zoom(zoom_spd)],
        Direction::ZoomOut => vec![zoom(-zoom_spd)],
        Direction::PanTilt(ps, ts) => vec![pantilt(pan * ps as i32, tilt * ts as i32)],
    }
}

/// Focus near/far: switch to manual first (camera ignores drive in AF),
/// then drive. Speed clamped 1..=7. Mirrors `send_visca_focus_command`.
pub fn focus_drive_frames(near: bool, speed: i32) -> Vec<Vec<u8>> {
    let spd = speed.clamp(1, 7);
    vec![
        focus_mode(FocusMode::Manual),
        focus(if near { spd } else { -spd }),
    ]
}
