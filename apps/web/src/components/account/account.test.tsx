// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createTRPCClient, httpLink } from "@trpc/client";
import type { ReactNode } from "react";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Locale } from "@/i18n/routing";
import { TestIntlProvider } from "@/i18n/testing";
import type { AppRouter } from "@/server/routers/_app";
import { TRPCProvider } from "@/trpc/react";
import { OrderStatus } from "../checkout/order-status";
import { RegisterForm, SignInForm } from "./account-forms";
import { AccountMenu } from "./account-menu";
import { AccountSecurity, ForgotPasswordForm, ResetPasswordForm } from "./password-forms";

// The router and the network are the faked boundaries: navigation is observed, the API answers
// the way the tRPC route does.
const navigation = vi.hoisted(() => ({ pushed: [] as string[] }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: (href: string) => navigation.pushed.push(href) }),
}));

const USER_ID = "11111111-1111-4111-8111-111111111111";
const DEVICE = "a".repeat(32);

type Failure = { readonly code: string; readonly httpStatus: number; readonly domainCode?: string };
type Answer = { readonly data: unknown } | { readonly error: Failure };

let principal: unknown;
let answers: Record<string, Answer>;
let calls: { procedure: string; input: unknown }[];
/** The order `booking.getOrder` answers to its owner, signed-in alice; anyone else gets NOT_FOUND. */
let alicesOrder: unknown;
const ORDER_ID = "22222222-2222-4222-8222-222222222222";

function respond(answer: Answer): Response {
  if ("data" in answer) {
    return Response.json({ result: { data: superjson.serialize(answer.data) } });
  }
  const error = { message: "refused", code: -32000, data: answer.error };
  return Response.json({ error: superjson.serialize(error) }, { status: answer.error.httpStatus });
}

async function fakeApi(
  input: RequestInfo | URL,
  init?: { readonly method?: string; readonly body?: unknown },
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const procedure = url.pathname.replace("/api/trpc/", "");
  const raw = init?.method === "POST" ? init.body : url.searchParams.get("input");
  calls.push({
    procedure,
    input: typeof raw === "string" ? superjson.deserialize(JSON.parse(raw)) : undefined,
  });
  if (procedure === "session.whoami") {
    return respond({ data: principal });
  }
  if (procedure === "account.signOut" || procedure === "account.signOutEverywhere") {
    principal = { kind: "guest", sessionId: DEVICE };
  }
  if (procedure === "account.signIn") {
    principal = signedInBob;
  }
  if (procedure === "booking.getOrder" && alicesOrder !== undefined) {
    const owner = (principal as { readonly userId?: string }).userId === USER_ID;
    return respond(
      owner ? { data: alicesOrder } : { error: { code: "NOT_FOUND", httpStatus: 404 } },
    );
  }
  return respond(answers[procedure] ?? { error: { code: "NOT_FOUND", httpStatus: 404 } });
}

function renderWithApi(ui: ReactNode, locale: Locale = "en") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const trpcClient = createTRPCClient<AppRouter>({
    links: [httpLink({ url: "http://localhost/api/trpc", transformer: superjson, fetch: fakeApi })],
  });
  render(
    <TestIntlProvider locale={locale}>
      <QueryClientProvider client={queryClient}>
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          {ui}
        </TRPCProvider>
      </QueryClientProvider>
    </TestIntlProvider>,
  );
}

const signedInAlice = {
  kind: "user",
  sessionId: DEVICE,
  userId: USER_ID,
  email: "alice@example.com",
  emailVerified: false,
};
const signedInBob = {
  ...signedInAlice,
  userId: "33333333-3333-4333-8333-333333333333",
  email: "bob@example.com",
};
const account = { data: { userId: USER_ID, email: "alice@example.com", emailVerified: false } };

function callsTo(procedure: string) {
  return calls.filter((call) => call.procedure === procedure).map((call) => call.input);
}

function fill(form: HTMLElement, label: RegExp, value: string) {
  fireEvent.change(within(form).getByLabelText(label), { target: { value } });
}

