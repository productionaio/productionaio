# Audio workspace direction — Jordan's beta feedback, 2026-09-14

Place Audio below the switcher panels in the right workspace column. Keep meters visible and make one channel easy to adjust without displaying a full mixing console. This is a design direction, not a shipped mixer UI or a claim that metering already works.

## Compact default

- A bank of 8–16 narrow channel strips, depending on available width: short name, paired meters for stereo, level value, clear mute state. Keep master L/R meters pinned beside the bank.
- Selecting a strip opens one shared control row: full channel name, a generous fader, numeric level, mute, and an explicit monitor/listen control when supported. Selecting never changes gain or routing.
- Bank tabs for inputs and buses; optionally pin frequently used channels. Offer an expanded mixer for setup, while the compact view remains the default during operation.
- Keep clip indicators visible until acknowledged. Show disconnected/stale meters as unknown with their age, never as fresh silence. A console without metering support must say so rather than animate invented levels.

## Interaction and implementation gates

Fader movement is intentional pointer dragging or focused keyboard input; ordinary scrolling must not change levels. Keep useful labels and keyboard focus on compact controls. Separate the operator's listen/monitor path from FOH solo/PFL; do not wire a convenient button to an unintended venue-side routing change.

Deliver read-only meters first, then the selected-channel control row after command acknowledgements and mute/read-back behavior are verified. Meter updates should be batched and coalesced, independent of the reliable control/acknowledgement path. Measure renderer cost and relay bandwidth, then choose an update cadence; do not send one IPC round trip per channel per frame.

X32 and Qu adapters require capability-specific treatment. Qu #72 remains draft and explicitly lacks metering. Neither static placeholders nor passing simulated tests establish real meter support. Validate against hardware and realistic operator connections before enabling writes in this surface.
