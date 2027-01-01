# Musical Bingo

Bingo musical con Spotify: el presentador crea una sala, los jugadores entran
con un PIN y marcan canciones en su cartón 4×4.

## Arquitectura (sin Render)

- **Web:** React/Vite en Vercel (`client/`).
- **Estado:** Supabase Postgres es la única fuente de verdad de salas,
  jugadores, cartones, marcas, canciones jugadas y ganadores
  (`bingo_rooms`, `bingo_players`).
- **Tiempo real:** Supabase Realtime (`postgres_changes`) + refetch al volver
  a la pestaña, recuperar red y un polling lento de respaldo.
- **Escrituras:** solo mediante funciones RPC `bingo_*` que validan el
  secreto del presentador/jugador en el servidor. Las tablas públicas solo
  permiten `SELECT` (RLS); los secretos se guardan hasheados en tablas sin
  políticas de lectura.
- **Spotify:** el presentador inicia sesión con PKCE y su navegador llama
  directamente a la API de Spotify para leer la playlist y reproducir. No se
  usa el client secret ni ningún backend propio.

Desconectar al presentador o a un jugador **nunca destruye la sala** ni borra
identidad, cartón o marcas. Solo el botón de abandonar/cerrar marca la sala
como `CLOSED`, y aun así las filas se conservan.

El antiguo servidor Express/Socket.IO de `server/` queda como legado y ya no
se despliega ni se usa. Render puede apagarse cuando esta rama esté probada.

## Puesta en marcha

### 1. Supabase

1. Crea un proyecto en Supabase (o usa el existente).
2. En **SQL Editor**, pega y ejecuta
   `supabase/migrations/20270101000000_musical_bingo_realtime.sql`.
   Es idempotente y crea tablas nuevas `bingo_*`, así que no pisa las tablas
   antiguas `rooms`/`players` si existían.
3. Comprueba en **Database → Replication / Realtime** que `bingo_rooms` y
   `bingo_players` están en la publicación `supabase_realtime` (la migración
   ya las añade).
4. En **Project Settings → API** copia la URL del proyecto y la clave
   `anon`/`publishable`. Nunca uses la `service_role` en el frontend.

### 2. Vercel

En el proyecto de Vercel (Preview para esta rama y Production cuando se
fusione):

- **Root Directory:** `client`
- **Build Command:** `npm run build`
- **Output Directory:** `dist`
- **Environment Variables:**
  - `VITE_SUPABASE_URL` = URL del proyecto Supabase
  - `VITE_SUPABASE_ANON_KEY` = clave anon/publishable
  - `VITE_SPOTIFY_CLIENT_ID` = opcional; si falta se usa el client id actual
- Borra `VITE_BACKEND_URL` si existía: ya no hay backend en Render.

### 3. Spotify

En el dashboard de la app de Spotify, añade como Redirect URI la URL exacta
del despliegue que vayas a probar, terminada en `/presenter/dashboard`, por
ejemplo:

- `https://TU-PREVIEW.vercel.app/presenter/dashboard`
- `https://TU-DOMINIO/presenter/dashboard`
- `http://127.0.0.1:5173/presenter/dashboard` para desarrollo local

El presentador necesita Spotify Premium para el Web Playback SDK.

## Desarrollo local

```bash
cd client
cp .env.example .env.local   # rellena URL y anon key de Supabase
npm install
npm run dev
```

## Cómo probar la reconexión

1. Presentador crea sala, un jugador entra y se inicia la partida.
2. Saca una canción y marca casillas en el móvil del jugador.
3. Bloquea el móvil 2 minutos, activa modo avión 2 minutos y recarga la
   página del jugador: debe volver el mismo cartón con las mismas marcas.
4. Recarga la pestaña del presentador y deja el presentador sin wifi
   5-10 minutos: la sala sigue viva y puede sacar la siguiente canción.
5. Abre la pantalla TV (`/presenter/screen/PIN`) y comprueba que canciones,
   ranking, línea y bingo se actualizan sin recargar.
6. Prueba reclamar línea/bingo con marcas inválidas: debe gastar intento y
   desmarcar solo las canciones que aún no han sonado.

## Notas y límites

- Las partidas creadas con la versión antigua (Render) no se migran: hay que
  crear salas nuevas. Las identidades antiguas de jugador no tienen secreto
  verificable en las tablas nuevas.
- Cualquiera con el PIN puede **ver** el estado público de la sala (nombres,
  cartones y progreso), igual que en la pantalla TV. Escribir exige el
  secreto del presentador o del jugador.
- Las salas cerradas se conservan; si quieres limpiar, borra en Supabase las
  filas `CLOSED` antiguas cuando ya no las necesites.
- El código de acceso del presentador sigue siendo una puerta visual en el
  cliente, no seguridad real. La protección real de una sala es el secreto
  aleatorio guardado en el navegador del presentador.
