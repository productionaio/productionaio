# SQ-6 first hardware check

Target reported by Jordan: SQ-6, firmware 1.5.4 r3979, church AV network.
An Avantis shares that network. Its address must not be substituted for the SQ.
The installed beta has no SQ adapter; this standalone diagnostic is not a mixer UI.

`--input 1` addresses logical SQ input channel CH1, independent of its source
patch (Local, SLink, etc.) and surface strip/layer assignment. It is not physical
socket1 or fader-strip1. Use Setup > Surface > Strip Assign to locate CH1 and
the I/O page to inspect its source without repatching anything. Jordan reports
all sources arrive over SLink; physical observations must refer to logical CH1.

Protocol reference: [Allen & Heath SQ MIDI Protocol Issue 5](https://www.allen-heath.com/content/uploads/2023/11/SQ-MIDI-Protocol-Issue5.pdf),
explicitly for firmware V1.5.0 or later. Sections 3.3/3.7 and the input-to-LR
tables define the two requests. The GET example labeled “LR Mute” on page18
has bytes for Input1 according to the mute table and page11; this tool follows
the parameter table and explicitly reads an input, never claims to read LR mute.

## Information needed from the console

- Confirm its IP on the SQ itself and which computer is on the AV network.
- Read Utility > General > MIDI: **MIDI Channel** and **NRPN Fader Law**.
  Record their current values; do not change them to accommodate this tool.
- Select an input number (1–48) for read-back. Later write tests require an
  agreed channel and test window. The default diagnostic sends only GET requests.

## Diagnostic

Requires Node.js; no npm install or PAIO launch needed. Run from a checkout of
this branch on the computer that can reach the SQ. Substitute confirmed values:

```sh
node scripts/sq-readonly-probe.cjs --host SQ_IP --midi-channel MIDI_CHANNEL --input INPUT_NUMBER
```

This defaults to a dry run without opening a socket. Add `--connect` for one
connection to the exact IP on TCP51325. Only two GET requests are sent: input
mute and input-to-LR level. Five-second timeout, 64KiB receive ceiling, no retry
or network scan. TCP acceptance is not proof of model identity; confirm the
address manually because another A&H console may also expose that port.

Success reports mute state and raw fader value. Compare mute with the console;
keep the fader value raw until the configured fader law is known and its decoding
is validated. Raw level is **fader position, not a signal meter**. Do not move a
live channel to manufacture a response. Silence is a failed diagnostic, not zero
level or an unmuted channel.

Unit tests cover literal query bytes, fragmented/running-status replies,
interleaved real-time bytes, MIDI channel isolation, exact outbound requests,
timeout/EOF/receive ceiling and socket cleanup. No real board has been contacted.
Remaining: operator-confirmed hardware replies, fader-law decoding, SQ adapter
integration and deliberate read-back-confirmed controls. Metering is separate;
this documented MIDI path does not provide meters. Avantis support is separate.

## Guarded individual mute test

Jordan reported successful input1 read-back (mute off, raw level0) from his
church MacBook, and confirmed the console is muted through a DCA. He authorized
testing during rehearsal without a channel preference. Target input1 only.

Adding **both** `--connect --test-mute` opts into the write test. It first reads
the channel and refuses any writes unless the raw fader remains0 and individual
mute is off. It sends mute ON, verifies mute and unchanged raw fader, then sends
mute OFF and verifies the starting state. No fader, DCA, routing or scene writes.
Do not adjust this input while the short test runs. A failed or uncertain step
stops the test with a clear message to inspect the console; it may leave the
input muted. It does not blindly unmute or reconnect to restore after failure.
There is no console-side lock against concurrent human changes.

Unit tests cover exact ON/OFF bytes, refusal without writes, stage order,
ON-confirmation failure, fader movement and uncertain restoration. Write behavior
remains unvalidated on hardware until Jordan runs this mode and returns results.

First hardware write test (3df0fa6) failed ON read-back; the tool stopped without
an OFF command. Jordan saw no mute light change, but subsequently asked whether
Input1 referred to a socket or surface strip, so the observed strip mapping needs
confirmation. No successful mute write is established. Revised transport keeps
one TCP connection open across preflight, ON, verification and restoration, with
150ms settling after each write. This removes immediate write-socket closure and
cross-connection ordering from the diagnostic; it is a hypothesis, not a proven
root cause. Forty local tests pass, including persistent-stream lifecycle and
timeout refusal. Confirm logical-channel mapping before another hardware attempt.
