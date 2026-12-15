import {
  BookingBusyError,
  HoldExpiredError,
  HoldNotActiveError,
  HoldNotFoundError,
  HoldSeatSetMissingError,
  IdempotencyKeyReusedError,
  InvalidSeatSelectionError,
  LimitExceededError,
  MixedCurrencyError,
  NotDemoEventError,
  NotOnSaleError,
  RefundNotInManualReviewError,
  RefundObligationNotFoundError,
  ResetBlockedError,
  SeatUnavailableError,
} from "@ticketarena/booking";
import type { TRPCError } from "@trpc/server";
import { CatalogRateLimitedError } from "./catalog-rate-limit";
import { RateLimitedError } from "./identity/account-limits";
import { EmailTakenError, InvalidCredentialsError } from "./identity/accounts";
import { AuthRequiredError, TokenInvalidError } from "./identity/email-confirmation";

/**
 * The domain errors the routers map to a `TRPCError` (always as its `cause`). An explicit list on
 * purpose: only these may name themselves to the client; any other cause, even one with a `code`
 * (a Prisma or Redis failure), is an internal detail and stays on the server.
 */
const DOMAIN_ERRORS = [
  SeatUnavailableError,
  LimitExceededError,
  BookingBusyError,
  InvalidSeatSelectionError,
  NotOnSaleError,
  HoldNotFoundError,
  HoldExpiredError,
  HoldNotActiveError,
  HoldSeatSetMissingError,
  MixedCurrencyError,
  IdempotencyKeyReusedError,
  ResetBlockedError,
  NotDemoEventError,
  RefundObligationNotFoundError,
  RefundNotInManualReviewError,
  EmailTakenError,
  InvalidCredentialsError,
  TokenInvalidError,
  RateLimitedError,
  AuthRequiredError,
] as const;

type DomainError = InstanceType<(typeof DOMAIN_ERRORS)[number]>;

/** The code the client switches on; tRPC codes alone are shared by several refusals. */
export type DomainCode = DomainError["code"];

/**
 * `domainCode` is absent for an error that is not a mapped domain error; `seatIds` is
 * SEAT_UNAVAILABLE's and `retryAfterMs` the catalog limit's and RATE_LIMITED's.
 */
export interface DomainErrorData {
  readonly domainCode?: DomainCode;
  readonly seatIds?: readonly string[];
  readonly retryAfterMs?: number;
}

function isDomainError(cause: unknown): cause is DomainError {
  return DOMAIN_ERRORS.some((DomainErrorClass) => cause instanceof DomainErrorClass);
}

/**
 * What the error formatter adds to a refusal's `data`. A domain error that reaches tRPC unmapped
 * becomes an `INTERNAL_SERVER_ERROR` and gets nothing: the client only ever learns codes a router
 * deliberately chose to expose.
 */
export function domainErrorData(error: TRPCError): DomainErrorData {
  if (error.cause instanceof CatalogRateLimitedError) {
    return { retryAfterMs: error.cause.retryAfterMs };
  }
  if (error.code === "INTERNAL_SERVER_ERROR" || !isDomainError(error.cause)) {
    return {};
  }
  if (error.cause instanceof RateLimitedError) {
    return { domainCode: error.cause.code, retryAfterMs: error.cause.retryAfterMs };
  }
  if (error.cause instanceof SeatUnavailableError) {
    return { domainCode: error.cause.code, seatIds: [...error.cause.seatIds] };
  }
  return { domainCode: error.cause.code };
}
