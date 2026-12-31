import React from 'react';
import ReactDOM from 'react-dom/client';
import { AppRoutes } from './AppRoutes.jsx';
import { ScreenGuard } from './ScreenGuard.jsx';
import { announce } from './starter/contract.js';
import { installEngine, joinRefusalOf } from './engine/bridge.js';
import { linkStarter } from './engine/starter_link.js';
import { markJoinedBeforeRestart, markJoinedNow } from './engine/joined_now.js';
import { NoDiaryHere } from './NoDiaryHere.jsx';
import { JoinFailed } from './JoinFailed.jsx';

/**
 * The entry of a browser build that shows its screens (contract 1,
 * `starter/contract.js`). The starter calls `mount` once this build's engine opened
 * the database (`engine/boot.js`); the screens then reach the engine through `fetch`
 * (`engine/bridge.js`), as they reach the server in the Node build.
 */

const VERSION = globalThis.VOLODYSLAV_BUILD?.version ?? "";
const OPENING_LINK = "Opening the link and loading your diary from vau.place…";
/** Said while the starter starts again for a link's data at another version, which may yet turn out not to open here. */
const RESTARTING = "Volodyslav starts again to open the link's diary with the version it is at…";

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
    // A link stays in the address until it has opened, so a join that fails, or a tab
    // closed during it, can open it again.
    const dropLink = () => { globalThis.history.replaceState(null, '', globalThis.location.pathname + globalThis.location.search); };
    /** @param {string} link */
    const join = async (link) => {
        const answer = await call({ type: 'join', link });
        dropLink();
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
        const attempt = async () => {
            screen.render(<p>{OPENING_LINK}</p>);
            const failure = await join(link).then(() => undefined, (/** @type {unknown} */ error) => error);
            if (failure === undefined) {
                showApp();
                return;
            }
            // Why, in plain words, with a way on (`JoinFailed.jsx`).
            screen.render(<JoinFailed
                reason={joinRefusalOf(failure)}
                name={failure instanceof Error ? failure.name : ''}
                message={failure instanceof Error ? failure.message : String(failure)}
                onRetry={() => { void attempt(); }}
                onOpen={() => { dropLink(); showApp(); }}
            />);
        };
        await attempt();
        return;
    }
    if (joined) showApp();
    else screen.render(<NoDiaryHere join={join} onJoined={showApp} />);
}

announce('main', VERSION, { mount });
