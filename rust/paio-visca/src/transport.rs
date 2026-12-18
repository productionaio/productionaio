//! Non-blocking UDP transport for one VISCA-over-IP camera.
//!
//! Differs deliberately from `visca_over_ip.Camera`: `send` is fire-and-forget
//! and never waits for the ack. The Python library blocks the caller for up
//! to 100 ms per frame waiting for a reply, which stalls the backend's single
//! ZMQ REP loop on every joystick tick. Acks/errors are drained separately via
//! `poll_replies` so a status layer can surface them without adding latency
//! to the move path.

use crate::packet::{self, Reply, Sequence};
use std::io;
use std::net::{SocketAddr, ToSocketAddrs, UdpSocket};

pub struct ViscaUdp {
    sock: UdpSocket,
    peer: SocketAddr,
    seq: Sequence,
}

impl ViscaUdp {
    /// Bind an ephemeral local port and point it at the camera. Sends the
    /// sequence reset + IF_Clear handshake, exactly like the Python client,
    /// but does not block on the replies.
    pub fn connect(addr: impl ToSocketAddrs) -> io::Result<Self> {
        let peer = addr
            .to_socket_addrs()?
            .next()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "no address"))?;
        let bind: SocketAddr = if peer.is_ipv4() {
            "0.0.0.0:0".parse().unwrap()
        } else {
            "[::]:0".parse().unwrap()
        };
        let sock = UdpSocket::bind(bind)?;
        sock.set_nonblocking(true)?;
        let mut me = ViscaUdp {
            sock,
            peer,
            seq: Sequence::new(),
        };
        me.reset_sequence()?;
        me.send(&crate::frame::if_clear())?;
        Ok(me)
    }

    pub fn peer(&self) -> SocketAddr {
        self.peer
    }

    pub fn local_addr(&self) -> io::Result<SocketAddr> {
        self.sock.local_addr()
    }

    pub fn reset_sequence(&mut self) -> io::Result<()> {
        self.sock
            .send_to(&packet::encode_sequence_reset(), self.peer)?;
        self.seq.reset();
        Ok(())
    }

    /// Send one bare VISCA frame. Returns the sequence number used.
    pub fn send(&mut self, frame: &[u8]) -> io::Result<u32> {
        let seq = self.seq.advance();
        self.sock
            .send_to(&packet::encode_command(seq, frame), self.peer)?;
        Ok(seq)
    }

    /// Send several frames back-to-back (e.g. stop = pantilt stop + zoom stop).
    pub fn send_all(&mut self, frames: &[Vec<u8>]) -> io::Result<()> {
        for f in frames {
            self.send(f)?;
        }
        Ok(())
    }

    /// Drain every reply currently queued on the socket without blocking.
    /// Undecodable datagrams and datagrams from other hosts are skipped.
    pub fn poll_replies(&self) -> io::Result<Vec<Reply>> {
        let mut out = Vec::new();
        let mut buf = [0u8; 64];
        loop {
            match self.sock.recv_from(&mut buf) {
                Ok((n, from)) => {
                    if from != self.peer {
                        continue;
                    }
                    if let Ok(r) = packet::decode_reply(&buf[..n]) {
                        out.push(r);
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(out),
                Err(e) => return Err(e),
            }
        }
    }
}
