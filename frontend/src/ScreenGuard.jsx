import React from "react";
import { retryUpdate } from "./engine/starter_link.js";

/**
 * Around the screens of a browser build (`browser_main.jsx`): a screen that throws as
 * it renders shows what went wrong in plain words, with a button that starts the app
 * again and tries a downloaded update whatever its last try said, so a release whose
 * screens fail never leaves a blank page (`docs/specs/skrynia-browser-runtime.md`,
 * "An update is one switch").
 * @extends {React.Component<{ children: React.ReactNode }, { message: string | undefined }>}
 */
class ScreenErrorBoundary extends React.Component {
    /** @param {{ children: React.ReactNode }} props */
    constructor(props) {
        super(props);
        this.state = { message: undefined };
    }

    /** @param {unknown} error */
    static getDerivedStateFromError(error) {
        return { message: error instanceof Error ? error.message : String(error) };
    }

    render() {
        const { message } = this.state;
        if (message === undefined) return this.props.children;
        const again = () => { retryUpdate().catch(() => undefined); };
        return (
            <div role="alert">
                <p>{`Volodyslav hit an error showing this screen (${message}). Entries already saved are kept.`}</p>
                <p>Press Try again to start Volodyslav again. If a fixed version has been downloaded, it is tried then.</p>
                <button type="button" onClick={again}>Try again</button>
            </div>
        );
    }
}

/**
 * The screens, kept from a blank page when one throws.
 * @param {{ children: React.ReactNode }} props
 */
export function ScreenGuard({ children }) {
    return <ScreenErrorBoundary>{children}</ScreenErrorBoundary>;
}
