import React from 'react';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { ChakraProvider, defaultSystem } from '@chakra-ui/react';
import App from './App.jsx';
import Camera from './Camera/Camera.jsx';
import DescriptionEntry from './DescriptionEntry/DescriptionEntry.jsx';
import Search from './Search/Search.jsx';
import EntryDetail from './EntryDetail/EntryDetail.jsx';
import ConfigPage from './ConfigPage/ConfigPage.jsx';
import OntologyPage from './OntologyPage/OntologyPage.jsx';
import AudioDiary from './AudioDiary/AudioDiary.jsx';
import DiarySummary from './DiarySummary/DiarySummary.jsx';
import DevicesPage from './DevicesPage/DevicesPage.jsx';
import { ToastProvider } from './toast.jsx';

/**
 * Every screen of the app, for the Node build's page (`index.jsx`) and the browser
 * build's (`browser_main.jsx`) alike.
 */
export function AppRoutes() {
  return (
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
  );
}
