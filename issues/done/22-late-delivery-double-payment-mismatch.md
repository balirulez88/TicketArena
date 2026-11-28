# 22: Late delivery, double payment and amount mismatch

**What to build:** an on-time payment delivered a little late still confirms. An on-time payment delivered after the order expired is refunded and counted. A second charge on one order is refunded, and a payment with the wrong amount never confirms. Spec: Payment saga (matrix); ADR 0006.

**Blocked by:** 20

**Status:** done

**Completed:** 2026-11-28 on devflow/run-202611281705 (run 202611281705)

- [ ] On time is `capturedAt <= paymentDeadline`, independent of delivery time.
- [ ] A refund caused by an on-time payment delivered after expiry increments `late_delivery_refund`.
- [ ] `+double@` captures twice with two payment ids.
- [ ] AT-18: on time but delivered after grace → order `EXPIRED`, refund requested, `late_delivery_refund` incremented.
- [ ] AT-19: on time, delivered within grace → `CONFIRMED`.
- [ ] AT-21: second payment on a confirmed order → refunded; exactly one `APPLIED`.
- [ ] AT-22: amount or currency mismatch → refund, not confirmation.
- [ ] The best-effort nature of the grace period is documented.

Regression coverage (each test seen failing first, or named as already green with the reason):

- [ ] A late successful payment: a `payment.succeeded` captured on time but delivered after the order expired leaves the order `EXPIRED`, requests exactly one refund for that payment and increments `late_delivery_refund` once; captured on time and delivered within grace confirms the order.
- [ ] Two distinct successful payments for the same order (two payment ids): exactly one is `APPLIED` and confirms the order, the other is refunded exactly once, whichever is delivered first.
- [ ] Duplicate delivery of the same payment event (same payment id and event id, redelivered by the broker): the order is confirmed once, no refund is requested, no counter increments twice and no second outbox event is emitted.

## Review fix (PR #22): tighter regression tests

- Both broker redelivery tests (`apps/worker/src/late-delivery-double-payment-flow.test.ts`, "duplicate delivery of the same payment event") now assert that the same stream sequence came back with `deliveryCount` 2 before asserting confirmation, refunds, metrics and outbox events. The saga runner's `ackWaitMs` is 3 s, so the only redelivery is the one the dropped ack causes: with no ack dropped both tests fail.
- `apps/worker/src/payment/payment-handler.test.ts`: the TD-053 race test is parametrized over `buyer+double@`. Two `order.placed` with distinct event ids for one order, racing on separate connections, yield exactly two attempts, two distinct payment ids and two `payment.succeeded`.
- `apps/worker/src/late-delivery-double-payment-flow.test.ts`: "confirms an on-time capture delivered after grace while the order is still PENDING_PAYMENT because the sweeper has not expired it yet".
- The four ticket 22 assumptions are answered in `.devflow/questions.md`.
