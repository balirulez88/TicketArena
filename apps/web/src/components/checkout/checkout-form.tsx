"use client";

import { useMutation } from "@tanstack/react-query";
import type { inferRouterInputs } from "@trpc/server";
import { useTranslations } from "next-intl";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import type { AppRouter } from "@/server/routers/_app";
import { useTRPC } from "@/trpc/react";
import { checkoutFailure } from "./checkout-failure";

const MIN_PHONE_DIGITS = 7;
const MAX_PHONE_DIGITS = 15;
/** The API accepts at most 32 characters for a phone number. */
const MAX_PHONE_LENGTH = 32;
const PHONE_SHAPE = /^\+?[0-9][0-9 ()-]*$/;

function isPhone(value: string): boolean {
  const digits = value.replace(/[^0-9]/g, "").length;
  return (
    value.length <= MAX_PHONE_LENGTH &&
    PHONE_SHAPE.test(value) &&
    digits >= MIN_PHONE_DIGITS &&
    digits <= MAX_PHONE_DIGITS
  );
}

/**
 * The checkout form's input as typed. An empty phone means "no phone", so it is left out of the
 * contact rather than sent as an empty string the API would refuse. Each field fails in one way
 * only, so the form tells which field failed and words the message in the page's language.
 */
export const checkoutFormSchema = z.object({
  email: z.string().trim().pipe(z.email()),
  phone: z
    .string()
    .trim()
    .refine((value) => value === "" || isPhone(value))
    .transform((value) => (value === "" ? undefined : value)),
});

type Contact = z.output<typeof checkoutFormSchema>;
type PlaceOrderInput = inferRouterInputs<AppRouter>["booking"]["placeOrder"];
type FieldErrors = { readonly email: boolean; readonly phone: boolean };

/** One checkout attempt: the contact it was submitted with and the idempotency key it owns. */
interface Attempt {
  readonly email: string;
  readonly phone: string | undefined;
  readonly idempotencyKey: string;
}

function fieldErrors(error: z.ZodError<z.output<typeof checkoutFormSchema>>): FieldErrors {
  const flat = z.flattenError(error).fieldErrors;
  return { email: flat.email !== undefined, phone: flat.phone !== undefined };
}

const NO_ERRORS: FieldErrors = { email: false, phone: false };

const inputClass = "rounded-md border px-3 py-2 aria-invalid:border-destructive";

/**
 * Checkout for a live hold: contact details validated with zod, then `booking.placeOrder`.
 *
 * A checkout attempt is this hold plus the contact it is submitted with. Its idempotency key is
 * generated once and reused for every resubmission of the same contact, so a retry after a lost
 * response replays the order the server may already have created instead of placing a second
 * one. Changing the contact starts a new attempt with a new key: reusing the key with a different
 * request would make the server answer `IDEMPOTENCY_KEY_REUSED`. A new hold mounts a new form, so
 * it never inherits an earlier hold's key.
 *
 * An attempt is unresolved while its request is in flight or its last answer was ambiguous (a
 * network failure or server error: the order may have been committed). The hold's deadline does
 * not end an unresolved attempt: when `holdExpired` turns true the form replays the request once
 * with the same key, because the server answers a replay with the order it already placed even
 * after the hold expired, and only the server's answer (the order, or `HOLD_EXPIRED`) decides.
 * `onUnresolvedChange` tells the hold whether it may treat its deadline as the end.
 */
