//! Golden wire vectors captured from the shipping Python backend
//! (`py_backend/modules/visca_client.py` + `visca_over_ip==0.5.1`) by driving
//! it against a fake UDP socket. Each entry is the full VISCA-over-IP datagram
//! sequence, starting from sequence number 2 (first command after a reset).
//!
//! If one of these fails, the Rust port puts different bytes on the wire than
//! the app that operators use today. Fix the port, not the vector.

use paio_visca::brand::Brand;
use paio_visca::frame::{self, move_frames, Direction};
use paio_visca::packet::{self, Sequence};

fn wire(frames: Vec<Vec<u8>>) -> Vec<String> {
    let mut seq = Sequence::new();
    frames
        .iter()
        .map(|f| hex(&packet::encode_command(seq.advance(), f)))
        .collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{:02x}", x)).collect()
}

#[test]
fn generic_left16() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::Left, 5, Some(16), None)),
        vec!["01000009000000028101060110000103ff"]
    );
}

#[test]
fn generic_right24() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::Right, 5, Some(24), None)),
        vec!["01000009000000028101060118000203ff"]
    );
}

#[test]
fn generic_up10() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::Up, 5, None, Some(10))),
        vec!["010000090000000281010601000a0302ff"]
    );
}

#[test]
fn generic_down10() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::Down, 5, None, Some(10))),
        vec!["010000090000000281010601000a0301ff"]
    );
}

#[test]
fn generic_diag() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(
            &p,
            Direction::PanTilt(-1, 1),
            5,
            Some(20),
            Some(5)
        )),
        vec!["01000009000000028101060114050102ff"]
    );
}

#[test]
fn generic_stop() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::Stop, 5, None, None)),
        vec![
            "01000009000000028101060100000303ff",
            "01000006000000038101040700ff"
        ]
    );
}

#[test]
fn generic_zoomin() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::ZoomIn, 9, None, None)),
        vec!["01000006000000028101040727ff"]
    );
}

#[test]
fn generic_zoomout3() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::ZoomOut, 3, None, None)),
        vec!["01000006000000028101040733ff"]
    );
}

#[test]
fn generic_zoomstop() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::ZoomStop, 5, None, None)),
        vec!["01000006000000028101040700ff"]
    );
}

#[test]
fn generic_store5() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![frame::preset_store(5)]),
        vec!["01000007000000028101043f0105ff"]
    );
}

#[test]
fn generic_recall5() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![frame::preset_recall(5)]),
        vec!["01000007000000028101043f0205ff"]
    );
}

#[test]
fn generic_presetspeed30() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![p.preset_speed_frame(30).unwrap()]),
        vec!["01000006000000028101062418ff"]
    );
}

#[test]
fn generic_focusnear() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(frame::focus_drive_frames(true, 3)),
        vec![
            "01000006000000028101043803ff",
            "01000006000000038101040833ff"
        ]
    );
}

#[test]
fn generic_focusfar() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(frame::focus_drive_frames(false, 9)),
        vec![
            "01000006000000028101043803ff",
            "01000006000000038101040827ff"
        ]
    );
}

#[test]
fn generic_focusstop() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![frame::focus(0)]),
        vec!["01000006000000028101040800ff"]
    );
}

#[test]
fn generic_af() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![frame::focus_mode(frame::FocusMode::Auto)]),
        vec!["01000006000000028101043802ff"]
    );
}

#[test]
fn generic_onepush() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![frame::focus_mode(frame::FocusMode::OnePush)]),
        vec!["01000006000000028101041801ff"]
    );
}

#[test]
fn generic_track_on() {
    let p = Brand::Generic.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![p.tracking_frame(true).unwrap()]),
        vec!["01000007000000028101043f0101ff"]
    );
}

#[test]
fn datavideo_left16() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::Left, 5, Some(16), None)),
        vec!["01000009000000028101060110000103ff"]
    );
}

#[test]
fn datavideo_right24() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::Right, 5, Some(24), None)),
        vec!["01000009000000028101060112000203ff"]
    );
}

#[test]
fn datavideo_up10() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::Up, 5, None, Some(10))),
        vec!["010000090000000281010601000a0302ff"]
    );
}

#[test]
fn datavideo_down10() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::Down, 5, None, Some(10))),
        vec!["010000090000000281010601000a0301ff"]
    );
}

#[test]
fn datavideo_diag() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(
            &p,
            Direction::PanTilt(-1, 1),
            5,
            Some(20),
            Some(5)
        )),
        vec!["01000009000000028101060112050102ff"]
    );
}

#[test]
fn datavideo_stop() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::Stop, 5, None, None)),
        vec![
            "01000009000000028101060100000303ff",
            "01000006000000038101040700ff"
        ]
    );
}

#[test]
fn datavideo_zoomin() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::ZoomIn, 9, None, None)),
        vec!["01000006000000028101040727ff"]
    );
}

#[test]
fn datavideo_zoomout3() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::ZoomOut, 3, None, None)),
        vec!["01000006000000028101040733ff"]
    );
}

#[test]
fn datavideo_zoomstop() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(move_frames(&p, Direction::ZoomStop, 5, None, None)),
        vec!["01000006000000028101040700ff"]
    );
}

#[test]
fn datavideo_store5() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![frame::preset_store(5)]),
        vec!["01000007000000028101043f0105ff"]
    );
}

#[test]
fn datavideo_recall5() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![frame::preset_recall(5)]),
        vec!["01000007000000028101043f0205ff"]
    );
}

#[test]
fn datavideo_presetspeed30() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![p.preset_speed_frame(30).unwrap()]),
        vec!["010000080000000281017e010b7d12ff"]
    );
}

#[test]
fn datavideo_focusnear() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(frame::focus_drive_frames(true, 3)),
        vec![
            "01000006000000028101043803ff",
            "01000006000000038101040833ff"
        ]
    );
}

#[test]
fn datavideo_focusfar() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(frame::focus_drive_frames(false, 9)),
        vec![
            "01000006000000028101043803ff",
            "01000006000000038101040827ff"
        ]
    );
}

#[test]
fn datavideo_focusstop() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![frame::focus(0)]),
        vec!["01000006000000028101040800ff"]
    );
}

#[test]
fn datavideo_af() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![frame::focus_mode(frame::FocusMode::Auto)]),
        vec!["01000006000000028101043802ff"]
    );
}

#[test]
fn datavideo_onepush() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![frame::focus_mode(frame::FocusMode::OnePush)]),
        vec!["01000006000000028101041801ff"]
    );
}

#[test]
fn datavideo_track_on() {
    let p = Brand::Datavideo.profile();
    let _ = &p;
    assert_eq!(
        wire(vec![p.tracking_frame(true).unwrap()]),
        vec!["0100000600000002810a115402ff"]
    );
}

#[test]
fn connect_handshake() {
    let mut seq = Sequence::new();
    seq.reset();
    let got = vec![
        hex(&packet::encode_sequence_reset()),
        hex(&packet::encode_command(seq.advance(), &frame::if_clear())),
    ];
    assert_eq!(
        got,
        vec!["020000010000000101", "010000050000000281010001ff"]
    );
}
