import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './styles/tokens.css';
import './styles/app.css';
import { App } from './App.js';
import { OverlayPill } from './components/OverlayPill.js';

const params = new URLSearchParams(window.location.search);
const isOverlay = params.get('view') === 'overlay';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>{isOverlay ? <OverlayPill /> : <App />}</StrictMode>,
  );
}
