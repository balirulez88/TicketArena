import { isJsonbStorableText } from "@ticketarena/contracts";
import { normalizeEmail } from "@ticketarena/identity";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { routing } from "../../i18n/routing";
import {
  AccountLimitsUnavailableError,
  RateLimitedError,
  type SignInAttempt,
} from "../identity/account-limits";
import {
  type AccountService,
  createAccountService,
  EmailTakenError,
  InvalidCredentialsError,
  type SignedIn,
  SignInLapsedError,
} from "../identity/accounts";
import { ResendLimitUnavailableError } from "../identity/confirmation-resend-limit";
import {
  AuthRequiredError,
  createEmailConfirmationService,
  type EmailConfirmationService,
  TokenInvalidError,
} from "../identity/email-confirmation";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "../identity/password";
import {
  createPasswordService,
  PasswordChangeLapsedError,
  type PasswordService,
} from "../identity/password-reset";
import { createTRPCRouter, publicProcedure, type TRPCContext } from "../trpc";

// RFC 5321's longest deliverable address.
const EMAIL_MAX_LENGTH = 254;

/** The language the confirmation link opens the page in; the page the user is on. */
const linkLocale = z.enum(routing.locales).default(routing.defaultLocale);

const registerInput = z.object({
  email: z.string().trim().max(EMAIL_MAX_LENGTH).pipe(z.email()),
  password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
  locale: linkLocale,
});

// Any string within bounds: a token of the wrong shape is TOKEN_INVALID like every other bad
// token, never a validation message that tells it apart.
const confirmEmailInput = z.object({ token: z.string().max(256) });

const resendInput = z.object({ locale: linkLocale });

const newPassword = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);

// The email is only bounded, never checked further: a malformed address gets the same answer as
// an unknown one, so the request tells nothing about which addresses have an account. The bound
// holds again after normalizing, which can lengthen it ("İ" lower-cases to two code units): the
// recorded event must fit its contract, or its consumer would dead-letter it. An address over the
// bound fits no account either, so refusing it tells nothing. An address Postgres `jsonb` cannot
// store (a NUL character, a lone UTF-16 surrogate) matches no account either; it is recorded as the
// empty address, which no account has, so it answers and is handled exactly like an unknown one
// instead of failing the write. Every such address therefore shares the one per-email limit bucket
// of "": that only throttles addresses no account can have, so it reveals nothing about which
// accounts exist.
const requestResetInput = z.object({
  email: z
    .string()
    .min(1)
    .max(EMAIL_MAX_LENGTH)
    .transform((email) => {
      const normalized = normalizeEmail(email);
      return isJsonbStorableText(normalized) ? normalized : "";
    })
    .pipe(z.string().max(EMAIL_MAX_LENGTH)),
  locale: linkLocale,
});

const resetPasswordInput = z.object({ token: z.string().max(256), password: newPassword });

const changePasswordInput = z.object({
  currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  newPassword,
});

// Sign-in checks no password or email rule beyond the bounds: any other mismatch is the uniform
// INVALID_CREDENTIALS, never a validation message that hints at why.
const signInInput = z.object({
  email: z.string().min(1).max(EMAIL_MAX_LENGTH),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});

const accountOutput = z.object({
  userId: z.uuid(),
  email: z.string(),
  emailVerified: z.boolean(),
});

function accountServiceFor(ctx: TRPCContext): AccountService {
  return createAccountService({
    db: ctx.db,
    now: ctx.now,
    logger: ctx.logger,
    databaseClock: ctx.databaseClock,
  });
}

function emailConfirmationFor(ctx: TRPCContext): EmailConfirmationService {
  return createEmailConfirmationService({
    db: ctx.db,
    now: ctx.now,
    logger: ctx.logger,
    resendLimit: ctx.confirmationResendLimit,
  });
}

function passwordServiceFor(ctx: TRPCContext): PasswordService {
  return createPasswordService({
    db: ctx.db,
    now: ctx.now,
    logger: ctx.logger,
    limits: ctx.accountLimits,
    databaseClock: ctx.databaseClock,
  });
}

/** The signed-in user's id; a guest is refused with `AUTH_REQUIRED`. */
function signedInUser(ctx: TRPCContext): string {
  if (ctx.principal.kind !== "user") {
    throw authRequired(new AuthRequiredError());
  }
  return ctx.principal.userId;
}

function authRequired(cause: AuthRequiredError): TRPCError {
  return new TRPCError({ code: "UNAUTHORIZED", message: cause.message, cause });
}

function tokenInvalid(cause: TokenInvalidError): TRPCError {
  return new TRPCError({ code: "BAD_REQUEST", message: cause.message, cause });
}

