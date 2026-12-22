import { useTranslations } from "next-intl";
import type { Locale } from "@/i18n/routing";
import { formatDateTime } from "@/lib/format";
import type { MockEmail } from "@/server/mock-mailbox";

/**
 * A plain HTML form, like the admin login: the unlock route answers with a redirect back to the
 * page, so it works without hydration and holds no client state. The key never enters the URL.
 */
export function MockMailboxUnlockForm({
  locale,
  failed,
}: {
  readonly locale: Locale;
  readonly failed: boolean;
}) {
  const t = useTranslations("MockMailbox");
  return (
    <form
      method="post"
      action="/api/mock-mailbox/unlock"
      aria-label={t("unlock")}
      className="flex flex-col gap-4"
    >
      <input type="hidden" name="locale" value={locale} />
      <label htmlFor="mock-mailbox-key" className="font-medium text-sm">
        {t("keyLabel")}
      </label>
      <input
        id="mock-mailbox-key"
        name="key"
        type="password"
        required
        autoComplete="off"
        className="rounded-md border px-3 py-2"
      />
      {failed ? (
        <p role="alert" className="text-destructive text-sm">
          {t("keyInvalid")}
        </p>
      ) : null}
      <button
        type="submit"
        className="rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground"
      >
        {t("unlock")}
      </button>
    </form>
  );
}

/** The recorded emails, newest first; a confirmation or reset email carries its link. */
export function MockMailboxList({
  locale,
  emails,
}: {
  readonly locale: Locale;
  readonly emails: readonly MockEmail[];
}) {
  const t = useTranslations("MockMailbox");
  if (emails.length === 0) {
    return <p className="text-muted-foreground">{t("empty")}</p>;
  }
  return (
    <ul aria-label={t("listLabel")} className="flex flex-col gap-3">
      {emails.map((email) => (
        <li key={email.id} className="flex flex-col gap-1 rounded-md border p-4">
          <span className="font-medium">{t("to", { address: email.to })}</span>
          <span className="text-muted-foreground text-sm">
            {email.template} ·{" "}
            {t("recordedAt", { time: formatDateTime(new Date(email.recordedAt), locale) })}
          </span>
          {email.link === null ? null : (
            <a href={email.link} className="text-sm underline underline-offset-4">
              {t("openLink")}
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}
