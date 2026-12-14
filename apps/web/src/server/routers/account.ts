import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { routing } from "../../i18n/routing";
import {
  type AccountService,
  createAccountService,
  EmailTakenError,
  InvalidCredentialsError,
  type SignedIn,
} from "../identity/accounts";
import { ResendLimitUnavailableError } from "../identity/confirmation-resend-limit";
import {
  AuthRequiredError,
  createEmailConfirmationService,
  type EmailConfirmationService,
  RateLimitedError,
  TokenInvalidError,
} from "../identity/email-confirmation";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "../identity/password";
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
  return createAccountService({ db: ctx.db, now: ctx.now, logger: ctx.logger });
}

function emailConfirmationFor(ctx: TRPCContext): EmailConfirmationService {
  return createEmailConfirmationService({
    db: ctx.db,
    now: ctx.now,
    logger: ctx.logger,
    resendLimit: ctx.confirmationResendLimit,
  });
}

/** Hands the browser the new session's cookie; the token never leaves in the body. */
function signedIn(ctx: TRPCContext, result: SignedIn): z.output<typeof accountOutput> {
  ctx.authCookie.issue(result.session);
  return { userId: result.userId, email: result.email, emailVerified: result.emailVerified };
}

export const accountRouter = createTRPCRouter({
  register: publicProcedure
    .input(registerInput)
    .output(accountOutput)
    .mutation(async ({ ctx, input }) => {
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
      try {
        return signedIn(ctx, await accountServiceFor(ctx).signIn(input, ctx.authCookie.presented));
      } catch (error) {
        if (error instanceof InvalidCredentialsError) {
          throw new TRPCError({ code: "UNAUTHORIZED", message: error.message, cause: error });
        }
        throw error;
      }
    }),

  signOut: publicProcedure.mutation(async ({ ctx }) => {
    await accountServiceFor(ctx).signOut(ctx.authCookie.presented);
    ctx.authCookie.clear();
  }),

  /** Redeems a confirmation link's token; needs no sign-in, as the link may open anywhere. */
  confirmEmail: publicProcedure.input(confirmEmailInput).mutation(async ({ ctx, input }) => {
    try {
      await emailConfirmationFor(ctx).confirm(input.token);
    } catch (error) {
      if (error instanceof TokenInvalidError) {
        throw new TRPCError({ code: "BAD_REQUEST", message: error.message, cause: error });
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
          throw new TRPCError({ code: "UNAUTHORIZED", message: error.message, cause: error });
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
