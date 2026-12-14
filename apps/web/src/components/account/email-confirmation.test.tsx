// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTRPCClient, httpLink } from "@trpc/client";
import { type ReactNode, StrictMode } from "react";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Locale } from "@/i18n/routing";
import { TestIntlProvider } from "@/i18n/testing";
import type { AppRouter } from "@/server/routers/_app";
import { TRPCProvider } from "@/trpc/react";
import { ConfirmationReminder, ConfirmEmail } from "./email-confirmation";

// The network is the faked boundary: the API answers the way the tRPC route does.

const DEVICE = "a".repeat(32);
const TOKEN = "T".repeat(43);

type Failure = { readonly code: string; readonly httpStatus: number; readonly domainCode?: string };
type Answer = { readonly data: unknown } | { readonly error: Failure };

const unconfirmedAlice = {
  kind: "user",
  sessionId: DEVICE,
  userId: "11111111-1111-4111-8111-111111111111",
  email: "alice@example.com",
  emailVerified: false,
};

let principal: unknown;
let answers: Record<string, Answer>;
let calls: { procedure: string; input: unknown }[];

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
  const answer = answers[procedure] ?? { error: { code: "NOT_FOUND", httpStatus: 404 } };
  if (procedure === "account.confirmEmail" && "data" in answer && principal === unconfirmedAlice) {
    principal = { ...unconfirmedAlice, emailVerified: true };
  }
  return respond(answer);
}

function renderWithApi(ui: ReactNode, locale: Locale = "en") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const trpcClient = createTRPCClient<AppRouter>({
    links: [httpLink({ url: "http://localhost/api/trpc", transformer: superjson, fetch: fakeApi })],
  });
  render(
    <StrictMode>
      <TestIntlProvider locale={locale}>
        <QueryClientProvider client={queryClient}>
          <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
            {ui}
          </TRPCProvider>
        </QueryClientProvider>
      </TestIntlProvider>
    </StrictMode>,
  );
}

function callsTo(procedure: string) {
  return calls.filter((call) => call.procedure === procedure).map((call) => call.input);
}

beforeEach(() => {
  principal = { kind: "guest", sessionId: DEVICE };
  answers = {};
  calls = [];
});

afterEach(() => {
  cleanup();
});

describe("ConfirmEmail", () => {
  test("redeems the link's token once and says the email is confirmed", async () => {
    answers["account.confirmEmail"] = { data: undefined };
    renderWithApi(<ConfirmEmail token={TOKEN} />);

    expect(await screen.findByText("Your email address is confirmed.")).toBeTruthy();
    expect(callsTo("account.confirmEmail")).toEqual([{ token: TOKEN }]);
  });

  test("says an invalid or expired link is one; the reminder beside it offers a new one", async () => {
    principal = unconfirmedAlice;
    answers["account.confirmEmail"] = {
      error: { code: "BAD_REQUEST", httpStatus: 400, domainCode: "TOKEN_INVALID" },
    };
    renderWithApi(
      <>
        <ConfirmationReminder />
        <ConfirmEmail token={TOKEN} />
      </>,
    );

    expect((await screen.findByRole("alert")).textContent).toBe(
      "This link is invalid or has expired.",
    );
    expect(await screen.findByRole("button", { name: "Send a new link" })).toBeTruthy();
  });

  test("a confirmed link hides the reminder", async () => {
    principal = unconfirmedAlice;
    answers["account.confirmEmail"] = { data: undefined };
    renderWithApi(
      <>
        <ConfirmationReminder />
        <ConfirmEmail token={TOKEN} />
      </>,
    );

    expect(await screen.findByText("Your email address is confirmed.")).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Send a new link" })).toBeNull(),
    );
  });

  test("reads in Hungarian on a Hungarian page", async () => {
    answers["account.confirmEmail"] = { data: undefined };
    renderWithApi(<ConfirmEmail token={TOKEN} />, "hu");

    expect(await screen.findByText("Az e-mail-címedet megerősítetted.")).toBeTruthy();
  });
});

describe("ConfirmationReminder", () => {
  test("shows nothing to a guest", async () => {
    renderWithApi(<ConfirmationReminder />);

    await waitFor(() => expect(callsTo("session.whoami")).not.toEqual([]));
    expect(screen.queryByRole("button", { name: "Send a new link" })).toBeNull();
  });

  test("shows nothing to a confirmed user", async () => {
    principal = { ...unconfirmedAlice, emailVerified: true };
    renderWithApi(<ConfirmationReminder />);

    await waitFor(() => expect(callsTo("session.whoami")).not.toEqual([]));
    expect(screen.queryByText(/Confirm your email address/)).toBeNull();
  });

  test("asks an unconfirmed user to confirm and sends a new link in the page's language", async () => {
    principal = unconfirmedAlice;
    answers["account.resendConfirmation"] = { data: { sent: true } };
    renderWithApi(<ConfirmationReminder />, "hu");

    fireEvent.click(await screen.findByRole("button", { name: "Új link küldése" }));

    expect(await screen.findByText("Új linket küldtünk ide: alice@example.com.")).toBeTruthy();
    expect(callsTo("account.resendConfirmation")).toEqual([{ locale: "hu" }]);
  });

  test("says when a new link was requested too recently", async () => {
    principal = unconfirmedAlice;
    answers["account.resendConfirmation"] = {
      error: { code: "TOO_MANY_REQUESTS", httpStatus: 429, domainCode: "RATE_LIMITED" },
    };
    renderWithApi(<ConfirmationReminder />);

    fireEvent.click(await screen.findByRole("button", { name: "Send a new link" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "You asked for a new link too recently. Please wait a little and try again.",
    );
  });
});
