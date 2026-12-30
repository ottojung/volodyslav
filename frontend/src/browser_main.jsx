import React from 'react';
import ReactDOM from 'react-dom/client';
import { AppRoutes } from './AppRoutes.jsx';
import { ScreenGuard } from './ScreenGuard.jsx';
import { announce } from './starter/contract.js';
import { installEngine } from './engine/bridge.js';
import { linkStarter } from './engine/starter_link.js';
import { markJoinedBeforeRestart, markJoinedNow } from './engine/joined_now.js';
import { NoDiaryHere } from './NoDiaryHere.jsx';

/**
 * The entry of a browser build that shows its screens (contract 1,
 * `starter/contract.js`). The starter calls `mount` once this build's engine opened
 * the database (`engine/boot.js`); the screens then reach the engine through `fetch`
 * (`engine/bridge.js`), as they reach the server in the Node build.
 */

const VERSION = globalThis.VOLODYSLAV_BUILD?.version ?? "";
const OPENING_LINK = "Opening the link and loading your diary from vau.place…";
const RESTARTING = "Your diary is loaded. Volodyslav starts again to open it…";

/**
 * The open engine's message channel, from what `openEngine` gave the starter. Only an
 * engine of this very build is accepted, so page and engine always come from one build.
 * @param {unknown} engine
 * @returns {{ call: (message: Record<string, unknown>) => Promise<import('./engine/bridge.js').EngineAnswer>, joined: boolean }}
 */
function engineOf(engine) {
    if (engine === null || typeof engine !== "object" || !("build" in engine) || engine.build !== VERSION || !("call" in engine)) {
        throw new Error("The engine is not one of Volodyslav " + VERSION);
    }
    const method = engine.call;
    if (typeof method !== "function") throw new Error("The engine has no channel");
    const answer = "answer" in engine ? engine.answer : undefined;
    const joined = answer !== null && typeof answer === "object" && "joined" in answer && answer.joined === true;
    return { call: (message) => Promise.resolve(Reflect.apply(method, engine, [message])), joined };
}

/**
 * Show the app in `root`, on the open engine.
 * @param {HTMLElement} root
 * @param {unknown} engine
 * @param {unknown} starter - What the starter tells the screens (`engine/starter_link.js`).
 */
async function mount(root, engine, starter) {
    const { call, joined } = engineOf(engine);
    installEngine(call);
    linkStarter(starter);
    const screen = ReactDOM.createRoot(root);
    const showApp = () => { screen.render(<ScreenGuard><AppRoutes /></ScreenGuard>); };
    /** @param {string} link */
    const join = async (link) => {
        const answer = await call({ type: 'join', link });
        if (answer.restart === true) {
            // The link brought data at another version than this build's: the starter
            // starts again and opens the build of that data or runs the update, so this
            // build's screens never show it.
            markJoinedBeforeRestart();
            screen.render(<p>{RESTARTING}</p>);
            globalThis.location.reload();
            await new Promise(() => undefined);
        }
        // Asked right after joining whether the browser may keep the diary (`App.jsx`).
        markJoinedNow();
    };
    const hash = globalThis.location.hash;
    if (hash.includes('k=')) {
        const link = globalThis.location.href;
        globalThis.history.replaceState(null, '', globalThis.location.pathname + globalThis.location.search);
        screen.render(<p>{OPENING_LINK}</p>);
        const message = await join(link).then(() => null, (error) => String(error));
        if (message === null) showApp();
        else screen.render(<p>{message}</p>);
        return;
    }
    if (joined) showApp();
    else screen.render(<NoDiaryHere join={join} onJoined={showApp} />);
}

announce('main', VERSION, { mount });
