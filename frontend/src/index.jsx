import React from 'react';
import ReactDOM from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { logger } from './DescriptionEntry/logger.js';
import { AppRoutes } from './AppRoutes.jsx';

// The page of the Node build. The browser build starts from its own starter
// (`starter/starter.js`) and shows the screens through `browser_main.jsx`.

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

ReactDOM.createRoot(root).render(<AppRoutes />);
