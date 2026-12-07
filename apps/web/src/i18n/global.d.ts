import type { Messages } from "./messages";
import type { Locale } from "./routing";

// Types every translation call against the English file: a key missing from `en` fails typecheck.
declare module "next-intl" {
  interface AppConfig {
    Locale: Locale;
    Messages: Messages;
  }
}
