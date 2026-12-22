"use client";

import { useMutation } from "@tanstack/react-query";
import type { TRPCClientErrorLike } from "@trpc/client";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { type FormEvent, useId, useState } from "react";
import { z } from "zod";
import { localizedPath } from "@/i18n/navigation";
import { isLocale, routing } from "@/i18n/routing";
import type { AppRouter } from "@/server/routers/_app";
import { useTRPC } from "@/trpc/react";
import { useForgetPreviousPrincipal } from "./auth-change";

// The API's own bounds (account router); checked here first so the message names the field.
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

const registerSchema = z.object({
  email: z.string().trim().pipe(z.email()),
  password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
});

type FieldErrors = { readonly email: boolean; readonly password: boolean };
const NO_ERRORS: FieldErrors = { email: false, password: false };

const inputClass = "rounded-md border px-3 py-2 aria-invalid:border-destructive";

/** Which refusal to explain: only the codes the account procedures deliberately expose. */
function refusal(
  error: TRPCClientErrorLike<AppRouter>,
): "EMAIL_TAKEN" | "INVALID_CREDENTIALS" | "RATE_LIMITED" | "OTHER" {
  switch (error.data?.domainCode) {
    case "EMAIL_TAKEN":
      return "EMAIL_TAKEN";
    case "INVALID_CREDENTIALS":
      return "INVALID_CREDENTIALS";
    case "RATE_LIMITED":
      return "RATE_LIMITED";
    default:
      return "OTHER";
  }
}

/** After a sign-in: every cached answer was read as the previous principal, then home. */
function useSignedIn() {
  const forgetPreviousPrincipal = useForgetPreviousPrincipal();
  const router = useRouter();
  const locale = useLocale();
  return async () => {
    await forgetPreviousPrincipal();
    router.push(localizedPath("/", locale));
  };
}

/** A labelled input with its hint or its error, both tied to it for assistive technology. */
export function Field({
  id,
  label,
  type,
  autoComplete,
  value,
  onChange,
  error,
  hint,
}: {
  readonly id: string;
  readonly label: string;
  readonly type: "email" | "password";
  readonly autoComplete: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly error?: string | undefined;
  readonly hint?: string | undefined;
}) {
  const describedBy =
    error === undefined ? (hint === undefined ? undefined : `${id}-hint`) : `${id}-error`;
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type={type}
        autoComplete={autoComplete}
        className={inputClass}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={describedBy}
      />
      {error === undefined ? (
        hint === undefined ? null : (
          <p id={`${id}-hint`} className="text-muted-foreground text-sm">
            {hint}
          </p>
        )
      ) : (
        <p id={`${id}-error`} className="text-destructive text-sm">
          {error}
        </p>
      )}
    </div>
  );
}

export const submitClass =
  "w-fit rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50";

/** Registration: the account is created and signed in at once, unconfirmed. */
export function RegisterForm() {
  const trpc = useTRPC();
  const t = useTranslations("Account");
  const ids = useId();
  const onSignedIn = useSignedIn();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<FieldErrors>(NO_ERRORS);
  const register = useMutation(trpc.account.register.mutationOptions({ onSuccess: onSignedIn }));
  const pageLocale = useLocale();
  // The confirmation link opens in the language the visitor registered in.
  const locale = isLocale(pageLocale) ? pageLocale : routing.defaultLocale;

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = registerSchema.safeParse({ email, password });
    if (!parsed.success) {
      const flat = z.flattenError(parsed.error).fieldErrors;
      setErrors({ email: flat.email !== undefined, password: flat.password !== undefined });
      return;
    }
    setErrors(NO_ERRORS);
    register.mutate({ ...parsed.data, locale });
  }

  const failure = register.isError ? refusal(register.error) : null;
  return (
    <form
      aria-label={t("registerTitle")}
      noValidate
      className="flex flex-col gap-4"
      onSubmit={onSubmit}
    >
      <Field
        id={`${ids}-email`}
        label={t("email")}
        type="email"
        autoComplete="email"
        value={email}
        onChange={setEmail}
        error={errors.email ? t("emailInvalid") : undefined}
      />
      <Field
        id={`${ids}-password`}
        label={t("password")}
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={setPassword}
        error={
          errors.password
            ? t("passwordInvalid", { min: PASSWORD_MIN_LENGTH, max: PASSWORD_MAX_LENGTH })
            : undefined
        }
        hint={t("passwordHint", { min: PASSWORD_MIN_LENGTH, max: PASSWORD_MAX_LENGTH })}
      />
      <button type="submit" className={submitClass} disabled={register.isPending}>
        {t("register")}
      </button>
      {failure === null ? null : (
        <p role="alert" className="text-destructive text-sm">
          {failure === "EMAIL_TAKEN"
            ? t("emailTaken")
            : failure === "RATE_LIMITED"
              ? t("rateLimited")
              : t("failed")}
        </p>
      )}
    </form>
  );
}

/** Sign-in: a wrong email and a wrong password get the same answer. */
export function SignInForm() {
  const trpc = useTRPC();
  const t = useTranslations("Account");
  const ids = useId();
  const onSignedIn = useSignedIn();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const signIn = useMutation(trpc.account.signIn.mutationOptions({ onSuccess: onSignedIn }));

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    signIn.mutate({ email: email.trim(), password });
  }

  const failure = signIn.isError ? refusal(signIn.error) : null;
  return (
    <form aria-label={t("signIn")} noValidate className="flex flex-col gap-4" onSubmit={onSubmit}>
      <Field
        id={`${ids}-email`}
        label={t("email")}
        type="email"
        autoComplete="email"
        value={email}
        onChange={setEmail}
      />
      <Field
        id={`${ids}-password`}
        label={t("password")}
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={setPassword}
      />
      <button type="submit" className={submitClass} disabled={signIn.isPending}>
        {t("signIn")}
      </button>
      {failure === null ? null : (
        <p role="alert" className="text-destructive text-sm">
          {failure === "INVALID_CREDENTIALS"
            ? t("invalidCredentials")
            : failure === "RATE_LIMITED"
              ? t("rateLimited")
              : t("failed")}
        </p>
      )}
    </form>
  );
}
