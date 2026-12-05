import { Suspense } from "react";
import { AuthForm } from "@/components/auth/auth-form";
import { ENABLED_OAUTH_PROVIDERS, isSupabaseConfigured } from "@/lib/supabase/config";
import { safeNext } from "@/lib/supabase/validation";
import { PartyHint } from "../party-hint";

export const metadata = { title: "Sign up · TGF" };

export default function SignupPage({ searchParams }: PageProps<"/signup">) {
  return (
    <Suspense fallback={<div className="h-[520px] w-full max-w-sm rounded-xl border border-border bg-card" />}>
      <SignupContent searchParams={searchParams} />
    </Suspense>
  );
}

async function SignupContent({ searchParams }: Pick<PageProps<"/signup">, "searchParams">) {
  // An invite link (?next=/play/iron-horizon?room=…) rides through sign-up and the confirmation email.
  const next = safeNext((await searchParams).next);
  return (
    <>
      <PartyHint next={next} mode="signup" />
      <AuthForm mode="signup" next={next} offline={!isSupabaseConfigured} oauthProviders={ENABLED_OAUTH_PROVIDERS} />
    </>
  );
}