beforeEach(() => {
  principal = { kind: "guest", sessionId: DEVICE };
  answers = {};
  calls = [];
  navigation.pushed = [];
  alicesOrder = undefined;
});

/** Alice's order on screen, read while she was signed in. */
async function showAlicesOrder(ui: ReactNode): Promise<void> {
  principal = signedInAlice;
  alicesOrder = {
    id: ORDER_ID,
    holdId: "44444444-4444-4444-8444-444444444444",
    status: "CONFIRMED",
    totalMinor: 9900,
    currency: "EUR",
    paymentDeadline: new Date("2027-03-01T12:05:00.000Z"),
    correlationId: "55555555-5555-4555-8555-555555555555",
    contact: { email: "alice@example.com" },
    lines: [{ seatId: "66666666-6666-4666-8666-666666666666", priceMinor: 9900, currency: "EUR" }],
  };
  renderWithApi(ui);
  expect(await screen.findByText(/1 ticket, total/)).toBeTruthy();
}

describe("a change of account clears what the previous one could see", () => {
  test("signing out removes the order on screen instead of keeping the last answer", async () => {
    answers["account.signOut"] = { data: undefined };
    await showAlicesOrder(
      <>
        <AccountMenu />
        <OrderStatus orderId={ORDER_ID} />
      </>,
    );

    const nav = screen.getByRole("navigation", { name: "Account" });
    fireEvent.click(await within(nav).findByRole("button", { name: "Sign out" }));

    expect(await screen.findByText("Order not found.")).toBeTruthy();
    expect(screen.queryByText(/1 ticket, total/)).toBeNull();
  });

  test("another account signing in no longer sees the previous account's order", async () => {
    answers["account.signIn"] = {
      data: { userId: signedInBob.userId, email: "bob@example.com", emailVerified: false },
    };
    await showAlicesOrder(
      <>
        <SignInForm />
        <OrderStatus orderId={ORDER_ID} />
      </>,
    );

    const form = screen.getByRole("form", { name: "Sign in" });
    fill(form, /^Email/, "bob@example.com");
    fill(form, /^Password/, "correct horse battery");
    fireEvent.click(within(form).getByRole("button", { name: "Sign in" }));

    expect(await screen.findByText("Order not found.")).toBeTruthy();
    expect(screen.queryByText(/1 ticket, total/)).toBeNull();
  });
});

afterEach(() => {
  cleanup();
});

describe("AccountMenu", () => {
  test("offers a guest sign-in and registration", async () => {
    renderWithApi(<AccountMenu />);

    const nav = await screen.findByRole("navigation", { name: "Account" });
    expect((await within(nav).findByRole("link", { name: "Sign in" })).getAttribute("href")).toBe(
      "/en/sign-in",
    );
    expect(within(nav).getByRole("link", { name: "Register" }).getAttribute("href")).toBe(
      "/en/register",
    );
  });

  test("shows the signed-in user, and signing out turns the header back to a guest's", async () => {
    principal = signedInAlice;
    answers["account.signOut"] = { data: undefined };
    renderWithApi(<AccountMenu />);

    const nav = await screen.findByRole("navigation", { name: "Account" });
    expect(await within(nav).findByText("alice@example.com")).toBeTruthy();
    fireEvent.click(within(nav).getByRole("button", { name: "Sign out" }));

    expect(await within(nav).findByRole("link", { name: "Sign in" })).toBeTruthy();
    expect(callsTo("account.signOut")).toHaveLength(1);
    expect(within(nav).queryByText("alice@example.com")).toBeNull();
  });

  test("reads in Hungarian on a Hungarian page", async () => {
    renderWithApi(<AccountMenu />, "hu");

    const nav = await screen.findByRole("navigation", { name: "Fiók" });
    expect(
      (await within(nav).findByRole("link", { name: "Bejelentkezés" })).getAttribute("href"),
    ).toBe("/hu/sign-in");
    expect(within(nav).getByRole("link", { name: "Regisztráció" }).getAttribute("href")).toBe(
      "/hu/register",
    );
  });
});

