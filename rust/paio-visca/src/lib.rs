//! ProductionAIO VISCA core.
//!
//! First slice of the Rust port. Three layers, mirroring the Python split:
//! - [`brand`]: per-vendor dialects (port of `modules/visca_brands.py`)
//! - [`frame`] + [`packet`]: sans-IO frame and VISCA-over-IP packet codecs
//! - [`transport`]: a non-blocking UDP sender
//!
//! Wire parity with the shipping Python backend is pinned by
//! `tests/golden.rs`, whose vectors were captured from `visca_client.py`.

pub mod brand;
pub mod frame;
pub mod packet;
pub mod transport;

pub use brand::{Brand, BrandProfile};
pub use frame::Direction;
pub use transport::ViscaUdp;
