import React from 'react';
import ReactDOM from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.jsx';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import Camera from './Camera/Camera.jsx';
import DescriptionEntry from './DescriptionEntry/DescriptionEntry.jsx';
import Search from './Search/Search.jsx';
import EntryDetail from './EntryDetail/EntryDetail.jsx';
import ConfigPage from './ConfigPage/ConfigPage.jsx';
import OntologyPage from './OntologyPage/OntologyPage.jsx';
import AudioDiary from './AudioDiary/AudioDiary.jsx';
import DiarySummary from './DiarySummary/DiarySummary.jsx';
import DevicesPage from './DevicesPage/DevicesPage.jsx';
import { ChakraProvider, defaultSystem } from '@chakra-ui/react';
import { logger } from './DescriptionEntry/logger.js';
import { ToastProvider } from './toast.jsx';
import { startEngine } from './engine/bridge.js';

const root = document.getElementById('root');
if (root === null) {
    throw new Error("Could not find root node.");
}

// Register service worker with update prompt
const updateSW = registerSW({
    onNeedRefresh() {
        if (confirm('New content available. Reload?')) {
            updateSW(true);
        }
    },
    onOfflineReady() {
        logger.info('App ready to work offline');
    },
});

/**
 * In the browser-only build the engine runs in this tab before any screen asks it
 * anything (docs/specs/skrynia-browser-runtime.md).
 * @returns {Promise<string | null>} - A message to show in place of the app, if any.
 */
async function startBrowserEngine() {
    if (globalThis.VOLODYSLAV_BUILD?.browserOnly !== true) return null;
    const engine = await startEngine();
    if (engine.status === 'elsewhere') {
        return 'Volodyslav is open in another tab. Close it there to use it here.';
    }
    if (engine.status === 'no-locks') {
        return 'This browser cannot make sure Volodyslav runs in one tab only, so it does not start here. Open it in a current version of Chrome, Firefox or Safari.';
    }
    const hash = globalThis.location.hash;
    if (hash.includes('k=')) {
        const link = globalThis.location.href;
        globalThis.history.replaceState(null, '', globalThis.location.pathname + globalThis.location.search);
        await engine.call({ type: 'join', link });
        return null;
    }
    return engine.joined ? null : 'Open the invitation link for this device to start.';
}

startBrowserEngine().catch((error) => String(error)).then((message) => ReactDOM.createRoot(root).render(message !== null ? <p>{message}</p> :
  <React.StrictMode>
    <ChakraProvider value={defaultSystem}>
      <ToastProvider>
        <BrowserRouter basename={__BASE_PATH__}>
          <Routes>
            <Route path="/" element={<App />} />
            <Route path="/camera" element={<Camera />} />
            <Route path="/camera.html" element={<Camera />} />
            <Route path="/describe" element={<DescriptionEntry />} />
            <Route path="/search" element={<Search />} />
            <Route path="/entry/:id" element={<EntryDetail />} />
            <Route path="/config" element={<ConfigPage />} />
            <Route path="/ontology" element={<OntologyPage />} />
            <Route path="/record-diary" element={<AudioDiary />} />
            <Route path="/diary-summary" element={<DiarySummary />} />
            <Route path="/devices" element={<DevicesPage />} />
            <Route path="*" element={<App />} />
          </Routes>
        </BrowserRouter>
      </ToastProvider>
    </ChakraProvider>
  </React.StrictMode>
));
