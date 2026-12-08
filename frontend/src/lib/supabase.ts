import { createClient, type Session } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL || "";
const publicKey = import.meta.env.VITE_SUPABASE_ANON_KEY || "";

export const supabaseConfigured = Boolean(url && publicKey);
export const supabase = createClient(
  url || "https://missing-project.supabase.co",
  publicKey || "missing-public-key",
);

export type AuthSession = Session;
