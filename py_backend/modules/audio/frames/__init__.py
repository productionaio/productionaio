"""Per-board wire-format builders and parsers. **Nothing here touches a socket.**

One module per protocol family. The X32 and Qu sets have landed; the rest are
still skeleton::

    x32_osc.py     OSC 1.0 encode/decode, per-node index padding (channels
                   two-digit, DCAs single, headamps three), mute inversion,
                   the /meters subscription shape, and the parameter-type
                   table that keeps engineering units off a normalized wire
    x32_values.py  level ⇄ dB across the four piecewise segments, with
                   *separate* 1024-step and 161-step quantisation, plus
                   linf/logf ⇄ engineering units and meter float ⇄ dBFS
    x32_meters.py  the mixed-endian meter blob (BE outer size, LE count, LE
                   float32), headroom to 8.0, no clamp at unity
    qu_midi.py     MIDI-on-TCP: the NRPN quartet, mute-as-Note-On, the 7-bit
                   audio-taper fader, the All-Call handshake and its BoxID
                   capability profiles, a running-status- and realtime-aware
                   stream parser, and a SysEx opcode *allow-list* that blocks
                   remote shutdown without naming its opcode
    sq_midi.py     NRPN calculators and a running-status-aware tokenizer
    yamaha_scp.py  line protocol encode/parse for TCP 49280

That separation is what made ``visca_frames.py`` testable, and it is the whole
reason the X32 meter-endianness bug (BE outer size, LE inner count, LE float32
— the one ``xair-osc`` gets wrong, pinning a meter bridge at full scale for a
silent console) is catchable in CI without hardware. It now is: see
``tests/audio/frames/test_x32_meters.py``, which decodes the protocol
reference's own ``/meters/6`` hex dump and asserts the big-endian reading gives
``-1.3e+37``.

Safety tier 1 lives here as an *absence* (design doc §9). These frames must
have **no builder function at all**, in any module in this package:

* the Qu remote-shutdown SysEx (firmware V1.9+) — powers the desk down
  mid-service;
* the X32 ``/-prefs/ip/*`` subtree — the spec's own note reads "Use with
  Caution!" and a malformed write bricks network access until someone walks to
  the desk;
* X32 ``/-stat/lock`` — undocumented semantics, and locking a desk remotely is
  unrecoverable from where the operator is sitting;
* X32 ``/showdump`` and unbounded ``/node`` sweeps — overrun the console's UDP
  buffer and lose data silently.

A deny-list checked in the transport is bypassable by anyone who writes bytes
directly; a missing function is not. ``AudioConsole.deny_list()`` is the
backstop for the single path that could route around a missing builder —
``send_raw`` — not a substitute for leaving these unimplemented.
"""
