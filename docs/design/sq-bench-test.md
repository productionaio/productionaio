# SQ-6 first hardware check

Target reported by Jordan: SQ-6, firmware 1.5.4 r3979, church AV network.
An Avantis shares that network. Its address must not be substituted for the SQ.
The installed beta has no SQ adapter; this standalone diagnostic is not a mixer UI.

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
  agreed unused channel outside a live service; this tool contains no writes.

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