/** Hands the browser the new session's cookie; the token never leaves in the body. */
function signedIn(ctx: TRPCContext, result: SignedIn): z.output<typeof accountOutput> {
  ctx.authCookie.issue(result.session);
  return { userId: result.userId, email: result.email, emailVerified: result.emailVerified };
}

/**
 * Runs one rate-limit step. A refusal answers `RATE_LIMITED`; any other failure means the limiter
 * cannot answer, and then the request is refused too (fail closed, like the admin login): without
 * the limiter there is no guess limit. Sessions already issued live in Postgres and are unaffected.
 */
async function limitStep<T>(ctx: TRPCContext, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    throw limitRefusal(ctx, error);
  }
}

/** The answer to a request its limits refused (`RateLimitedError`) or could not check (any other). */
function limitRefusal(ctx: TRPCContext, error: unknown): TRPCError {
  if (error instanceof RateLimitedError) {
    return new TRPCError({ code: "TOO_MANY_REQUESTS", message: error.message, cause: error });
  }
  const cause = error instanceof AccountLimitsUnavailableError ? error.cause : error;
  ctx.logger.error(
    { err: cause instanceof Error ? cause.message : String(cause) },
    "account request refused: the rate limiter is unavailable",
  );
  // No cause: an outage has no domain code, and its detail stays in the server log.
  return new TRPCError({
    code: "SERVICE_UNAVAILABLE",
    message: "Account requests are unavailable right now; try again later",
  });
}

/**
 * Settles an attempt that did not fail on credentials. Best effort: the sign-in's own outcome
 * stands, and a slot that cannot be settled now expires with its reservation bound.
 */
async function settleBestEffort(ctx: TRPCContext, settle: () => Promise<void>): Promise<void> {
  try {
    await settle();
  } catch (error) {
    ctx.logger.warn(
      { err: error instanceof Error ? error.message : String(error) },
      "sign-in attempt not released; its reservation expires on its own",
    );
  }
}

/**
 * The limits count an attempt only while its reservation lives. One that outlived it (the password
 * check waited on the database) may have let further attempts in beside it, so its verdict is
 * withheld: answered, the limit would no longer bound how many guesses reach the client.
 */
function refuseIfLapsed(ctx: TRPCContext, attempt: SignInAttempt): void {
  if (ctx.now() >= attempt.expiresAt) {
    throw lapsedRefusal();
  }
}

function lapsedRefusal(): TRPCError {
  return new TRPCError({
    code: "SERVICE_UNAVAILABLE",
    message: "Sign-in took too long; try again",
  });
}

