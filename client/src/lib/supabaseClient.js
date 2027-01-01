import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

// The anon/publishable key is safe to expose in a browser app: Row Level
// Security only allows reading public game state, and every write goes
// through the bingo_* RPC functions defined in supabase/migrations.
// Never put a service_role key in a VITE_* variable.
export const supabase = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      realtime: { params: { eventsPerSecond: 10 } },
    })
  : null;

export function requireSupabase() {
  if (!supabase) {
    throw new Error(
      'Falta configurar Supabase: define VITE_SUPABASE_URL y VITE_SUPABASE_ANON_KEY en Vercel (y en client/.env.local para desarrollo).'
    );
  }
  return supabase;
}