describe("RegisterForm", () => {
  test("registers with the trimmed email and goes to the home page signed in", async () => {
    answers["account.register"] = account;
    renderWithApi(<RegisterForm />);
    const form = screen.getByRole("form", { name: "Create an account" });

    fill(form, /^Email/, "  alice@example.com ");
    fill(form, /^Password/, "correct horse battery");
    fireEvent.click(within(form).getByRole("button", { name: "Register" }));

    await waitFor(() => expect(navigation.pushed).toEqual(["/en"]));
    expect(callsTo("account.register")).toEqual([
      { email: "alice@example.com", password: "correct horse battery", locale: "en" },
    ]);
  });

  test("refuses a password shorter than 12 characters before calling the API", () => {
    renderWithApi(<RegisterForm />);
    const form = screen.getByRole("form", { name: "Create an account" });

    fill(form, /^Email/, "alice@example.com");
    fill(form, /^Password/, "eleven char");
    fireEvent.click(within(form).getByRole("button", { name: "Register" }));

    expect(within(form).getByText("The password must be 12 to 128 characters long.")).toBeTruthy();
    expect(callsTo("account.register")).toEqual([]);
  });

  test("says when the email already has an account", async () => {
    answers["account.register"] = {
      error: { code: "CONFLICT", httpStatus: 409, domainCode: "EMAIL_TAKEN" },
    };
    renderWithApi(<RegisterForm />);
    const form = screen.getByRole("form", { name: "Create an account" });

    fill(form, /^Email/, "alice@example.com");
    fill(form, /^Password/, "correct horse battery");
    fireEvent.click(within(form).getByRole("button", { name: "Register" }));

    expect((await within(form).findByRole("alert")).textContent).toBe(
      "An account with this email already exists. Sign in instead.",
    );
    expect(navigation.pushed).toEqual([]);
  });

  test("says when there were too many registrations, in Hungarian on a Hungarian page", async () => {
    answers["account.register"] = {
      error: { code: "TOO_MANY_REQUESTS", httpStatus: 429, domainCode: "RATE_LIMITED" },
    };
    renderWithApi(<RegisterForm />, "hu");
    const form = screen.getByRole("form", { name: "Fiók létrehozása" });

    fill(form, /^E-mail-cím/, "alice@example.com");
    fill(form, /^Jelszó/, "correct horse battery");
    fireEvent.click(within(form).getByRole("button", { name: "Regisztráció" }));

    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Túl sok próbálkozás. Várj egy kicsit, és próbáld újra később.",
    );
    expect(navigation.pushed).toEqual([]);
  });
});

