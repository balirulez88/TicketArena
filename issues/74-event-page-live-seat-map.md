# 74: The event page shows the live seat map

**What to build:** once admitted, the buyer's seat map follows the live stream, so a seat someone
else holds or frees changes on screen without a reload. While the live connection does not work, the
page polls `seats.map` every 3 seconds as before, and it returns to the stream when it works again.
The architecture docs describe both modes.
Spec: docs/specs/live-seat-map.md

**Blocked by:** 73

**Status:** ready-for-agent

- [ ] An admitted buyer's seat map shows each update from the stream, and `seats.map` is not polled while the stream works; a visitor who is not admitted opens no stream
- [ ] When the stream fails, is refused or goes silent, the 3-second `seats.map` polling takes over and the last known seats, the hold and the checkout stay on screen
- [ ] When the stream works again, polling stops; a `seats.map` answer that was already on its way never replaces newer seats from the stream
- [ ] The `queue.status` heartbeat keeps polling every 3 seconds in both modes
- [ ] In two real browsers, a seat held in one appears as held in the other without a reload and without a `seats.map` request from the second
