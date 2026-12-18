//! VISCA-over-IP (Sony, UDP 52381) packet framing and reply parsing.
//!
//! Header: `[payload type:2][payload length:2][sequence:4]` then the bare
//! `8x .. FF` VISCA frame.

pub const PAYLOAD_COMMAND: [u8; 2] = [0x01, 0x00];
pub const PAYLOAD_INQUIRY: [u8; 2] = [0x01, 0x10];
pub const PAYLOAD_REPLY: [u8; 2] = [0x01, 0x11];
pub const PAYLOAD_CONTROL: [u8; 2] = [0x02, 0x00];
pub const PAYLOAD_CONTROL_REPLY: [u8; 2] = [0x02, 0x01];

/// Wrap a bare VISCA frame in a VISCA-over-IP command header.
pub fn encode_command(seq: u32, frame: &[u8]) -> Vec<u8> {
    encode(PAYLOAD_COMMAND, seq, frame)
}

pub fn encode(payload_type: [u8; 2], seq: u32, payload: &[u8]) -> Vec<u8> {
    let mut m = Vec::with_capacity(8 + payload.len());
    m.extend_from_slice(&payload_type);
    m.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    m.extend_from_slice(&seq.to_be_bytes());
    m.extend_from_slice(payload);
    m
}

/// Control "RESET" — resets the camera's expected sequence number.
/// Matches `visca_over_ip.Camera.reset_sequence_number` (`02 00 00 01 00 00 00 01 01`).
pub fn encode_sequence_reset() -> Vec<u8> {
    encode(PAYLOAD_CONTROL, 1, &[0x01])
}

/// A decoded reply from the camera.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reply {
    /// `y0 4z FF` — command accepted into socket z.
    Ack { seq: u32, socket: u8 },
    /// `y0 5z .. FF` — command completed (inquiries carry data).
    Completion { seq: u32, socket: u8, data: Vec<u8> },
    /// `y0 6z ee FF` — error (02 syntax, 03 buffer full, 04 cancelled,
    /// 05 no socket, 41 not executable).
    Error { seq: u32, socket: u8, code: u8 },
    /// Control reply (e.g. to sequence reset).
    Control { seq: u32 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodeError {
    TooShort,
    LengthMismatch,
    Malformed,
}

pub fn decode_reply(buf: &[u8]) -> Result<Reply, DecodeError> {
    if buf.len() < 8 {
        return Err(DecodeError::TooShort);
    }
    let ptype = [buf[0], buf[1]];
    let len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    let seq = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
    let payload = &buf[8..];
    if payload.len() < len {
        return Err(DecodeError::LengthMismatch);
    }
    let payload = &payload[..len];
    if ptype == PAYLOAD_CONTROL_REPLY {
        return Ok(Reply::Control { seq });
    }
    if payload.len() < 3 || *payload.last().unwrap() != 0xFF {
        return Err(DecodeError::Malformed);
    }
    let status = payload[1];
    let socket = status & 0x0F;
    match status >> 4 {
        4 => Ok(Reply::Ack { seq, socket }),
        5 => Ok(Reply::Completion {
            seq,
            socket,
            data: payload[2..payload.len() - 1].to_vec(),
        }),
        6 => Ok(Reply::Error {
            seq,
            socket,
            code: payload[2],
        }),
        _ => Err(DecodeError::Malformed),
    }
}

/// Wrapping per-camera sequence counter. The camera rejects out-of-order
/// sequence numbers, so exactly one counter per camera socket.
#[derive(Debug, Default, Clone)]
pub struct Sequence(u32);

impl Sequence {
    pub fn new() -> Self {
        Sequence(1)
    }
    /// Value a sequence reset leaves us at (next command uses 2, as Python does).
    pub fn reset(&mut self) {
        self.0 = 1;
    }
    pub fn advance(&mut self) -> u32 {
        self.0 = self.0.wrapping_add(1);
        self.0
    }
    pub fn current(&self) -> u32 {
        self.0
    }
}