describe("SignInForm", () => {
  test("signs in and goes to the home page", async () => {
    answers["account.signIn"] = account;
    renderWithApi(<SignInForm />);
    const form = screen.getByRole("form", { name: "Sign in" });

    fill(form, /^Email/, "alice@example.com");
    fill(form, /^Password/, "correct horse battery");
    fireEvent.click(within(form).getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(navigation.pushed).toEqual(["/en"]));
    expect(callsTo("account.signIn")).toEqual([
      { email: "alice@example.com", password: "correct horse battery" },
    ]);
  });

  test("answers wrong credentials with one message", async () => {
    answers["account.signIn"] = {
      error: { code: "UNAUTHORIZED", httpStatus: 401, domainCode: "INVALID_CREDENTIALS" },
    };
    renderWithApi(<SignInForm />, "hu");
    const form = screen.getByRole("form", { name: "Bejelentkezés" });

    fill(form, /^E-mail-cím/, "alice@example.com");
    fill(form, /^Jelszó/, "wrong password");
    fireEvent.click(within(form).getByRole("button", { name: "Bejelentkezés" }));

    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Hibás e-mail-cím vagy jelszó.",
    );
    expect(navigation.pushed).toEqual([]);
  });

  test("says when there were too many attempts", async () => {
    answers["account.signIn"] = {
      error: { code: "TOO_MANY_REQUESTS", httpStatus: 429, domainCode: "RATE_LIMITED" },
    };
    renderWithApi(<SignInForm />);
    const form = screen.getByRole("form", { name: "Sign in" });

    fill(form, /^Email/, "alice@example.com");
    fill(form, /^Password/, "correct horse battery");
    fireEvent.click(within(form).getByRole("button", { name: "Sign in" }));

    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Too many attempts. Wait a little and try again later.",
    );
    expect(navigation.pushed).toEqual([]);
  });

  test("answers too many attempts in Hungarian on a Hungarian page", async () => {
    answers["account.signIn"] = {
      error: { code: "TOO_MANY_REQUESTS", httpStatus: 429, domainCode: "RATE_LIMITED" },
    };
    renderWithApi(<SignInForm />, "hu");
    const form = screen.getByRole("form", { name: "Bejelentkezés" });

    fill(form, /^E-mail-cím/, "alice@example.com");
    fill(form, /^Jelszó/, "correct horse battery");
    fireEvent.click(within(form).getByRole("button", { name: "Bejelentkezés" }));

    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Túl sok próbálkozás. Várj egy kicsit, és próbáld újra később.",
    );
  });

  test("says registration is rate limited in English too", async () => {
    answers["account.register"] = {
      error: { code: "TOO_MANY_REQUESTS", httpStatus: 429, domainCode: "RATE_LIMITED" },
    };
    renderWithApi(<RegisterForm />);
    const form = screen.getByRole("form", { name: "Create an account" });

    fill(form, /^Email/, "alice@example.com");
    fill(form, /^Password/, "correct horse battery");
    fireEvent.click(within(form).getByRole("button", { name: "Register" }));

    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Too many attempts. Wait a little and try again later.",
    );
  });
});

describe("AccountMenu for a signed-in user", () => {
  test("links to the account security page", async () => {
    principal = signedInAlice;
    renderWithApi(<AccountMenu />);

    const nav = await screen.findByRole("navigation", { name: "Account" });
    expect(
      (await within(nav).findByRole("link", { name: "Password and sessions" })).getAttribute(
        "href",
      ),
    ).toBe("/en/account/security");
  });
});

describe("ForgotPasswordForm", () => {
  test("requests a link for the trimmed email in the page's language and answers the same whatever the address", async () => {
    answers["account.requestPasswordReset"] = { data: undefined };
    renderWithApi(<ForgotPasswordForm />, "hu");
    const form = screen.getByRole("form", { name: "Elfelejtett jelszó" });

    fill(form, /^E-mail-cím/, "  alice@example.com ");
    fireEvent.click(within(form).getByRole("button", { name: "Link küldése" }));

    expect((await screen.findByRole("status")).textContent).toBe(
      "Ha ehhez a címhez tartozik fiók, küldtünk rá egy linket. A link 30 percig érvényes.",
    );
    expect(callsTo("account.requestPasswordReset")).toEqual([
      { email: "alice@example.com", locale: "hu" },
    ]);
  });

  test("says when there were too many requests", async () => {
    answers["account.requestPasswordReset"] = {
      error: { code: "TOO_MANY_REQUESTS", httpStatus: 429, domainCode: "RATE_LIMITED" },
    };
    renderWithApi(<ForgotPasswordForm />);
    const form = screen.getByRole("form", { name: "Forgot your password" });

    fill(form, /^Email/, "alice@example.com");
    fireEvent.click(within(form).getByRole("button", { name: "Send a link" }));

    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Too many attempts. Wait a little and try again later.",
    );
  });
});