export const accountRouter = createTRPCRouter({
  register: publicProcedure
    .input(registerInput)
    .output(accountOutput)
    .mutation(async ({ ctx, input }) => {
      // Counted before the password is hashed, so a refused registration costs no hashing work.
      await limitStep(ctx, () => ctx.accountLimits.beforeRegistration(ctx.now()));
      try {
        return signedIn(
          ctx,
          await accountServiceFor(ctx).register(input, ctx.authCookie.presented),
        );
      } catch (error) {
        if (error instanceof EmailTakenError) {
          throw new TRPCError({ code: "CONFLICT", message: error.message, cause: error });
        }
        throw error;
      }
    }),

  signIn: publicProcedure
    .input(signInInput)
    .output(accountOutput)
    .mutation(async ({ ctx, input }) => {
      // Checked before the password: a throttled attempt is refused even when it is right, so a
      // guesser learns nothing from it. The check reserves the attempt, which is settled below.
      const attempt = await limitStep(ctx, () =>
        ctx.accountLimits.beforeSignIn(input.email, ctx.now()),
      );
      let result: SignedIn;
      try {
        // The reservation's end is the sign-in's deadline: past it the limiter no longer counts
        // this attempt, so its session rotation must not commit either.
        result = await accountServiceFor(ctx).signIn(
          input,
          ctx.authCookie.presented,
          attempt.expiresAt,
        );
      } catch (error) {
        if (error instanceof InvalidCredentialsError) {
          await limitStep(ctx, () => attempt.failed(ctx.now()));
          refuseIfLapsed(ctx, attempt);
          throw new TRPCError({ code: "UNAUTHORIZED", message: error.message, cause: error });
        }
        if (error instanceof SignInLapsedError) {
          // Settled exactly as a lapsed wrong password is, so neither the answer nor the limits'
          // next refusal and its retryAfterMs tell a right password from a wrong one. Counting
          // it as a failure errs towards the limit, never past it.
          await limitStep(ctx, () => attempt.failed(ctx.now()));
          throw lapsedRefusal();
        }
        await settleBestEffort(ctx, () => attempt.release());
        throw error;
      }
      await settleBestEffort(ctx, () => attempt.succeeded());
      return signedIn(ctx, result);
    }),

  signOut: publicProcedure.mutation(async ({ ctx }) => {
    await accountServiceFor(ctx).signOut(ctx.authCookie.presented);
    ctx.authCookie.clear();
  }),

  /**
   * Revokes every session of the signed-in user, this browser's included, and clears its cookie.
   */
  signOutEverywhere: publicProcedure.mutation(async ({ ctx }) => {
    try {
      await accountServiceFor(ctx).signOutEverywhere(signedInUser(ctx), ctx.authCookie.presented);
    } catch (error) {
      if (error instanceof AuthRequiredError) {
        throw authRequired(error);
      }
      throw error;
    }
    ctx.authCookie.clear();
  }),

  /**
   * Records a reset request; the worker later emails a link when the address has an account. The
   * request never looks the account up, so its answer and timing are the same for every address;
   * only the rate limit (per email and per address, fail closed) refuses.
   */
  requestPasswordReset: publicProcedure
    .input(requestResetInput)
    .mutation(async ({ ctx, input }) => {
      await limitStep(ctx, () => ctx.accountLimits.beforeResetRequest(input.email));
      await passwordServiceFor(ctx).requestReset(input.email, input.locale);
    }),

  /**
   * Redeems a reset link: sets the password and ends every session of the user. Needs no sign-in,
   * and is limited per address (fail closed). When this browser was signed in to that user, its
   * cookie now names an ended session and is cleared; a sign-in to another account is kept.
   */
  resetPassword: publicProcedure.input(resetPasswordInput).mutation(async ({ ctx, input }) => {
    let userId: string;
    try {
      userId = await passwordServiceFor(ctx).reset(input.token, input.password);
    } catch (error) {
      if (error instanceof TokenInvalidError) {
        throw tokenInvalid(error);
      }
      if (error instanceof RateLimitedError || error instanceof AccountLimitsUnavailableError) {
        throw limitRefusal(ctx, error);
      }
      throw error;
    }
    if (ctx.principal.kind === "user" && ctx.principal.userId === userId) {
      ctx.authCookie.clear();
    }
  }),

  /**
   * The signed-in user's new password; their other sessions end, this one keeps working. A wrong
   * current password counts against the sign-in limits of the user's email (fail closed).
   */
  changePassword: publicProcedure.input(changePasswordInput).mutation(async ({ ctx, input }) => {
    const userId = signedInUser(ctx);
    try {
      await passwordServiceFor(ctx).change(userId, ctx.authCookie.presented, input);
    } catch (error) {
      if (error instanceof InvalidCredentialsError) {
        // FORBIDDEN, not UNAUTHORIZED: the caller is signed in, only the password given is wrong.
        throw new TRPCError({ code: "FORBIDDEN", message: error.message, cause: error });
      }
      if (error instanceof AuthRequiredError) {
        throw authRequired(error);
      }
      if (error instanceof PasswordChangeLapsedError) {
        // No cause, as for a lapsed sign-in: the answer carries no domain code that would tell
        // this apart from an outage; the service logged it as lapsed.
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: "Password change took too long; try again",
        });
      }
      if (error instanceof RateLimitedError || error instanceof AccountLimitsUnavailableError) {
        throw limitRefusal(ctx, error);
      }
      throw error;
    }
  }),

  /** Redeems a confirmation link's token; needs no sign-in, as the link may open anywhere. */
  confirmEmail: publicProcedure.input(confirmEmailInput).mutation(async ({ ctx, input }) => {
    try {
      await emailConfirmationFor(ctx).confirm(input.token);
    } catch (error) {
      if (error instanceof TokenInvalidError) {
        throw tokenInvalid(error);
      }
      throw error;
    }
  }),

  /** A new confirmation link for the signed-in user; a confirmed user's request sends nothing. */
  resendConfirmation: publicProcedure
    .input(resendInput)
    .output(z.object({ sent: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      try {
        if (ctx.principal.kind !== "user") {
          throw new AuthRequiredError();
        }
        return await emailConfirmationFor(ctx).resend(ctx.principal.userId, input.locale);
      } catch (error) {
        if (error instanceof AuthRequiredError) {
          throw authRequired(error);
        }
        if (error instanceof RateLimitedError) {
          throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: error.message, cause: error });
        }
        if (error instanceof ResendLimitUnavailableError) {
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: error.message,
            cause: error,
          });
        }
        throw error;
      }
    }),
});
