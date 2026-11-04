import MapView from "./MapView";
import { createClient } from "@/lib/supabase/server";
import { supabaseConfigured } from "@/lib/supabase/env";
import { readHistory, type SignIn } from "@/lib/devices";

export const dynamic = "force-dynamic";

export default async function MapPage() {
  // Who is exporting. Stamped onto every file that leaves the app, so a
  // drawing produced on a shared login still carries the account it came from.
  // The sign-in history is an administrator's view of the account, not the
  // user's. Only addresses listed in ADMIN_EMAILS receive it; everyone else
  // gets a plain toolbar with no indication it exists.
  const admins = (process.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  let account = "";
  let signIns: SignIn[] = [];
  if (supabaseConfigured) {
    const supabase = await createClient();
    const { data } = await supabase.auth.getUser();
    account = data.user?.email ?? "";
    if (admins.includes(account.toLowerCase())) {
      signIns = readHistory(data.user?.user_metadata);
    }
  }

  // The key itself stays on the server; the client only learns whether OS
  // mapping is available so it can pick a sensible default basemap.
  return (
    <MapView
      osConfigured={Boolean(process.env.OS_API_KEY)}
      account={account}
      signIns={signIns}
    />
  );
}