export function CheckoutForm({
  holdId,
  holdExpired,
  onPlaced,
  onHoldExpired,
  onUnresolvedChange,
}: {
  readonly holdId: string;
  readonly holdExpired: boolean;
  readonly onPlaced: (orderId: string) => void;
  readonly onHoldExpired: () => void;
  readonly onUnresolvedChange: (unresolved: boolean) => void;
}) {
  const trpc = useTRPC();
  const t = useTranslations("Checkout");
  const ids = useId();
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [errors, setErrors] = useState<FieldErrors>(NO_ERRORS);
  const attempt = useRef<Attempt | null>(null);
  const lastRequest = useRef<PlaceOrderInput | null>(null);
  const replayedAtDeadline = useRef(false);

  const placeOrder = useMutation(
    trpc.booking.placeOrder.mutationOptions({
      onSuccess: (order) => onPlaced(order.id),
      onError: (error) => {
        const failure = checkoutFailure(error);
        if (failure === "HOLD_EXPIRED") {
          onHoldExpired();
        }
        if (failure === "IDEMPOTENCY_KEY_REUSED") {
          // The key is spent on a different request; the next submit must be a new attempt.
          attempt.current = null;
        }
      },
    }),
  );

  function attemptFor(contact: Contact): Attempt {
    const current = attempt.current;
    if (current !== null && current.email === contact.email && current.phone === contact.phone) {
      return current;
    }
    const next = {
      email: contact.email,
      phone: contact.phone,
      idempotencyKey: crypto.randomUUID(),
    };
    attempt.current = next;
    return next;
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = checkoutFormSchema.safeParse({ email, phone });
    if (!parsed.success) {
      setErrors(fieldErrors(parsed.error));
      return;
    }
    setErrors(NO_ERRORS);
    const contact = parsed.data;
    const { idempotencyKey } = attemptFor(contact);
    const request: PlaceOrderInput = {
      holdId,
      contact:
        contact.phone === undefined
          ? { email: contact.email }
          : { email: contact.email, phone: contact.phone },
      idempotencyKey,
    };
    lastRequest.current = request;
    placeOrder.mutate(request);
  }

  const emailId = `${ids}-email`;
  const phoneId = `${ids}-phone`;
  const failure = placeOrder.isError ? checkoutFailure(placeOrder.error) : null;
  const unresolved = placeOrder.isPending || failure === "OTHER";
  const replay = placeOrder.mutate;

  useEffect(() => {
    onUnresolvedChange(unresolved);
  }, [unresolved, onUnresolvedChange]);

  useEffect(() => {
    const request = lastRequest.current;
    if (holdExpired && failure === "OTHER" && request !== null && !replayedAtDeadline.current) {
      replayedAtDeadline.current = true;
      replay(request);
    }
  }, [holdExpired, failure, replay]);

  return (
    <form aria-label={t("label")} noValidate className="flex flex-col gap-3" onSubmit={onSubmit}>
      <h3 className="font-semibold text-lg">{t("label")}</h3>
      <div className="flex flex-col gap-1">
        <label htmlFor={emailId}>{t("email")}</label>
        <input
          id={emailId}
          type="email"
          autoComplete="email"
          className={inputClass}
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          aria-invalid={errors.email ? true : undefined}
          aria-describedby={errors.email ? `${emailId}-error` : undefined}
        />
        {errors.email ? (
          <p id={`${emailId}-error`} className="text-destructive text-sm">
            {t("emailInvalid")}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={phoneId}>{t("phone")}</label>
        <input
          id={phoneId}
          type="tel"
          autoComplete="tel"
          className={inputClass}
          value={phone}
          onChange={(event) => setPhone(event.target.value)}
          aria-invalid={errors.phone ? true : undefined}
          aria-describedby={errors.phone ? `${phoneId}-error` : undefined}
        />
        {errors.phone ? (
          <p id={`${phoneId}-error`} className="text-destructive text-sm">
            {t("phoneInvalid", { min: MIN_PHONE_DIGITS, max: MAX_PHONE_DIGITS })}
          </p>
        ) : null}
      </div>
      <button
        type="submit"
        className="w-fit rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
        disabled={placeOrder.isPending}
      >
        {t("placeOrder")}
      </button>
      {failure === "IDEMPOTENCY_KEY_REUSED" ? (
        <p role="alert" className="text-destructive text-sm">
          {t("keyReused")}
        </p>
      ) : null}
      {failure === "OTHER" && !holdExpired ? (
        <p role="alert" className="text-destructive text-sm">
          {t("failed")}
        </p>
      ) : null}
      {failure === "OTHER" && holdExpired ? (
        <p role="alert" className="text-destructive text-sm">
          {t("unconfirmedAtDeadline")}
        </p>
      ) : null}
    </form>
  );
}
