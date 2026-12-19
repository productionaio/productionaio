//! Per-brand VISCA dialects — port of `py_backend/modules/visca_brands.py`.
//!
//! Holds no sockets and no state: it maps a brand tag to frames and limits.
//! The brand tag strings are an on-disk contract (saved profiles in
//! `config.json`), so they must stay byte-identical to the Python module.

/// Known brand tags. `as_str()` is the stable on-disk spelling.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Brand {
    Generic,
    PtzOptics,
    BirdDog,
    Fomako,
    Datavideo,
}

impl Brand {
    /// Render order for the brand picker: generic first, the safe default.
    pub const ALL: [Brand; 5] = [
        Brand::Generic,
        Brand::PtzOptics,
        Brand::BirdDog,
        Brand::Fomako,
        Brand::Datavideo,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Brand::Generic => "generic",
            Brand::PtzOptics => "ptzoptics",
            Brand::BirdDog => "birddog",
            Brand::Fomako => "fomako",
            Brand::Datavideo => "datavideo",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Brand::Generic => "Generic VISCA",
            Brand::PtzOptics => "PTZOptics",
            Brand::BirdDog => "BirdDog",
            Brand::Fomako => "Fomako",
            Brand::Datavideo => "Datavideo",
        }
    }

    /// Coerce any stored/user-supplied brand value to a known tag.
    /// Absent, blank or unrecognised values become `Generic` — never an error,
    /// which keeps pre-brand workspaces behaving exactly as before.
    pub fn normalize(raw: Option<&str>) -> Brand {
        let key = match raw {
            Some(s) => s.trim().to_ascii_lowercase(),
            None => return Brand::Generic,
        };
        match key.as_str() {
            "ptzoptics" | "ptz optics" | "ptz-optics" => Brand::PtzOptics,
            "birddog" | "bird dog" | "bird-dog" => Brand::BirdDog,
            "fomako" => Brand::Fomako,
            "datavideo" | "data video" | "data-video" => Brand::Datavideo,
            // "", "none", "other", "visca", "sony", "generic", and anything unknown
            _ => Brand::Generic,
        }
    }

    pub fn profile(self) -> BrandProfile {
        match self {
            Brand::Datavideo => BrandProfile {
                brand: self,
                // Rev 2.7: pan VV and tilt WW are both 01h-12h.
                pan_speed_max: 0x12,
                tilt_speed_max: 0x12,
                preset_max: 127,
                preset_speed: PresetSpeedStrategy::Datavideo7E,
                tracking: TrackingStrategy::Datavideo0A1154,
            },
            _ => BrandProfile {
                brand: self,
                pan_speed_max: 0x18,
                tilt_speed_max: 0x18,
                preset_max: 127,
                preset_speed: PresetSpeedStrategy::SonyCamPresetSpeed,
                tracking: TrackingStrategy::PtzOptics043F,
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PresetSpeedStrategy {
    /// `81 01 06 24 pp FF` — Sony/PTZOptics/Lumens CAM_PresetSpeed.
    SonyCamPresetSpeed,
    /// `81 01 7E 01 0B 7D pp FF` — Datavideo global preset-speed cap.
    Datavideo7E,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrackingStrategy {
    /// `81 01 04 3F 01 01|00 FF`
    PtzOptics043F,
    /// `81 0A 11 54 02|03 FF`
    Datavideo0A1154,
    Unsupported,
}

/// Datavideo tracking extras (PTC-145/285/305/325), verbatim from Datavideo's
/// shipped Q-SYS module.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrackingOption {
    Speed,
    Framing,
    Placement,
    Select,
}

impl TrackingOption {
    pub const ALL: [TrackingOption; 4] = [
        TrackingOption::Speed,
        TrackingOption::Framing,
        TrackingOption::Placement,
        TrackingOption::Select,
    ];

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "speed" => Some(Self::Speed),
            "framing" => Some(Self::Framing),
            "placement" => Some(Self::Placement),
            "select" => Some(Self::Select),
            _ => None,
        }
    }

    fn prefix(self) -> &'static [u8] {
        match self {
            Self::Speed => &[0x81, 0x0A, 0x0F, 0x01, 0x05],
            Self::Framing => &[0x81, 0x0A, 0x0F, 0x01, 0x00],
            Self::Placement => &[0x81, 0x0A, 0x0F, 0x01, 0x07],
            Self::Select => &[0x81, 0x0A, 0x11, 0xA3],
        }
    }

    fn param(self, value: &str) -> Option<u8> {
        let v = value.trim().to_ascii_lowercase();
        match (self, v.as_str()) {
            (Self::Speed, "slow") => Some(0x02),
            (Self::Speed, "mid" | "medium") => Some(0x01),
            (Self::Speed, "fast") => Some(0x00),
            (Self::Framing, "full") => Some(0x00),
            (Self::Framing, "half") => Some(0x01),
            (Self::Framing, "closeup" | "close_up") => Some(0x02),
            (Self::Placement, "left") => Some(0x00),
            (Self::Placement, "center" | "centre") => Some(0x01),
            (Self::Placement, "right") => Some(0x02),
            (Self::Select, "prev" | "previous") => Some(0x02),
            (Self::Select, "next") => Some(0x03),
            (Self::Select, "confirm") => Some(0x04),
            _ => None,
        }
    }
}

