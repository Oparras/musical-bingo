# Deprecated: do not deploy

This Express/Socket.IO server was the old Render backend. The
`infra/supabase-realtime` architecture does not use it: room state lives in
Supabase, Realtime pushes changes to browsers, and Spotify is called
directly from the presenter browser with PKCE.

It is kept in this branch only as reference while the new version is tested.
Render can be switched off once the Supabase version is verified.
