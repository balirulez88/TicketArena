import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  type AccountService,
  createAccountService,
  EmailTakenError,
  InvalidCredentialsError,
  type SignedIn,
} from "../identity/accounts";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "../identity/password";
import { createTRPCRouter, publicProcedure, type TRPCContext } from "../trpc";

// RFC 5321's longest deliverable address.
const EMAIL_MAX_LENGTH = 254;

const registerInput = z.object({
  email: z.string().trim().max(EMAIL_MAX_LENGTH).pipe(z.email()),
  password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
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
  return createAccountService({ db: ctx.db, now: ctx.now, logger: ctx.logger });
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
});
