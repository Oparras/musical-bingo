import React from 'react';
import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom';
import Home from './pages/Home';
import { isSupabaseConfigured } from './lib/supabaseClient';

import PresenterDashboard from './pages/PresenterDashboard';
import PresenterScreen from './pages/PresenterScreen';
import PlayerJoin from './pages/PlayerJoin';
import PlayerGame from './pages/PlayerGame';

// Placeholders for missing pages
const Placeholder = ({ title }) => (
  <div className="glass-panel" style={{ maxWidth: '600px', margin: '10vh auto', textAlign: 'center' }}>
    <h2>{title}</h2>
    <p>Under construction...</p>
  </div>
);

function AppRoutes() {
  const location = useLocation();
  const isPresenterScreen = location.pathname.startsWith('/presenter/screen/');

  return (
    <div className={isPresenterScreen ? 'app-container app-container--screen' : 'app-container'}>
      {!isSupabaseConfigured && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, zIndex: 99999, background: '#991b1b', color: 'white', textAlign: 'center', padding: '10px', fontWeight: 700 }}>
          Falta configurar Supabase: VITE_SUPABASE_URL y VITE_SUPABASE_ANON_KEY.
        </div>
      )}
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/presenter/login" element={<PresenterDashboard />} />
        <Route path="/presenter/dashboard" element={<PresenterDashboard />} />
        <Route path="/presenter/screen/:roomId" element={<PresenterScreen />} />
        <Route path="/join" element={<PlayerJoin />} />
        <Route path="/game/:roomId" element={<PlayerGame />} />
      </Routes>
    </div>
  );
}

function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}

export default App;
