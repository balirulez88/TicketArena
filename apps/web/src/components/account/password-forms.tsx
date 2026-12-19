"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { type FormEvent, useId, useState } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Link, localizedPath } from "@/i18n/navigation";
import { isLocale, routing } from "@/i18n/routing";
import { useTRPC } from "@/trpc/react";
import { Field, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, submitClass } from "./account-forms";
import { useForgetPreviousPrincipal } from "./auth-change";

const newPasswordSchema = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);

const linkClass = "text-foreground underline underline-offset-4";

/** The page's language, which an emailed link opens in. */
function usePageLocale() {
  const pageLocale = useLocale();
  return isLocale(pageLocale) ? pageLocale : routing.defaultLocale;
}

/**
 * Asks for a reset link. The answer reads the same whether or not the address has an account, as
 * the API's does; only a rate limit is told apart.
 */
export function ForgotPasswordForm() {
  const trpc = useTRPC();
  const t = useTranslations("PasswordReset");
  const account = useTranslations("Account");
  const ids = useId();
  const locale = usePageLocale();
  const [email, setEmail] = useState("");
  const request = useMutation(trpc.account.requestPasswordReset.mutationOptions());

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    request.mutate({ email: email.trim(), locale });
  }

  if (request.isSuccess) {
    return <p role="status">{t("requested")}</p>;
  }
  return (
    <form
      aria-label={t("forgotTitle")}
      noValidate
      className="flex flex-col gap-4"
      onSubmit={onSubmit}
    >
      <p className="text-muted-foreground">{t("forgotIntro")}</p>
      <Field
        id={`${ids}-email`}
        label={account("email")}
        type="email"
        autoComplete="email"
        value={email}
        onChange={setEmail}
      />
      <button type="submit" className={submitClass} disabled={request.isPending}>
        {t("send")}
      </button>
      {request.isError ? (
        <p role="alert" className="text-destructive text-sm">
          {request.error.data?.domainCode === "RATE_LIMITED"
            ? account("rateLimited")
            : account("failed")}
        </p>
      ) : null}
    </form>
  );
}

/**
 * Where a reset link leads. The token is spent only when the visitor submits a new password, never
 * while the page renders, so a mail scanner fetching the URL does not use it up.
 */
export function ResetPasswordForm({ token }: { readonly token: string }) {
  const trpc = useTRPC();
  const t = useTranslations("PasswordReset");
  const account = useTranslations("Account");
  const ids = useId();
  const forgetPreviousPrincipal = useForgetPreviousPrincipal();
  const [password, setPassword] = useState("");
  const [invalid, setInvalid] = useState(false);
  // Every session of the user ended, this browser's too: nothing cached as them may stay.
  const reset = useMutation(
    trpc.account.resetPassword.mutationOptions({ onSuccess: forgetPreviousPrincipal }),
  );

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!newPasswordSchema.safeParse(password).success) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    reset.mutate({ token, password });
  }

  if (reset.isSuccess) {
    return (
      <div className="flex flex-col gap-4">
        <p role="status">{t("done")}</p>
        <Link href="/sign-in" className={linkClass}>
          {account("signIn")}
        </Link>
      </div>
    );
  }
  const tokenInvalid = reset.isError && reset.error.data?.domainCode === "TOKEN_INVALID";
  return (
    <form
      aria-label={t("resetTitle")}
      noValidate
      className="flex flex-col gap-4"
      onSubmit={onSubmit}
    >
      <Field
        id={`${ids}-password`}
        label={t("newPassword")}
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={setPassword}
        error={
          invalid
            ? account("passwordInvalid", { min: PASSWORD_MIN_LENGTH, max: PASSWORD_MAX_LENGTH })
            : undefined
        }
        hint={account("passwordHint", { min: PASSWORD_MIN_LENGTH, max: PASSWORD_MAX_LENGTH })}
      />
      <button type="submit" className={submitClass} disabled={reset.isPending}>
        {t("submit")}
      </button>
      {reset.isError ? (
        <p role="alert" className="text-destructive text-sm">
          {tokenInvalid ? t("tokenInvalid") : account("failed")}
        </p>
      ) : null}
      {tokenInvalid ? (
        <Link href="/forgot-password" className={linkClass}>
          {t("requestNew")}
        </Link>
      ) : null}
    </form>
  );
}

/** A signed-in user's password change; their other devices are signed out by it. */
function ChangePasswordForm() {
  const trpc = useTRPC();
  const t = useTranslations("AccountSecurity");
  const account = useTranslations("Account");
  const ids = useId();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [invalid, setInvalid] = useState(false);
  const change = useMutation(trpc.account.changePassword.mutationOptions());

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!newPasswordSchema.safeParse(newPassword).success) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    change.mutate({ currentPassword, newPassword });
  }

  return (
    <form
      aria-label={t("changeTitle")}
      noValidate
      className="flex flex-col gap-4"
      onSubmit={onSubmit}
    >
      <Field
        id={`${ids}-current`}
        label={t("currentPassword")}
        type="password"
        autoComplete="current-password"
        value={currentPassword}
        onChange={setCurrentPassword}
      />
      <Field
        id={`${ids}-new`}
        label={t("newPassword")}
        type="password"
        autoComplete="new-password"
        value={newPassword}
        onChange={setNewPassword}
        error={
          invalid
            ? account("passwordInvalid", { min: PASSWORD_MIN_LENGTH, max: PASSWORD_MAX_LENGTH })
            : undefined
        }
        hint={account("passwordHint", { min: PASSWORD_MIN_LENGTH, max: PASSWORD_MAX_LENGTH })}
      />
      <button type="submit" className={submitClass} disabled={change.isPending}>
        {t("submit")}
      </button>
      {change.isSuccess ? <p role="status">{t("changed")}</p> : null}
      {change.isError ? (
        <p role="alert" className="text-destructive text-sm">
          {change.error.data?.domainCode === "INVALID_CREDENTIALS"
            ? t("wrongPassword")
            : account("failed")}
        </p>
      ) : null}
    </form>
  );
}

/** Ends every session of the user, this one included, then goes home as a guest. */
function SignOutEverywhere() {
  const trpc = useTRPC();
  const t = useTranslations("AccountSecurity");
  const forgetPreviousPrincipal = useForgetPreviousPrincipal();
  const router = useRouter();
  const locale = useLocale();
  const signOut = useMutation(
    trpc.account.signOutEverywhere.mutationOptions({
      onSuccess: async () => {
        await forgetPreviousPrincipal();
        router.push(localizedPath("/", locale));
      },
    }),
  );
  return (
    <section className="flex flex-col gap-3">
      <h2 className="font-semibold text-lg">{t("devicesTitle")}</h2>
      <p className="text-muted-foreground">{t("devicesIntro")}</p>
      <Button
        variant="outline"
        className="w-fit"
        disabled={signOut.isPending}
        onClick={() => signOut.mutate()}
      >
        {t("signOutEverywhere")}
      </Button>
    </section>
  );
}

/** The account security page's content: a guest is asked to sign in first. */
export function AccountSecurity() {
  const trpc = useTRPC();
  const t = useTranslations("AccountSecurity");
  const account = useTranslations("Account");
  const whoami = useQuery(trpc.session.whoami.queryOptions());

  const principal = whoami.data;
  if (principal === undefined) {
    return null;
  }
  if (principal.kind !== "user") {
    return (
      <div className="flex flex-col gap-4">
        <p>{t("signInFirst")}</p>
        <Link href="/sign-in" className={linkClass}>
          {account("signIn")}
        </Link>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-10">
      <ChangePasswordForm />
      <SignOutEverywhere />
    </div>
  );
}
