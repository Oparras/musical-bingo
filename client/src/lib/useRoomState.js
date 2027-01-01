import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchRoomState, normalizeRoomId } from './gameApi';
import { isSupabaseConfigured, supabase } from './supabaseClient';

// Loads a room snapshot from Supabase and keeps it fresh with Realtime
// postgres_changes. A slow poll + refetch on focus/online acts as a safety
// net: if Realtime drops (phone lock, wifi change, tunnel), the next
// successful fetch restores exactly the same room, card and marks.
// Nothing here ever clears local identity on a disconnect.
export function useRoomState(roomId) {
  const id = normalizeRoomId(roomId);
  const [room, setRoom] = useState(null);
  const [players, setPlayers] = useState([]);
  const [loading, setLoading] = useState(Boolean(id));
  const [error, setError] = useState(null);
  const [realtimeStatus, setRealtimeStatus] = useState('idle');
  const debounceRef = useRef(null);
  const mountedRef = useRef(true);

  const refetch = useCallback(async () => {
    if (!id) return null;
    try {
      const state = await fetchRoomState(id);
      if (!mountedRef.current) return state;
      setRoom(state.room);
      setPlayers(state.players);
      setError(state.room ? null : 'Sala no encontrada. Revisa el PIN.');
      return state;
    } catch (err) {
      if (mountedRef.current) setError(err.message || 'No se pudo cargar la sala.');
      return null;
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    mountedRef.current = true;
    if (!id) {
      setRoom(null);
      setPlayers([]);
      setLoading(false);
      return () => { mountedRef.current = false; };
    }
    if (!isSupabaseConfigured) {
      setError('Falta configurar Supabase (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY).');
      setLoading(false);
      return () => { mountedRef.current = false; };
    }

    setLoading(true);
    refetch();

    const scheduleRefetch = () => {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = window.setTimeout(refetch, 150);
    };

    const channel = supabase
      .channel(`bingo-room-${id}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'bingo_rooms', filter: `id=eq.${id}` },
        scheduleRefetch
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'bingo_players', filter: `room_id=eq.${id}` },
        scheduleRefetch
      )
      .subscribe((status) => {
        if (!mountedRef.current) return;
        setRealtimeStatus(status);
        if (status === 'SUBSCRIBED') refetch();
      });

    const poll = window.setInterval(refetch, 7000);
    const onVisible = () => { if (document.visibilityState === 'visible') refetch(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', refetch);
    window.addEventListener('focus', refetch);

    return () => {
      mountedRef.current = false;
      window.clearTimeout(debounceRef.current);
      window.clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', refetch);
      window.removeEventListener('focus', refetch);
      supabase.removeChannel(channel);
    };
  }, [id, refetch]);

  return {
    room,
    players,
    loading,
    error,
    refetch,
    realtimeStatus,
    connected: realtimeStatus === 'SUBSCRIBED',
  };
}
