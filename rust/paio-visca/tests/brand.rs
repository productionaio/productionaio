//! Port of `py_backend/tests/test_visca_brands.py`, plus packet/transport
//! tests. Vectors come from Datavideo Rev 2.7 and the Datavideo Q-SYS module.

use paio_visca::brand::{Brand, DATAVIDEO_DVIP_ONLY_MODELS, DATAVIDEO_VISCA_MODELS};
use paio_visca::packet::{self, Reply};
use paio_visca::ViscaUdp;
use std::net::UdpSocket;
use std::time::Duration;

fn hexf(f: &[u8]) -> String {
    f.iter()
        .map(|b| format!("{:02X}", b))
        .collect::<Vec<_>>()
        .join(" ")
}

// ── normalization ──────────────────────────────────────────────────────
#[test]
fn known_tags_round_trip() {
    for b in Brand::ALL {
        assert_eq!(Brand::normalize(Some(b.as_str())), b);
    }
}

#[test]
fn absent_brand_is_generic() {
    for s in [None, Some(""), Some("   ")] {
        assert_eq!(Brand::normalize(s), Brand::Generic);
    }
}

#[test]
fn unknown_brand_falls_back() {
    assert_eq!(Brand::normalize(Some("Canon")), Brand::Generic);
    assert_eq!(Brand::normalize(Some("{{corrupt}}")), Brand::Generic);
}

#[test]
fn case_and_spelling_variants() {
    assert_eq!(Brand::normalize(Some("DataVideo")), Brand::Datavideo);
    assert_eq!(Brand::normalize(Some(" Data-Video ")), Brand::Datavideo);
    assert_eq!(Brand::normalize(Some("PTZ Optics")), Brand::PtzOptics);
}

// ── speed clamp ────────────────────────────────────────────────────────
#[test]
fn datavideo_ceiling_is_18() {
    let dv = Brand::Datavideo.profile();
    for r in [19, 20, 24, 100] {
        assert_eq!(dv.clamp_pan_speed(r), 18);
        assert_eq!(dv.clamp_tilt_speed(r), 18);
    }
    for r in 1..=18 {
        assert_eq!(dv.clamp_pan_speed(r), r as u8);
    }
    assert_eq!(dv.clamp_pan_speed(0), 1);
    assert_eq!(dv.clamp_pan_speed(-5), 1);
}

#[test]
fn other_brands_keep_24() {
    for b in [
        Brand::Generic,
        Brand::PtzOptics,
        Brand::BirdDog,
        Brand::Fomako,
    ] {
        assert_eq!(b.profile().clamp_pan_speed(24), 24);
        assert_eq!(b.profile().clamp_tilt_speed(24), 24);
    }
    assert_eq!(
        Brand::normalize(Some("datvideo"))
            .profile()
            .clamp_pan_speed(24),
        24
    );
}

// ── tracking / preset speed ───────────────────────────────────────────
#[test]
fn tracking_vectors() {
    let dv = Brand::Datavideo.profile();
    assert_eq!(hexf(&dv.tracking_frame(true).unwrap()), "81 0A 11 54 02 FF");
    assert_eq!(
        hexf(&dv.tracking_frame(false).unwrap()),
        "81 0A 11 54 03 FF"
    );
    let g = Brand::Generic.profile();
    assert_eq!(
        hexf(&g.tracking_frame(true).unwrap()),
        "81 01 04 3F 01 01 FF"
    );
    assert_eq!(
        hexf(&g.tracking_frame(false).unwrap()),
        "81 01 04 3F 01 00 FF"
    );
}

#[test]
fn preset_speed_vectors() {
    assert_eq!(
        hexf(&Brand::Generic.profile().preset_speed_frame(0x0C).unwrap()),
        "81 01 06 24 0C FF"
    );
    assert_eq!(
        hexf(&Brand::Datavideo.profile().preset_speed_frame(0x0C).unwrap()),
        "81 01 7E 01 0B 7D 0C FF"
    );
    assert_eq!(
        hexf(&Brand::Datavideo.profile().preset_speed_frame(24).unwrap()),
        "81 01 7E 01 0B 7D 12 FF"
    );
    for b in Brand::ALL {
        let f = b.profile().preset_speed_frame(8).unwrap();
        assert_ne!(&f[..4], &[0x81, 0x01, 0x06, 0x01], "{:?}", b);
    }
}