describe("ResetPasswordForm", () => {
  const TOKEN = "t".repeat(43);

  test("sets the new password with the link's token and offers to sign in", async () => {
    answers["account.resetPassword"] = { data: undefined };
    renderWithApi(<ResetPasswordForm token={TOKEN} />);
    const form = screen.getByRole("form", { name: "Choose a new password" });

    fill(form, /^New password/, "a brand new passphrase");
    fireEvent.click(within(form).getByRole("button", { name: "Set password" }));

    expect((await screen.findByRole("status")).textContent).toBe(
      "Your password is changed, and every device is signed out. Sign in with the new password.",
    );
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/en/sign-in");
    expect(callsTo("account.resetPassword")).toEqual([
      { token: TOKEN, password: "a brand new passphrase" },
    ]);
  });

  test("refuses a password shorter than 12 characters before calling the API", () => {
    renderWithApi(<ResetPasswordForm token={TOKEN} />);
    const form = screen.getByRole("form", { name: "Choose a new password" });

    fill(form, /^New password/, "too short");
    fireEvent.click(within(form).getByRole("button", { name: "Set password" }));

    expect(within(form).getByText("The password must be 12 to 128 characters long.")).toBeTruthy();
    expect(callsTo("account.resetPassword")).toEqual([]);
  });

  test("says an invalid or expired link is unusable and offers a new one, in Hungarian", async () => {
    answers["account.resetPassword"] = {
      error: { code: "BAD_REQUEST", httpStatus: 400, domainCode: "TOKEN_INVALID" },
    };
    renderWithApi(<ResetPasswordForm token={TOKEN} />, "hu");
    const form = screen.getByRole("form", { name: "Új jelszó megadása" });

    fill(form, /^Új jelszó/, "a brand new passphrase");
    fireEvent.click(within(form).getByRole("button", { name: "Jelszó beállítása" }));

    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Ez a link érvénytelen vagy lejárt.",
    );
    expect(screen.getByRole("link", { name: "Új link kérése" }).getAttribute("href")).toBe(
      "/hu/forgot-password",
    );
  });
});

describe("AccountSecurity", () => {
  test("asks a guest to sign in", async () => {
    renderWithApi(<AccountSecurity />);

    expect((await screen.findByRole("link", { name: "Sign in" })).getAttribute("href")).toBe(
      "/en/sign-in",
    );
    expect(screen.queryByRole("form", { name: "Change password" })).toBeNull();
  });

  test("changes the password with the current one and says the other devices are signed out", async () => {
    principal = signedInAlice;
    answers["account.changePassword"] = { data: undefined };
    renderWithApi(<AccountSecurity />);
    const form = await screen.findByRole("form", { name: "Change password" });

    fill(form, /^Current password/, "correct horse battery");
    fill(form, /^New password/, "a brand new passphrase");
    fireEvent.click(within(form).getByRole("button", { name: "Change password" }));

    expect((await within(form).findByRole("status")).textContent).toBe(
      "Your password is changed. Your other devices are signed out.",
    );
    expect(callsTo("account.changePassword")).toEqual([
      { currentPassword: "correct horse battery", newPassword: "a brand new passphrase" },
    ]);
  });

  test("says when the current password is wrong", async () => {
    principal = signedInAlice;
    answers["account.changePassword"] = {
      error: { code: "FORBIDDEN", httpStatus: 403, domainCode: "INVALID_CREDENTIALS" },
    };
    renderWithApi(<AccountSecurity />, "hu");
    const form = await screen.findByRole("form", { name: "Jelszó módosítása" });

    fill(form, /^Jelenlegi jelszó/, "wrong password");
    fill(form, /^Új jelszó/, "a brand new passphrase");
    fireEvent.click(within(form).getByRole("button", { name: "Jelszó módosítása" }));

    expect((await within(form).findByRole("alert")).textContent).toBe("A jelenlegi jelszó hibás.");
  });

  test("signs out everywhere and goes to the home page as a guest", async () => {
    principal = signedInAlice;
    answers["account.signOutEverywhere"] = { data: undefined };
    renderWithApi(<AccountSecurity />);

    fireEvent.click(await screen.findByRole("button", { name: "Sign out everywhere" }));

    await waitFor(() => expect(navigation.pushed).toEqual(["/en"]));
    expect(callsTo("account.signOutEverywhere")).toHaveLength(1);
  });
});
