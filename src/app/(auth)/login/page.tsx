import { Suspense } from "react";
import { AuthForm } from "@/components/auth/auth-form";
import { ENABLED_OAUTH_PROVIDERS, isSupabaseConfigured } from "@/lib/supabase/config";
import { loginErrorMessage, safeNext } from "@/lib/supabase/validation";
import { PartyHint } from "../party-hint";

export const metadata = { title: "Log in · TGF" };

export default function LoginPage({ searchParams }: PageProps<"/login">) {
  return (
    <Suspense fallback={<div className="h-[420px] w-full max-w-sm rounded-xl border border-border bg-card" />}>
      <LoginContent searchParams={searchParams} />
    </Suspense>
  );
}

async function LoginContent({ searchParams }: Pick<PageProps<"/login">, "searchParams">) {
  const { next, error } = await searchParams;
  return (
    <>
      <PartyHint next={safeNext(next)} mode="login" />
      <AuthForm
        mode="login"
        next={safeNext(next)}
        initialError={loginErrorMessage(error)}
        offline={!isSupabaseConfigured}
        oauthProviders={ENABLED_OAUTH_PROVIDERS}
      />
    </>
  );
}