#[test]
fn datavideo_tracking_options() {
    let dv = Brand::Datavideo.profile();
    let t = |o, v| hexf(&dv.tracking_option_frame(o, v).unwrap());
    assert_eq!(t("speed", "slow"), "81 0A 0F 01 05 02 FF");
    assert_eq!(t("speed", "mid"), "81 0A 0F 01 05 01 FF");
    assert_eq!(t("speed", "fast"), "81 0A 0F 01 05 00 FF");
    assert_eq!(t("framing", "full"), "81 0A 0F 01 00 00 FF");
    assert_eq!(t("framing", "half"), "81 0A 0F 01 00 01 FF");
    assert_eq!(t("framing", "closeup"), "81 0A 0F 01 00 02 FF");
    assert_eq!(t("placement", "left"), "81 0A 0F 01 07 00 FF");
    assert_eq!(t("placement", "center"), "81 0A 0F 01 07 01 FF");
    assert_eq!(t("placement", "right"), "81 0A 0F 01 07 02 FF");
    assert_eq!(t("select", "prev"), "81 0A 11 A3 02 FF");
    assert_eq!(t("select", "next"), "81 0A 11 A3 03 FF");
    assert_eq!(t("select", "confirm"), "81 0A 11 A3 04 FF");
    assert_eq!(t("placement", "centre"), t("placement", "center"));
    assert_eq!(t("framing", "close_up"), t("framing", "closeup"));
    assert!(dv.tracking_option_frame("speed", "turbo").is_none());
    assert!(dv.tracking_option_frame("nonsense", "slow").is_none());
}

#[test]
fn other_brands_expose_no_tracking_options() {
    for b in [
        Brand::Generic,
        Brand::PtzOptics,
        Brand::BirdDog,
        Brand::Fomako,
    ] {
        assert!(b.profile().tracking_options().is_empty());
        assert!(b.profile().tracking_option_frame("speed", "slow").is_none());
    }
}

#[test]
fn datavideo_model_tables() {
    for m in DATAVIDEO_DVIP_ONLY_MODELS {
        assert!(!DATAVIDEO_VISCA_MODELS.contains(m));
    }
    for m in ["PTC-145", "PTC-285", "PTC-305", "PTC-325"] {
        assert!(DATAVIDEO_VISCA_MODELS.contains(&m));
    }
}

// ── packet decode ─────────────────────────────────────────────────────
#[test]
fn decode_ack_completion_error() {
    let ack = packet::encode(packet::PAYLOAD_REPLY, 7, &[0x90, 0x41, 0xFF]);
    assert_eq!(
        packet::decode_reply(&ack).unwrap(),
        Reply::Ack { seq: 7, socket: 1 }
    );
    let done = packet::encode(packet::PAYLOAD_REPLY, 7, &[0x90, 0x51, 0xFF]);
    assert!(matches!(
        packet::decode_reply(&done).unwrap(),
        Reply::Completion {
            seq: 7,
            socket: 1,
            ..
        }
    ));
    let err = packet::encode(packet::PAYLOAD_REPLY, 8, &[0x90, 0x60, 0x02, 0xFF]);
    assert_eq!(
        packet::decode_reply(&err).unwrap(),
        Reply::Error {
            seq: 8,
            socket: 0,
            code: 0x02
        }
    );
    assert!(packet::decode_reply(&[0x01, 0x11]).is_err());
}

// ── transport: loopback fake camera ──────────────────────────────────
#[test]
fn transport_sends_handshake_then_commands_without_blocking() {
    let cam = UdpSocket::bind("127.0.0.1:0").unwrap();
    cam.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let mut v = ViscaUdp::connect(cam.local_addr().unwrap()).unwrap();

    let mut buf = [0u8; 64];
    let mut recv = || {
        let (n, from) = cam.recv_from(&mut buf).unwrap();
        (buf[..n].to_vec(), from)
    };
    let (reset, from) = recv();
    assert_eq!(reset, packet::encode_sequence_reset());
    let (clear, _) = recv();
    assert_eq!(
        clear,
        packet::encode_command(2, &paio_visca::frame::if_clear())
    );

    // No camera reply was sent; send() must still return immediately.
    let t0 = std::time::Instant::now();
    let seq = v.send(&paio_visca::frame::zoom(0)).unwrap();
    assert!(t0.elapsed() < Duration::from_millis(20));
    assert_eq!(seq, 3);
    let (z, _) = recv();
    assert_eq!(z, packet::encode_command(3, &paio_visca::frame::zoom(0)));

    // Camera acks; poll drains it.
    cam.send_to(
        &packet::encode(packet::PAYLOAD_REPLY, 3, &[0x90, 0x41, 0xFF]),
        from,
    )
    .unwrap();
    std::thread::sleep(Duration::from_millis(50));
    let replies = v.poll_replies().unwrap();
    assert_eq!(replies, vec![Reply::Ack { seq: 3, socket: 1 }]);
    assert!(v.poll_replies().unwrap().is_empty());
}
