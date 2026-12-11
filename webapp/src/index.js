import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/tokens.css';
import './styles/layout.css';
import './styles/catalog.css';
import './styles/artist-avatar.css';
import './styles/explore.css';
import './styles/detail-pages.css';
import './styles/player.css';
import './styles/tracks.css';
import './styles/topbar.css';
import './styles/admin.css';
import './styles/layout-presets.css';
import './styles/hero.css';
import './styles/glassmorphic.css';
import './styles/tactile.css';
import './styles/theme.css';
import './styles/mobile.css';
import './styles/soundcloud.css';
import './styles/youtube-music.css';
import App from './App';
import { RootErrorBoundary } from './components/RouteBoundary';
import { initDesktopRuntime, isAndroidConnectionScreen, isDesktopRuntime } from './services/desktop/desktopRuntime';
import { registerServiceWorker } from './services/serviceWorkerRegistration';
import { readStoredTheme } from './utils/theme';

document.documentElement.dataset.theme = readStoredTheme();

function mountApp() {
  const root = ReactDOM.createRoot(document.getElementById('root'));
  root.render(
    <React.StrictMode>
      <RootErrorBoundary>
        <App />
      </RootErrorBoundary>
    </React.StrictMode>
  );
  void registerServiceWorker();
}

if (isAndroidConnectionScreen()) {
  void import('./pages/AndroidConnection').then(({ default: AndroidConnection }) => {
    ReactDOM.createRoot(document.getElementById('root')).render(
      <RootErrorBoundary>
        <AndroidConnection />
      </RootErrorBoundary>
    );
  });
} else if (isDesktopRuntime()) {
  void initDesktopRuntime().finally(mountApp);
} else {
  mountApp();
}