/// Everything the client needs to know about one dialect.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BrandProfile {
    pub brand: Brand,
    pub pan_speed_max: u8,
    pub tilt_speed_max: u8,
    pub preset_max: u8,
    pub preset_speed: PresetSpeedStrategy,
    pub tracking: TrackingStrategy,
}

fn clamp(speed: i32, max: u8) -> u8 {
    speed.clamp(1, max as i32) as u8
}

impl BrandProfile {
    pub fn clamp_pan_speed(&self, speed: i32) -> u8 {
        clamp(speed, self.pan_speed_max)
    }

    pub fn clamp_tilt_speed(&self, speed: i32) -> u8 {
        clamp(speed, self.tilt_speed_max)
    }

    /// Preset-recall speed shares the pan ceiling on every supported brand.
    pub fn clamp_preset_speed(&self, speed: i32) -> u8 {
        clamp(speed, self.pan_speed_max)
    }

    pub fn tracking_options(&self) -> &'static [TrackingOption] {
        match self.brand {
            Brand::Datavideo => &TrackingOption::ALL,
            _ => &[],
        }
    }

    /// `None` means the brand has no such command — the caller reports an
    /// explicit no-op instead of firing a frame into the void.
    pub fn preset_speed_frame(&self, speed: i32) -> Option<Vec<u8>> {
        let spd = self.clamp_preset_speed(speed);
        match self.preset_speed {
            PresetSpeedStrategy::SonyCamPresetSpeed => {
                Some(vec![0x81, 0x01, 0x06, 0x24, spd, 0xFF])
            }
            PresetSpeedStrategy::Datavideo7E => {
                Some(vec![0x81, 0x01, 0x7E, 0x01, 0x0B, 0x7D, spd, 0xFF])
            }
            PresetSpeedStrategy::Unsupported => None,
        }
    }

    pub fn tracking_frame(&self, enabled: bool) -> Option<Vec<u8>> {
        match self.tracking {
            TrackingStrategy::PtzOptics043F => Some(vec![
                0x81,
                0x01,
                0x04,
                0x3F,
                0x01,
                if enabled { 0x01 } else { 0x00 },
                0xFF,
            ]),
            TrackingStrategy::Datavideo0A1154 => Some(vec![
                0x81,
                0x0A,
                0x11,
                0x54,
                if enabled { 0x02 } else { 0x03 },
                0xFF,
            ]),
            TrackingStrategy::Unsupported => None,
        }
    }

    pub fn tracking_option_frame(&self, option: &str, value: &str) -> Option<Vec<u8>> {
        let opt = TrackingOption::parse(option)?;
        if !self.tracking_options().contains(&opt) {
            return None;
        }
        let param = opt.param(value)?;
        let mut f = opt.prefix().to_vec();
        f.push(param);
        f.push(0xFF);
        Some(f)
    }
}

/// Datavideo models whose Ethernet port speaks VISCA-over-IP.
pub const DATAVIDEO_VISCA_MODELS: &[&str] = &[
    "PTC-140", "PTC-145", "PTC-155", "PTC-205", "PTC-280", "PTC-285", "PTC-300", "PTC-305",
    "PTC-325",
];

/// Datavideo models that speak DVIP only (not supported).
pub const DATAVIDEO_DVIP_ONLY_MODELS: &[&str] = &["PTC-150", "PTC-150T"];
