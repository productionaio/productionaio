"""Per-board wire-format builders and parsers. **Nothing here touches a socket.**

Empty on purpose: this package is the skeleton the adapter PRs fill in, one
module per protocol family::

    x32_osc.py     OSC 1.0 encode/decode including the non-compliant `node`
                   reply address, the mixed-endian meter blob, and an address
                   builder with per-node index padding (channels two-digit,
                   DCAs single, headamps three)
    qu_midi.py     NRPN/SysEx builders, the All-Call handshake, capability
                   profiles per BoxID
    sq_midi.py     NRPN calculators and a running-status-aware tokenizer
    yamaha_scp.py  line protocol encode/parse for TCP 49280

That separation is what made ``visca_frames.py`` testable, and it is the whole
reason the X32 meter-endianness bug (BE outer size, LE inner count, LE float32
— the one ``xair-osc`` gets wrong, pinning a meter bridge at full scale for a
silent console) is catchable in CI without hardware.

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
